/**
 * Pipeline integration tests — from DiscordEnvelope to per-user Decision rows,
 * with a mocked parser, the shared fake broker and the in-memory db.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  Callout,
  CalloutParser,
  Decision,
  DiscordEnvelope,
  TradeSettings,
} from '../../../shared/types.js';
import { BUYING, callerIdOf, createFakeDb, fakeTokens, type FakeDb } from '../../__tests__/fakeDb.js';
import {
  makeFakeBroker,
  equityPosition,
  makeFakeRegistry,
  markReads,
  optionPosition,
  placedOrders,
  type FakeBroker,
  type FakeBrokerOptions,
} from '../../__tests__/harness.js';
import { brokerStops } from '../../brokerStops.js';
import { DatabaseError } from '../../db/errors.js';
import { TraderEvents } from '../../events.js';
import type { McpRegistry } from '../../broker/registry.js';
import type { Broker, BrokerOrder } from '../../broker/types.js';
import {
  BrokerUnavailableError,
  BrokerWritesDisabledError,
  SymbolNotFoundError,
} from '../../broker/errors.js';
import { createQuoteSource } from '../../broker/quotes.js';
import { guardWrites } from '../../broker/writeGuard.js';
import { drainOnce } from '../../poller.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { JevCalloutDecider } from '../decide.js';
import { unitsForPortion, submitOrder } from '../execute.js';
import { createMessageProcessor, liveCallerContracts, type PipelineDeps } from '../index.js';
import { ACTIONS, JevError, type Action, type JevVerdict } from '../jev.js';
import {
  AVG_DOWN_SPY_PUT,
  BTO_QQQ_PUT,
  TRIM_QQQ_DOUBLE,
  TRIM_QQQ_FIRST,
  RUNNERS_ONLY_QQQ,
  HYPE_BANG,
  envelopeFromFixture,
} from './fixtures/discordMessages.js';

// Broker-side stops are off unless a test turns them on for itself.
afterEach(() => {
  brokerStops.enabled = false;
});

const USER = 'user-1';
const OTHER_USER = 'user-2';

/**
 * A user set up to actually trade: auto-executing, following the callers here, and
 * with the hours/cooldown/options guards relaxed so tests exercise the path
 * under test rather than the calendar.
 */
const TRADING_SETTINGS = {
  ...BUYING,
  executionMode: 'immediate',
  followedCallerIds: ['test-author', 'caller-a'].map(callerIdOf),
  regularHoursOnly: false,
  cooldownSeconds: 0,
  maxSingleContractPct: 10,
} satisfies TradeSettings;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Near the strikes the fixtures trade, so the mismatch gate sees a sane spot.
const SPOT: Record<string, number> = { QQQ: 710, SPY: 755, SBUX: 103, GOOGL: 370, AAPL: 150 };
const DEFAULT_SPOT = 150;

/** This file's broker: no option mark, and five QQQ 707C held. */
function makeBroker(options: FakeBrokerOptions = {}): FakeBroker {
  return makeFakeBroker({
    equityMark: (symbol) => SPOT[symbol] ?? DEFAULT_SPOT,
    optionMark: null,
    positions: [optionPosition('QQQ', 'call', 707, '2026-06-11', 5)],
    ...options,
  });
}

const makeMcp = (): RobinhoodMcpClient =>
  ({
    isConnected: vi.fn().mockReturnValue(true),
    ensureReady: vi.fn().mockResolvedValue(undefined),
  }) as unknown as RobinhoodMcpClient;

function makeRegistry(brokerByUser: Map<string, FakeBroker>): McpRegistry {
  return makeFakeRegistry((userId) => ({
    session: makeMcp(),
    broker: brokerByUser.get(userId) ?? makeBroker(),
  }));
}

/** The registry and the quote source over it, wired as trader/index.ts does. */
function makeBrokerDeps(
  db: FakeDb,
  brokerByUser: Map<string, FakeBroker>
): Pick<PipelineDeps, 'brokers' | 'quotes'> {
  const brokers = makeRegistry(brokerByUser);
  return { brokers, quotes: createQuoteSource({ db, brokers }) };
}

function makeParser(callout: Callout | Error): CalloutParser {
  return {
    parse:
      callout instanceof Error
        ? vi.fn().mockRejectedValue(callout)
        : vi.fn().mockResolvedValue(callout),
  };
}

interface Setup {
  readonly db: FakeDb;
  readonly deps: PipelineDeps;
  readonly broker: FakeBroker;
  readonly events: TraderEvents;
}

/** One connected user by default; extra users get their own broker. */
function setup(
  callout: Callout | Error,
  brokerOptions: FakeBrokerOptions = {},
  users: readonly string[] = [USER]
): Setup {
  const db = createFakeDb();
  const brokerByUser = new Map<string, FakeBroker>();
  for (const userId of users) {
    db.seedBrokerTokens(userId, fakeTokens(`token-${userId}`));
    // The schema now defaults to approval mode and following nobody, so the
    // baseline test user has to opt back in to auto-execution explicitly.
    db.seedSettings(userId, { ...TRADING_SETTINGS });
    brokerByUser.set(userId, makeBroker(brokerOptions));
  }

  const events = new TraderEvents();
  const deps: PipelineDeps = {
    parser: makeParser(callout),
    db,
    events,
    ...makeBrokerDeps(db, brokerByUser),
    executionMode: 'immediate',
  };
  return { db, deps, broker: brokerByUser.get(users[0]!)!, events };
}

