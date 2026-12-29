import { describe, expect, it } from 'vitest';

import { EXTERNAL_ID_MAX_LENGTH, toIngestEvent } from '../ingestEvent.js';
import { CALLER_NAME, NOW, activityItem } from './activityItems.js';

describe('toIngestEvent', () => {
  it('keeps the item whole and lifts out its id, time and signal', () => {
    const item = { ...activityItem('a1', 0), unknownField: { nested: true } };

    expect(toIngestEvent(item)).toEqual({
      externalId: 'a1',
      occurredAt: NOW,
      signalId: 'signal-1',
      callerLabel: CALLER_NAME,
      raw: item,
    });
  });

  it.each([
    ['signalName', { signalId: 'signal-1', callerLabel: null }],
    ['signalId', { signalId: null, callerLabel: CALLER_NAME }],
  ])('keeps what is there when %s is missing', (field, expected) => {
    expect(toIngestEvent({ ...activityItem('a1', 0), [field]: null })).toMatchObject(expected);
  });

  it.each([undefined, null, 'soon', 12, '0000-01-01T00:00:00.000Z'])('keeps an item whose time is %s, without inventing one', (occurredAt) => {
    expect(toIngestEvent({ ...activityItem('a1', 0), occurredAt })).toMatchObject({
      externalId: 'a1',
      occurredAt: null,
    });
  });

  it.each([[{ occurredAt: NOW.toISOString() }], [{ id: '' }], [{ id: 42 }], ['a1'], [null]])(
    'refuses %j: no usable id',
    (item) => {
      expect(toIngestEvent(item)).toBeNull();
    }
  );

  it('shortens an id too long for Postgres to index, the same way every time', () => {
    const shorten = (id: string): string | undefined => toIngestEvent(activityItem(id, 0))?.externalId;
    const longId = 'a'.repeat(EXTERNAL_ID_MAX_LENGTH + 1);

    expect(shorten(longId)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(shorten(longId)).toBe(shorten(longId));
    expect(shorten(longId)).not.toBe(shorten(`${longId}b`));
  });
});
