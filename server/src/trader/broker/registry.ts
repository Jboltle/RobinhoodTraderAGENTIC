/**
 * One broker session — and one Broker over it — per account.
 *
 * Each account is its own authorization at its own broker, so a shared client
 * would place every account's orders on whichever happened to authorize first.
 * Holding the clients here also keeps each account's pending OAuth flow
 * separate, so two people can connect at the same time.
 */
import { createLogger } from '../../shared/logger.js';
import type { TradeExecutionMode } from '../../shared/types.js';
import type { TraderDb } from '../db.js';
import { BrokerAuthRefusedError, BrokerUnavailableError } from './errors.js';
import { withOrderSafety, type OrderSafetyOptions } from './orderSafety.js';
import { executionModeFor, type AccountExecutionMode } from './paperAccount.js';
import type { AccountRow, Broker, BrokerAdapter, UserBroker } from './types.js';
import { guardWrites } from './writeGuard.js';

const log = createLogger('trader:brokers');

export interface McpRegistry {
  /** The account's broker session, created on first use by the account's adapter. */
  for(account: AccountRow): UserBroker;
  /** Whether this deployment has the account's adapter; `for` throws for an account it lacks one for. */
  supports(account: AccountRow): boolean;
  /** The session only if one already exists — never starts an OAuth flow. */
  existing(accountId: string): UserBroker | undefined;
  drop(accountId: string): void;
}

/** Persists that an account's login was refused, so it stops being traded until reconnected. */
export type MarkNeedsReconnect = (account: AccountRow) => Promise<void>;

export function createMcpRegistry(
  adapters: readonly BrokerAdapter[],
  executionMode: TradeExecutionMode,
  markNeedsReconnect?: MarkNeedsReconnect,
  orderSafety?: OrderSafetyOptions
): McpRegistry {
  // ponytail: unbounded — one entry per account that has ever traded this
  // process lifetime, each holding an open MCP transport. Fine at invite-only
  // scale. Upgrade path: an LRU that closes the transport on eviction.
  const brokers = new Map<string, UserBroker>();
  /** The mode each held session's broker was guarded under. */
  const guardedAs = new Map<string, AccountExecutionMode>();

  return {
    for(account: AccountRow): UserBroker {
      // The guard is the account's, decided from the row in hand. A row that
      // no longer reads as it did when its session was opened (a paper
      // account relabelled) is opened again under the guard it has now.
      const mode = executionModeFor(executionMode, account);
      if (guardedAs.get(account.id) !== mode) brokers.delete(account.id);
      let broker = brokers.get(account.id);
      if (!broker) {
        const adapter = adapters.find((candidate) => candidate.id === account.adapter);
        if (!adapter) {
          throw new BrokerUnavailableError(`this deployment has no ${account.adapter} adapter`);
        }
        // Guarded once, when the session is opened, whichever adapter opened
        // it: everything downstream holds the guarded Broker, and its identity
        // stays stable per session.
        const opened = adapter.open(account);
        const safe = withOrderSafety(opened.broker, orderSafety);
        const watched = markNeedsReconnect ? flagRefusedLogin(safe, account, markNeedsReconnect) : safe;
        broker = {
          session: opened.session,
          broker: guardWrites(watched, mode),
          quotesOptions: adapter.quotesOptions,
        };
        brokers.set(account.id, broker);
        guardedAs.set(account.id, mode);
      }
      return broker;
    },
    supports: (account: AccountRow) => adapters.some((candidate) => candidate.id === account.adapter),
    existing: (accountId: string) => brokers.get(accountId),
    drop: (accountId: string) => void brokers.delete(accountId),
  };
}

/**
 * Whichever adapter refused the login, the account is marked once per call
 * that finds it refused, then the error goes on to the caller unchanged.
 * Spelled out like guardWrites: a method added to the port fails to compile
 * here until it is watched too.
 */
function flagRefusedLogin(broker: Broker, account: AccountRow, mark: MarkNeedsReconnect): Broker {
  const watch = <T>(call: () => Promise<T>): Promise<T> =>
    call().catch((err: unknown) => {
      if (err instanceof BrokerAuthRefusedError) {
        log.warn('broker refused the login: account marked needing reconnect', {
          accountId: account.id,
          adapter: account.adapter,
        });
        mark(account).catch((markErr: unknown) =>
          log.error('could not mark account needing reconnect', {
            accountId: account.id,
            error: (markErr as Error).message,
          })
        );
      }
      throw err;
    });
  return {
    getAccount: () => watch(() => broker.getAccount()),
    getMark: (instrument) => watch(() => broker.getMark(instrument)),
    getBuyQuote: (instrument) => watch(() => broker.getBuyQuote(instrument)),
    confirmInstrument: (instrument) => watch(() => broker.confirmInstrument(instrument)),
    getPositions: (kind) => watch(() => broker.getPositions(kind)),
    getOrders: (orderId) => watch(() => broker.getOrders(orderId)),
    findOrder: (clientOrderId) => watch(() => broker.findOrder(clientOrderId)),
    placeOrder: (order) => watch(() => broker.placeOrder(order)),
    cancelOrder: (orderId) => watch(() => broker.cancelOrder(orderId)),
  };
}

type ConnectedAccounts = Pick<TraderDb, 'listConnectedAccounts'>;

/**
 * The connected accounts this deployment can act on: who a callout fans out
 * to and who each monitor sweeps. An account whose adapter is not deployed
 * here (an Alpaca row where the Alpaca keys are absent) is left out, so
 * it costs the others nothing and writes no row per callout; restoreSessions
 * names it once at boot.
 */
export async function supportedAccounts(db: ConnectedAccounts, brokers: McpRegistry): Promise<AccountRow[]> {
  return (await db.listConnectedAccounts()).filter((account) => brokers.supports(account));
}

/**
 * The supported accounts the deployment lets trade without a click: the ones
 * the stop rest and the own-target ladder act on. Under a mode that holds
 * every account alike nothing is read.
 */
export async function unheldAccounts(
  db: ConnectedAccounts,
  brokers: McpRegistry,
  deployment: TradeExecutionMode
): Promise<AccountRow[]> {
  if (deployment === 'approval' || deployment === 'read_only') return [];
  return (await supportedAccounts(db, brokers)).filter(
    (account) => executionModeFor(deployment, account) === 'immediate'
  );
}

/**
 * Reconnect everyone who was connected before the restart, so their stored
 * tokens are refreshed and their session is warm before the first callout
 * arrives rather than during it. One account that cannot be restored never
 * stops the rest.
 */
export async function restoreSessions(db: ConnectedAccounts, brokers: McpRegistry): Promise<void> {
  const accounts = await db.listConnectedAccounts();
  log.info('restoring broker sessions', { accounts: accounts.length });
  for (const account of accounts) {
    if (!brokers.supports(account)) {
      log.warn('account left out of trading: this deployment has no adapter for it', {
        accountId: account.id,
        adapter: account.adapter,
      });
      continue;
    }
    // Async, so an adapter that throws while opening rejects here like a failed connect.
    void (async () => brokers.for(account).session.ensureConnected())().catch((err: unknown) =>
      log.warn('could not restore broker session', {
        accountId: account.id,
        error: (err as Error).message,
      })
    );
  }
}
