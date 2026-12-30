/**
 * Opt-in: judging stored RelayDesk events and planning each account's work,
 * against a real Postgres made from sql/greenfield/.
 *
 *   INGEST_QUEUE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/ingest_queue_test \
 *     npx vitest run src/trader/__tests__/ingestQueue.sql.test.ts
 *
 * Set the database up as accountOwnership.sql.test.ts describes, and give it
 * one of its own.
 */
import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { INGEST_CHANNEL } from '../../relaydesk/store.js';
import { DatabaseError } from '../db/errors.js';
import { entryEvent, messageEvent, secondsAgo } from '../ingest/__tests__/events.js';
import { judge, type Judgement, type StoredEvent } from '../ingest/judge.js';
import { createPlanner } from '../ingest/planner.js';
import { createIngestQueue, type IngestQueue } from '../ingest/queue.js';

const DATABASE_URL = process.env.INGEST_QUEUE_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('INGEST_QUEUE_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

const FEED = 'feed-1';
const TEST_FEED = 'feed-test';
const SOLD_ALL = 'Fully out of XYZ 100C 3/19';

describe.skipIf(!RUN)('the queue of RelayDesk events', () => {
  let sql: postgres.Sql;
  let ours: postgres.Sql;
  let theirs: postgres.Sql;
  let queue: IngestQueue;
  let otherTrader: IngestQueue;
  let roster: string;
  let userId: string;
  let riley: string;
  let avery: string;

  const plan = () => createPlanner({ queue }).drain();

  const addCaller = async (name: string): Promise<string> => {
    const [row] = await sql<{ id: string }[]>`
      insert into public.${sql(roster)} (name_key, display_name, last_seen_at) values (${name}, ${name}, now()) returning id`;
    return row!.id;
  };

  const addAccount = async (columns: Record<string, unknown> = {}): Promise<string> => {
    const values: Record<string, unknown> = {
      user_id: userId, adapter: 'alpaca', institution: 'Alpaca', label: 'Paper', is_paper: true,
      external_account_id: randomUUID(), credentials: 'sealed', credentials_key_version: 1,
      followed_caller_ids: [riley], ...columns,
    };
    const [row] = await sql<{ id: string }[]>`
      insert into public.accounts ${sql(values as Record<string, string>)} returning id`;
    return row!.id;
  };

  const store = async ({ occurredAt, raw }: StoredEvent, signalId: string | null = FEED): Promise<string> => {
    const [row] = await sql<{ id: string }[]>`
      insert into public.ingest_events (external_id, occurred_at, signal_id, raw)
      values (${randomUUID()}, ${occurredAt}, ${signalId}, ${sql.json(raw as postgres.JSONValue)}) returning id`;
    return row!.id;
  };

  const fresh = (seconds = 5) => ({ occurredAt: secondsAgo(seconds, new Date()) });

  const verdictOf = async (eventId: string) =>
    (await sql`select * from public.ingest_verdicts where ingest_event_id = ${eventId}`)[0]!;
  const workOf = async (eventId: string): Promise<string[]> =>
    (await sql<{ account_id: string }[]>`select account_id from public.account_work where ingest_event_id = ${eventId}`).map(
      (row) => row.account_id
    );
  const notices = () => sql`select account_id, latest_event_id, message_count from public.missed_exit_notices`;

  /** A purchase from Riley that still holds two contracts. */
  const hold = async (accountId: string, ticker = 'XYZ'): Promise<void> => {
    const entryId = await store(entryEvent({ symbol: ticker, contract: `${ticker} 2027-03-19 100 CALL` }, fresh(600)));
    const order = {
      symbol: ticker, side: 'buy', assetType: 'option', quantity: 2, orderType: 'limit', limitPrice: 1,
      option: { optionType: 'call', strike: 100, expiration: '2027-03-19' }, orderId: randomUUID(), status: 'filled',
      filledQuantity: 2, fillPrice: 1,
    };
    await sql`insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, reason, ticker, action, order_payload, sent_at)
      values (${userId}, ${accountId}, ${entryId}, ${riley}, 'submitted', 'bought', ${ticker}, 'buy', ${sql.json(order)}, now())`;
    await sql`update public.ingest_verdicts set disposition = 'not_callout', processed_at = now() where ingest_event_id = ${entryId}`;
  };

  const readAndJudge = async (eventId: string): Promise<[StoredEvent, Judgement]> => {
    const event = (await queue.claim(eventId))!;
    return [event, judge(event, new Date())];
  };

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 4, onnotice: () => {} });
    ours = postgres(DATABASE_URL, { max: 4, prepare: false, onnotice: () => {} });
    theirs = postgres(DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
    queue = createIngestQueue(ours, 'trader-1');
    otherTrader = createIngestQueue(theirs, 'trader-2');
    const [row] = await sql<{ renamed: boolean }[]>`select to_regclass('public.relaydesk_callers') is not null as renamed`;
    roster = row!.renamed ? 'relaydesk_callers' : 'callers';
  });

  beforeEach(async () => {
    await sql`truncate public.users, public.ingest_events, public.caller_signals, public.${sql(roster)} cascade`;
    const [user] = await sql<{ id: string }[]>`insert into public.users (email) values ('queue@schema.test') returning id`;
    userId = user!.id;
    riley = await addCaller('riley');
    avery = await addCaller('avery');
    await sql`insert into public.caller_signals (signal_id, signal_name, caller_id, is_test, last_seen_at)
      values (${FEED}, 'Riley', ${riley}, false, now()), (${TEST_FEED}, 'Riley Testing', null, true, now())`;
  });

  afterAll(async () => {
    // Bounded: a connection that listens never ends by itself.
    await Promise.all([sql, ours, theirs].map((client) => client.end({ timeout: 1 })));
  });

  describe('an entry', () => {
    it('leaves one row of work for each connected account that follows the Caller, trading on or off', async () => {
      const on = await addAccount({ trading_enabled: false });
      const secondOfSameLogin = await addAccount();
      await addAccount({ followed_caller_ids: [avery] });
      await addAccount({ followed_caller_ids: [] });
      await addAccount({ needs_reconnect: true });
      await addAccount({ disconnected_at: new Date(), credentials: null, credentials_key_version: null });
      const eventId = await store(entryEvent({}, fresh()));

      expect(await plan()).toBe(1);
      expect(await verdictOf(eventId)).toMatchObject({
        disposition: 'callout', code: null, claimed_by: 'trader-1', processed_at: expect.any(Date),
        parse: { action: 'buy', ticker: 'XYZ', limitPrice: 1.25 },
      });
      expect((await workOf(eventId)).sort()).toEqual([on, secondOfSameLogin].sort());
      expect(await plan()).toBe(0);
    });

    it.each([
      ['late', entryEvent({}, fresh(600)), FEED, 'missed', null],
      ['from a feed that names no Caller', entryEvent({ signalName: null }, fresh()), null, 'failed', 'missing_caller'],
      ['dated ahead', entryEvent({}, fresh(-600)), FEED, 'failed', 'invalid_time'],
      ['without a time', entryEvent({}, { occurredAt: null }), FEED, 'failed', 'invalid_time'],
      ['from a test feed', entryEvent({}, fresh()), TEST_FEED, 'not_callout', null],
      ['without a contract', entryEvent({ contract: null }, fresh()), FEED, 'failed', 'missing_contract'],
    ])('that is %s gets its verdict and leaves no work', async (_case, event, signalId, disposition, code) => {
      await addAccount();
      const eventId = await store(event, signalId);
      expect(await plan()).toBe(1);
      expect(await verdictOf(eventId)).toMatchObject({ disposition, code, parse: null, processed_at: expect.any(Date) });
      expect(await workOf(eventId)).toEqual([]);
    });

    it('from a feed renamed to a test name is not bought, and one after it was renamed back is', async () => {
      const accountId = await addAccount();
      await sql`update public.caller_signals set is_test = true where signal_id = ${FEED}`;
      const blocked = await store(entryEvent({}, fresh()));
      await plan();
      await sql`update public.caller_signals set is_test = false where signal_id = ${FEED}`;
      const bought = await store(entryEvent({}, fresh()));
      await plan();
      expect(await verdictOf(blocked)).toMatchObject({ disposition: 'failed', code: 'renamed_to_test', ticker: 'XYZ' });
      expect(await workOf(blocked)).toEqual([]);
      expect(await workOf(bought)).toEqual([accountId]);
    });
  });

  describe('a possible exit', () => {
    it('sells nothing and tells each holder of its ticker once', async () => {
      const holder = await addAccount({ exit_mode: 'caller', close_or_trim_pct: 25 });
      await hold(holder);
      const other = await addAccount({ exit_mode: 'caller', close_or_trim_pct: 25 });
      await hold(other, 'ABC');
      const eventId = await store(messageEvent('Sold 10 of 10 XYZ 100C 3/19', fresh()));

      await plan();
      expect(await verdictOf(eventId)).toMatchObject({
        disposition: 'failed', code: 'exit_unmatched', ticker: null,
        exit_contract: { symbol: 'XYZ', option: { strike: 100, optionType: 'call' } },
      });
      expect(await sql`select sold_count, position_count from public.ingest_events where id = ${eventId}`).toMatchObject([
        { sold_count: '10', position_count: '10' },
      ]);
      expect(await workOf(eventId)).toEqual([]);
      expect([...(await notices())]).toEqual([{ account_id: holder, latest_event_id: eventId, message_count: 1 }]);
    });

    it('tells the holders when its feed gets a Caller while it is being judged', async () => {
      const holder = await addAccount({ exit_mode: 'caller', close_or_trim_pct: 25 });
      await hold(holder);
      const eventId = await store(messageEvent(SOLD_ALL, fresh()), 'feed-new');
      const [event, judgement] = await readAndJudge(eventId);
      expect(event.callerId).toBeNull();
      await sql`insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at)
        values ('feed-new', 'Riley High Risk', ${riley}, now())`;

      expect(await queue.plan(event, judgement)).toEqual({ kind: 'planned' });
      expect([...(await notices())]).toEqual([{ account_id: holder, latest_event_id: eventId, message_count: 1 }]);
    });
  });

  describe('with two traders', () => {
    it('one takes an event, and the other leaves it alone', async () => {
      const eventId = await store(entryEvent({}, fresh()));
      expect(await otherTrader.claim(eventId)).toMatchObject({ id: eventId, callerId: riley, isTest: false });
      expect(await queue.listPending([], 10)).toEqual([]);
      expect(await queue.claim(eventId)).toBeNull();
      expect(await plan()).toBe(0);
    });

    it('takes over from one that died, whose late answer then changes nothing', async () => {
      const accountId = await addAccount();
      const eventId = await store(messageEvent('Sold 3 of 10 XYZ 100C 3/19', fresh()));
      const event = (await otherTrader.claim(eventId))!;
      await sql`update public.ingest_verdicts set claimed_at = now() - interval '31 seconds'`;
      expect(await queue.claim(eventId)).not.toBeNull();

      const buy: Judgement = judge({ ...entryEvent(), id: eventId, callerId: riley, occurredAt: new Date() }, new Date());
      expect(await otherTrader.plan(event, { ...buy, soldTotal: { totalSoldSoFar: 3, totalSize: 10 } })).toEqual({ kind: 'not_ours' });
      expect(await verdictOf(eventId)).toMatchObject({ disposition: null, processed_at: null, claimed_by: 'trader-1' });
      expect(await sql`select sold_count from public.ingest_events where id = ${eventId}`).toMatchObject([{ sold_count: null }]);
      expect(await workOf(eventId)).not.toContain(accountId);
    });
  });

  it('judges again when the feed moved to another Caller in between, and plans for that one', async () => {
    const followsRiley = await addAccount();
    const followsAvery = await addAccount({ followed_caller_ids: [avery] });
    const eventId = await store(entryEvent({}, fresh()));
    const [event, judgement] = await readAndJudge(eventId);
    await sql`update public.caller_signals set caller_id = ${avery} where signal_id = ${FEED}`;

    expect(await queue.plan(event, judgement)).toEqual({ kind: 'caller_changed' });
    expect(await verdictOf(eventId)).toMatchObject({ disposition: null, processed_at: null });
    await plan();
    expect(await workOf(eventId)).toEqual([followsAvery]);
    expect(await workOf(eventId)).not.toContain(followsRiley);
  });

  it('takes the oldest event first', async () => {
    const newest = await store(entryEvent({}, fresh(1)));
    const oldest = await store(entryEvent({}, fresh(60)));
    const undated = await store(entryEvent({}, { occurredAt: null }));
    expect(await queue.listPending([], 10)).toEqual([oldest, newest, undated]);
    expect(await queue.listPending([oldest], 1)).toEqual([newest]);
  });

  it('wakes on what the worker sends', async () => {
    let wakes = 0;
    expect(await queue.listen(() => (wakes += 1))).toBe(true);
    const before = wakes;
    await sql`select pg_notify(${INGEST_CHANNEL}, '')`;
    await expect.poll(() => wakes).toBeGreaterThan(before);
  });

  describe('keeps working', () => {
    it('saves a plan once when the connection drops and the step runs again', async () => {
      const accountId = await addAccount({ exit_mode: 'caller', close_or_trim_pct: 25 });
      await hold(accountId);
      const exitId = await store(messageEvent(SOLD_ALL, fresh()));
      const [event, judgement] = await readAndJudge(exitId);

      const holder = await sql.reserve();
      await holder`begin`;
      await holder`select 1 from public.ingest_verdicts where ingest_event_id = ${exitId} for update`;
      const planning = queue.plan(event, judgement);
      const blocked = () => sql<{ pid: number }[]>`
        select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      await expect.poll(async () => (await blocked()).length).toBe(1);
      await sql`select pg_terminate_backend(${(await blocked())[0]!.pid})`;
      await holder`rollback`;
      holder.release();

      expect(await planning).toEqual({ kind: 'planned' });
      // The answer to a plan that was saved can be lost too: the same step again finds it saved.
      expect(await queue.plan(event, judgement)).toEqual({ kind: 'planned' });
      expect([...(await notices())]).toEqual([{ account_id: accountId, latest_event_id: exitId, message_count: 1 }]);
    });

    it('plans while an account is locked by a settings save', async () => {
      const accountId = await addAccount();
      const eventId = await store(entryEvent({}, fresh()));
      await sql.begin(async (tx) => {
        await tx`select 1 from public.accounts where id = ${accountId} for no key update`;
        expect(await plan()).toBe(1);
      });
      expect(await workOf(eventId)).toEqual([accountId]);
    });

    it('an event that cannot be saved stays whole and does not stop the next one', async () => {
      const accountId = await addAccount();
      const stuck = await store(entryEvent({}, fresh(20)));
      const next = await store(entryEvent({}, fresh(5)));
      const planner = createPlanner({ queue });
      await sql.begin(async (tx) => {
        await tx`select 1 from public.ingest_events where id = ${stuck} for update`;
        expect(await planner.drain()).toBe(1);
      });
      expect(await verdictOf(stuck)).toMatchObject({ disposition: null, processed_at: null });
      expect(await workOf(next)).toEqual([accountId]);

      await expect.poll(() => planner.drain(), { interval: 200, timeout: 5_000 }).toBe(1);
      expect(await workOf(stuck)).toEqual([accountId]);
    }, 20_000);

    it('saves nothing of a plan the database refuses, and its error holds no SQL', async () => {
      await addAccount();
      const eventId = await store(entryEvent({}, fresh()));
      const [event, judgement] = await readAndJudge(eventId);
      const refused = queue.plan(event, {
        ...judgement,
        verdict: { disposition: 'failed', code: 'invalid_alert', reason: 'x', ticker: 'lower', exitContract: null },
        soldTotal: { totalSoldSoFar: 1, totalSize: 2 },
      });
      await expect(refused).rejects.toSatisfy(
        (err: unknown) => err instanceof DatabaseError && !err.isPassing && !/update|insert|select|\$1/i.test(err.message)
      );
      expect(await verdictOf(eventId)).toMatchObject({ disposition: null });
      expect(await sql`select sold_count from public.ingest_events where id = ${eventId}`).toMatchObject([{ sold_count: null }]);
    });
  });
});