/** Run one message through the fan-out and return the first user's outcome. */
async function runWith(
  envelope: DiscordEnvelope,
  callout: Callout | Error,
  brokerOptions: FakeBrokerOptions = {},
  settings: TradeSettings = {}
): Promise<{ decision: Decision; broker: FakeBroker; db: FakeDb }> {
  const { db, deps, broker } = setup(callout, brokerOptions);
  db.seedSettings(USER, { ...TRADING_SETTINGS, ...settings });
  await createMessageProcessor(deps).process(envelope);
  const decisions = await db.listDecisions(USER, 10);
  return { decision: decisions[0]!, broker, db };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('fan-out — non-callouts', () => {
  it('records channel chatter on the shared row only, with no per-user work', async () => {
    const { db, deps } = setup(HYPE_BANG.expectedCallout, {}, [USER, OTHER_USER]);

    await createMessageProcessor(deps).process(envelopeFromFixture(HYPE_BANG));

    const stored = db.getMessage(envelopeFromFixture(HYPE_BANG).messageId);
    expect(stored?.disposition).toBe('not_callout');
    // The messages table constraint keeps `parse` for real Callouts only, and
    // nothing downstream reads a non-callout parse.
    expect(stored?.parse).toBeNull();

    // No trade rows for a message nobody can act on.
    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(await db.listDecisions(OTHER_USER, 10)).toEqual([]);
  });

  it('clears the in-flight banner for every user when the parse is chatter', async () => {
    const { deps, events } = setup(HYPE_BANG.expectedCallout);
    const stages: string[] = [];
    events.subscribe(USER, { onStage: (event) => stages.push(event.stage) });

    await createMessageProcessor(deps).process(envelopeFromFixture(HYPE_BANG));

    expect(stages).toEqual(['received', 'done']);
  });
});

describe('fan-out — BTO entry', () => {
  it('submits a limit buy for BTO $QQQ 710p', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      BTO_QQQ_PUT.expectedCallout
    );

    expect(decision.kind).toBe('submitted');
    expect(decision.order).toMatchObject({
      symbol: 'QQQ',
      side: 'buy',
      assetType: 'option',
      orderType: 'limit',
      limitPrice: 0.97,
    });
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('records the callout verdict and its parse on the messages row', async () => {
    const { db } = await runWith(envelopeFromFixture(BTO_QQQ_PUT), BTO_QQQ_PUT.expectedCallout);
    const stored = db.getMessage(envelopeFromFixture(BTO_QQQ_PUT).messageId);
    expect(stored?.disposition).toBe('callout');
    expect(stored?.parse).toMatchObject({ ticker: 'QQQ', assetType: 'option' });
  });
});

describe('fan-out — TRIM exit', () => {
  it('submits a market sell for TRIM QQQ 707C', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(TRIM_QQQ_FIRST),
      TRIM_QQQ_FIRST.expectedCallout
    );

    expect(decision.kind).toBe('submitted');
    expect(decision.order).toMatchObject({
      symbol: 'QQQ',
      side: 'sell',
      assetType: 'option',
      orderType: 'market',
    });
    const call = placedOrders(broker, 'option')[0]!;
    expect(call.side).toBe('sell');
    expect(call.instrument).toMatchObject({ strike: 707 });
    expect(call.quantity).toBe(1);
    expect(broker.getAccount).not.toHaveBeenCalled();
  });

  it('sells most and leaves one contract for TRIM TRIM / heavy exits', async () => {
    const { decision } = await runWith(
      envelopeFromFixture(TRIM_QQQ_DOUBLE),
      TRIM_QQQ_DOUBLE.expectedCallout
    );
    expect(decision.order?.quantity).toBe(4);
  });

  it('caps heavy exits to one contract when only one is held', async () => {
    const { decision } = await runWith(
      envelopeFromFixture(RUNNERS_ONLY_QQQ),
      RUNNERS_ONLY_QQQ.expectedCallout,
      {
        positions: [optionPosition('QQQ', 'call', 707, '2026-06-11', 1)],
      }
    );
    expect(decision.order?.quantity).toBe(1);
  });

  it('sells only the exiting caller\'s contracts when another caller holds the same one', async () => {
    const { db, deps, broker } = setup(TRIM_QQQ_DOUBLE.expectedCallout, {
      positions: [optionPosition('QQQ', 'call', 707, '2026-06-11', 12)],
    });
    const buy = (messageId: string, authorId: string, qty: number): void => {
      db.seedMessage({ messageId, sentAt: '2026-06-11T13:00:00.000Z', authorId });
      db.seedDecision(USER, {
        at: '2026-06-11T13:00:00.000Z',
        messageId,
        kind: 'submitted',
        code: null,
        reason: 'filled',
        ticker: 'QQQ',
        action: 'buy',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: qty,
          orderType: 'limit',
          limitPrice: 1,
          option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
          orderId: messageId,
          status: 'filled',
          filledQuantity: qty,
          averageFillPrice: 1,
        },
      });
    };
    buy('buy-caller', 'test-author', 2);
    buy('buy-other', 'other-caller', 10);

    await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_DOUBLE));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision?.order?.quantity).toBe(1);
    expect(decision?.order?.lots).toEqual([{ lotId: 'buy-caller', quantity: 1 }]);
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('does not trim another caller\'s contracts', async () => {
    const { db, deps, broker } = setup(TRIM_QQQ_DOUBLE.expectedCallout, {
      positions: [optionPosition('QQQ', 'call', 707, '2026-06-11', 10)],
    });
    db.seedMessage({ messageId: 'buy-other', sentAt: '2026-06-11T13:00:00.000Z', authorId: 'other-caller' });
    db.seedDecision(USER, {
      at: '2026-06-11T13:00:00.000Z',
      messageId: 'buy-other',
      kind: 'submitted',
      code: null,
      reason: 'filled',
      ticker: 'QQQ',
      action: 'buy',
      order: {
        symbol: 'QQQ',
        side: 'buy',
        assetType: 'option',
        quantity: 10,
        orderType: 'limit',
        limitPrice: 1,
        option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
        orderId: 'buy-other',
        status: 'filled',
        filledQuantity: 10,
        averageFillPrice: 1,
      },
    });

    await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_DOUBLE));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision?.kind).toBe('risk_rejected');
    expect(decision?.reason).toMatch(/this caller/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  describe('an entry still working when the caller exits', () => {
    const seedWorkingEntry = (db: FakeDb) => {
      db.seedMessage({ messageId: 'buy-working', sentAt: new Date().toISOString(), authorId: 'test-author' });
      db.seedDecision(USER, {
        at: new Date().toISOString(),
        messageId: 'buy-working',
        kind: 'submitted',
        code: null,
        reason: 'working',
        ticker: 'QQQ',
        action: 'buy',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: 5,
          orderType: 'limit',
          limitPrice: 1,
          option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
          orderId: 'entry-working',
          status: 'accepted',
        },
      });
    };

    it('is cancelled, so it cannot fill after the caller is out', async () => {
      const { db, deps, broker } = setup(TRIM_QQQ_FIRST.expectedCallout, { positions: [] });
      seedWorkingEntry(db);

      await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_FIRST));

      expect(broker.cancelOrder).toHaveBeenCalledExactlyOnceWith('entry-working');
      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('is left alone on an account that approves its trades', async () => {
      const { db, deps, broker } = setup(TRIM_QQQ_FIRST.expectedCallout, { positions: [] });
      db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });
      seedWorkingEntry(db);

      await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_FIRST));

      expect(broker.cancelOrder).not.toHaveBeenCalled();
    });
  });

  it("with broker-side stops on, cancels a stop resting on the caller's lot, then places the sell", async () => {
    brokerStops.enabled = true;
    const { db, deps, broker } = setup(TRIM_QQQ_FIRST.expectedCallout);
    db.seedMessage({ messageId: 'buy-caller', sentAt: '2026-06-11T13:00:00.000Z', authorId: 'test-author' });
    db.seedDecision(USER, {
      at: '2026-06-11T13:00:00.000Z',
      messageId: 'buy-caller',
      kind: 'submitted',
      code: null,
      reason: 'filled',
      ticker: 'QQQ',
      action: 'buy',
      order: {
        symbol: 'QQQ',
        side: 'buy',
        assetType: 'option',
        quantity: 5,
        orderType: 'limit',
        limitPrice: 1,
        option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
        orderId: 'buy-caller',
        status: 'filled',
        stopOrderId: 'stop-1',
      },
    });

    await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_FIRST));

    expect(broker.cancelOrder.mock.calls).toEqual([['stop-1']]);
    expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 1 }]);
    expect(broker.cancelOrder.mock.invocationCallOrder[0]!).toBeLessThan(
      broker.placeOrder.mock.invocationCallOrder[0]!
    );
  });

  // The shared fake filters positions by kind itself, so only the argument
  // shows a caller that asked the broker for everything.
  it('sizes the exit from option positions only', async () => {
    const { broker } = await runWith(
      envelopeFromFixture(TRIM_QQQ_FIRST),
      TRIM_QQQ_FIRST.expectedCallout
    );

    expect(broker.getPositions.mock.calls).toEqual([['option']]);
  });

  it('rejects option exits when the matching position is not open', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(TRIM_QQQ_FIRST),
      TRIM_QQQ_FIRST.expectedCallout,
      { positions: [] }
    );

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.reason).toMatch(/no open QQQ 707C 2026-06-11 position/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });
});

describe('fan-out — ticker-only exits ("out of QQQ")', () => {
  const EXIT_AT = '2026-09-30T13:35:00.000Z';

  const exitFrom = (authorId: string): DiscordEnvelope => ({
    messageId: 'exit-001',
    channelId: 'chan-001',
    guildId: null,
    authorId,
    authorName: 'Bishop',
    authorAvatarUrl: null,
    content: "Bishop's Ideas\nLmao okay, out of QQQ",
    timestamp: EXIT_AT,
  });

  const TICKER_ONLY_EXIT: Callout = {
    isCallout: true,
    assetType: 'option',
    action: 'sell',
    isAddition: false,
    tickerOnlyExit: true,
    ticker: 'QQQ',
    orderType: 'market',
    limitPrice: null,
    sizeHint: null,
    positionSize: null,
    option: null,
    confidence: 0.9,
    rationale: 'caller is out of QQQ',
  };

  const entry = (strike: number, expiration = '2026-10-02'): Callout => ({
    ...TICKER_ONLY_EXIT,
    action: 'buy',
    tickerOnlyExit: false,
    orderType: 'limit',
    limitPrice: 1.2,
    option: { optionType: 'call', strike, expiration },
    rationale: `BTO QQQ ${strike}C`,
  });

  const seedEntry = (
    db: FakeDb,
    messageId: string,
    authorId: string,
    callout: Callout,
    sentAt = '2026-09-30T13:34:00.000Z'
  ): void =>
    db.seedMessage({ messageId, sentAt, authorId, disposition: 'callout', parse: callout, processedAt: sentAt });

  const holdsBothStrikes = {
    positions: [
      optionPosition('QQQ', 'call', 234, '2026-10-02', 3),
      optionPosition('QQQ', 'call', 255, '2026-10-02', 2),
    ],
  };

  it("sells the whole position in the Caller's own contract, never another Caller's", async () => {
    const { db, deps, broker } = setup(TICKER_ONLY_EXIT, holdsBothStrikes);
    seedEntry(db, 'entry-a', 'caller-a', entry(234));
    seedEntry(db, 'entry-b', 'caller-b', entry(255), '2026-09-30T13:34:30.000Z');

    await createMessageProcessor(deps).process(exitFrom('caller-a'));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision?.kind).toBe('submitted');
    const call = placedOrders(broker, 'option')[0]!;
    expect(call).toMatchObject({ side: 'sell', instrument: { strike: 234 }, quantity: 3 });
    expect(db.getMessage('exit-001')?.parse?.option).toEqual({
      optionType: 'call',
      strike: 234,
      expiration: '2026-10-02',
    });
  });

  it('rejects instead of guessing when the Caller has no open entry in the ticker', async () => {
    const { db, deps, broker } = setup(TICKER_ONLY_EXIT, holdsBothStrikes);
    seedEntry(db, 'entry-b', 'caller-b', entry(255));

    await createMessageProcessor(deps).process(exitFrom('caller-a'));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'missing_contract' });
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('lists the live entries newest first, each contract once', () => {
    const newestFirst = [entry(240, '2026-09-29'), entry(236), entry(234), entry(236)];
    expect(liveCallerContracts(newestFirst, EXIT_AT).map((option) => option.strike)).toEqual([236, 234]);
  });

  it('treats a contract expiring on the exit day as still live', () => {
    expect(liveCallerContracts([entry(234, '2026-09-30')], EXIT_AT).map((option) => option.strike)).toEqual([234]);
  });

  it('matches nothing when only expired or equity entries remain', () => {
    const equity: Callout = { ...entry(1), assetType: 'equity', option: null };
    expect(liveCallerContracts([equity, entry(234, '2026-09-29')], EXIT_AT)).toEqual([]);
  });

  it("counts only the Caller's Jev entries once there are any, and never an add", () => {
    const parserWatchlist = entry(250);
    const jevEntry: Callout = { ...entry(245), engine: 'jev' };
    expect(liveCallerContracts([parserWatchlist, jevEntry], EXIT_AT).map((option) => option.strike)).toEqual([245]);
    const add: Callout = { ...entry(240), isAddition: true };
    expect(liveCallerContracts([add, entry(236)], EXIT_AT).map((option) => option.strike)).toEqual([236]);
  });
});

