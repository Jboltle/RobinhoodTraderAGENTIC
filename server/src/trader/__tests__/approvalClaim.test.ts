/** One held trade reaches the broker at most once, whoever approves it and whatever fails. Prices are invented. */
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { TraderEvents } from '../events.js';
import { buildServer } from '../server.js';
import { BUYING, fakeTokens, firstAccountId, type FakeEvent } from './fakeDb.js';
import { makeHarness, type Harness } from './harness.js';

const USER = { id: 'user-1', email: 'user@example.com' };
const ACCOUNT_ID = firstAccountId(USER.id);
const TOKEN = 'a-valid-token';
const MESSAGE_ID = 'held-trade';

const PRICED: SubmittedOrder = {
  symbol: 'XYZ',
  side: 'buy',
  assetType: 'option',
  quantity: 2,
  orderType: 'limit',
  limitPrice: 1.05,
  option: { optionType: 'call', strike: 100, expiration: '2030-03-15' },
  orderId: null,
  status: null,
};
const HELD = [
  { name: 'a priced buy', order: PRICED },
  { name: 'an unpriced buy', order: { ...PRICED, limitFromQuote: true } },
  { name: 'a sell', order: { ...PRICED, side: 'sell' } },
] as const;
const PLACED = { orderId: 'order-1', status: 'queued', raw: null };

let harness: Harness;
/** A second trader process: its own memory, the same database and broker account. */
let otherProcess: FastifyInstance;

beforeEach(() => {
  harness = makeHarness();
  harness.db.addUser(USER, TOKEN);
  harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
  harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: true });
  otherProcess = buildServer({
    db: harness.db,
    events: new TraderEvents(),
    brokers: harness.brokers,
    executionMode: 'immediate',
    alpaca: null,
  });
});

const post = (verb: 'approve' | 'reject', app = harness.app) =>
  app.inject({
    method: 'POST',
    url: `/api/trades/${MESSAGE_ID}/${verb}`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID,
    },
    payload: '{}',
  });

function hold(order: SubmittedOrder) {
  harness.configureBroker(ACCOUNT_ID, { connected: true, optionMark: 1 });
  harness.db.seedDecision(ACCOUNT_ID, {
    at: new Date().toISOString(),
    messageId: MESSAGE_ID,
    kind: 'pending_approval',
    code: null,
    reason: 'held',
    ticker: order.symbol,
    action: order.side,
    order,
  });
  return harness.fakeBroker(ACCOUNT_ID);
}

const stored = async (): Promise<Decision> => (await harness.db.listDecisions(ACCOUNT_ID, 1))[0]!;

/** Holds the first two approves until both have read the trade as pending. */
function meetAtTheClaim() {
  const claim = harness.db.claimPendingApproval.bind(harness.db);
  let arrived = 0;
  let open = (): void => {};
  const bothHere = new Promise<void>((resolve) => { open = resolve; });
  vi.spyOn(harness.db, 'claimPendingApproval').mockImplementation(async (...args) => {
    arrived += 1;
    if (arrived === 2) open();
    await bothHere;
    return claim(...args);
  });
}

/** A broker that takes the order and answers only when told to. */
function slowBroker(order: SubmittedOrder) {
  const broker = hold(order);
  let answer = (): void => {};
  broker.placeOrder.mockImplementation(
    () => new Promise((resolve) => { answer = () => resolve(PLACED as never); })
  );
  return { broker, answer: () => answer(), sent: () => vi.waitFor(() => expect(broker.placeOrder).toHaveBeenCalled()) };
}

