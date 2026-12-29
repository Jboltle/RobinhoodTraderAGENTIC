import { describe, expect, it } from 'vitest';

import { toIngestEvent } from '../ingestEvent.js';
import { CALLER_NAME, NOW, activityItem } from './activityItems.js';

describe('toIngestEvent', () => {
  it('keeps the item whole and lifts out its id, time and Caller', () => {
    const item = { ...activityItem('a1', 0), unknownField: { nested: true } };

    expect(toIngestEvent(item)).toEqual({
      externalId: 'a1',
      occurredAt: NOW,
      caller: { relaydeskCallerId: 'signal-1', displayName: CALLER_NAME },
      callerLabel: CALLER_NAME,
      raw: item,
    });
  });

  it('names a Caller by id when the display name is missing', () => {
    expect(toIngestEvent({ ...activityItem('a1', 0), signalName: null })?.caller?.displayName).toBe('signal-1');
  });

  it('keeps a display name that comes without an id, but identifies no Caller from it', () => {
    expect(toIngestEvent({ ...activityItem('a1', 0), signalId: null })).toMatchObject({
      caller: null,
      callerLabel: CALLER_NAME,
    });
  });

  it.each([undefined, null, 'soon', 12])('keeps an item whose time is %s, without inventing one', (occurredAt) => {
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
});