describe('fan-out — averaging-down adds', () => {
  // Real incident (2026-09-22): a desk's "AVERAGING DOWN" status card parsed
  // as a fresh entry and submitted 20 naked 0DTE puts for users who never
  // held the position. Adds must require an existing position.
  it('rejects an add when the user holds no matching position', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(AVG_DOWN_SPY_PUT),
      AVG_DOWN_SPY_PUT.expectedCallout
      // the default broker holds only QQQ 707C — no SPY 772P position
    );

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.reason).toMatch(/no open SPY 772P 2026-09-22 position to add to/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('executes the add for a user who holds the position', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(AVG_DOWN_SPY_PUT),
      AVG_DOWN_SPY_PUT.expectedCallout,
      {
        positions: [optionPosition('SPY', 'put', 772, '2026-09-22', 25)],
      }
    );

    expect(decision.kind).toBe('submitted');
    const call = placedOrders(broker, 'option')[0]!;
    expect(call.side).toBe('buy');
    expect(call.instrument).toMatchObject({ strike: 772 });
    expect(call.limitPrice).toBe(0.295);
  });
});

describe('fan-out — parse consistency guardrails', () => {
  // Real incident (2026-07-15): profit brag parsed by the LLM as an equity
  // buy with the current option premium as the limit price.
  const INCIDENT_ENVELOPE: DiscordEnvelope = {
    messageId: 'incident-aapl-brag',
    channelId: 'test-channel',
    guildId: 'test-guild',
    authorId: 'test-author',
    authorName: 'Natalie Options Alert',
    authorAvatarUrl: null,
    content: '**130%** 🔥aapl calls 3.38 to 7.70 now!!! 🚀',
    timestamp: '2026-07-15T15:36:00.000Z',
  };

  const BAD_EQUITY_PARSE: Callout = {
    isCallout: true,
    isAddition: false,
    assetType: 'equity',
    action: 'buy',
    ticker: 'AAPL',
    orderType: 'limit',
    limitPrice: 7.7,
    sizeHint: null,
    positionSize: null,
    option: null,
    confidence: 0.95,
    rationale: 'buy AAPL at 7.70',
  };

  it('rejects an equity parse of an options-language message (the AAPL incident)', async () => {
    const { decision, broker } = await runWith(INCIDENT_ENVELOPE, BAD_EQUITY_PARSE);

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('parse_inconsistent');
    expect(decision.order).toBeNull();
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
  });

  it('rejects an equity limit buy wildly below the live quote', async () => {
    const envelope: DiscordEnvelope = {
      ...INCIDENT_ENVELOPE,
      messageId: 'incident-cheap-limit',
      content: 'grabbing some AAPL here 7.70', // no options language — passes the text check
    };

    const { decision, broker } = await runWith(envelope, BAD_EQUITY_PARSE, {
      equityMark: 211,
    });

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('parse_inconsistent');
    expect(decision.reason).toMatch(/option premium misread/);
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
  });

  it('gates an equity add on stock positions only', async () => {
    const envelope: DiscordEnvelope = {
      ...INCIDENT_ENVELOPE,
      messageId: 'equity-add',
      content: 'adding some AAPL here, 145 limit',
    };
    const { decision, broker } = await runWith(
      envelope,
      { ...BAD_EQUITY_PARSE, limitPrice: 145, isAddition: true },
      { positions: [equityPosition('AAPL', 10)] },
      { entryPct: 2.5 }
    );

    expect(decision.kind).toBe('submitted');
    expect(broker.getPositions.mock.calls).toEqual([['equity']]);
  });

  it('still submits a plausible equity limit buy', async () => {
    const envelope: DiscordEnvelope = {
      ...INCIDENT_ENVELOPE,
      messageId: 'plausible-equity-buy',
      content: 'grabbing some AAPL here, 145 limit',
    };
    const { decision, broker } = await runWith(envelope, { ...BAD_EQUITY_PARSE, limitPrice: 145 }, {}, { entryPct: 2.5 });

    expect(decision.kind).toBe('submitted');
    expect(decision.order).toMatchObject({ symbol: 'AAPL', assetType: 'equity', limitPrice: 145 });
    expect(placedOrders(broker, 'equity')).toHaveLength(1);
  });
});

describe('fan-out — approval mode', () => {
  it("a user's own 'approval' setting parks the trade without submitting", async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision!.kind).toBe('pending_approval');
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  // The deployment kill switch can only tighten: a user set to immediate is
  // still parked when TRADE_EXECUTION_MODE is approval or read_only, and the
  // row says which switch held it.
  it.each(['approval', 'read_only'] as const)(
    'TRADE_EXECUTION_MODE=%s parks an immediate-mode user without submitting',
    async (executionMode) => {
      const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
      db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'immediate' });

      await createMessageProcessor({ ...deps, executionMode }).process(envelopeFromFixture(BTO_QQQ_PUT));

      const [decision] = await db.listDecisions(USER, 10);
      expect(decision!.kind).toBe('pending_approval');
      expect(decision!.reason).toContain(`TRADE_EXECUTION_MODE=${executionMode}`);
      expect(decision!.order?.quantity).toBeGreaterThan(0);
      expect(placedOrders(broker, 'option')).toHaveLength(0);
    }
  );

  // Sizing happens before the approval gate so the dashboard can show what is
  // being approved, and so the approve endpoint has an order to submit.
  it('parks a fully sized order, not a bare intent', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision!.order).toMatchObject({
      symbol: 'QQQ',
      assetType: 'option',
      orderId: null,
      status: null,
    });
    expect(decision!.order!.quantity).toBeGreaterThan(0);
    expect(decision!.reason).toContain(`${decision!.order!.quantity}x QQQ`);
  });

  describe('an exit', () => {
    const envelope = envelopeFromFixture(TRIM_QQQ_FIRST);
    /** The broker holds 5; a purchase without an `authorId` has no Caller on record. */
    async function exitOver(purchases: readonly { lotId: string; bought: number; authorId?: string }[], failure?: unknown) {
      const { db, deps, broker, events } = setup({ ...TRIM_QQQ_FIRST.expectedCallout, exitPortion: { kind: 'all' } });
      db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });
      for (const { lotId, bought, authorId } of purchases) {
        const at = '2026-06-11T13:00:00.000Z';
        if (authorId) db.seedMessage({ messageId: lotId, sentAt: at, authorId });
        db.seedDecision(USER, {
          at, messageId: lotId, kind: 'submitted', code: null, reason: 'filled', ticker: 'QQQ', action: 'buy',
          order: {
            symbol: 'QQQ', side: 'buy', assetType: 'option', quantity: bought, orderType: 'limit', limitPrice: 1,
            option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
            orderId: lotId, status: 'filled', filledQuantity: bought, averageFillPrice: 1,
          },
        });
      }
      if (failure !== undefined) vi.spyOn(db, 'recordDecision').mockRejectedValueOnce(failure);
      const shown = vi.spyOn(events, 'emitDecision');
      await createMessageProcessor(deps).process(envelope);
      expect(placedOrders(broker, 'option')).toHaveLength(0);
      const saved = (await db.listDecisions(USER, 10)).find(({ messageId }) => messageId === envelope.messageId);
      return { saved, shown: shown.mock.calls.map(([, decision]) => decision) };
    }

    it('sells from a purchase whose Caller is not on record, and no more than was bought there', async () => {
      const { saved } = await exitOver([{ lotId: 'buy-unknown', bought: 3 }]);
      expect(saved).toMatchObject({
        kind: 'pending_approval',
        order: { quantity: 3, lots: [{ lotId: 'buy-unknown', quantity: 3 }] },
      });
    });

    it('leaves such a purchase alone while its own Caller has one', async () => {
      const { saved } = await exitOver([
        { lotId: 'buy-unknown', bought: 3 },
        { lotId: 'buy-caller', bought: 2, authorId: 'test-author' },
      ]);
      expect(saved?.order).toMatchObject({ quantity: 2, lots: [{ lotId: 'buy-caller', quantity: 2 }] });
    });

    it('sells nothing while the only known Caller of the contract is another', async () => {
      const { saved } = await exitOver([
        { lotId: 'buy-unknown', bought: 3 },
        { lotId: 'buy-other', bought: 2, authorId: 'other-caller' },
      ]);
      expect(saved).toMatchObject({ kind: 'risk_rejected', reason: expect.stringMatching(/this caller/) });
    });

    it('that cannot be saved is shown as failed, with the reason, and never as waiting', async () => {
      const { saved, shown } = await exitOver([], new Error('refused'));
      expect(saved).toMatchObject({
        kind: 'execution_failed',
        code: 'execution_error',
        reason: 'This trade could not be saved. No order was sent.',
      });
      expect(shown).toEqual([saved]);
    });

    it('says the database did not answer when that is why', async () => {
      const { saved } = await exitOver([], new DatabaseError('The database did not answer. Try again in a moment.', true, null));
      expect(saved?.reason).toBe('The database did not answer. Try again in a moment. No order was sent.');
    });
  });
});

describe('fan-out — daily loss limit', () => {
  const lossyDay = (db: FakeDb, filledAt: string): void => {
    const option = { optionType: 'put' as const, strike: 650, expiration: '2026-12-04' };
    const base = { symbol: 'QQQ', assetType: 'option' as const, orderType: 'limit' as const, option, orderId: 'x' };
    db.seedDecision(USER, {
      at: filledAt,
      messageId: 'loss-buy',
      kind: 'submitted',
      code: null,
      reason: 'seeded',
      ticker: 'QQQ',
      action: 'buy',
      order: { ...base, side: 'buy', quantity: 31, limitPrice: 1.3, status: 'filled', averageFillPrice: 1.3 },
    });
    db.seedDecision(USER, {
      at: filledAt,
      messageId: 'loss-sell',
      kind: 'submitted',
      code: null,
      reason: 'seeded',
      ticker: 'QQQ',
      action: 'sell',
      order: {
        ...base,
        side: 'sell',
        quantity: 31,
        limitPrice: null,
        status: 'filled',
        averageFillPrice: 0.55,
        filledAt,
        lots: [{ lotId: 'loss-buy', quantity: 31 }],
      },
    });
  };

  it('refuses a new entry once today\'s realized loss reaches the dollar limit', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, maxDailyLossUsd: 2_000 });
    lossyDay(db, new Date().toISOString()); // -$2,325 realized today

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    const decision = (await db.listDecisions(USER, 10)).find((d) => d.messageId === envelopeFromFixture(BTO_QQQ_PUT).messageId)!;
    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('daily_loss_limit');
    expect(decision.reason).toMatch(/down \$2325\.00 today \(limit \$2000\.00\)/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('still enters while the loss is under the limit, and ignores earlier days', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, maxDailyLossUsd: 2_000 });
    lossyDay(db, new Date(Date.now() - 3 * 86_400_000).toISOString());

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });
});

