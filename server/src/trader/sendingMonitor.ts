/**
 * Follows up trades still saved as `sending`: the trader stopped between saving
 * and the answer, the answer was lost, or it could not be saved. Each order is
 * looked up at its broker by our id. Nothing is ever sent from here.
 *
 * ponytail: an order the broker cannot find by our id stays with the user.
 * Upgrade path: match Robinhood's by contract, size, limit and time, and give a
 * buy found late its exits (docs/specs, "A buy that arrives late").
 */
import { createLogger, errorFields } from '../shared/logger.js';
import type { SubmittedOrder } from '../shared/types.js';
import { BrokerUnavailableError } from './broker/errors.js';
import { instrumentOf } from './broker/instrument.js';
import { BROKER_CALL_TIMEOUT_MS } from './broker/orderSafety.js';
import { supportedAccounts, type McpRegistry } from './broker/registry.js';
import type { OrderLookup, UserBroker } from './broker/types.js';
import type { SendingAnswer, SendingRow } from './db.js';
import { lotExpired } from './lots.js';
import { summarize } from './pipeline/summarize.js';
import { withAnswer, type SendDeps } from './sendOrder.js';

const log = createLogger('trader:sending');

export const SENDING_INTERVAL_MS = 15_000;
/** An order can take this long to show up at the broker, so "not found" says nothing sooner. */
const SHOWS_UP_WITHIN_MS = 30_000;
/** Counted from the save. The order itself can leave as late as the call's own limit. */
export const FOLLOW_UP_AFTER_MS = BROKER_CALL_TIMEOUT_MS + SHOWS_UP_WITHIN_MS;

const NO_ANSWER = { orderId: null, status: null } as const;

export interface SendingMonitorDeps extends SendDeps {
  readonly brokers: McpRegistry;
  readonly now?: () => Date;
}

export function startSendingMonitor(deps: SendingMonitorDeps): () => void {
  const sweep = createSendingSweep(deps);
  const run = (): void => void sweep().catch((err: unknown) => log.error('sending sweep failed', errorFields(err)));
  run();
  const timer = setInterval(run, SENDING_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** One pass over every trade still `sending`. What a pass has to remember for the next stays inside. */
export function createSendingSweep(deps: SendingMonitorDeps): () => Promise<void> {
  /** Trades a good lookup did not find once. The second time counts. */
  const missedOnce = new Set<string>();
  /** Accounts whose last pass has not ended: a broker that hangs holds up only itself. */
  const busy = new Set<string>();

  return async () => {
    const now = deps.now?.() ?? new Date();
    const rows = (await deps.db.listSending(new Date(now.getTime() - FOLLOW_UP_AFTER_MS))).filter(
      ({ decision: { order } }) => order !== null && !(order.option && lotExpired({ option: order.option }, now))
    );
    if (rows.length === 0) return;
    const accounts = (await supportedAccounts(deps.db, deps.brokers)).filter(
      ({ id }) => !busy.has(id) && rows.some((row) => row.accountId === id)
    );
    await Promise.all(
      accounts.map(async (account) => {
        busy.add(account.id);
        try {
          const broker = deps.brokers.for(account);
          await followUpAccount(deps, broker, rows.filter((row) => row.accountId === account.id), missedOnce);
        } catch (err) {
          if (!(err instanceof BrokerUnavailableError)) {
            log.warn('could not follow up orders', { accountId: account.id, ...errorFields(err) });
          }
        } finally {
          busy.delete(account.id);
        }
      })
    );
  };
}

async function followUpAccount(
  deps: SendingMonitorDeps,
  { session, broker }: UserBroker,
  rows: readonly SendingRow[],
  missedOnce: Set<string>
): Promise<void> {
  await session.ensureReady();
  for (const row of rows) {
    const { accountId, decision, clientOrderId, isInDoubt } = row;
    try {
      const lookup = await broker.findOrder(clientOrderId, instrumentOf(decision.order!));
      // Once the user knows it is in doubt, only finding the order is news.
      if (lookup.kind !== 'found' && isInDoubt) continue;
      if (lookup.kind === 'not_found' && !missedOnce.has(clientOrderId)) {
        missedOnce.add(clientOrderId);
        continue;
      }
      missedOnce.delete(clientOrderId);
      const answer = answerFrom(lookup, decision.order!);
      if (!(await deps.db.settleSending(accountId, decision.messageId, answer))) continue;
      deps.events.emitDecision(accountId, withAnswer(decision, answer));
      log.info('followed up an order without an answer', { accountId, messageId: decision.messageId, found: lookup.kind });
    } catch (err) {
      // One order that cannot be looked up now must not keep the next from it.
      log.warn('order lookup failed', { accountId, messageId: decision.messageId, ...errorFields(err) });
    }
  }
}

function answerFrom(lookup: OrderLookup, order: SubmittedOrder): SendingAnswer {
  switch (lookup.kind) {
    case 'found': {
      const answer = { orderId: lookup.order.orderId, status: lookup.order.status ?? 'submitted' };
      return {
        kind: 'submitted',
        code: null,
        reason: `The broker does have this order. ${summarize({ ...order, ...answer }, null)}`,
        order: answer,
      };
    }
    case 'not_found':
      return {
        kind: 'sending',
        code: 'order_unknown',
        reason:
          order.side === 'buy'
            ? "This buy doesn't seem to have gone through. We're still watching for it."
            : "This sale doesn't seem to have gone through. Check your broker account before you sell again.",
        order: NO_ANSWER,
        doubt: 'not_found',
      };
    case 'cannot_tell':
      return {
        kind: 'sending',
        code: 'order_unknown',
        reason: "The broker can't tell us whether this order went through. Check your broker account.",
        order: NO_ANSWER,
        doubt: 'needs_review',
      };
  }
}
