/**
 * Opt-in: sign-in, accounts, settings, Following, connecting a broker and Max
 * Loss on a database made from sql/greenfield/ alone, against a real Postgres.
 *
 *   GREENFIELD_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/greenfield_test \
 *     npx vitest run src/trader/__tests__/greenfield.sql.test.ts
 *
 * Set the database up as accountOwnership.sql.test.ts describes. Give it one of
 * its own: the boot step changes it.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Callout, Decision, SubmittedOrder, TradeSettings } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import type { Broker, BrokerOrder, OptionInstrument, OrderLookup } from '../broker/types.js';
import { OrderUnconfirmedError } from '../broker/errors.js';
import { hashPassword } from '../credentials.js';
import { DatabaseError } from '../db/errors.js';
import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { TraderEvents } from '../events.js';
import { entryEvent, messageEvent } from '../ingest/__tests__/events.js';
import { createPlanner } from '../ingest/planner.js';
import { createIngestQueue } from '../ingest/queue.js';
import { sweepMaxLoss } from '../maxLoss.js';
import { runForAccount } from '../pipeline/index.js';
import { createLoginSaver } from '../robinhood/loginSaver.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { SupabaseOAuthProvider } from '../robinhood/oauthProvider.js';
import { buildServer } from '../server.js';
import { sendOrder } from '../sendOrder.js';
import { FOLLOW_UP_AFTER_MS, createSendingSweep } from '../sendingMonitor.js';
import { SETTINGS_RULES } from '../settingsRules.js';
import { equityPosition, makeFakeBroker, makeFakeRegistry, optionPosition } from './harness.js';

const DATABASE_URL = process.env.GREENFIELD_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('GREENFIELD_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      supabaseDbUrl: process.env.GREENFIELD_TEST_DATABASE_URL?.trim() ?? '',
      rhTokensVaultKey: '01234567890123456789012345678901',
    },
  };
});

const PASSWORD = 'correct horse battery';
const REGULAR_HOURS = new Date('2026-09-08T14:30:00.000Z');
const NOT_FOR_THE_PAGE = /select |insert |update |\$1|credentials/i;

const QQQ_CALL: OptionInstrument = {
  kind: 'option', symbol: 'QQQ', optionType: 'call', strike: 710, expiration: '2026-10-16',
};
const QQQ_BUY: BrokerOrder = {
  orderId: 'buy-1', instrument: QQQ_CALL, side: 'buy', quantity: 3, status: 'filled',
  fillPrice: 2, fillPricePerShare: true, createdAt: '2026-09-07T14:30:00.000Z',
};
const HELD_BUY: SubmittedOrder = {
  symbol: 'XYZ', side: 'buy', assetType: 'equity', quantity: 2, orderType: 'limit',
  limitPrice: 20, option: null, orderId: null, status: null,
};

describe.skipIf(!RUN)('the trader on the RelayDesk tables', () => {
  const email = `greenfield-${randomUUID()}@schema.test`;
  let sql: postgres.Sql;
  let db: TraderDb;
  let app: FastifyInstance;
  let overrides: Partial<Broker>;
  let broker: ReturnType<typeof makeFakeBroker>;
  let brokers: ReturnType<typeof makeFakeRegistry>;
  let userId: string;
  let accountId: string;
  let token: string;

  const send = (method: 'GET' | 'PUT' | 'POST', url: string, body?: object, viewed = accountId) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, [VIEWED_ACCOUNT_HEADER]: viewed },
      ...(body ? { payload: body } : {}),
    });

  const tradesOf = (id: string) => sql<{ kind: string; system_key: string | null; code: string | null }[]>`
    select kind, system_key, code from public.trades where account_id = ${id} order by system_key`;

  const setColumns = (values: Record<string, unknown>) =>
    sql`update public.accounts set ${sql(values as Record<string, string>)} where id = ${accountId}`;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    await ensureTraderSchema();
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    await db.setPassword(userId, await hashPassword(PASSWORD));
  });

  beforeEach(async () => {
    overrides = {};
    broker = makeFakeBroker({
      positions: [equityPosition('XYZ', 10, 100), optionPosition('QQQ', 'call', 710, '2026-10-16', 3)],
      equityMark: 40,
      optionMark: 0.5,
      orders: [QQQ_BUY],
      overrides: { placeOrder: vi.fn((order) => (overrides.placeOrder ?? (async () => ({ orderId: randomUUID(), status: 'queued' })))(order)) },
    });
    brokers = makeFakeRegistry(
      () => ({ session: { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient, broker }),
      'immediate',
      ['alpaca', 'robinhood']
    );
    app = buildServer({ db, events: new TraderEvents(), brokers, executionMode: 'immediate', alpaca: null });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
    token = (login.json() as { token: string }).token;
    accountId = (await db.getSelectedAccount(userId))!.id;
  });

  afterAll(async () => {
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await app.close();
    await sql.end();
  });

  it('signs in, lists the account and starts it with trading off, nothing to spend and nobody followed', async () => {
    const list = await send('GET', '/api/accounts');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ selectedAccountId: accountId });

    expect((await send('GET', '/api/settings')).json()).toMatchObject({
      settings: { tradingEnabled: false, entryPct: null, executionMode: 'approval', followedCallerIds: [] },
    });
  });

  it('saves settings and Following, and trading goes on only once its rules are met', async () => {
    await setColumns({ max_loss_pct: 20, close_or_trim_pct: 25 });
    const refused = await send('POST', '/api/settings/trading', { enabled: true });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: expect.stringMatching(/entry amount/) });

    const callerId = await db.upsertCaller({
      authorId: `author-${randomUUID()}`, displayName: 'Caller A', avatarUrl: null, lastSeenAt: REGULAR_HOURS.toISOString(),
    });
    expect((await send('PUT', '/api/settings/following', { followedCallerIds: [callerId] })).statusCode).toBe(200);
    const saved = await send('PUT', '/api/settings', { entryPct: 2, closeOrTrimPct: 25, maxLossPct: 20 });
    expect(saved.statusCode).toBe(200);

    expect((await send('POST', '/api/settings/trading', { enabled: true })).json()).toMatchObject({
      settings: { tradingEnabled: true, entryPct: 2, closeOrTrimPct: 25, followedCallerIds: [callerId] },
    });
    expect((await send('POST', '/api/settings/trading', { enabled: false })).statusCode).toBe(200);
  });

  // The rule's text is found by the constraint's name: a renamed one would reach the user as a plain failure.
  const BREAKS: Record<string, { readonly columns: Record<string, unknown>; readonly save: TradeSettings }> = {
    accounts_trading_needs_entry: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: null, closeOrTrimPct: 25, maxLossPct: 20 },
    },
    accounts_trading_needs_close_or_trim: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: 2, closeOrTrimPct: null, maxLossPct: 20 },
    },
    accounts_live_needs_max_loss: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: 2, closeOrTrimPct: 25, maxLossPct: null },
    },
    accounts_own_exits_need_max_loss: {
      columns: { trading_enabled: false, max_loss_pct: null },
      save: { exitMode: 'ladder' },
    },
    accounts_risky_needs_limit: {
      columns: { trading_enabled: false },
      save: { allowRiskyTrades: true },
    },
  };

  it.each(SETTINGS_RULES.map(({ constraint, message }) => ({ constraint, message })))(
    '$constraint is told to the user in our words',
    async ({ constraint, message }) => {
      const { columns, save } = BREAKS[constraint]!;
      await setColumns(columns);
      const response = await send('PUT', '/api/settings', save);
      expect(response.json()).toEqual({ error: message });
      expect(response.statusCode).toBe(400);
      await setColumns({ trading_enabled: false, max_loss_pct: 20 });
    }
  );

  it('connects Alpaca paper to an account of its own that copies no setting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ id: `alpaca-${randomUUID()}`, account_number: 'PA1', buying_power: '1', portfolio_value: '1', cash: '1' })
    ));
    try {
      await setColumns({ trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 });

      const response = await send('POST', '/api/alpaca/connect', { apiKey: 'PKTEST', apiSecret: 'secret-test' });

      expect(response.statusCode).toBe(200);
      const [paper] = await sql<{ id: string }[]>`
        select id from public.accounts where user_id = ${userId} and adapter = 'alpaca'`;
      expect(await db.getSettings(paper!.id)).toMatchObject({
        tradingEnabled: false, entryPct: null, maxLossPct: null, executionMode: 'approval', followedCallerIds: [],
      });
      await db.selectAccount(userId, accountId);
      await sql`delete from public.accounts where id = ${paper!.id}`;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('an Alpaca paper account connected before accounts kept their own keys', () => {
    const KEYS = { apiKey: 'PKTEST', apiSecret: 'secret-test', paper: true };
    const addPaper = async (external: string, values: Record<string, unknown> = {}): Promise<string> => {
      const { id } = await db.ensureAlpacaPaperAccount(userId, { externalAccountId: external, accountNumber: external }, KEYS);
      await sql`update public.accounts set credentials = null, credentials_key_version = null where id = ${id}`;
      if (Object.keys(values).length > 0) await sql`update public.accounts set ${sql(values as Record<string, string>)} where id = ${id}`;
      return id;
    };
    const isConnected = async (id: string) => (await db.listConnectedAccounts()).some((account) => account.id === id);

    afterEach(async () => {
      await db.selectAccount(userId, accountId);
      await sql`delete from public.accounts where user_id = ${userId} and adapter = 'alpaca'`;
    });

    it('gets the keys that reach it and is connected again; no other row does', async () => {
      const [mine, other] = [`alpaca-${randomUUID()}`, `alpaca-${randomUUID()}`];
      const owned = await addPaper(mine);
      const foreign = await addPaper(other);
      expect(await isConnected(owned)).toBe(false);
      expect(await db.countAlpacaAccountsWithoutKeys()).toBe(2);

      expect(await db.adoptAlpacaKeys(mine, KEYS)).toBe(1);

      expect(await db.getAlpacaCredentials(owned)).toEqual(KEYS);
      expect(await isConnected(owned)).toBe(true);
      expect(await db.getAlpacaCredentials(foreign)).toBeNull();
      expect(await isConnected(foreign)).toBe(false);
    });

    it('stays disconnected when its owner disconnected it', async () => {
      const external = `alpaca-${randomUUID()}`;
      const id = await addPaper(external, { disconnected_at: REGULAR_HOURS.toISOString() });

      expect(await db.countAlpacaAccountsWithoutKeys()).toBe(0);
      expect(await db.adoptAlpacaKeys(external, KEYS)).toBe(0);
      expect(await db.getAlpacaCredentials(id)).toBeNull();
    });
  });

  describe('a refreshed login', () => {
    const REFRESHED = { tokens: { access_token: 'refreshed', token_type: 'Bearer' } };

    beforeEach(() => db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } }));

    it('is stored, and shows the account as working again', async () => {
      await setColumns({ needs_reconnect: true });
      expect(await db.saveRefreshedLogin(accountId, REFRESHED)).toBe(true);
      expect(await db.getBrokerTokens(accountId)).toEqual(REFRESHED);
      expect((await db.listConnectedAccounts()).map(({ id }) => id)).toContain(accountId);
    });

    it('that was refused does not undo "needs reconnect"', async () => {
      await setColumns({ needs_reconnect: true });
      expect(await db.saveRefreshedLogin(accountId, {})).toBe(true);
      const [row] = await sql`select needs_reconnect from public.accounts where id = ${accountId}`;
      expect(row).toEqual({ needs_reconnect: true });
    });

    it('never connects an account that was disconnected', async () => {
      await db.deleteBrokerTokens(accountId);
      expect(await db.saveRefreshedLogin(accountId, REFRESHED)).toBe(false);
      expect(await db.getBrokerTokens(accountId)).toBeNull();
    });
  });

  describe('Max Loss', () => {
    const sweep = () =>
      sweepMaxLoss(
        {
          db,
          brokers,
          events: new TraderEvents(),
          enqueue: (_accountId, scan) => scan(),
          now: () => REGULAR_HOURS,
        },
        new Map()
      );

    beforeEach(async () => {
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
      await setColumns({ trading_enabled: false, max_loss_pct: 20 });
    });

    it('sells every open position, stock and options, with trading off, and each sale is saved', async () => {
      await sweep();

      expect(broker.placeOrder.mock.calls.map(([{ instrument, quantity }]) => [instrument.symbol, quantity])).toEqual([
        ['XYZ', 10],
        ['QQQ', 3],
      ]);
      const rows = await tradesOf(accountId);
      expect(rows.map(({ kind }) => kind)).toEqual(['max_loss_exit', 'max_loss_exit']);
      expect(rows.every(({ system_key }) => system_key?.startsWith('max-loss:'))).toBe(true);
    });

    it('sells while the account is locked and its login is refreshed; the login is saved once it is free', async () => {
      const logins = createLoginSaver(db, { retryDelaysMs: [50] });
      const provider = new SupabaseOAuthProvider({
        accountId, logins, clientName: 'test', redirectUri: 'http://127.0.0.1/callback', onAuthorizationUrl: () => undefined,
      });
      const readPositions = broker.getPositions.getMockImplementation()!;
      broker.getPositions.mockImplementation(async (kind) => {
        await provider.saveTokens({ access_token: 'refreshed', token_type: 'Bearer' });
        return readPositions(kind);
      });

      await sql.begin(async (holder) => {
        await holder`select 1 from public.accounts where id = ${accountId} for no key update`;
        await sweep();
        expect(broker.placeOrder).toHaveBeenCalledTimes(2);
        // Outlasts the save's own wait, so it has to try again.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect((await db.getBrokerTokens(accountId))?.tokens?.access_token).toBe('access');
      });

      await logins.flush();
      expect((await db.getBrokerTokens(accountId))?.tokens?.access_token).toBe('refreshed');
      expect(await tradesOf(accountId)).toHaveLength(2);
    }, 20_000);

    it('sells while RelayDesk events are judged and work waits for the account', async () => {
      // Its own connection: Drizzle changes how the one it gets reads dates.
      const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
      const queue = createIngestQueue(client, 'trader-1');
      const [table] = await sql<{ roster: string }[]>`
        select coalesce(to_regclass('public.relaydesk_callers'), to_regclass('public.callers'))::text as roster`;
      const signalId = randomUUID();
      const [caller] = await sql<{ id: string }[]>`
        insert into ${sql(table!.roster)} (name_key, display_name, last_seen_at) values (${signalId}, 'Riley', now()) returning id`;
      const callerId = caller!.id;
      await sql`insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values (${signalId}, 'Riley', ${callerId}, now())`;
      await setColumns({ followed_caller_ids: [callerId] });
      for (const event of [entryEvent({}, { occurredAt: new Date() }), messageEvent('Fully out of QQQ', { occurredAt: new Date() })]) {
        await sql`insert into public.ingest_events (external_id, occurred_at, signal_id, raw)
          values (${randomUUID()}, ${event.occurredAt}, ${signalId}, ${sql.json(event.raw as postgres.JSONValue)})`;
      }
      expect(await createPlanner({ queue }).drain()).toBe(2);

      await sql.begin(async (tx) => {
        const work = await tx`update public.account_work set claimed_by = 'trader-1', claim_expires_at = now() + interval '1 minute'
          where account_id = ${accountId} returning 1`;
        expect(work).toHaveLength(1);
        await sweep();
      });

      expect(broker.placeOrder.mock.calls.map(([{ instrument, quantity }]) => [instrument.symbol, quantity])).toEqual([
        ['XYZ', 10],
        ['QQQ', 3],
      ]);
      await sql`delete from public.ingest_events where signal_id = ${signalId}`;
      await client.end();
    });

    it('saves a sale the broker refused, so the page shows it', async () => {
      overrides.placeOrder = async () => Promise.reject(new Error('market closed'));
      await sweep();

      const decisions = await db.listDecisions(accountId, 10);
      expect(decisions).toHaveLength(2);
      expect(decisions[0]).toMatchObject({ kind: 'execution_failed', reason: expect.stringContaining('market closed') });
    });

    it('outlives a dropped connection between the sale and its save, and sells once', async () => {
      overrides.placeOrder = async () => {
        await sql`
          select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`;
        return { orderId: randomUUID(), status: 'queued' };
      };
      await sweep();

      expect(broker.placeOrder).toHaveBeenCalledTimes(2);
      await vi.waitFor(async () => expect(await tradesOf(accountId)).toHaveLength(2), { timeout: 20_000 });
    }, 30_000);
  });

  describe('a trade is saved before its order is sent', () => {
    const QQQ = { optionType: 'call', strike: 710, expiration: '2026-10-16' } as const;
    const sale = (lotId: string, quantity = 3): SubmittedOrder => ({
      symbol: 'QQQ', side: 'sell', assetType: 'option', quantity, orderType: 'limit', limitPrice: 3, option: QQQ,
      orderId: null, status: null, lots: [{ lotId, quantity, gainPct: 50 }],
    });
    const deps = () => ({ db, events: new TraderEvents(), brokers });
    const sendIt = (messageId: string, order: SubmittedOrder) =>
      sendOrder(deps(), broker, {
        accountId,
        decision: { at: new Date().toISOString(), messageId, ticker: order.symbol, action: order.side },
        order,
        describe: () => 'placed',
      });
    const row = async (messageId: string) =>
      (await sql`select * from public.trades where account_id = ${accountId} and system_key = ${messageId}`)[0]!;
    const linksOf = (messageId: string) => sql`
      select link.entry_trade_id, link.quantity::int, link.gain_pcts from public.exit_lots link
        join public.trades sale on sale.id = link.exit_trade_id
       where sale.account_id = ${accountId} and sale.system_key = ${messageId}`;
    /** A filled buy of three contracts; answers with its id. */
    async function bought(): Promise<string> {
      await db.recordDecision(accountId, {
        at: new Date().toISOString(), messageId: 'bought', kind: 'submitted', code: null, reason: 'bought', ticker: 'QQQ', action: 'buy',
        order: {
          symbol: 'QQQ', side: 'buy', assetType: 'option', quantity: 3, orderType: 'limit', limitPrice: 2, option: QQQ,
          orderId: 'buy-1', status: 'filled', filledQuantity: 3, averageFillPrice: 2,
        },
      });
      return (await row('bought')).id as string;
    }

    beforeEach(async () => {
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
      await setColumns({ trading_enabled: false, max_loss_pct: 20 });
    });

    it('a buy: committed under the id the broker gets, and the answer changes neither its size nor its limit', async () => {
      let whileSending: Record<string, unknown> = {};
      overrides.placeOrder = async (order) => {
        whileSending = await row('message-1');
        expect(whileSending.client_order_id).toBe(order.clientOrderId);
        return { orderId: 'order-1', status: 'queued', quantity: 9 } as never;
      };

      expect(await sendIt('message-1', HELD_BUY)).toMatchObject({ kind: 'submitted' });

      expect(whileSending).toMatchObject({ kind: 'sending', order_payload: HELD_BUY });
      expect(whileSending.sent_at).toBeInstanceOf(Date);
      expect(await row('message-1')).toMatchObject({
        kind: 'submitted',
        client_order_id: whileSending.client_order_id,
        order_payload: { ...HELD_BUY, orderId: 'order-1', status: 'queued' },
      });
    });

    it('of many traders that send one message, one does; of many sales of the same contracts, one is sent', async () => {
      await Promise.all(Array.from({ length: 8 }, () => sendIt('message-1', HELD_BUY)));
      expect(broker.placeOrder).toHaveBeenCalledOnce();

      const lotId = await bought();
      const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => sendIt(`sale-${i}`, sale(lotId))));

      expect(broker.placeOrder).toHaveBeenCalledTimes(2);
      expect(answers.map((answer) => answer!.kind).sort()).toEqual([...Array(7).fill('execution_failed'), 'submitted']);
      const refused = answers.find((answer) => answer!.kind === 'execution_failed')!;
      expect(refused.reason).toMatch(/already being sold.*No order was sent\./);
      expect((await row(refused.messageId)).reason).toBe(refused.reason);
    });

    it('a sale names its purchase, and one the broker refuses gives the contracts back', async () => {
      const lotId = await bought();
      await sendIt('sale-1', sale(lotId, 2));
      expect(await linksOf('sale-1')).toMatchObject([{ entry_trade_id: lotId, quantity: 2, gain_pcts: ['50'] }]);
      expect(await row('bought')).toMatchObject({ open_quantity: '1' });

      overrides.placeOrder = async () => Promise.reject(new Error('market closed'));
      expect(await sendIt('sale-2', sale(lotId, 1))).toMatchObject({ kind: 'execution_failed', reason: 'market closed' });
      expect(await row('bought')).toMatchObject({ open_quantity: '1' });
    });

    it('a sale of something with no purchase here is not sent, and says why', async () => {
      const answer = await sendIt('sale-1', { ...HELD_BUY, side: 'sell' });

      expect(broker.placeOrder).not.toHaveBeenCalled();
      expect(answer).toMatchObject({ kind: 'execution_failed', reason: expect.stringMatching(/doesn't match a purchase.*No order was sent\./) });
      expect(await row('sale-1')).toMatchObject({ kind: 'execution_failed' });
    });

    it('a waiting sale is cut to what is left when it is approved', async (test) => {
      // The ledger still reads whose Callout a purchase was from the Discord messages.
      const [{ exists }] = await sql<[{ exists: boolean }]>`select to_regclass('public.messages') is not null as exists`;
      if (!exists) return test.skip();
      await sql`
        insert into public.messages (id, channel_id, author_id, author_name, sent_at)
        values ('bought', 'channel', 'author', 'Author', now()) on conflict do nothing`;
      const lotId = await bought();
      await db.recordDecision(accountId, {
        at: new Date().toISOString(), messageId: 'held', kind: 'pending_approval', code: null, reason: 'held', ticker: 'QQQ', action: 'sell', order: sale(lotId),
      });
      await sendIt('sale-1', sale(lotId, 1));

      const approved = await send('POST', '/api/trades/held/approve', {});

      expect(approved.json()).toMatchObject({ decision: { kind: 'submitted', order: { quantity: 2 } } });
      expect(await linksOf('held')).toMatchObject([{ entry_trade_id: lotId, quantity: 2 }]);
      expect(await row('bought')).toMatchObject({ open_quantity: '0' });
    });

    it('a claim whose answer was lost is recognized as its own, and another approve is not', async () => {
      await db.recordDecision(accountId, {
        at: new Date().toISOString(), messageId: 'held', kind: 'pending_approval', code: null, reason: 'held', ticker: 'XYZ', action: 'buy', order: HELD_BUY,
      });
      const claim = (approvalId: string) => db.claimPendingApproval(accountId, 'held', { ...HELD_BUY, approvalId }, new Date().toISOString());

      const clientOrderId = await claim('first');
      expect(clientOrderId).toBe((await row('held')).client_order_id);
      expect(await claim('first')).toBe(clientOrderId);
      expect(await claim('second')).toBeNull();
      const again = (id: string) => db.saveSending(accountId, { at: new Date().toISOString(), messageId: 'sent', kind: 'sending', code: null, reason: 'sent', ticker: 'XYZ', action: 'buy', order: HELD_BUY }, id);
      expect([await again('mine'), await again('mine'), await again('theirs')]).toEqual([true, true, false]);
    });

    it('an answer lost to a dropped connection is finished from the broker, with no second order', async () => {
      overrides.placeOrder = async () => {
        await sql`
          select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`;
        return { orderId: 'order-1', status: 'queued' };
      };
      vi.spyOn(db, 'settleSending').mockRejectedValueOnce(new DatabaseError('refused', false, null));
      expect(await sendIt('message-1', HELD_BUY)).toMatchObject({ kind: 'sending', code: 'order_unknown' });

      broker.findOrder.mockImplementation(async (): Promise<OrderLookup> => ({ kind: 'found', order: { orderId: 'order-1', status: 'filled' } }));
      await createSendingSweep({ ...deps(), now: () => new Date(Date.now() + FOLLOW_UP_AFTER_MS + 1_000) })();

      expect(await row('message-1')).toMatchObject({ kind: 'submitted', order_payload: { orderId: 'order-1', quantity: 2, limitPrice: 20 } });
      expect(broker.placeOrder).toHaveBeenCalledOnce();
    }, 20_000);

    it('an order nobody can find keeps its place, and is marked so', async () => {
      overrides.placeOrder = async () => Promise.reject(new OrderUnconfirmedError('socket hang up'));
      await sendIt('message-1', HELD_BUY);
      const sweep = createSendingSweep({ ...deps(), now: () => new Date(Date.now() + FOLLOW_UP_AFTER_MS + 1_000) });
      await sweep();
      expect((await row('message-1')).not_found_at).toBeNull();
      await sweep();

      expect(await row('message-1')).toMatchObject({ kind: 'sending', code: 'order_unknown', not_found_at: expect.any(Date), needs_review_at: null });
      expect(await db.countEntriesSince(accountId, new Date(Date.now() - 60_000))).toBe(1);
      expect(await db.lastSubmittedAt(accountId, 'XYZ')).toBeInstanceOf(Date);
    });

    it('Max Loss still sells every open position while a buy and a sale of them have no answer', async () => {
      const lotId = await bought();
      overrides.placeOrder = async () => Promise.reject(new OrderUnconfirmedError('socket hang up'));
      await sendIt('message-1', HELD_BUY);
      await sendIt('sale-1', sale(lotId));
      overrides.placeOrder = undefined;
      broker.placeOrder.mockClear();

      await sql.begin(async (holder) => {
        await holder`select 1 from public.trades where account_id = ${accountId} for no key update`;
        await sweepMaxLoss(
          { db, brokers, events: new TraderEvents(), enqueue: (_accountId, scan) => scan(), now: () => REGULAR_HOURS },
          new Map()
        );
      });

      expect(broker.placeOrder.mock.calls.map(([{ instrument, quantity }]) => [instrument.symbol, quantity])).toEqual([
        ['XYZ', 10],
        ['QQQ', 3],
      ]);
      expect((await tradesOf(accountId)).filter(({ kind }) => kind === 'max_loss_exit')).toHaveLength(2);
    });
  });

  describe('a buy waiting for approval', () => {
    const waiting = (messageId: string): Decision => ({
      at: REGULAR_HOURS.toISOString(), messageId, kind: 'pending_approval', code: null, reason: 'held', ticker: 'XYZ', action: 'buy', order: HELD_BUY,
    });

    beforeEach(async () => {
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
    });

    it('is saved, stays put while the account may not buy, and is sent once it may', async () => {
      await setColumns({ trading_enabled: false, entry_pct: null, max_loss_pct: 20 });
      await db.recordDecision(accountId, waiting('message-1'));

      const early = await send('POST', '/api/trades/message-1/approve', {});
      expect(early.statusCode).toBe(409);
      expect(early.body).not.toMatch(NOT_FOR_THE_PAGE);
      expect(broker.placeOrder).not.toHaveBeenCalled();

      await setColumns({ trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 });
      const approved = await send('POST', '/api/trades/message-1/approve', {});
      expect(approved.json()).toMatchObject({ decision: { kind: 'submitted' } });
      expect(broker.placeOrder).toHaveBeenCalledOnce();
      expect((await tradesOf(accountId)).map(({ kind }) => kind)).toEqual(['submitted']);
    });
  });

  describe('an exit copied from a Caller, with trading off and no entry amount', () => {
    const CALLER = { authorId: 'author-exit', authorName: 'Caller A' };
    const QQQ = { optionType: 'call', strike: 710, expiration: '2026-10-16' } as const;
    const EXIT: Callout = {
      isCallout: true, assetType: 'option', action: 'sell', isAddition: false, ticker: 'QQQ', orderType: 'market',
      limitPrice: null, sizeHint: null, positionSize: null, option: QQQ, confidence: 0.95, rationale: 'test',
    };
    const STOCK_EXIT: Callout = { ...EXIT, assetType: 'equity', ticker: 'XYZ', option: null };
    let callerId: string;
    let shown: Decision[];

    const bought = async (): Promise<string> => {
      await db.recordDecision(accountId, {
        at: REGULAR_HOURS.toISOString(), messageId: 'bought', kind: 'submitted', code: null, reason: 'bought', ticker: 'QQQ', action: 'buy',
        order: {
          symbol: 'QQQ', side: 'buy', assetType: 'option', quantity: 4, orderType: 'limit', limitPrice: 2, option: QQQ,
          orderId: 'buy-1', status: 'filled', filledQuantity: 4, averageFillPrice: 2,
        },
      });
      return (await row('bought')).id as string;
    };
    /** The Discord tables name a purchase's Caller; plain greenfield tables have none. */
    const hasMessages = async (): Promise<boolean> =>
      (await sql<{ exists: boolean }[]>`select to_regclass('public.messages') is not null as exists`)[0]!.exists;
    const nameTheBuyer = async (): Promise<void> => {
      if (!(await hasMessages())) return;
      await sql`
        insert into public.messages (id, channel_id, author_id, author_name, sent_at)
        values ('bought', 'channel', ${CALLER.authorId}, ${CALLER.authorName}, now()) on conflict do nothing`;
    };
    const row = async (messageId: string) =>
      (await sql`select * from public.trades where account_id = ${accountId} and system_key = ${messageId}`)[0]!;
    const linksOf = (messageId: string) => sql`
      select link.entry_trade_id, link.quantity::int from public.exit_lots link
        join public.trades sale on sale.id = link.exit_trade_id
       where sale.account_id = ${accountId} and sale.system_key = ${messageId}`;

    const exitAs = async (executionMode: 'approval' | 'immediate', callout = EXIT, messageId = 'exit') => {
      await setColumns({ execution_mode: executionMode });
      const account = (await db.listConnectedAccounts()).find(({ id }) => id === accountId)!;
      const events = new TraderEvents();
      vi.spyOn(events, 'emitDecision').mockImplementation((_id, decision) => void shown.push(decision));
      return runForAccount(
        account,
        { messageId, channelId: 'channel', guildId: null, ...CALLER, authorAvatarUrl: null, content: 'out', timestamp: new Date().toISOString() },
        callerId,
        { status: 'callout', callout, parseError: null },
        { parser: { parse: vi.fn() }, db, events, brokers, executionMode: 'immediate' }
      );
    };

    beforeEach(async () => {
      shown = [];
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
      await setColumns({ trading_enabled: false, entry_pct: null, max_loss_pct: 20, close_or_trim_pct: 50, regular_hours_only: false });
      callerId = await db.upsertCaller({ ...CALLER, displayName: CALLER.authorName, avatarUrl: null, lastSeenAt: REGULAR_HOURS.toISOString() });
      await db.saveFollowing(accountId, [callerId]);
      broker.getPositions.mockResolvedValue([equityPosition('XYZ', 10, 40), optionPosition('QQQ', 'call', 710, '2026-10-16', 4)]);
    });

    describe.each([
      { whose: 'a purchase of this Caller', prepare: nameTheBuyer },
      { whose: 'a purchase whose Caller is not known', prepare: async () => undefined },
    ])('of $whose', ({ prepare }) => {
      let lotId: string;
      beforeEach(async () => {
        if (await hasMessages()) await sql`delete from public.messages where id = 'bought'`;
        await prepare();
        lotId = await bought();
      });

      it('waits for approval when the account asks first, and is sent once when approved', async () => {
        await exitAs('approval');

        expect(broker.placeOrder).not.toHaveBeenCalled();
        expect(await row('exit')).toMatchObject({ kind: 'pending_approval', order_payload: { side: 'sell', quantity: 2 } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '4' });

        const answers = await Promise.all([1, 2].map(() => send('POST', '/api/trades/exit/approve', {})));

        expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
        expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 2]]);
        expect(await row('exit')).toMatchObject({ kind: 'submitted', order_payload: { quantity: 2 } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '2' });
      });

      it('is sent once and saved with its purchase when the account does not ask', async () => {
        await exitAs('immediate');

        expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 2]]);
        expect(await row('exit')).toMatchObject({ kind: 'submitted', order_payload: { side: 'sell', quantity: 2, orderId: expect.any(String) } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '2' });
      });

      it('is cut on approval to what other sales left, and its links with it', async () => {
        await setColumns({ close_or_trim_pct: 75 });
        await exitAs('approval');
        await setColumns({ close_or_trim_pct: 50 });
        await exitAs('immediate', EXIT, 'exit-2');
        broker.placeOrder.mockClear();

        expect((await send('POST', '/api/trades/exit/approve', {})).json()).toMatchObject({ decision: { kind: 'submitted' } });

        expect(broker.placeOrder.mock.calls.map(([{ quantity }]) => quantity)).toEqual([2]);
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '0' });
      });

      it('rejected, it sells nothing and gives the contracts back', async () => {
        await exitAs('approval');
        expect((await send('POST', '/api/trades/exit/reject', {})).statusCode).toBe(200);

        expect(broker.placeOrder).not.toHaveBeenCalled();
        expect(await row('exit')).toMatchObject({ kind: 'rejected' });
        expect(await row('bought')).toMatchObject({ open_quantity: '4' });
      });
    });

    describe.each([
      { what: 'contracts', callout: EXIT },
      { what: 'stock', callout: STOCK_EXIT },
    ])('of $what with no recorded purchase', ({ callout }) => {
      it('is shown and saved with the reason when the account asks first, never as something to approve', async () => {
        await exitAs('approval', callout);

        expect(broker.placeOrder).not.toHaveBeenCalled();
        const saved = await row('exit');
        expect(saved).toMatchObject({ kind: 'execution_failed', reason: expect.stringMatching(/doesn't match a purchase.*No order was sent\./) });
        expect(saved.reason).not.toMatch(NOT_FOR_THE_PAGE);
        expect(shown.map(({ kind, reason }) => [kind, reason])).toEqual([[saved.kind, saved.reason]]);
      });

      it('is not sent when the account does not ask either, and says why', async () => {
        await exitAs('immediate', callout);

        expect(broker.placeOrder).not.toHaveBeenCalled();
        const saved = await row('exit');
        expect(saved).toMatchObject({ kind: 'execution_failed', reason: expect.stringMatching(/doesn't match a purchase.*No order was sent\./) });
        expect(shown.at(-1)).toMatchObject({ kind: saved.kind, reason: saved.reason });
      });
    });

    it('a sale the broker already made is recorded once, even with no purchase to count it against', async () => {
      const sale: Decision = {
        at: REGULAR_HOURS.toISOString(), messageId: 'stop:1', kind: 'submitted', code: null, reason: 'stop filled', ticker: 'QQQ', action: 'sell',
        order: {
          symbol: 'QQQ', side: 'sell', assetType: 'option', quantity: 1, orderType: 'market', limitPrice: null, option: QQQ,
          orderId: 'stop-1', status: 'filled', filledQuantity: 1,
        },
      };
      // The save can run again when the connection dropped.
      for (const save of [1, 2]) await db.recordDecision(accountId, { ...sale, reason: `${sale.reason} ${save}` });

      expect(await tradesOf(accountId)).toEqual([{ kind: 'submitted', system_key: 'stop:1', code: null }]);
    });

    it('a sale at an own target is saved with its purchase and its target', async () => {
      const lotId = await bought();
      await db.recordDecision(accountId, {
        at: REGULAR_HOURS.toISOString(), messageId: 'ladder:1', kind: 'submitted', code: null, reason: 'target', ticker: 'QQQ', action: 'sell',
        order: {
          symbol: 'QQQ', side: 'sell', assetType: 'option', quantity: 1, orderType: 'market', limitPrice: null, option: QQQ,
          orderId: 'sell-1', status: 'queued', lots: [{ lotId, quantity: 1, gainPct: 50 }],
        },
      });
      expect(await sql`select entry_trade_id, gain_pcts from public.exit_lots where exit_trade_id = ${(await row('ladder:1')).id}`)
        .toEqual([{ entry_trade_id: lotId, gain_pcts: ['50'] }]);
    });
  });
});