describe('fan-out — error paths', () => {
  it('records parser_error when the LLM throws', async () => {
    const { decision, db } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      new Error('LLM rate limited')
    );

    expect(decision.kind).toBe('parser_error');
    expect(decision.code).toBe('parse_failed');
    expect(db.getMessage(envelopeFromFixture(BTO_QQQ_PUT).messageId)?.disposition).toBe('failed');
  });

  it('records risk_rejected for a low-confidence callout', async () => {
    const lowConf: Callout = { ...BTO_QQQ_PUT.expectedCallout, confidence: 0.3 };
    const { decision, broker } = await runWith(envelopeFromFixture(BTO_QQQ_PUT), lowConf);

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('low_confidence');
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('records risk_rejected when buying power is zero', async () => {
    const { decision } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      BTO_QQQ_PUT.expectedCallout,
      { buyingPowerUsd: 0 }
    );

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('insufficient_capital');
    expect(decision.reason).toMatch(/zero/i);
  });

  it('parks an option whose contract is not on the chain, even when the equity quote is missing', async () => {
    const mtsla: Callout = { ...BTO_QQQ_PUT.expectedCallout, ticker: 'MTSLA' };
    const { decision, broker } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      mtsla,
      {
        equityMark: () => {
          throw new SymbolNotFoundError('no quote price');
        },
        overrides: {
          confirmInstrument: vi
            .fn()
            .mockRejectedValue(new SymbolNotFoundError('no option instrument matched MTSLA')),
        },
      }
    );

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('price_mismatch');
    expect(decision.reason).toMatch(/no such contract/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect(markReads(broker, 'option')).toHaveLength(0);
    expect(broker.getAccount).not.toHaveBeenCalled();
  });

  it('rejects a contract not on the chain even in approval mode, rather than asking for an approval that can only fail', async () => {
    const callout: Callout = { ...BTO_QQQ_PUT.expectedCallout, ticker: 'MAMD' };
    const { db, deps, broker } = setup(callout, {
      overrides: {
        confirmInstrument: vi.fn().mockRejectedValue(new SymbolNotFoundError('no option instrument matched MAMD')),
      },
    });
    db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'price_mismatch' });
    expect(decision!.reason).toMatch(/no such contract/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  // The entry check borrows whichever connected session is ready, so one
  // user's expired login does not leave everyone else's entry unchecked.
  it('checks the entry through the next ready session when the first needs consent', async () => {
    // A ticker no other test checks: entry verdicts are kept per message and contract.
    const callout: Callout = { ...BTO_QQQ_PUT.expectedCallout, ticker: 'MNVDA' };
    const db = createFakeDb();
    const brokerByUser = new Map<string, FakeBroker>([
      [USER, makeBroker()],
      [
        OTHER_USER,
        makeBroker({
          overrides: {
            confirmInstrument: vi
              .fn()
              .mockRejectedValue(new SymbolNotFoundError('no option instrument matched MNVDA')),
          },
        }),
      ],
    ]);
    for (const userId of [USER, OTHER_USER]) {
      db.seedBrokerTokens(userId, fakeTokens(`token-${userId}`));
      db.seedSettings(userId, { ...TRADING_SETTINGS });
    }
    const needsConsent = {
      isConnected: vi.fn().mockReturnValue(false),
      ensureReady: vi.fn().mockRejectedValue(new BrokerUnavailableError('authorization required')),
    } as unknown as RobinhoodMcpClient;
    const brokers = makeFakeRegistry((userId) => ({
      session: userId === USER ? needsConsent : makeMcp(),
      broker: brokerByUser.get(userId)!,
    }));

    await createMessageProcessor({
      parser: makeParser(callout),
      db,
      events: new TraderEvents(),
      brokers,
      quotes: createQuoteSource({ db, brokers }),
      executionMode: 'immediate',
    }).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(brokerByUser.get(USER)!.confirmInstrument).not.toHaveBeenCalled();
    const [decision] = await db.listDecisions(OTHER_USER, 10);
    expect(decision!.kind).toBe('risk_rejected');
    expect(decision!.code).toBe('price_mismatch');
    expect(decision!.reason).toMatch(/no such contract/);
    expect(placedOrders(brokerByUser.get(OTHER_USER)!, 'option')).toHaveLength(0);
  });

  it('records broker_unavailable, not ticker_invalid, when the Robinhood session is down', async () => {
    const { decision, broker } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      BTO_QQQ_PUT.expectedCallout,
      {
        overrides: {
          getAccount: vi
            .fn()
            .mockRejectedValue(new BrokerUnavailableError('Robinhood authorization required')),
        },
      }
    );

    expect(decision.kind).toBe('execution_failed');
    expect(decision.code).toBe('broker_unavailable');
    expect(decision.reason).toMatch(/authorization required/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('places the options order when the equity quote fails, as with SPX', async () => {
    const spx: Callout = {
      ...BTO_QQQ_PUT.expectedCallout,
      ticker: 'SPX',
      option: { optionType: 'call', strike: 7500, expiration: '2026-06-08' },
    };
    const { decision, broker } = await runWith(envelopeFromFixture(BTO_QQQ_PUT), spx, {
      equityMark: () => {
        throw new Error('cannot place an equity order for SPX');
      },
    });

    expect(decision.kind).toBe('submitted');
    expect(decision.order).toMatchObject({ symbol: 'SPX', assetType: 'option' });
    expect(placedOrders(broker, 'option')).toHaveLength(1);
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
  });

  it('records execution_error, not ticker_invalid, when an equity quote fails in transit', async () => {
    const equity: Callout = { ...BTO_QQQ_PUT.expectedCallout, assetType: 'equity', option: null, ticker: 'AAPL' };
    const { decision, broker } = await runWith(
      { ...envelopeFromFixture(BTO_QQQ_PUT), content: 'grabbing some AAPL here' },
      equity,
      {
        equityMark: () => {
          throw new Error('fetch failed');
        },
      }
    );

    expect(decision.kind).toBe('execution_failed');
    expect(decision.code).toBe('execution_error');
    expect(decision.reason).toMatch(/quote fetch for AAPL/);
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
  });

  it('records execution_failed when placing the options order throws', async () => {
    const { decision } = await runWith(
      envelopeFromFixture(BTO_QQQ_PUT),
      BTO_QQQ_PUT.expectedCallout,
      { overrides: { placeOrder: vi.fn().mockRejectedValue(new Error('broker rejected')) } }
    );

    expect(decision.kind).toBe('execution_failed');
    expect(decision.code).toBe('execution_error');
  });

  it('records risk_rejected when a single contract exceeds maxSingleContractPct', async () => {
    const expensive: Callout = { ...BTO_QQQ_PUT.expectedCallout, limitPrice: 50 };
    const { decision } = await runWith(envelopeFromFixture(BTO_QQQ_PUT), expensive);

    expect(decision.kind).toBe('risk_rejected');
    expect(decision.code).toBe('insufficient_capital');
    expect(decision.reason).toMatch(/more than your 10% limit for a single contract/);
  });
});

describe('fan-out — which session checks the entry', () => {
  interface CheckSession {
    readonly session: RobinhoodMcpClient;
    readonly broker: FakeBroker;
  }

  const readySession = (broker: FakeBroker): CheckSession => ({ session: makeMcp(), broker });

  // Each test checks its own ticker: entry verdicts are kept per message and contract.
  const entryOn = (ticker: string): Callout => ({ ...BTO_QQQ_PUT.expectedCallout, ticker });

  /** Connected accounts in the order given, each on its own session and broker. */
  function setupSessions(callout: Callout, sessions: Record<string, CheckSession>) {
    const db = createFakeDb();
    for (const userId of Object.keys(sessions)) {
      db.seedBrokerTokens(userId, fakeTokens(`token-${userId}`));
      db.seedSettings(userId, { ...TRADING_SETTINGS });
    }
    const brokers = makeFakeRegistry((userId) => sessions[userId]!);
    const quotes = createQuoteSource({ db, brokers });
    const pick = vi.spyOn(quotes, 'broker');
    const deps: PipelineDeps = {
      parser: makeParser(callout),
      db,
      events: new TraderEvents(),
      brokers,
      quotes,
      executionMode: 'immediate',
    };
    return { db, deps, pick };
  }

  /** Every call a fake broker received, in the order it was made. */
  const callsInOrder = (broker: FakeBroker): unknown[][] =>
    Object.entries(broker)
      .flatMap(([method, mock]) =>
        mock.mock.calls.map((args, index) => ({
          call: [method, ...args],
          order: mock.mock.invocationCallOrder[index]!,
        }))
      )
      .sort((a, b) => a.order - b.order)
      .map(({ call }) => call);

  it('a healthy first session is picked once and asked spot, contract, mark; no other session is touched', async () => {
    const contract = {
      kind: 'option',
      symbol: 'MAAPL',
      optionType: 'put',
      strike: 710,
      expiration: '2026-06-08',
    };
    const first = readySession(makeBroker({ equityMark: 710 }));
    const second = readySession(makeBroker());
    const { db, deps, pick } = setupSessions(entryOn('MAAPL'), {
      [USER]: first,
      [OTHER_USER]: second,
    });
    // The first account follows nobody, so every call on its broker is the check's.
    db.seedSettings(USER, { ...TRADING_SETTINGS, followedCallerIds: [] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(pick).toHaveBeenCalledOnce();
    expect(first.session.ensureReady).toHaveBeenCalledOnce();
    expect(second.session.ensureReady).not.toHaveBeenCalled();
    expect(callsInOrder(first.broker)).toEqual([
      ['getMark', { kind: 'equity', symbol: 'MAAPL' }],
      ['confirmInstrument', contract],
      ['getMark', contract],
    ]);
    const [decision] = await db.listDecisions(OTHER_USER, 10);
    expect(decision!.kind).toBe('submitted');
    expect(placedOrders(second.broker, 'option')).toHaveLength(1);
  });

  // The default spot (150) is far from the 710 strike: a check that ran would
  // hold these entries for approval, so a submitted one went unchecked.
  it('skips the check, and still fans the message out, when a session fails with something other than BrokerUnavailableError', async () => {
    const broken: CheckSession = {
      session: {
        isConnected: vi.fn().mockReturnValue(false),
        ensureReady: vi.fn().mockRejectedValue(new Error('adapter session exploded')),
      } as unknown as RobinhoodMcpClient,
      broker: makeBroker(),
    };
    const { db, deps } = setupSessions(entryOn('MMSFT'), { [USER]: broken });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(markReads(broken.broker, 'equity')).toHaveLength(0);
    const [decision] = await db.listDecisions(USER, 10);
    expect(decision!.kind).toBe('submitted');
    expect(placedOrders(broken.broker, 'option')).toHaveLength(1);
  });

  /** Ready when picked, then every quote fails: its login was revoked under it. */
  const sessionDyingMidCheck = (): CheckSession =>
    readySession(
      makeBroker({
        equityMark: () => {
          throw new BrokerUnavailableError('Robinhood authorization required');
        },
      })
    );

  it('holds a mismatching entry for approval when the first session dies mid-check and the second is healthy', async () => {
    const dying = sessionDyingMidCheck();
    const healthy = readySession(makeBroker());
    const { db, deps, pick } = setupSessions(entryOn('MAMZN'), {
      [USER]: dying,
      [OTHER_USER]: healthy,
    });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    for (const userId of [USER, OTHER_USER]) {
      const [decision] = await db.listDecisions(userId, 10);
      expect(decision!.kind).toBe('pending_approval');
      expect(decision!.reason).toMatch(/caller 710 strike, MAMZN at 150\.00/);
    }
    expect(placedOrders(dying.broker, 'option')).toHaveLength(0);
    expect(placedOrders(healthy.broker, 'option')).toHaveLength(0);
    // Picked twice, and the session that failed was not handed back or asked again.
    expect(pick).toHaveBeenCalledTimes(2);
    expect(dying.session.ensureReady).toHaveBeenCalledOnce();
    expect(markReads(dying.broker, 'equity')).toHaveLength(1);
    expect(markReads(healthy.broker, 'equity')).toHaveLength(1);
  });

  it('retries on one other session only: a second death leaves the entry unchecked', async () => {
    const third = readySession(makeBroker());
    const { db, deps, pick } = setupSessions(entryOn('MGOOG'), {
      [USER]: sessionDyingMidCheck(),
      [OTHER_USER]: sessionDyingMidCheck(),
      'user-3': third,
    });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(pick).toHaveBeenCalledTimes(2);
    expect(third.session.ensureReady).not.toHaveBeenCalled();
    expect(markReads(third.broker, 'equity')).toHaveLength(0);
    const [decision] = await db.listDecisions('user-3', 10);
    expect(decision!.kind).toBe('submitted');
  });

  // A dead session is the only failure worth a second pick. Whatever else a
  // read fails with is answered on that one session, as before the retry
  // existed: the first account's broker sees these calls and no other does.
  it.each([
    {
      failure: 'the spot read fails in transit',
      ticker: 'MMETA',
      failing: {
        equityMark: () => {
          throw new Error('fetch failed');
        },
      },
      asked: ['getMark', 'confirmInstrument', 'getMark'],
      outcome: { kind: 'submitted' },
    },
    {
      failure: 'the contract lookup fails in transit',
      ticker: 'MNFLX',
      failing: {
        overrides: { confirmInstrument: vi.fn().mockRejectedValue(new Error('MCP transport closed')) },
      },
      asked: ['getMark', 'confirmInstrument'],
      outcome: { kind: 'submitted' },
    },
    {
      failure: 'the contract is not on the chain',
      ticker: 'MORCL',
      failing: {
        overrides: {
          confirmInstrument: vi
            .fn()
            .mockRejectedValue(new SymbolNotFoundError('no option instrument matched MORCL')),
        },
      },
      asked: ['getMark', 'confirmInstrument'],
      outcome: { kind: 'risk_rejected', code: 'price_mismatch' },
    },
    {
      // The strike was already read against spot (150), and that verdict stands.
      failure: 'the mark read fails in transit',
      ticker: 'MADBE',
      failing: {
        optionMark: () => {
          throw new Error('fetch failed');
        },
      },
      asked: ['getMark', 'confirmInstrument', 'getMark'],
      outcome: { kind: 'pending_approval' },
    },
  ] satisfies ReadonlyArray<{
    failure: string;
    ticker: string;
    failing: FakeBrokerOptions;
    asked: string[];
    outcome: Partial<Decision>;
  }>)('does not pick another session when $failure', async ({ ticker, failing, asked, outcome }) => {
    const first = readySession(makeBroker(failing));
    const second = readySession(makeBroker());
    const { db, deps, pick } = setupSessions(entryOn(ticker), {
      [USER]: first,
      [OTHER_USER]: second,
    });
    // The first account follows nobody, so every call on its broker is the check's.
    db.seedSettings(USER, { ...TRADING_SETTINGS, followedCallerIds: [] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(pick).toHaveBeenCalledOnce();
    expect(second.session.ensureReady).not.toHaveBeenCalled();
    expect(markReads(second.broker, 'equity')).toHaveLength(0);
    expect(callsInOrder(first.broker).map(([method]) => method)).toEqual(asked);
    const [decision] = await db.listDecisions(OTHER_USER, 10);
    expect(decision).toMatchObject(outcome);
  });

  describe('when the quote source cannot list the accounts', () => {
    const LISTING_FAILED = 'Connection terminated unexpectedly';
    const envelope = envelopeFromFixture(BTO_QQQ_PUT);

    /**
     * The message as a row the poller drains, checked through a quote source
     * whose account listing fails on its `failingCall`th call and never again.
     */
    function setupDrain(callout: Callout, sessions: Record<string, CheckSession>, failingCall: number) {
      const { db, deps } = setupSessions(callout, sessions);
      let listings = 0;
      const quotes = createQuoteSource({
        db: {
          listConnectedAccounts: async () => {
            listings += 1;
            if (listings === failingCall) throw new Error(LISTING_FAILED);
            return db.listConnectedAccounts();
          },
        },
        brokers: deps.brokers,
      });
      const processor = createMessageProcessor({ ...deps, quotes });
      db.seedMessage({
        messageId: envelope.messageId,
        sentAt: envelope.timestamp,
        channelId: envelope.channelId,
        authorId: envelope.authorId,
        authorName: envelope.authorName,
        content: envelope.content,
      });
      const drain = (): Promise<number> =>
        drainOnce({ db, processor, recapChannelIds: [], now: () => new Date(envelope.timestamp) });
      return { db, drain };
    }

    /** The failed attempt left the row as it found it, so the retry cannot double anything. */
    async function expectNothingWritten(db: FakeDb, sessions: Record<string, CheckSession>): Promise<void> {
      expect(db.getMessage(envelope.messageId)).toMatchObject({
        disposition: null,
        parse: null,
        processedAt: null,
      });
      expect(db.getTracked(envelope.messageId)).toBeNull();
      for (const [userId, { broker }] of Object.entries(sessions)) {
        expect(await db.listDecisions(userId, 10)).toEqual([]);
        expect(placedOrders(broker, 'option')).toHaveLength(0);
      }
    }

    /** The next drain checked the same message and held it: one row per account, no order. */
    async function expectHeldOnRetry(
      db: FakeDb,
      sessions: Record<string, CheckSession>,
      mismatch: RegExp
    ): Promise<void> {
      expect(db.getMessage(envelope.messageId)?.processedAt).not.toBeNull();
      for (const [userId, { broker }] of Object.entries(sessions)) {
        const decisions = await db.listDecisions(userId, 10);
        expect(decisions).toHaveLength(1);
        expect(decisions[0]!.kind).toBe('pending_approval');
        expect(decisions[0]!.reason).toMatch(mismatch);
        expect(placedOrders(broker, 'option')).toHaveLength(0);
      }
    }

    it('fails the message when the first pick cannot list them, and holds the mismatching entry on the next drain', async () => {
      const sessions = { [USER]: readySession(makeBroker()) };
      const { db, drain } = setupDrain(entryOn('MCRM'), sessions, 1);

      await expect(drain()).rejects.toThrow(LISTING_FAILED);
      await expectNothingWritten(db, sessions);

      expect(await drain()).toBe(1);
      await expectHeldOnRetry(db, sessions, /caller 710 strike, MCRM at 150\.00/);
      expect(await drain()).toBe(0);
    });

    it('fails the message when the retry pick cannot list them, and holds the mismatching entry on the next drain', async () => {
      const sessions = { [USER]: sessionDyingMidCheck(), [OTHER_USER]: readySession(makeBroker()) };
      const { db, drain } = setupDrain(entryOn('MINTC'), sessions, 2);

      await expect(drain()).rejects.toThrow(LISTING_FAILED);
      await expectNothingWritten(db, sessions);

      expect(await drain()).toBe(1);
      await expectHeldOnRetry(db, sessions, /caller 710 strike, MINTC at 150\.00/);
      expect(await drain()).toBe(0);
    });
  });
});

describe('fan-out — several users', () => {
  beforeEach(() => vi.clearAllMocks());

  it('parses once and records one decision per connected user', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout, {}, [USER, OTHER_USER]);

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(deps.parser.parse).toHaveBeenCalledOnce();
    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
    expect((await db.listDecisions(OTHER_USER, 10))[0]!.kind).toBe('submitted');
  });

  it('applies each user\u2019s own settings to the same callout', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout, {}, [USER, OTHER_USER]);
    db.seedSettings(OTHER_USER, { ...TRADING_SETTINGS, blockedTickers: ['QQQ'] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
    const other = (await db.listDecisions(OTHER_USER, 10))[0]!;
    expect(other.kind).toBe('risk_rejected');
    expect(other.code).toBe('ticker_blocked');
  });

  it("one user's broker failure does not stop the others", async () => {
    const db = createFakeDb();
    const brokerByUser = new Map<string, FakeBroker>([
      [
        USER,
        makeBroker({
          overrides: { getAccount: vi.fn().mockRejectedValue(new Error('MCP transport closed')) },
        }),
      ],
      [OTHER_USER, makeBroker()],
    ]);
    for (const userId of [USER, OTHER_USER]) {
      db.seedBrokerTokens(userId, fakeTokens(`token-${userId}`));
      db.seedSettings(userId, { ...TRADING_SETTINGS });
    }

    await createMessageProcessor({
      parser: makeParser(BTO_QQQ_PUT.expectedCallout),
      db,
      events: new TraderEvents(),
      ...makeBrokerDeps(db, brokerByUser),
      executionMode: 'immediate',
    }).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('execution_failed');
    expect((await db.listDecisions(OTHER_USER, 10))[0]!.kind).toBe('submitted');
    expect(placedOrders(brokerByUser.get(OTHER_USER)!, 'option')).toHaveLength(1);
  });
});

describe('fan-out — Following', () => {
  // envelopeFromFixture always posts as authorId 'test-author'.

  // The reason a fresh account cannot copy nineteen strangers on day one.
  it('the default follows no one, so a brand-new account trades nothing', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, {});

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('an explicit list including the author trades normally', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, followedCallerIds: [callerIdOf('test-author')] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
  });

  it('an explicit list excluding the author skips silently — no trade, no record', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, followedCallerIds: [callerIdOf('someone-else')] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('an empty list follows no one', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);
    db.seedSettings(USER, { ...TRADING_SETTINGS, followedCallerIds: [] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('Following is per user: one user skips while the other trades', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout, {}, [USER, OTHER_USER]);
    db.seedSettings(OTHER_USER, { ...TRADING_SETTINGS, followedCallerIds: [] });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
    expect(await db.listDecisions(OTHER_USER, 10)).toEqual([]);
  });

  it('ingest upserts the callers row: insert on first sight, update on the next', async () => {
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout);
    const processor = createMessageProcessor(deps);
    const envelope = {
      ...envelopeFromFixture(BTO_QQQ_PUT),
      authorAvatarUrl: 'https://cdn.discordapp.com/avatars/test-author/a1.png',
    };

    await processor.process(envelope);
    expect(await db.listCallers()).toEqual([
      {
        id: callerIdOf('test-author'),
        authorId: 'test-author',
        displayName: 'Demon Alerts',
        avatarUrl: 'https://cdn.discordapp.com/avatars/test-author/a1.png',
        lastSeenAt: envelope.timestamp,
      },
    ]);

    await processor.process({
      ...envelope,
      messageId: 'fixture-bto-qqq-710p-later',
      authorName: 'Demon Renamed',
      authorAvatarUrl: 'https://cdn.discordapp.com/avatars/test-author/a2.png',
      timestamp: '2026-06-09T15:00:00.000Z',
    });
    expect(await db.listCallers()).toEqual([
      {
        id: callerIdOf('test-author'),
        authorId: 'test-author',
        displayName: 'Demon Renamed',
        avatarUrl: 'https://cdn.discordapp.com/avatars/test-author/a2.png',
        lastSeenAt: '2026-06-09T15:00:00.000Z',
      },
    ]);

    // Old-bot envelopes carry no avatar; that must not clobber the stored one.
    await processor.process({
      ...envelope,
      messageId: 'fixture-bto-qqq-710p-latest',
      authorAvatarUrl: null,
      timestamp: '2026-06-09T16:00:00.000Z',
    });
    expect((await db.listCallers())[0]!.avatarUrl).toBe(
      'https://cdn.discordapp.com/avatars/test-author/a2.png'
    );
  });
});

describe('fan-out — lifecycle stage events', () => {
  it('emits received → risk_check → executing → done for a submitted trade', async () => {
    const { deps, events } = setup(BTO_QQQ_PUT.expectedCallout);
    const stages: string[] = [];
    events.subscribe(USER, { onStage: (event) => stages.push(event.stage) });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(stages).toEqual(['received', 'risk_check', 'executing', 'done']);
  });

  it('skips executing and still emits done for a risk rejection', async () => {
    const lowConf: Callout = { ...BTO_QQQ_PUT.expectedCallout, confidence: 0.3 };
    const { deps, events } = setup(lowConf);
    const stages: string[] = [];
    events.subscribe(USER, { onStage: (event) => stages.push(event.stage) });

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT));

    expect(stages).toEqual(['received', 'risk_check', 'done']);
  });
});

describe('fan-out — envelope contract', () => {
  // The producer-agnostic guarantee: an envelope carrying its callout only in
  // raw embed JSON (what a replacement forwarder may send) is flattened once
  // at the pipeline entry, so the parser and the stored feed row see the text.
  it('flattens an embed-only envelope before parsing and storing', async () => {
    const card = { title: 'Buy To Open', description: 'BTO $QQQ 710p 06/08 0.97' };
    const embedOnly: DiscordEnvelope = {
      messageId: 'embed-only-1',
      channelId: 'test-channel',
      guildId: 'test-guild',
      authorId: 'test-author',
      authorName: 'Demon Alerts',
      authorAvatarUrl: null,
      content: '',
      timestamp: '2026-06-09T14:27:00.000Z',
      embeds: [card],
    };
    const { db, deps } = setup(BTO_QQQ_PUT.expectedCallout);

    await createMessageProcessor(deps).process(embedOnly);

    const parsedEnvelope = (deps.parser.parse as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as DiscordEnvelope;
    expect(parsedEnvelope.content).toBe('Buy To Open\nBTO $QQQ 710p 06/08 0.97');

    // The verdict lands on the messages row; content stays raw there (the feed
    // flattens at read — covered by the fakeDb/listCallouts parity in
    // server.test.ts) and the parse is retained for the real callout.
    const stored = db.getMessage('embed-only-1');
    expect(stored?.disposition).toBe('callout');
    expect(stored?.parse).toMatchObject({ ticker: 'QQQ' });

    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
  });
});

describe('fan-out — missed callouts', () => {
  it('records missed without touching the broker or the LLM', async () => {
    const { db, deps, broker } = setup(BTO_QQQ_PUT.expectedCallout);

    await createMessageProcessor(deps).process(envelopeFromFixture(BTO_QQQ_PUT), { missed: true });

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision!.kind).toBe('missed');
    expect(decision!.reason).toMatch(/stale/);
    expect(deps.parser.parse).not.toHaveBeenCalled();
    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect(db.getMessage(envelopeFromFixture(BTO_QQQ_PUT).messageId)?.disposition).toBe('missed');
  });
});

describe('Jev engine — decider through the fan-out, with a mocked Jev', () => {
  const AT = '2026-06-10T14:00:00.000Z';
  const CALLER = 'caller-a';

  const verdict = (choice: Action, probability: number, actingNow = 0.9): JevVerdict => ({
    model: 'jev-1.13.0',
    choice,
    probabilities: Object.fromEntries(
      ACTIONS.map((action) => [action, action === choice ? probability : (1 - probability) / 5])
    ) as Record<Action, number>,
    answerConfidence: probability,
    confidence: null,
    inputTokens: 600,
    actingNow,
  });

  const message = (content: string, extra: Partial<DiscordEnvelope> = {}): DiscordEnvelope => ({
    messageId: 'jev-msg-1',
    channelId: 'chan-001',
    guildId: null,
    authorId: CALLER,
    authorName: 'Bishop',
    authorAvatarUrl: null,
    content,
    timestamp: AT,
    ...extra,
  });

  /** setup() with the real decider in front of a Jev that answers `answer`. */
  function setupJev(
    answer: JevVerdict | Error,
    brokerOptions: FakeBrokerOptions = {},
    settings: TradeSettings = {}
  ): Setup {
    const base = setup(BTO_QQQ_PUT.expectedCallout, brokerOptions);
    if (Object.keys(settings).length > 0) base.db.seedSettings(USER, { ...TRADING_SETTINGS, ...settings });
    const jev = {
      ask: answer instanceof Error ? vi.fn().mockRejectedValue(answer) : vi.fn().mockResolvedValue(answer),
    };
    return { ...base, deps: { ...base.deps, parser: new JevCalloutDecider(jev) } };
  }

  const holding = (strike: number, quantity: number, expiration = '2026-06-11') => ({
    positions: [optionPosition('QQQ', 'call', strike, expiration, quantity)],
  });

  const ENTRY = "I'm Entering\n**Option:** QQQ 707 C 6/11\n**Entry:** 0.97";

  it('trades a confident Buy at the template price, and submits a 0.75 in immediate mode when minConfidence allows', async () => {
    const confident = setupJev(verdict('BUY', 0.9));
    await createMessageProcessor(confident.deps).process(message(ENTRY));
    expect((await confident.db.listDecisions(USER, 10))[0]).toMatchObject({
      kind: 'submitted',
      order: { symbol: 'QQQ', side: 'buy', orderType: 'limit', limitPrice: 0.97 },
    });

    const unsure = setupJev(verdict('BUY', 0.75));
    await createMessageProcessor(unsure.deps).process(message(ENTRY));
    const [traded] = await unsure.db.listDecisions(USER, 10);
    expect(traded).toMatchObject({
      kind: 'submitted',
      order: { symbol: 'QQQ', side: 'buy', orderType: 'limit', limitPrice: 0.97 },
    });
    expect(placedOrders(unsure.broker, 'option')).toHaveLength(1);
  });

  it('still parks a sub-0.8 Jev Buy when the account is in approval mode', async () => {
    const { db, deps, broker } = setupJev(verdict('BUY', 0.75));
    db.seedSettings(USER, { ...TRADING_SETTINGS, executionMode: 'approval' });
    await createMessageProcessor(deps).process(message(ENTRY));
    const [parked] = await db.listDecisions(USER, 10);
    expect(parked).toMatchObject({ kind: 'pending_approval' });
    expect(parked!.reason).toMatch(/^Jev BUY 0\.75 .* is below 0\.8\. Approval required: BUY/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('skips a lotto entry as risky_blocked until the user turns risky trades on', async () => {
    const LOTTO_ENTRY = `**LOTTO** ${ENTRY}`;

    const off = setupJev(verdict('BUY', 0.9));
    await createMessageProcessor(off.deps).process(message(LOTTO_ENTRY));
    expect((await off.db.listDecisions(USER, 10))[0]).toMatchObject({ kind: 'risk_rejected', code: 'risky_blocked' });
    expect(placedOrders(off.broker, 'option')).toHaveLength(0);

    // 4% of $10,000 buys four $97 contracts; the risky limit leaves two.
    const on = setupJev(verdict('BUY', 0.9), {}, { entryPct: 4, allowRiskyTrades: true, riskyMaxUsd: 200 });
    await createMessageProcessor(on.deps).process(message(LOTTO_ENTRY));
    expect((await on.db.listDecisions(USER, 10))[0]).toMatchObject({
      kind: 'submitted',
      order: { quantity: 2, isRisky: true },
    });

    const small = setupJev(verdict('BUY', 0.9), {}, { allowRiskyTrades: true, riskyMaxUsd: 96 });
    await createMessageProcessor(small.deps).process(message(LOTTO_ENTRY));
    expect((await small.db.listDecisions(USER, 10))[0]).toMatchObject({ kind: 'risk_rejected', code: 'risky_over_limit' });
    expect(placedOrders(small.broker, 'option')).toHaveLength(0);
  });

  it("respects the user's minConfidence on the Jev path", async () => {
    const { db, deps, broker } = setupJev(verdict('BUY', 0.85), {}, { minConfidence: 0.9 });
    await createMessageProcessor(deps).process(message(ENTRY));
    expect((await db.listDecisions(USER, 10))[0]).toMatchObject({ kind: 'risk_rejected', code: 'low_confidence' });
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('never trades an Average and writes no trade rows', async () => {
    const { db, deps, broker } = setupJev(verdict('AVERAGE', 1));
    await createMessageProcessor(deps).process(message('➕ AVERAGING DOWN — QQQ 707C · Jun 11\nAdded 10 @ $0.325'));
    expect(db.getMessage('jev-msg-1')?.disposition).toBe('not_callout');
    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it("sells the caller's stated fraction of the held position, rounding down", async () => {
    const card = '✂️ TRIM +25% — QQQ 707C · Jun 11\nSold **4 of 20** @ **$0.906** · **16** still running.';
    const { db, deps, broker } = setupJev(verdict('TRIM', 0.95), holding(707, 12));
    await createMessageProcessor(deps).process(message(card));
    expect((await db.listDecisions(USER, 10))[0]!.kind).toBe('submitted');
    const call = placedOrders(broker, 'option')[0]!;
    expect(call).toMatchObject({ side: 'sell', instrument: { strike: 707 }, quantity: 2 });
  });

  it("takes a contract-less exit's contract from the Caller's card it replies to", async () => {
    const { db, deps, broker } = setupJev(verdict('TRIM', 0.9), holding(707, 5));
    db.seedMessage({
      messageId: 'card-1',
      sentAt: '2026-06-10T13:00:00.000Z',
      authorId: CALLER,
      disposition: 'callout',
      parse: { ...BTO_QQQ_PUT.expectedCallout, ticker: 'QQQ', option: { optionType: 'call', strike: 707, expiration: '2026-06-11' } },
      processedAt: '2026-06-10T13:00:00.000Z',
    });
    await createMessageProcessor(deps).process(message('Trimming here', { replyToMessageId: 'card-1' }));
    const call = placedOrders(broker, 'option')[0]!;
    expect(call).toMatchObject({ side: 'sell', instrument: { strike: 707 }, quantity: 2 });
  });

  it('ignores a card from another Caller, and skips quietly when nothing matches', async () => {
    const { db, deps, broker } = setupJev(verdict('SELL', 0.95), holding(707, 5));
    db.seedMessage({
      messageId: 'card-b',
      sentAt: '2026-06-10T13:00:00.000Z',
      authorId: 'caller-b',
      disposition: 'callout',
      parse: { ...BTO_QQQ_PUT.expectedCallout, ticker: 'QQQ', option: { optionType: 'call', strike: 707, expiration: '2026-06-11' } },
      processedAt: '2026-06-10T13:00:00.000Z',
    });
    await createMessageProcessor(deps).process(message('Out of QQQ', { replyToMessageId: 'card-b' }));
    expect(db.getMessage('jev-msg-1')?.disposition).toBe('not_callout');
    expect(await db.listDecisions(USER, 10)).toEqual([]);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it("rejects an exit in immediate mode when the Caller has several live entries in the ticker", async () => {
    const { db, deps, broker } = setupJev(verdict('SELL', 0.95), holding(710, 3));
    const entryAt = (strike: number, sentAt: string) =>
      db.seedMessage({
        messageId: `entry-${strike}`,
        sentAt,
        authorId: CALLER,
        disposition: 'callout',
        parse: {
          ...BTO_QQQ_PUT.expectedCallout,
          ticker: 'QQQ',
          option: { optionType: 'call', strike, expiration: '2026-06-11' },
          engine: 'jev',
        },
        processedAt: sentAt,
      });
    entryAt(707, '2026-06-10T13:00:00.000Z');
    entryAt(710, '2026-06-10T13:30:00.000Z');

    await createMessageProcessor(deps).process(message('Out of QQQ'));

    const [decision] = await db.listDecisions(USER, 10);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'ambiguous_exit', order: null });
    expect(decision!.reason).toMatch(/Bishop has 2 open QQQ entries/);
    expect(decision!.reason).toMatch(/707C/);
    expect(decision!.reason).toMatch(/710C/);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it("resolves a ticker-less trim against that caller's one open lot", async () => {
    const { db, deps, broker } = setupJev(verdict('TRIM', 0.95), holding(707, 2));
    db.seedMessage({ messageId: 'buy-1', sentAt: '2026-06-10T13:00:00.000Z', authorId: CALLER });
    db.seedDecision(USER, {
      at: '2026-06-10T13:00:00.000Z',
      messageId: 'buy-1',
      kind: 'submitted',
      code: null,
      reason: 'filled',
      ticker: 'QQQ',
      action: 'buy',
      order: {
        symbol: 'QQQ',
        side: 'buy',
        assetType: 'option',
        quantity: 2,
        orderType: 'limit',
        limitPrice: 1,
        option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
        orderId: 'buy-1',
        status: 'filled',
        filledQuantity: 2,
        averageFillPrice: 1,
      },
    });

    await createMessageProcessor(deps).process(message('.96 - 1st trim'));

    const sell = (await db.listDecisions(USER, 10)).find((row) => row.action === 'sell');
    expect(sell?.kind).toBe('submitted');
    expect(sell?.order).toMatchObject({
      symbol: 'QQQ',
      side: 'sell',
      quantity: 1,
      option: { strike: 707 },
      lots: [{ lotId: 'buy-1', quantity: 1 }],
    });
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('ignores the caller’s expired lots when resolving a ticker-less trim', async () => {
    const { db, deps, broker } = setupJev(verdict('TRIM', 0.95), holding(707, 2));
    const buy = (messageId: string, strike: number, expiration: string) => {
      db.seedMessage({ messageId, sentAt: '2026-06-01T13:00:00.000Z', authorId: CALLER });
      db.seedDecision(USER, {
        at: '2026-06-01T13:00:00.000Z',
        messageId,
        kind: 'submitted',
        code: null,
        reason: 'filled',
        ticker: 'QQQ',
        action: 'buy',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: 2,
          orderType: 'limit',
          limitPrice: 1,
          option: { optionType: 'call', strike, expiration },
          orderId: messageId,
          status: 'filled',
          filledQuantity: 2,
          averageFillPrice: 1,
        },
      });
    };
    buy('buy-expired', 690, '2026-06-02');
    buy('buy-1', 707, '2026-06-11');

    await createMessageProcessor(deps).process(message('.96 - 1st trim'));

    const sell = (await db.listDecisions(USER, 10)).find((row) => row.action === 'sell');
    expect(sell?.kind).toBe('submitted');
    expect(sell?.order).toMatchObject({ symbol: 'QQQ', option: { strike: 707 }, lots: [{ lotId: 'buy-1' }] });
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it.each([
    [{ kind: 'all' } as const, 5, 5],
    [{ kind: 'all_but_one' } as const, 5, 4],
    [{ kind: 'all_but_one' } as const, 1, 0],
    [{ kind: 'fraction', value: 0.5 } as const, 1, 0],
    [{ kind: 'fraction', value: 1 / 3 } as const, 3, 1],
    [{ kind: 'fraction', value: 0.2 } as const, 12, 2],
  ])('sizes %j of %i held contracts as %i, rounding down', (portion, held, sold) => {
    expect(unitsForPortion(portion, held)).toBe(sold);
  });

  // A read-only deployment's broker refuses the write before any MCP call;
  // every other mode passes straight through to the broker.
  it('submitOrder throws BrokerWritesDisabledError under read_only and never calls the broker', async () => {
    const broker = makeBroker();
    const order = {
      symbol: 'QQQ',
      side: 'sell' as const,
      assetType: 'option' as const,
      quantity: 1,
      orderType: 'market' as const,
      limitPrice: null,
      option: { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' },
      orderId: null,
      status: null,
    };

    await expect(submitOrder(order, guardWrites(broker, 'read_only'))).rejects.toBeInstanceOf(
      BrokerWritesDisabledError
    );
    expect(placedOrders(broker, 'option')).toHaveLength(0);

    await submitOrder(order, guardWrites(broker, 'approval'));
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('records failed and a parse_failed row per user when Jev does not answer', async () => {
    const { db, deps, broker } = setupJev(new JevError('no answer within 1500 ms', 'timeout'));
    await createMessageProcessor(deps).process(message(ENTRY));
    expect(db.getMessage('jev-msg-1')?.disposition).toBe('failed');
    expect((await db.listDecisions(USER, 10))[0]).toMatchObject({ kind: 'parser_error', code: 'parse_failed' });
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });
});


describe('fan-out — option exit over a resting Max Loss stop', () => {
  const EXIT_ID = envelopeFromFixture(TRIM_QQQ_FIRST).messageId;
  /** What production logged on every stop cancel, as withRetry rethrows it. */
  const REFUSED =
    'cancel_option_order failed after 3 attempts: Tool cancel_option_order returned error: ' +
    'API error 403: {"detail":"Order cannot be cancelled at this time."}';

  interface StopLot {
    readonly lotId: string;
    readonly quantity: number;
    readonly stopOrderId: string;
    /** Broker state of the stop when its cancel is refused; absent when the cancel works. */
    readonly refusedState?: string;
  }

  async function exitOver(
    lots: readonly StopLot[],
    readError?: Error
  ): Promise<{ decision: Decision; broker: FakeBroker; db: FakeDb; stopIds: (string | null)[] }> {
    const cancelOrder = vi.fn<Broker['cancelOrder']>(async (orderId) => {
      if (lots.some((lot) => lot.stopOrderId === orderId && lot.refusedState !== undefined)) {
        throw new Error(REFUSED);
      }
    });
    const getOrders = vi.fn<Broker['getOrders']>(async (orderId) => {
      if (readError) throw readError;
      return lots
        .filter((lot) => lot.stopOrderId === orderId && lot.refusedState !== undefined)
        .map(
          (lot): BrokerOrder => ({
            orderId: lot.stopOrderId,
            instrument: { kind: 'option', symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11' },
            side: 'sell',
            status: lot.refusedState!,
            fillPrice: null,
            quantity: lot.quantity,
            createdAt: null,
          })
        );
    });
    const { db, deps, broker } = setup(TRIM_QQQ_FIRST.expectedCallout, { overrides: { cancelOrder, getOrders } });
    lots.forEach((lot, index) => {
      const at = `2026-06-11T13:0${index}:00.000Z`;
      db.seedMessage({ messageId: lot.lotId, sentAt: at, authorId: 'test-author' });
      db.seedDecision(USER, {
        at,
        messageId: lot.lotId,
        kind: 'submitted',
        code: null,
        reason: 'filled',
        ticker: 'QQQ',
        action: 'buy',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: lot.quantity,
          orderType: 'limit',
          limitPrice: 1,
          option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
          orderId: `buy-${lot.lotId}`,
          status: 'filled',
          filledQuantity: lot.quantity,
          averageFillPrice: 1,
          stopOrderId: lot.stopOrderId,
        },
      });
    });

    await createMessageProcessor(deps).process(envelopeFromFixture(TRIM_QQQ_FIRST));

    const rows = await db.listDecisions(USER, 10);
    return {
      decision: rows.find((row) => row.messageId === EXIT_ID)!,
      broker,
      db,
      stopIds: lots.map((lot) => rows.find((row) => row.messageId === lot.lotId)?.order?.stopOrderId ?? null),
    };
  }

  const placed = (broker: FakeBroker) => placedOrders(broker, 'option');

  beforeEach(() => {
    brokerStops.enabled = true;
  });
  afterEach(() => {
    brokerStops.enabled = false;
  });

  it('with broker-side stops off: no cancel attempt, the same sell, the stored id left alone', async () => {
    const on = await exitOver([{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a' }]);
    brokerStops.enabled = false;
    // A stop whose cancel the broker would refuse: with the switch on this exit fails.
    const off = await exitOver([{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a', refusedState: 'confirmed' }]);

    expect(off.decision.kind).toBe('submitted');
    expect(off.decision.order).toEqual(on.decision.order);
    expect(off.decision.reason).toBe(on.decision.reason);
    expect(placed(off.broker)).toEqual(placed(on.broker));
    expect(off.broker.cancelOrder).not.toHaveBeenCalled();
    expect(off.broker.getOrders).not.toHaveBeenCalled();
    expect(off.stopIds).toEqual(['stop-a']);
  });

  it('cancels the stop, clears its id and sells, without reading the order', async () => {
    const { decision, broker, stopIds } = await exitOver([{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a' }]);

    expect(decision.kind).toBe('submitted');
    expect(decision.order?.lots).toEqual([{ lotId: 'lot-a', quantity: 1 }]);
    expect(placed(broker)).toHaveLength(1);
    expect(broker.cancelOrder).toHaveBeenCalledExactlyOnceWith('stop-a');
    expect(broker.getOrders).not.toHaveBeenCalled();
    expect(stopIds).toEqual([null]);
  });

  it.each(['cancelled', 'rejected', 'failed', 'voided'])(
    'places the very same sell when the refused stop is %s',
    async (refusedState) => {
      const normal = await exitOver([{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a' }]);
      const refused = await exitOver([{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a', refusedState }]);

      expect(refused.decision.kind).toBe('submitted');
      expect(refused.decision.order).toEqual(normal.decision.order);
      expect(refused.decision.reason).toBe(normal.decision.reason);
      expect(placed(refused.broker)).toEqual(placed(normal.broker));
      expect(refused.stopIds).toEqual([null]);
    }
  );

  it.each(['confirmed', 'queued', 'partially_filled', 'pending_cancelled'])(
    'fails as before and sells nothing while the refused stop is %s',
    async (refusedState) => {
      const { decision, broker, stopIds } = await exitOver([
        { lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a', refusedState },
      ]);

      expect(decision).toMatchObject({ kind: 'execution_failed', code: 'execution_error', reason: REFUSED });
      expect(placed(broker)).toHaveLength(0);
      expect(stopIds).toEqual(['stop-a']);
    }
  );

  it('fails as before and sells nothing when the stop cannot be read', async () => {
    const { decision, broker, stopIds } = await exitOver(
      [{ lotId: 'lot-a', quantity: 2, stopOrderId: 'stop-a', refusedState: 'cancelled' }],
      new Error('get_option_orders failed after 3 attempts: fetch failed')
    );

    expect(decision).toMatchObject({ kind: 'execution_failed', code: 'execution_error', reason: REFUSED });
    expect(placed(broker)).toHaveLength(0);
    expect(stopIds).toEqual(['stop-a']);
  });

  it('sells after the older lot\'s dead stop and the newer lot\'s live one', async () => {
    const { decision, broker, stopIds } = await exitOver([
      { lotId: 'lot-old', quantity: 2, stopOrderId: 'stop-old', refusedState: 'cancelled' },
      { lotId: 'lot-new', quantity: 3, stopOrderId: 'stop-new' },
    ]);

    expect(decision.kind).toBe('submitted');
    expect(placed(broker)).toHaveLength(1);
    expect(stopIds).toEqual([null, null]);
  });

  it('sells nothing when the refused stop had already filled, and closes that lot', async () => {
    const { decision, broker, db, stopIds } = await exitOver([
      { lotId: 'lot-old', quantity: 2, stopOrderId: 'stop-old', refusedState: 'filled' },
      { lotId: 'lot-new', quantity: 3, stopOrderId: 'stop-new' },
    ]);

    expect(decision).toMatchObject({ kind: 'execution_failed', code: 'execution_error' });
    expect(decision.reason).toMatch(/already filled/);
    expect(placed(broker)).toHaveLength(0);
    // The surviving lot keeps its working stop.
    expect(stopIds).toEqual([null, 'stop-new']);
    expect((await db.listOpenOptionLots(USER)).map((lot) => lot.lotId)).toEqual(['lot-new']);
  });
});
