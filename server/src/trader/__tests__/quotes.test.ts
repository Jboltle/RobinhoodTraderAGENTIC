/**
 * The shared quote source: which connected session prices a contract for the
 * readers that have no account of their own to ask, and how long getMark keeps
 * a price before asking again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrokerUnavailableError } from '../broker/errors.js';
import { createQuoteSource, MARK_CACHE_MS, type QuoteSessionState } from '../broker/quotes.js';
import { createMcpRegistry } from '../broker/registry.js';
import type { Broker, Instrument } from '../broker/types.js';
import { READY_TIMEOUT_MS, type RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { createFakeDb, fakeTokens } from './fakeDb.js';
import { expectReaches, makeFakeBroker, makeFakeRegistry, markReads, type FakeBroker } from './harness.js';

const START = new Date('2026-10-20T14:30:00.000Z');
const SPY_CALL: Instrument = {
  kind: 'option',
  symbol: 'SPY',
  optionType: 'call',
  strike: 680,
  expiration: '2026-10-23',
};
const SPY_PUT: Instrument = { ...SPY_CALL, optionType: 'put' };

interface Session {
  readonly session: RobinhoodMcpClient;
  readonly broker: FakeBroker;
}

const readySession = (broker: FakeBroker = makeFakeBroker()): Session => ({
  session: { ensureReady: vi.fn().mockResolvedValue(undefined) } as unknown as RobinhoodMcpClient,
  broker,
});

const sessionNeedingConsent = (): Session => ({
  session: {
    ensureReady: vi.fn().mockRejectedValue(new BrokerUnavailableError('needs consent')),
  } as unknown as RobinhoodMcpClient,
  broker: makeFakeBroker(),
});

/** Never connects: rejects once the wait it was given runs out, as the real client does. */
const stalledSession = (): Session => ({
  session: {
    ensureReady: vi.fn(
      (timeoutMs: number) =>
        new Promise<void>((_, reject) => {
          setTimeout(() => reject(new BrokerUnavailableError('connection timed out')), timeoutMs);
        })
    ),
  } as unknown as RobinhoodMcpClient,
  broker: makeFakeBroker(),
});

function setup(sessions: Record<string, Session>, state?: QuoteSessionState) {
  const db = createFakeDb();
  for (const userId of Object.keys(sessions)) db.seedBrokerTokens(userId, fakeTokens(userId));
  const clock = { now: START };
  const quotes = createQuoteSource(
    { db, brokers: makeFakeRegistry((userId) => sessions[userId]!), now: () => clock.now },
    state
  );
  const advance = (ms: number): void => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { quotes, advance };
}

describe('quote source: getMark', () => {
  it(`keeps a contract's price for ${MARK_CACHE_MS} ms, then asks the broker again`, async () => {
    let mark = 0.8;
    const broker = makeFakeBroker({ optionMark: () => mark });
    const { quotes, advance } = setup({ u1: readySession(broker) });

    expect(await quotes.getMark(SPY_CALL)).toBe(0.8);
    mark = 0.9;
    advance(MARK_CACHE_MS - 1);
    expect(await quotes.getMark({ ...SPY_CALL })).toBe(0.8);
    expect(markReads(broker, 'option')).toHaveLength(1);

    advance(1);
    expect(await quotes.getMark(SPY_CALL)).toBe(0.9);
    expect(markReads(broker, 'option')).toHaveLength(2);
  });

  it('keeps each contract separately', async () => {
    const broker = makeFakeBroker({
      optionMark: (contract) => (contract.optionType === 'call' ? 0.8 : 0.3),
    });
    const { quotes } = setup({ u1: readySession(broker) });

    expect(await quotes.getMark(SPY_CALL)).toBe(0.8);
    expect(await quotes.getMark(SPY_PUT)).toBe(0.3);
    expect(await quotes.getMark(SPY_PUT)).toBe(0.3);
    expect(markReads(broker, 'option')).toEqual([SPY_CALL, SPY_PUT]);
  });

  it('never remembers a missing price or a failed read', async () => {
    const answers: Array<() => number | null> = [
      () => null,
      () => {
        throw new Error('MCP transport closed');
      },
      () => 0.8,
    ];
    const broker = makeFakeBroker({ optionMark: () => answers.shift()!() });
    const { quotes } = setup({ u1: readySession(broker) });

    expect(await quotes.getMark(SPY_CALL)).toBeNull();
    expect(await quotes.getMark(SPY_CALL)).toBeNull();
    expect(await quotes.getMark(SPY_CALL)).toBe(0.8);
    expect(markReads(broker, 'option')).toHaveLength(3);
  });

  it('is null when no connected session is ready', async () => {
    const { quotes } = setup({ u1: sessionNeedingConsent() });

    expect(await quotes.getMark(SPY_CALL)).toBeNull();
  });
});

