import { describe, expect, it, vi } from 'vitest';

import type { Callout, Decision, SubmittedOrder, TradeExecutionMode, TradeSettings } from '../../../shared/types.js';
import { BROKER_CALL_TIMEOUT_MS } from '../../broker/orderSafety.js';
import { BrokerTimeoutError, BrokerUnavailableError, OrderUnconfirmedError, SymbolNotFoundError } from '../../broker/errors.js';
import { DayStartBuyingPower } from '../../dailyLoss.js';
import { DatabaseError } from '../../db/errors.js';
import { TraderEvents } from '../../events.js';
import { BUYING, createFakeDb, fakeAlpacaPaperAccount, fakeTokens, type FakeEvent } from '../../__tests__/fakeDb.js';
import { makeFakeBroker, makeFakeRegistry, type FakeBroker } from '../../__tests__/harness.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { buyForAccount, postponeReason } from '../buy.js';
import type { BuyWork } from '../queue.js';
import { NOW, secondsAgo } from './events.js';

const ACCOUNT = 'account-1';
const EVENT = '22222222-2222-4222-8222-222222222222';
const FIRST_EVENT = '33333333-3333-4333-8333-333333333333';
const FEED = 'feed-1';
const OPTION = { optionType: 'call', strike: 150, expiration: '2026-03-20' } as const;
const CONNECTION_LOST = new DatabaseError('The database did not answer. Try again in a moment.', true, null);

const CALLOUT = {
  isCallout: true, ticker: 'XYZ', action: 'buy', assetType: 'option', orderType: 'limit', limitPrice: 1,
  size: null, portion: null, isAddition: false, option: OPTION, confidence: 1, rationale: 'entry',
} as unknown as Callout;

const SETTINGS: TradeSettings = {
  ...BUYING, entryPct: 5, executionMode: 'immediate', regularHoursOnly: false, cooldownSeconds: 0, maxLossPct: 20, closeOrTrimPct: 50,
};

const HELD_ORDER: SubmittedOrder = {
  symbol: 'XYZ', side: 'buy', assetType: 'option', quantity: 2, orderType: 'limit', limitPrice: 1, option: OPTION,
  orderId: 'first', status: 'filled', filledQuantity: 2,
};

interface Setup {
  readonly settings?: TradeSettings;
  readonly event?: FakeEvent;
  readonly broker?: FakeBroker;
  readonly executionMode?: TradeExecutionMode;
  readonly isPaper?: boolean;
  readonly isConnected?: boolean;
}

function setUp({ settings, event, broker = makeFakeBroker(), executionMode = 'immediate', isPaper = false, isConnected = true }: Setup = {}) {
  const db = createFakeDb();
  if (isPaper) {
    db.addAccount(fakeAlpacaPaperAccount(ACCOUNT, 'owner'));
    db.seedAlpacaKeys(ACCOUNT);
  } else if (isConnected) db.seedBrokerTokens(ACCOUNT, fakeTokens('a-token'));
  db.account(ACCOUNT);
  db.seedSettings(ACCOUNT, { ...SETTINGS, ...settings });
  db.seedEvent(EVENT, { signalId: FEED, ...event });
  const session = { isConnected: () => true, ensureReady: async () => undefined } as unknown as RobinhoodMcpClient;
  let now = NOW;
  const deps = {
    db,
    events: new TraderEvents(),
    brokers: makeFakeRegistry(() => ({ session, broker }), executionMode, ['robinhood', 'alpaca']),
    executionMode,
    dayStart: new DayStartBuyingPower(),
    now: () => now,
  };
  const decision = async (): Promise<Decision | undefined> =>
    (await db.decisionsByMessageId(ACCOUNT, [EVENT])).get(EVENT);
  const run = async (work: Partial<Omit<BuyWork, 'callout'>> & { readonly callout?: Partial<Callout> } = {}) => {
    await buyForAccount(deps, ACCOUNT, {
      eventId: EVENT, occurredAt: secondsAgo(10), signalId: FEED, callerLabel: 'Riley', lastError: null, attempts: 1,
      ...work,
      callout: { ...CALLOUT, ...work.callout },
    });
    return decision();
  };
  const hold = (signalId: string, order: Partial<SubmittedOrder> = {}): void => {
    db.seedEvent(FIRST_EVENT, { signalId });
    db.seedMessage({ messageId: FIRST_EVENT, authorId: 'riley', sentAt: secondsAgo(600).toISOString() });
    db.seedDecision(ACCOUNT, {
      at: secondsAgo(600).toISOString(), messageId: FIRST_EVENT, kind: 'submitted', code: null, reason: 'bought',
      ticker: 'XYZ', action: 'buy', order: { ...HELD_ORDER, ...order },
    });
  };
  return { db, broker, run, decision, hold, passTime: (seconds: number) => (now = secondsAgo(-seconds)) };
}

