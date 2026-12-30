/** The row of an order the broker already has: saved now, or as soon as the database is back. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DatabaseError } from '../db/errors.js';
import { saveSentOrder } from '../sentOrders.js';

const SENT = { accountId: 'account-1', messageId: 'message-1', orderId: 'order-1' };
const AWAY = new DatabaseError('The database did not answer.', true, null);
const REFUSED = new DatabaseError('The database could not do that.', false, null);
const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('a save that works is done at once', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  await expect(saveSentOrder(save, SENT)).resolves.toBe(true);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(save).toHaveBeenCalledOnce();
});

it('a database that is away for a while gets the row once it is back, and says so then', async () => {
  const save = vi.fn().mockRejectedValue(AWAY);
  const onSaved = vi.fn();

  await expect(saveSentOrder(save, SENT, onSaved)).resolves.toBe(false);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(onSaved).not.toHaveBeenCalled();

  save.mockResolvedValue(undefined);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(onSaved).toHaveBeenCalledOnce();
});

it('a row the database refuses is not sent to it forever', async () => {
  const save = vi.fn().mockRejectedValue(REFUSED);
  await expect(saveSentOrder(save, SENT)).resolves.toBe(false);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(save).toHaveBeenCalledOnce();
});