describe('quote source: which session is asked', () => {
  it('skips a session that needs consent and remembers the one that answered', async () => {
    const dead = sessionNeedingConsent();
    const live = readySession();
    const state: QuoteSessionState = { preferredAccountId: null };
    const { quotes } = setup({ u1: dead, u2: live }, state);

    await expectReaches(await quotes.broker(), live.broker);
    expect(state.preferredAccountId).toBe('u2');

    // The remembered session is tried first: the dead one is not asked again.
    await expectReaches(await quotes.broker(), live.broker);
    expect(dead.session.ensureReady).toHaveBeenCalledOnce();
  });

  it('passes over a session that fails in a way of its own, opening or readying, and asks the next', async () => {
    const exploding: Session = {
      session: {
        ensureReady: vi.fn().mockRejectedValue(new Error('adapter session exploded')),
      } as unknown as RobinhoodMcpClient,
      broker: makeFakeBroker(),
    };
    const live = readySession();
    const db = createFakeDb();
    for (const accountId of ['u1', 'u2', 'u3']) db.seedBrokerTokens(accountId, fakeTokens(accountId));
    const brokers = makeFakeRegistry((accountId) => {
      if (accountId === 'u1') throw new Error('adapter could not open the session');
      return accountId === 'u2' ? exploding : live;
    });

    await expectReaches(await createQuoteSource({ db, brokers }).broker(), live.broker);
    expect(exploding.session.ensureReady).toHaveBeenCalledOnce();
  });

  it('rejects when the account listing fails: that is the database, not a session', async () => {
    const db = {
      listConnectedAccounts: vi.fn().mockRejectedValue(new Error('Connection terminated unexpectedly')),
    };
    const brokers = makeFakeRegistry(() => readySession());

    await expect(createQuoteSource({ db, brokers }).broker()).rejects.toThrow(
      'Connection terminated unexpectedly'
    );
  });

  it('leaves out the session behind a broker the caller watched fail', async () => {
    const failed = readySession();
    const next = readySession();
    const state: QuoteSessionState = { preferredAccountId: null };
    const { quotes } = setup({ u1: failed, u2: next }, state);
    const first = await quotes.broker();
    await expectReaches(first, failed.broker);

    await expectReaches(await quotes.broker(first!), next.broker);
    expect(state.preferredAccountId).toBe('u2');
    expect(failed.session.ensureReady).toHaveBeenCalledOnce();

    // With nothing else connected there is no session left to hand out.
    const alone = readySession();
    const only = setup({ u1: alone }).quotes;
    expect(await only.broker((await only.broker())!)).toBeNull();
  });

  describe('with stalled sessions', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Runs the pick to the end on the fake clock: what it found and how long it waited. */
    async function timedPick(
      sessions: Record<string, Session>
    ): Promise<{ picked: Broker | null; waitedMs: number }> {
      vi.useFakeTimers();
      const startedAt = Date.now();
      const pick = setup(sessions)
        .quotes.broker()
        .then((picked) => ({ picked, waitedMs: Date.now() - startedAt }));
      await vi.runAllTimersAsync();
      return pick;
    }

    it('waits one ready timeout in total, not one per stalled session', async () => {
      const outcome = await timedPick({
        u1: stalledSession(),
        u2: stalledSession(),
        u3: stalledSession(),
      });

      expect(outcome).toEqual({ picked: null, waitedMs: READY_TIMEOUT_MS });
    });

    it('still finds a ready session behind the stalled ones within that one timeout', async () => {
      const live = readySession();
      const stalled = [stalledSession(), stalledSession()] as const;

      const outcome = await timedPick({ u1: stalled[0], u2: stalled[1], u3: live });

      expect(outcome.waitedMs).toBe(READY_TIMEOUT_MS);
      await expectReaches(outcome.picked, live.broker);
      expect(stalled[0].session.ensureReady).toHaveBeenCalledWith(READY_TIMEOUT_MS);
      expect(stalled[1].session.ensureReady).toHaveBeenCalledWith(0);
    });

    it('does not wait at all when the first session is ready', async () => {
      const live = readySession();

      const outcome = await timedPick({ u1: live, u2: stalledSession() });

      expect(outcome.waitedMs).toBe(0);
      await expectReaches(outcome.picked, live.broker);
    });
  });

  it('asks only sessions whose adapter quotes options', async () => {
    const db = createFakeDb();
    db.seedBrokerTokens('u1', fakeTokens('u1'));
    const cannotQuote = readySession();
    const brokers = createMcpRegistry(
      [{ id: 'robinhood', quotesOptions: false, open: () => cannotQuote }],
      'immediate'
    );

    expect(await createQuoteSource({ db, brokers }).broker()).toBeNull();
    expect(cannotQuote.session.ensureReady).not.toHaveBeenCalled();
  });

  it('reads through the picked session are live, not cached', async () => {
    const broker = makeFakeBroker({ optionMark: 0.8 });
    const { quotes } = setup({ u1: readySession(broker) });

    const picked = await quotes.broker();
    await picked!.getMark(SPY_CALL);
    await picked!.getMark(SPY_CALL);

    expect(markReads(broker, 'option')).toHaveLength(2);
  });
});