describe('buying what a RelayDesk callout names', () => {
  it('sends one limit order at the stated price, sized to the account, under the saved id', async () => {
    const { broker, run } = setUp();
    expect(await run()).toMatchObject({ kind: 'submitted', ticker: 'XYZ', reason: expect.stringContaining('From @Riley') });
    expect(broker.placeOrder.mock.calls.map(([order]) => order)).toEqual([
      {
        instrument: { kind: 'option', symbol: 'XYZ', ...OPTION }, side: 'buy', quantity: 5, type: 'limit', limitPrice: 1,
        clientOrderId: expect.any(String),
      },
    ]);
  });

  it("uses the account's exceptions for this Caller", async () => {
    const { broker, run } = setUp({ event: { exceptions: { entryPct: 2 } } });
    await run();
    expect(broker.placeOrder.mock.calls[0]![0].quantity).toBe(2);
  });

  it('does nothing when an earlier run saved its decision, even without an answer', async () => {
    const { db, broker, run } = setUp();
    db.seedDecision(ACCOUNT, {
      at: NOW.toISOString(), messageId: EVENT, kind: 'sending', code: null, reason: 'sent', ticker: 'XYZ', action: 'buy', order: HELD_ORDER,
    });
    expect((await run())?.kind).toBe('sending');
    expect(broker.getAccount).not.toHaveBeenCalled();
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('prices a buy without a stated price from the broker, and says no_quote without one', async () => {
    const settings = { buyUnpricedCallouts: true, slippagePct: 10 };
    const priced = setUp({ settings, broker: makeFakeBroker({ optionMark: 2 }) });
    await priced.run({ callout: { limitPrice: null } });
    expect(priced.broker.placeOrder.mock.calls[0]![0]).toMatchObject({ type: 'limit', limitPrice: 2.2 });

    const unpriced = setUp({ settings, broker: makeFakeBroker({ optionMark: null }) });
    expect(await unpriced.run({ callout: { limitPrice: null } })).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(unpriced.broker.placeOrder).not.toHaveBeenCalled();
  });
});

describe('a buy that is not made', () => {
  it.each([
    ['unfollowed', { event: { isFollowing: false } }],
    ['renamed_to_test', { event: { isTestFeed: true } }],
    ['trading_off', { settings: { tradingEnabled: false } }],
    ['entry_size_required', { event: { exceptions: { entryPct: null } } }],
    ['max_loss_required', { event: { exceptions: { maxLossPct: 0 } } }],
    ['max_loss_required', { isPaper: true, event: { exceptions: { maxLossPct: 0, exitMode: 'ladder' } } }],
    ['close_or_trim_required', { event: { exceptions: { exitMode: 'caller', closeOrTrimPct: null } } }],
    ['risky_blocked', { event: { isAlwaysRisky: true, exceptions: { allowRiskyTrades: false } } }],
    ['ticker_blocked', { settings: { blockedTickers: ['XYZ'] } }],
    ['insufficient_capital', { broker: makeFakeBroker({ buyingPowerUsd: 0 }) }],
  ] as const)('is refused as %s', async (code, setup) => {
    const { broker, run } = setUp(setup as Setup);
    expect(await run()).toMatchObject({ kind: 'risk_rejected', code, order: null });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('may do without a Max Loss on paper while it copies the exits', async () => {
    const { run } = setUp({ isPaper: true, event: { exceptions: { maxLossPct: 0, exitMode: 'caller', closeOrTrimPct: 50 } } });
    expect((await run())?.kind).toBe('submitted');
  });

  it('needs no trim size while the account sells at its own targets', async () => {
    const { run } = setUp({ event: { exceptions: { exitMode: 'ladder', closeOrTrimPct: null } } });
    expect((await run())?.kind).toBe('submitted');
  });

  it.each([{ option: null }, { assetType: 'equity' }, { action: 'sell' }] as const)('refuses anything but an option buy: %o', async (callout) => {
    const { broker, run } = setUp();
    expect(await run({ callout })).toMatchObject({ kind: 'risk_rejected', code: 'missing_contract' });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('is refused once the account lost its daily limit', async () => {
    const { db, broker, run } = setUp({ settings: { maxDailyLossUsd: 50 } });
    vi.spyOn(db, 'realizedOptionPnlSince').mockResolvedValue(-60);
    expect(await run()).toMatchObject({ kind: 'risk_rejected', code: 'daily_loss_limit' });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it.each([
    ['unfollowed', { isFollowing: false }],
    ['renamed_to_test', { isTestFeed: true }],
    ['trading_off', { exceptions: { tradingEnabled: false } }],
  ] as const)('is refused as %s when that happens while it is priced', async (code, change) => {
    const broker = makeFakeBroker();
    const { db, run } = setUp({ broker });
    broker.confirmInstrument.mockImplementation(async () => db.seedEvent(EVENT, { signalId: FEED, ...change }));
    expect(await run()).toMatchObject({ kind: 'risk_rejected', code });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });
});

describe('a risky callout', () => {
  const risky = { isAlwaysRisky: true, exceptions: { allowRiskyTrades: true, riskyMaxUsd: 210 } };

  it('is cut to the risky limit', async () => {
    const { broker, run } = setUp({ event: risky });
    expect(await run()).toMatchObject({ kind: 'submitted', order: { isRisky: true } });
    expect(broker.placeOrder.mock.calls[0]![0].quantity).toBe(2);
  });

  it('is not bought when one contract is over it', async () => {
    const { broker, run } = setUp({ event: { ...risky, exceptions: { ...risky.exceptions, riskyMaxUsd: 90 } } });
    expect(await run()).toMatchObject({ kind: 'risk_rejected', code: 'risky_over_limit' });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });
});

describe('a buy that waits for the user', () => {
  it('keeps what approving it needs: that its limit came from a quote, and its budget', async () => {
    const { run } = setUp({ settings: { executionMode: 'approval', buyUnpricedCallouts: true, slippagePct: 0 }, broker: makeFakeBroker({ optionMark: 2 }) });
    expect((await run({ callout: { limitPrice: null } }))?.order).toMatchObject({ limitPrice: 2, limitFromQuote: true, budgetUsd: 500 });
  });

  describe('without a price from the Caller or the broker', () => {
    const asking = { executionMode: 'approval', buyUnpricedCallouts: true } as const;
    const unpriced = { callout: { limitPrice: null } };

    it('waits without a size or a limit, with the most it may spend', async () => {
      const { broker, run } = setUp({ settings: asking, broker: makeFakeBroker({ optionMark: null }) });
      const decision = await run(unpriced);
      expect(decision).toMatchObject({
        kind: 'pending_approval', code: null,
        order: { orderType: 'limit', quantity: null, limitPrice: null, limitFromQuote: true, budgetUsd: 500, option: OPTION },
      });
      expect(decision?.reason).toMatch(/BUY XYZ 150C 2026-03-20\. .*no live price when it came in\. You can approve it once there is one/);
      expect(broker.placeOrder).not.toHaveBeenCalled();
    });

    it('waits too when the deployment holds orders, and when the quote cannot be read', async () => {
      const failing = makeFakeBroker({ overrides: { getBuyQuote: vi.fn(async () => { throw new Error('bad quote'); }) } });
      const settings = { buyUnpricedCallouts: true };
      const { run } = setUp({ settings, executionMode: 'approval', broker: failing });
      expect(await run(unpriced)).toMatchObject({ kind: 'pending_approval', order: { quantity: null, limitPrice: null } });
    });

    it('keeps that the callout is risky, so approving holds it to the risky limit', async () => {
      const event = { isAlwaysRisky: true, exceptions: { allowRiskyTrades: true, riskyMaxUsd: 210 } };
      const { run } = setUp({ settings: asking, event, broker: makeFakeBroker({ optionMark: null }) });
      expect(await run(unpriced)).toMatchObject({ kind: 'pending_approval', order: { quantity: null, isRisky: true } });
    });

    it('is skipped when the account skips these, or when no price step fits within its slippage', async () => {
      const skipping = setUp({ settings: { ...asking, buyUnpricedCallouts: false }, broker: makeFakeBroker({ optionMark: null }) });
      expect(await skipping.run(unpriced)).toMatchObject({ kind: 'risk_rejected', code: 'no_stated_price' });
      const noStep = setUp({ settings: { ...asking, slippagePct: 2 }, broker: makeFakeBroker({ optionMark: 0.145 }) });
      expect(await noStep.run(unpriced)).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    });
  });

  it('says when the stated price could not be checked', async () => {
    const { run } = setUp({ settings: { executionMode: 'approval' }, broker: makeFakeBroker({ optionMark: null }) });
    expect((await run())?.order).toMatchObject({ limitPrice: 1, isUnchecked: true });
  });

  it('waits when the account asks first, and when the deployment holds orders', async () => {
    for (const setup of [{ settings: { executionMode: 'approval' } }, { executionMode: 'approval' }] as const) {
      const { broker, run } = setUp(setup);
      expect(await run()).toMatchObject({ kind: 'pending_approval', order: { quantity: 5, limitPrice: 1 } });
      expect(broker.placeOrder).not.toHaveBeenCalled();
    }
  });

  it('waits when the same feed calls a contract that is still held, and says how many', async () => {
    const { broker, run, hold } = setUp({ settings: { cooldownSeconds: 3_600 } });
    hold(FEED);
    const decision = await run();
    expect(decision).toMatchObject({ kind: 'pending_approval' });
    expect(decision?.reason).toContain('Riley called this again. You still hold 2.');
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('waits when the first buy from this feed may still fill', async () => {
    const { run, hold } = setUp();
    hold(FEED, { status: 'queued', filledQuantity: undefined });
    expect((await run())?.reason).toContain('Your first buy may still fill. You could end up with both.');
  });

  it('buys the same contract from another feed, cooldown or not', async () => {
    const { run, hold } = setUp({ settings: { cooldownSeconds: 3_600 } });
    hold('feed-2');
    expect((await run())?.kind).toBe('submitted');
  });

  it('keeps the cooldown for another contract of the same ticker', async () => {
    const { run, hold } = setUp({ settings: { cooldownSeconds: 3_600 } });
    hold(FEED, { option: { ...OPTION, strike: 155 } });
    expect(await run()).toMatchObject({ kind: 'risk_rejected', code: 'cooldown_active' });
  });

  it('waits when the broker does not know the contract, or the price is far from its own', async () => {
    const unknown = setUp({
      broker: makeFakeBroker({ overrides: { confirmInstrument: vi.fn(async () => { throw new SymbolNotFoundError('none'); }) } }),
    });
    const tooFar = setUp({ broker: makeFakeBroker({ optionMark: 9 }) });
    for (const { run, broker } of [unknown, tooFar]) {
      expect((await run())?.kind).toBe('pending_approval');
      expect(broker.placeOrder).not.toHaveBeenCalled();
    }
  });
});

describe('when something is down', () => {
  it('saves nothing and asks to be tried again while the account or its broker cannot be reached', async () => {
    const down = makeFakeBroker({ overrides: { getAccount: vi.fn(async () => { throw new BrokerUnavailableError('Robinhood is down'); }) } });
    for (const setup of [{ isConnected: false }, { broker: down }]) {
      const { run, decision, broker } = setUp(setup);
      await expect(run()).rejects.toThrow();
      expect(await decision()).toBeUndefined();
      expect(broker.placeOrder).not.toHaveBeenCalled();
    }
  });

  it('records a missed buy, with what went wrong, once the callout is too old', async () => {
    const { broker, run } = setUp({ isConnected: false });
    const missed = await run({ occurredAt: secondsAgo(121), lastError: 'Robinhood is down.' });
    expect(missed).toMatchObject({ kind: 'missed', code: null, ticker: 'XYZ', action: 'buy', order: null });
    expect(missed?.reason).toMatch(/could not be sent within 2 minutes\. Robinhood is down\.$/);
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('checks the age again after pricing', async () => {
    const broker = makeFakeBroker();
    const { run, passTime } = setUp({ broker });
    broker.confirmInstrument.mockImplementation(async () => void passTime(121));
    expect((await run())?.kind).toBe('missed');
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('sends nothing when the trade could not be saved, and is tried again', async () => {
    const { db, broker, run, decision } = setUp();
    vi.spyOn(db, 'saveSending').mockRejectedValueOnce(CONNECTION_LOST);
    vi.spyOn(db, 'recordDecision').mockRejectedValueOnce(CONNECTION_LOST);
    await expect(run()).rejects.toThrow('nothing was sent');
    expect(await decision()).toBeUndefined();
    expect(broker.placeOrder).not.toHaveBeenCalled();
    expect((await run())?.kind).toBe('submitted');
    expect(broker.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('looks up an order whose answer was lost, and never sends it again', async () => {
    const broker = makeFakeBroker({
      overrides: {
        placeOrder: vi.fn(async () => { throw new OrderUnconfirmedError('the answer was lost'); }),
        findOrder: vi.fn(async () => ({ kind: 'found' as const, order: { orderId: 'found-1', status: 'filled' } })),
      },
    });
    const { run } = setUp({ broker });
    expect(await run()).toMatchObject({ kind: 'submitted', order: { orderId: 'found-1' } });
    await run();
    expect(broker.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('is not held up for good by a broker that never answers', async () => {
    vi.useFakeTimers();
    const { run } = setUp({ broker: makeFakeBroker({ overrides: { getAccount: vi.fn(() => new Promise<never>(() => {})) } }) });
    const failed = expect(run()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(BROKER_CALL_TIMEOUT_MS);
    await failed;
    vi.useRealTimers();
  });

  it('gives the user only words written for them', () => {
    expect(postponeReason(CONNECTION_LOST)).toBe(CONNECTION_LOST.message);
    expect(postponeReason(new BrokerTimeoutError('Robinhood did not answer'))).toBe('Robinhood did not answer');
    expect(postponeReason(new Error('insert into "trades" v1:login'))).not.toMatch(/insert|v1:/);
  });
});
