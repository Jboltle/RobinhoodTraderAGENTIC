/** Orders without an answer: looked up at the broker by our id, and never sent again from there. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder } from '../../shared/types.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import { BROKER_CALL_TIMEOUT_MS } from '../broker/orderSafety.js';
import type { Broker, OrderLookup } from '../broker/types.js';
import { TraderEvents } from '../events.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { FOLLOW_UP_AFTER_MS, SENDING_INTERVAL_MS, createSendingSweep } from '../sendingMonitor.js';
import { createFakeDb, fakeTokens, type FakeDb } from './fakeDb.js';
import { makeFakeBroker, makeFakeRegistry, type FakeBroker } from './harness.js';

const ACCOUNT = 'account-1';
const SECOND = 'account-2';
const NOW = new Date('2026-09-08T14:30:00.000Z');
const FOUND: OrderLookup = { kind: 'found', order: { orderId: 'order-1', status: 'filled' } };
const ORDER: SubmittedOrder = {
  symbol: 'XYZ', side: 'buy', assetType: 'equity', quantity: 2, orderType: 'limit', limitPrice: 20, option: null, orderId: null, status: null,
};

const session = { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient;

let db: FakeDb;
let shown: Decision[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  db = createFakeDb();
  shown = [];
});
afterEach(() => void vi.useRealTimers());

const answering = (findOrder: Broker['findOrder']): FakeBroker => makeFakeBroker({ overrides: { findOrder: vi.fn(findOrder) } });

function sweepOver(brokers: Record<string, FakeBroker>): () => Promise<void> {
  const events = new TraderEvents();
  for (const accountId of Object.keys(brokers)) {
    db.seedBrokerTokens(accountId, fakeTokens(`token-${accountId}`));
    events.subscribe(accountId, { onDecision: (decision) => shown.push(decision) });
  }
  return createSendingSweep({ db, events, brokers: makeFakeRegistry((accountId) => ({ session, broker: brokers[accountId]! }), 'immediate') });
}

/** Saves an order as sent under `our-<messageId>`. */
const send = (accountId: string, messageId: string, order: SubmittedOrder = ORDER) =>
  db.saveSending(
    accountId,
    { at: NOW.toISOString(), messageId, kind: 'sending', code: null, reason: 'sent', ticker: order.symbol, action: order.side, order },
    `our-${messageId}`
  );
const stored = async (accountId = ACCOUNT): Promise<Decision[]> => db.listDecisions(accountId, 10);

it('an order the broker has is recorded as placed, at the size and limit it was sent with', async () => {
  const broker = answering(async () => FOUND);
  const sweep = sweepOver({ [ACCOUNT]: broker });
  await send(ACCOUNT, 'm1');

  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);
  await sweep();

  expect(broker.findOrder).toHaveBeenCalledExactlyOnceWith('our-m1', { kind: 'equity', symbol: 'XYZ' });
  expect(await stored()).toMatchObject([{ kind: 'submitted', code: null, order: { ...ORDER, orderId: 'order-1', status: 'filled' } }]);
  expect(shown).toEqual(await stored());
});

it('is left alone while its own send can still be answering, and for 30 seconds after that', async () => {
  const SHOWS_UP_WITHIN_MS = 30_000;
  const broker = answering(async () => ({ kind: 'not_found' }));
  const sweep = sweepOver({ [ACCOUNT]: broker });
  await send(ACCOUNT, 'm1');

  await vi.advanceTimersByTimeAsync(BROKER_CALL_TIMEOUT_MS + SHOWS_UP_WITHIN_MS);
  await sweep();

  expect(broker.findOrder).not.toHaveBeenCalled();
});

it.each([
  ['buy', /doesn't seem to have gone through.*still watching/],
  ['sell', /doesn't seem to have gone through.*Check your broker account/],
] as const)('a %s not found twice says so once, is never sent again, and is still recorded if it turns up', async (side, says) => {
  const findOrder = vi.fn(async (): Promise<OrderLookup> => ({ kind: 'not_found' }));
  const broker = answering(findOrder);
  const sweep = sweepOver({ [ACCOUNT]: broker });
  await send(ACCOUNT, 'm1', { ...ORDER, side });
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);

  await sweep();
  expect(shown).toEqual([]);
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(SENDING_INTERVAL_MS);
    await sweep();
  }
  expect(shown).toMatchObject([{ kind: 'sending', code: 'order_unknown', reason: expect.stringMatching(says) }]);

  findOrder.mockResolvedValue(FOUND);
  await sweep();
  expect(await stored()).toMatchObject([{ kind: 'submitted' }]);
  expect(broker.placeOrder).not.toHaveBeenCalled();
});

it('an order the broker cannot answer about is put to the user', async () => {
  const sweep = sweepOver({ [ACCOUNT]: answering(async () => ({ kind: 'cannot_tell' })) });
  await send(ACCOUNT, 'm1');
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);
  await sweep();
  await sweep();

  expect(shown).toMatchObject([{ kind: 'sending', code: 'order_unknown', reason: expect.stringMatching(/Check your broker account/) }]);
});

it('a failed lookup proves nothing: two of them are not two times "not found"', async () => {
  const findOrder = vi.fn<Broker['findOrder']>().mockRejectedValue(new Error('fetch failed'));
  const sweep = sweepOver({ [ACCOUNT]: answering(findOrder) });
  await send(ACCOUNT, 'm1');
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);
  await sweep();
  await sweep();

  expect(shown).toEqual([]);
});

it('one order that cannot be looked up, or one broker that is down or hangs, does not hold up the others', async () => {
  const mixed = answering(async (id) => (id === 'our-bad' ? Promise.reject(new Error('no')) : FOUND));
  const hanging = answering(() => new Promise(() => undefined));
  const down = answering(async () => Promise.reject(new BrokerUnavailableError('down')));
  const sweep = sweepOver({ [ACCOUNT]: mixed, [SECOND]: hanging, 'account-3': down });
  await send(ACCOUNT, 'bad');
  await send(ACCOUNT, 'good');
  await send(SECOND, 'm1');
  await send('account-3', 'm1');
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);

  void sweep();
  await vi.waitFor(async () => expect((await stored()).map(({ kind }) => kind).sort()).toEqual(['sending', 'submitted']));

  void sweep();
  await vi.advanceTimersByTimeAsync(0);
  expect(hanging.findOrder).toHaveBeenCalledOnce();

  await send(ACCOUNT, 'later');
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);
  void sweep();
  await vi.waitFor(async () => expect((await stored()).filter(({ kind }) => kind === 'submitted')).toHaveLength(2));
});

it('an expired contract is not looked up', async () => {
  const broker = answering(async () => FOUND);
  const sweep = sweepOver({ [ACCOUNT]: broker });
  await send(ACCOUNT, 'm1', { ...ORDER, assetType: 'option', option: { optionType: 'call', strike: 20, expiration: '2026-09-07' } });
  await vi.advanceTimersByTimeAsync(FOLLOW_UP_AFTER_MS + 1);
  await sweep();

  expect(broker.findOrder).not.toHaveBeenCalled();
});
