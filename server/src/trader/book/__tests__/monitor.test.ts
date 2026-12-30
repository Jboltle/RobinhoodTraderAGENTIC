import { describe, expect, it, vi } from 'vitest';

import { createFakeDb, type FakeDb } from '../../__tests__/fakeDb.js';
import { TraderEvents } from '../../events.js';
import { applyMark, openPosition } from '../ladder.js';
import { sweepBook } from '../monitor.js';

/** Tuesday 2026-10-20, 20:00 ET: contracts settle at any hour. */
const NOW = new Date('2026-10-21T00:00:00.000Z');
const OPENED_AT = '2026-10-16T13:45:00.000Z';

const entry = (messageId: string, expiration: string) =>
  openPosition({
    messageId,
    authorId: 'caller-a',
    ticker: 'SPY',
    option: { optionType: 'call', strike: 680, expiration },
    entryPrice: 0.5,
    sizeHint: null,
    openedAt: OPENED_AT,
  });

function sweep(db: FakeDb) {
  const events = new TraderEvents();
  const onBook = vi.fn();
  events.subscribeBook(onBook);
  return { settled: sweepBook({ db, events, now: () => NOW }), onBook };
}

describe('sweepBook', () => {
  it('closes expired entries at their last price, on the day they expired, and says so once', async () => {
    const db = createFakeDb();
    await db.openTrackedCallout(applyMark(entry('expired', '2026-10-17'), 0.1, OPENED_AT));
    await db.openTrackedCallout(entry('expired-unpriced', '2026-10-17'));
    await db.openTrackedCallout(entry('live', '2026-10-23'));

    const { settled, onBook } = sweep(db);

    expect(await settled).toBe(2);
    expect(db.getTracked('expired')).toMatchObject({
      closedBy: 'expiry', exitPrice: 0.1, result: 'loss', closedAt: '2026-10-17T20:00:00.000Z',
    });
    expect(db.getTracked('expired-unpriced')).toMatchObject({ closedBy: 'expiry', exitPrice: null, result: 'be' });
    expect(db.getTracked('live')!.closedAt).toBeNull();
    expect(onBook).toHaveBeenCalledOnce();
  });

  it('says nothing when nothing expired', async () => {
    const db = createFakeDb();
    await db.openTrackedCallout(entry('live', '2026-10-23'));

    const { settled, onBook } = sweep(db);

    expect(await settled).toBe(0);
    expect(onBook).not.toHaveBeenCalled();
  });
});
