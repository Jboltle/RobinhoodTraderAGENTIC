/**
 * Opt-in: RelayDesk events from the worker's table to the broker, for several
 * accounts and two traders, against a real Postgres made from sql/greenfield/.
 *
 *   EVENT_BUYS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/event_buys_test \
 *     npx vitest run src/trader/__tests__/eventBuys.sql.test.ts
 *
 * Set the database up as accountOwnership.sql.test.ts describes, and give it
 * one of its own.
 */
import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TradeSettings } from '../../shared/types.js';
import { INGEST_CHANNEL } from '../../relaydesk/store.js';
import { BrokerUnavailableError, OrderUnconfirmedError } from '../broker/errors.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { hashPassword } from '../credentials.js';
import { DayStartBuyingPower } from '../dailyLoss.js';
import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { TraderEvents } from '../events.js';
import { entryEvent, secondsAgo } from '../ingest/__tests__/events.js';
import { buyForAccount } from '../ingest/buy.js';
import { startIngest } from '../ingest/index.js';
import { createPlanner } from '../ingest/planner.js';
import { createIngestQueue, type IngestQueue } from '../ingest/queue.js';
import { sweepMaxLoss } from '../maxLoss.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { buildServer } from '../server.js';
import { makeFakeBroker, makeFakeRegistry, optionPosition, type FakeBroker } from './harness.js';

const DATABASE_URL = process.env.EVENT_BUYS_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('EVENT_BUYS_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      supabaseDbUrl: process.env.EVENT_BUYS_TEST_DATABASE_URL?.trim() ?? '',
      rhTokensVaultKey: '01234567890123456789012345678901',
    },
  };
});

const FEED = 'feed-1';
const OTHER_FEED = 'feed-2';
/** The contract of the entry fixture, and what a stated price of 1.25 passes against. */
const CONTRACT = { optionType: 'call', strike: 100, expiration: '2027-03-19' } as const;
const REGULAR_HOURS = new Date('2026-09-08T14:30:00.000Z');
const SETTLED = { timeout: 15_000, interval: 50 };
const TEST_TIMEOUT_MS = 30_000;