describe.each(HELD)('approving $name', ({ order }) => {
  it.each(['the same process', 'another process'])('twice at once, from %s, sends one order', async (from) => {
    const broker = hold(order);
    meetAtTheClaim();
    const second = from === 'another process' ? otherProcess : harness.app;

    const answers = await Promise.all([post('approve'), post('approve', second)]);

    expect(broker.placeOrder).toHaveBeenCalledOnce();
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    expect((await stored()).kind).toBe('submitted');
  });

  it('cannot be rejected or approved elsewhere while the broker has the order', async () => {
    const { broker, answer, sent } = slowBroker(order);
    const approving = post('approve');
    await sent();

    expect((await post('reject', otherProcess)).statusCode).toBe(404);
    expect((await post('approve', otherProcess)).statusCode).toBe(404);
    answer();

    expect((await approving).statusCode).toBe(200);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
    expect(await stored()).toMatchObject({ kind: 'submitted', order: { orderId: 'order-1' } });
  });

  it('that is never answered, as after a crash, leaves a trade whose order state is unknown', async () => {
    const { broker, sent } = slowBroker(order);
    void post('approve');
    await sent();

    const left = await stored();
    expect(left).toMatchObject({
      kind: 'sending',
      code: null,
      order: { symbol: 'XYZ', orderId: null },
    });
    expect(left.reason).toMatch(/sent to your broker/i);
    expect((await post('approve', otherProcess)).statusCode).toBe(404);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('that cannot be saved after the broker took it is not sent again', async () => {
    const broker = hold(order);
    broker.placeOrder.mockImplementation(async () => {
      vi.spyOn(harness.db, 'settleSending').mockRejectedValueOnce(new Error('connection reset'));
      return PLACED as never;
    });

    const answer = await post('approve');
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ decision: { kind: 'sending', code: 'order_unknown' } });

    expect((await stored()).kind).toBe('sending');
    expect((await post('approve')).statusCode).toBe(404);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('sends nothing when the claim itself cannot be saved, and the trade stays pending', async () => {
    const broker = hold(order);
    vi.spyOn(harness.db, 'claimPendingApproval').mockRejectedValueOnce(new Error('connection reset'));

    const answer = await post('approve');
    expect(answer.statusCode).toBe(409);
    expect(answer.json().error).toMatch(/still waiting: approve it again/);

    expect(broker.placeOrder).not.toHaveBeenCalled();
    expect((await stored()).kind).toBe('pending_approval');
  });

  it('loses to a reject that is saved first, and sends nothing', async () => {
    const broker = hold(order);
    const claim = harness.db.claimPendingApproval.bind(harness.db);
    vi.spyOn(harness.db, 'claimPendingApproval').mockImplementationOnce(async (...args) => {
      expect((await post('reject', otherProcess)).statusCode).toBe(200);
      return claim(...args);
    });

    expect((await post('approve')).statusCode).toBe(409);

    expect(broker.placeOrder).not.toHaveBeenCalled();
    expect((await stored()).kind).toBe('rejected');
  });
});

it('a reject that loses to an approve says so instead of claiming nothing was sent', async () => {
  hold(PRICED);
  const resolve = harness.db.resolvePendingApproval.bind(harness.db);
  vi.spyOn(harness.db, 'resolvePendingApproval').mockImplementationOnce(async (...args) => {
    expect((await post('approve', otherProcess)).statusCode).toBe(200);
    return resolve(...args);
  });

  const rejected = await post('reject');

  expect(rejected.statusCode).toBe(409);
  expect(rejected.body).not.toMatch(/no order submitted/i);
  expect((await stored()).kind).toBe('submitted');
});

it('approving a sell with nothing left to sell loses to a reject that is saved first', async () => {
  const broker = hold({ ...PRICED, side: 'sell', assetType: 'equity', option: null });
  broker.getPositions.mockImplementationOnce(async () => {
    expect((await post('reject', otherProcess)).statusCode).toBe(200);
    return [];
  });

  expect((await post('approve')).statusCode).toBe(409);

  expect(broker.placeOrder).not.toHaveBeenCalled();
  expect((await stored()).reason).not.toContain('already closed');
});

describe('approving a buy that came from a RelayDesk event', () => {
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const approve = () =>
    harness.as(TOKEN, {
      method: 'POST',
      url: `/api/trades/${EVENT_ID}/approve`,
      headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID },
      payload: '{}',
    });

  /** The event's own trade, waiting; `event` is what changed since. */
  const holdEvent = (event: FakeEvent, order: SubmittedOrder = PRICED) => {
    harness.configureBroker(ACCOUNT_ID, { connected: true, optionMark: 1 });
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, maxLossPct: 20, closeOrTrimPct: 25 });
    harness.db.seedEvent(EVENT_ID, event);
    harness.db.seedDecision(ACCOUNT_ID, {
      at: new Date().toISOString(), messageId: EVENT_ID, kind: 'pending_approval', code: null, reason: 'held', ticker: 'XYZ', action: 'buy', order,
    });
    return harness.fakeBroker(ACCOUNT_ID);
  };

  it('sends it while nothing changed', async () => {
    const broker = holdEvent({});
    expect((await approve()).json()).toMatchObject({ decision: { kind: 'submitted' } });
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it.each([
    ['unfollowed', { isFollowing: false }],
    ['renamed_to_test', { isTestFeed: true }],
  ] as const)('ends the wait as %s, and sends nothing', async (code, event) => {
    const broker = holdEvent(event);
    const response = await approve();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ decision: { kind: 'risk_rejected', code } });
    expect(await stored()).toMatchObject({ kind: 'risk_rejected', code });
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it.each([
    ['the exceptions for the Caller leave no Max Loss', { exceptions: { maxLossPct: 0 } }],
    ['trading is off', { exceptions: { tradingEnabled: false } }],
  ] as const)('keeps it waiting when %s', async (_, event) => {
    const broker = holdEvent(event);
    expect((await approve()).statusCode).toBe(409);
    expect((await stored()).kind).toBe('pending_approval');
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it("cuts a risky one to the Caller's own risky limit", async () => {
    const broker = holdEvent({ exceptions: { allowRiskyTrades: true, riskyMaxUsd: 110 } }, { ...PRICED, isRisky: true });
    await approve();
    expect(broker.placeOrder.mock.calls[0]![0].quantity).toBe(1);
  });
});