describe.skipIf(!RUN)('buying from RelayDesk events', { timeout: TEST_TIMEOUT_MS }, () => {
  let sql: postgres.Sql;
  let clients: postgres.Sql[];
  let queue: IngestQueue;
  let otherTrader: IngestQueue;
  let db: TraderDb;
  let roster: string;
  let riley: string;
  let brokers: Map<string, FakeBroker>;
  const stops: (() => void)[] = [];

  const brokerOf = (accountId: string): FakeBroker => {
    const existing = brokers.get(accountId);
    if (existing) return existing;
    const broker = makeFakeBroker({
      optionMark: 1.25,
      equityMark: 100,
      overrides: { placeOrder: vi.fn(async () => ({ orderId: randomUUID(), status: 'queued' })) },
    });
    brokers.set(accountId, broker);
    return broker;
  };

  const registry = () =>
    makeFakeRegistry(
      (accountId) => ({
        session: { ensureReady: async () => undefined, isConnected: () => true } as unknown as RobinhoodMcpClient,
        broker: brokerOf(accountId),
      }),
      'immediate',
      ['alpaca', 'robinhood']
    );

  const start = (over: IngestQueue = queue): void => {
    stops.push(startIngest({ queue: over, db, events: new TraderEvents(), brokers: registry(), executionMode: 'immediate' }));
  };

  const addAccount = async (settings: TradeSettings = {}): Promise<string> => {
    const email = `${randomUUID()}@schema.test`;
    await sql`insert into public.allowed_emails (email) values (${email})`;
    const user = (await db.userForSignIn(email))!;
    const { id } = (await db.getSelectedAccount(user.id))!;
    await db.saveBrokerTokens(id, { tokens: { access_token: 'access', token_type: 'Bearer' } });
    await db.saveSettings(id, {
      entryPct: 5, executionMode: 'immediate', regularHoursOnly: false, maxLossPct: 20, closeOrTrimPct: 25, followedCallerIds: [riley], ...settings,
    });
    await db.setTradingEnabled(id, true);
    return id;
  };

  const addEvent = async (seconds = 5, signalId = FEED, over: Parameters<typeof entryEvent>[0] = {}): Promise<string> => {
    const { occurredAt, raw } = entryEvent(over, { occurredAt: secondsAgo(seconds, new Date()) });
    const [row] = await sql<{ id: string }[]>`
      insert into public.ingest_events (external_id, occurred_at, signal_id, caller_label, raw)
      values (${randomUUID()}, ${occurredAt}, ${signalId}, 'Riley', ${sql.json(raw as postgres.JSONValue)}) returning id`;
    await sql.notify(INGEST_CHANNEL, '');
    return row!.id;
  };

  /** The dashboard's requests, as the account's owner. */
  const signedIn = async (accountId: string) => {
    const [owner] = await sql<{ id: string; email: string }[]>`
      select u.id, u.email from public.users u join public.accounts a on a.user_id = u.id where a.id = ${accountId}`;
    await db.setPassword(owner!.id, await hashPassword('correct horse battery'));
    const token = randomUUID();
    await db.createSession((await db.findPassword(owner!.email))!, token, new Date(Date.now() + 60_000));
    const app = buildServer({ db, events: new TraderEvents(), brokers: registry(), executionMode: 'immediate', alpaca: null });
    return (method: 'GET' | 'POST', url: string, body?: object) =>
      app.inject({
        method, url, headers: { authorization: `Bearer ${token}`, [VIEWED_ACCOUNT_HEADER]: accountId }, ...(body && { payload: body }),
      });
  };

  const tradeOf = async (accountId: string, eventId: string) =>
    (await sql`select * from public.trades where account_id = ${accountId} and ingest_event_id = ${eventId}`)[0];
  const workOf = async (accountId: string, eventId: string) =>
    (await sql`select * from public.account_work where account_id = ${accountId} and ingest_event_id = ${eventId}`)[0]!;
  const settled = (accountId: string, eventId: string) =>
    expect.poll(async () => (await workOf(accountId, eventId))?.state, SETTLED).toBe('done');
  const sentBy = (accountId: string) => brokerOf(accountId).placeOrder.mock.calls.map(([order]) => order);

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 4, onnotice: () => {} });
    clients = [1, 2].map(() => postgres(DATABASE_URL, { max: 4, prepare: false, onnotice: () => {} }));
    queue = createIngestQueue(clients[0]!, 'trader-1');
    otherTrader = createIngestQueue(clients[1]!, 'trader-2');
    db = createTraderDb();
    await ensureTraderSchema();
    const [row] = await sql<{ renamed: boolean }[]>`select to_regclass('public.relaydesk_callers') is not null as renamed`;
    roster = row!.renamed ? 'relaydesk_callers' : 'callers';
  });

  beforeEach(async () => {
    brokers = new Map();
    await sql`truncate public.users, public.ingest_events, public.caller_signals, public.${sql(roster)} cascade`;
    const [caller] = await sql<{ id: string }[]>`
      insert into public.${sql(roster)} (name_key, display_name, last_seen_at) values ('riley', 'Riley', now()) returning id`;
    riley = caller!.id;
    await sql`insert into public.caller_signals (signal_id, signal_name, caller_id, is_test, last_seen_at)
      values (${FEED}, 'Riley', ${riley}, false, now()), (${OTHER_FEED}, 'Riley', ${riley}, false, now())`;
  });

  afterEach(() => stops.splice(0).forEach((stop) => stop()));

  afterAll(async () => {
    await sql`delete from public.allowed_emails where email like '%@schema.test'`;
    await Promise.all([sql, ...clients].map((client) => client.end({ timeout: 1 })));
  });

  it('buys once per account with two traders running, and keeps whose event it was', async () => {
    const accounts = await Promise.all([addAccount(), addAccount(), addAccount({ entryPct: 3 })]);
    start();
    start(otherTrader);
    const eventId = await addEvent();
    await Promise.all(accounts.map((id) => settled(id, eventId)));

    expect(accounts.map((id) => sentBy(id).map(({ quantity, limitPrice }) => [quantity, limitPrice]))).toEqual([
      [[4, 1.25]], [[4, 1.25]], [[2, 1.25]],
    ]);
    for (const id of accounts) {
      expect(await tradeOf(id, eventId)).toMatchObject({
        kind: 'submitted', system_key: null, caller_id: riley, action: 'buy', client_order_id: sentBy(id)[0]!.clientOrderId,
      });
    }
  });

  it('reads the exceptions for the Caller, where 0 turns a limit off', async () => {
    const accountId = await addAccount({ riskyMaxPct: 1, riskyMaxUsd: 50, allowRiskyTrades: true });
    const eventId = await addEvent();
    await sql`insert into public.caller_settings (account_id, caller_id, entry_pct, risky_max_pct, max_loss_pct, always_risky)
      values (${accountId}, ${riley}, 2.5, 0, 0, true)`;
    await createPlanner({ queue }).drain();
    expect(await db.readBuyer(accountId, eventId)).toMatchObject({
      isConnected: true, isFollowing: true, isTestFeed: false, isAlwaysRisky: true,
      settings: { entryPct: 2.5, riskyMaxPct: null, riskyMaxUsd: 50, maxLossPct: 0, closeOrTrimPct: 25 },
    });
    expect(await db.readBuyer(accountId, 'max-loss:key')).toBeNull();
  });

  it('asks first when the same feed calls a contract again, and buys it from another feed', async () => {
    const accountId = await addAccount();
    start();
    const first = await addEvent(20);
    await settled(accountId, first);
    await sql`update public.trades set order_payload = order_payload || '{"status":"filled","filledQuantity":4}' where ingest_event_id = ${first}`;
    const again = await addEvent(10);
    const elsewhere = await addEvent(5, OTHER_FEED);
    await settled(accountId, again);
    await settled(accountId, elsewhere);

    expect(await tradeOf(accountId, again)).toMatchObject({
      kind: 'pending_approval', reason: expect.stringContaining('You still hold 4'),
    });
    expect(await tradeOf(accountId, elsewhere)).toMatchObject({ kind: 'submitted' });
    expect(sentBy(accountId)).toHaveLength(2);
  });

  it('no longer counts contracts that Max Loss sold', async () => {
    const accountId = await addAccount();
    start();
    const eventId = await addEvent();
    await settled(accountId, eventId);
    const holdings = () => db.listHoldings(accountId, 'XYZ', CONTRACT);
    expect(await holdings()).toEqual([{ signalId: FEED, openQuantity: 0, mayStillFill: true, isNotFound: false }]);

    await sql`update public.trades set order_payload = order_payload || '{"status":"filled","filledQuantity":4}' where ingest_event_id = ${eventId}`;
    expect(await holdings()).toEqual([{ signalId: FEED, openQuantity: 4, mayStillFill: false, isNotFound: false }]);

    const lots = [{ lotId: (await tradeOf(accountId, eventId))!.id as string, quantity: 4 }];
    await db.recordDecision(accountId, {
      at: new Date().toISOString(), messageId: 'max-loss:XYZ', kind: 'max_loss_exit', code: null, reason: 'sold', ticker: 'XYZ', action: 'sell',
      order: {
        symbol: 'XYZ', side: 'sell', assetType: 'option', quantity: 4, orderType: 'market', limitPrice: null, option: CONTRACT,
        orderId: 'sale', status: 'filled', filledQuantity: 4, lots,
      },
    });
    expect(await holdings()).toEqual([]);
  });

  it("runs an account's rows in event order, and lets a second trader take over only when the first is gone", async () => {
    const accountId = await addAccount();
    const second = await addEvent(5);
    const first = await addEvent(20);
    await createPlanner({ queue }).drain();

    expect(await queue.claimWork(accountId)).toMatchObject({ eventId: first, attempts: 1, signalId: FEED, callerLabel: 'Riley', callout: { ticker: 'XYZ' } });
    expect(await otherTrader.claimWork(accountId)).toBeNull();
    expect(await otherTrader.listWaitingAccounts()).toEqual([{ accountId, adapter: 'robinhood' }]);

    await sql`update public.account_work set claim_expires_at = now() - interval '1 second' where ingest_event_id = ${first}`;
    expect(await otherTrader.claimWork(accountId)).toMatchObject({ eventId: first, attempts: 2 });
    await queue.finishWork(accountId, first);
    expect(await workOf(accountId, first)).toMatchObject({ state: 'waiting', claimed_by: 'trader-2' });

    await otherTrader.postponeWork(accountId, first, 60_000, 'Robinhood is down');
    expect(await workOf(accountId, first)).toMatchObject({ claimed_by: null, last_error: 'Robinhood is down' });
    expect(await queue.claimWork(accountId)).toBeNull();
    await sql`update public.account_work set next_attempt_at = now() where ingest_event_id = ${first}`;
    expect(await queue.claimWork(accountId)).toMatchObject({ eventId: first, lastError: 'Robinhood is down' });
    await queue.finishWork(accountId, first);
    expect(await queue.claimWork(accountId)).toMatchObject({ eventId: second });
  });

  it('takes over the row of a trader that died before an older event that came in since', async () => {
    const accountId = await addAccount();
    const claimed = await addEvent(5);
    await createPlanner({ queue }).drain();
    await queue.claimWork(accountId);
    expect(await queue.claimWork(accountId)).toMatchObject({ eventId: claimed });
    const older = await addEvent(20);
    await createPlanner({ queue }).drain();

    expect(await otherTrader.claimWork(accountId)).toBeNull();
    await sql`update public.account_work set claim_expires_at = now() - interval '1 second' where ingest_event_id = ${claimed}`;
    expect(await otherTrader.claimWork(accountId)).toMatchObject({ eventId: claimed });
    await otherTrader.finishWork(accountId, claimed);
    expect(await otherTrader.claimWork(accountId)).toMatchObject({ eventId: older });
  });

  it('leaves an account whose other row another trader is claiming at that moment', async () => {
    const accountId = await addAccount();
    const newer = await addEvent(5);
    await addEvent(20);
    await createPlanner({ queue }).drain();
    let answer: Promise<unknown> = Promise.resolve();
    await sql.begin(async (theirs) => {
      await theirs`update public.account_work set claimed_by = 'trader-2', claim_expires_at = now() + interval '1 minute' where ingest_event_id = ${newer}`;
      answer = queue.claimWork(accountId);
      await expect.poll(async () => (await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length).toBe(1);
    });
    expect(await answer).toBeNull();
  });

  it('lets a trade of an event be sent by one, and by the same one again when its answer was lost', async () => {
    const accountId = await addAccount();
    const eventId = await addEvent();
    const save = (id: string) =>
      db.saveSending(
        accountId,
        {
          at: new Date().toISOString(), messageId: eventId, kind: 'sending', code: null, reason: 'sent', ticker: 'XYZ', action: 'buy',
          order: { symbol: 'XYZ', side: 'buy', assetType: 'option', quantity: 1, orderType: 'limit', limitPrice: 1, option: CONTRACT, orderId: null, status: null },
        },
        id
      );
    const [ours, another] = [randomUUID(), randomUUID()];
    // Bought without an event being judged: only who it belongs to is needed here.
    await sql`update public.ingest_events set caller_id = ${riley} where id = ${eventId}`;
    expect([await save(ours), await save(ours), await save(another)]).toEqual([true, true, false]);
  });

  it('of traders that claim one account at the same moment, one gets it', async () => {
    const accountId = await addAccount();
    await addEvent();
    await createPlanner({ queue }).drain();
    const answers = await Promise.all([queue, otherTrader].map((trader) => trader.claimWork(accountId)));
    expect(answers.filter((work) => work !== null)).toHaveLength(1);
  });

  it('two traders that both run one row send one order', async () => {
    const accountId = await addAccount();
    await addEvent();
    await createPlanner({ queue }).drain();
    const work = (await queue.claimWork(accountId))!;
    const deps = {
      db, events: new TraderEvents(), brokers: registry(), executionMode: 'immediate' as const, dayStart: new DayStartBuyingPower(), now: () => new Date(),
    };
    await Promise.all(Array.from({ length: 6 }, () => buyForAccount(deps, accountId, work)));
    expect(sentBy(accountId)).toHaveLength(1);
  });

  it('a stuck broker and a locked account do not hold up the next account; the locked one buys once it is free', async () => {
    const [stuck, locked, fine] = await Promise.all([addAccount(), addAccount(), addAccount()]);
    brokerOf(stuck!).getAccount.mockImplementation(() => new Promise<never>(() => {}));
    const eventId = await addEvent();
    await sql.begin(async (holder) => {
      await holder`select 1 from public.accounts where id = ${locked!} for no key update`;
      start();
      await settled(fine!, eventId);
      expect(sentBy(locked!)).toEqual([]);
    });
    await expect.poll(async () => (await tradeOf(locked!, eventId))?.kind, SETTLED).toBeDefined();
    expect(sentBy(locked!).length).toBeLessThanOrEqual(1);
    expect(await tradeOf(stuck!, eventId)).toBeUndefined();
  });

  it('buys once after the broker was down and every database connection was cut', async () => {
    const accountId = await addAccount();
    brokerOf(accountId).getAccount.mockRejectedValueOnce(new BrokerUnavailableError('Robinhood is down'));
    brokerOf(accountId).confirmInstrument.mockImplementationOnce(async () => {
      await sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`;
    });
    start();
    const eventId = await addEvent();
    await settled(accountId, eventId);
    expect(sentBy(accountId)).toHaveLength(1);
    expect(await tradeOf(accountId, eventId)).toMatchObject({ kind: 'submitted' });
  });

  it('records what could not be bought in time', async () => {
    const accountId = await addAccount();
    const eventId = await addEvent();
    await createPlanner({ queue }).drain();
    await sql`update public.ingest_events set occurred_at = now() - interval '3 minutes' where id = ${eventId}`;
    await sql`update public.account_work set last_error = 'Robinhood is down' where ingest_event_id = ${eventId}`;
    start();
    await settled(accountId, eventId);
    expect(await tradeOf(accountId, eventId)).toMatchObject({ kind: 'missed', caller_id: riley, reason: expect.stringContaining('Robinhood is down') });
    expect(sentBy(accountId)).toEqual([]);
  });

  it('Max Loss sells a position bought from an event, also while its order has no answer', async () => {
    const accountId = await addAccount();
    const broker = brokerOf(accountId);
    broker.placeOrder.mockRejectedValueOnce(new OrderUnconfirmedError('socket hang up'));
    start();
    const eventId = await addEvent();
    await settled(accountId, eventId);
    expect(await tradeOf(accountId, eventId)).toMatchObject({ kind: 'sending' });

    broker.getPositions.mockResolvedValue([{ ...optionPosition('XYZ', 'call', 100, '2027-03-19', 4), averageEntryPrice: 1.25 }]);
    broker.getMark.mockResolvedValue(0.5);
    broker.placeOrder.mockClear();
    const sweep = () =>
      sweepMaxLoss({ db, brokers: registry(), events: new TraderEvents(), enqueue: (_id, scan) => scan(), now: () => REGULAR_HOURS }, new Map());
    broker.getOrders.mockResolvedValue([
      {
        orderId: 'found', instrument: { kind: 'option', symbol: 'XYZ', ...CONTRACT }, side: 'buy', quantity: 4, status: 'filled', fillPrice: 1.25,
        fillPricePerShare: true, createdAt: new Date().toISOString(),
      },
    ]);
    await sweep();
    expect(sentBy(accountId)).toMatchObject([{ side: 'sell', quantity: 4, instrument: { symbol: 'XYZ' } }]);
  });

  it('a buy without a price waits without a size while Max Loss still sells, and buys once with the size shown', async () => {
    const accountId = await addAccount();
    const broker = brokerOf(accountId);
    start();
    const boughtId = await addEvent();
    await settled(accountId, boughtId);
    await sql`update public.trades set order_payload = order_payload || '{"status":"filled","filledQuantity":4,"averageFillPrice":1.25}'
      where ingest_event_id = ${boughtId}`;
    await db.saveSettings(accountId, { ...(await db.getSettings(accountId)), executionMode: 'approval', buyUnpricedCallouts: true });

    broker.getBuyQuote.mockResolvedValue(null);
    broker.placeOrder.mockClear();
    const eventId = await addEvent(5, FEED, { alertPrice: null, alertPriceSource: null });
    await settled(accountId, eventId);
    const waiting = await tradeOf(accountId, eventId);
    expect(waiting).toMatchObject({
      kind: 'pending_approval', order_payload: { quantity: null, limitPrice: null, limitFromQuote: true, budgetUsd: 500 },
    });

    broker.getPositions.mockResolvedValue([{ ...optionPosition('XYZ', 'call', 100, '2027-03-19', 4), averageEntryPrice: 1.25 }]);
    broker.getMark.mockResolvedValue(0.5);
    await sweepMaxLoss({ db, brokers: registry(), events: new TraderEvents(), enqueue: (_id, scan) => scan(), now: () => REGULAR_HOURS }, new Map());
    expect(sentBy(accountId)).toMatchObject([{ side: 'sell', quantity: 4 }]);

    broker.placeOrder.mockClear();
    broker.getBuyQuote.mockResolvedValue({ price: 1, minTicks: null });
    const call = await signedIn(accountId);
    expect((await call('GET', `/api/trades/${eventId}/live-limit`)).json()).toEqual({ liveLimit: { quantity: 4, limitPrice: 1.05 }, reason: null });
    expect(await tradeOf(accountId, eventId)).toEqual(waiting);

    const answers = await Promise.all([1, 2].map(() => call('POST', `/api/trades/${eventId}/approve`, { quantity: 2 })));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    expect(sentBy(accountId)).toMatchObject([{ side: 'buy', quantity: 2, limitPrice: 1.05 }]);
    expect(await tradeOf(accountId, eventId)).toMatchObject({ kind: 'submitted', order_payload: { quantity: 2, limitPrice: 1.05 } });
  });

  it('Max Loss names the lot it sells, by its Caller, when the fill of an event buy is known', async () => {
    const accountId = await addAccount();
    start();
    const eventId = await addEvent();
    await settled(accountId, eventId);
    await sql`update public.trades set order_payload = order_payload || '{"status":"filled","filledQuantity":4,"averageFillPrice":1.25}'
      where ingest_event_id = ${eventId}`;
    const { id } = (await tradeOf(accountId, eventId))!;
    expect(await db.listOpenOptionLots(accountId)).toMatchObject([{ lotId: id, messageId: eventId, authorId: riley, openQty: 4 }]);
  });
});
