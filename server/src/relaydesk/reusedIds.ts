/**
 * What to do when RelayDesk sends an id we already stored with different
 * content. Across 7,790 real items it never has, but an exit hidden behind its
 * entry's id would otherwise be dropped as a duplicate without a word.
 */
import { createHash } from 'node:crypto';

import type { IngestEvent } from './types.js';

const ENTRY_EVENT_TYPE = 'entry';
const VARIANT_HASH_LENGTH = 16;

/** A change to one of these is worth a look. Others, such as bot counts, change as RelayDesk works on it. */
const WATCHED_FIELDS = ['eventType', 'contract', 'occurredAt', 'reasonCode'] as const;
/** What we compare a later version with. The last is the Caller's own text, which must stay out of the log. */
export const IDENTITY_FIELDS = [...WATCHED_FIELDS, 'messagePreview'] as const;
export type EventIdentity = Partial<Record<(typeof IDENTITY_FIELDS)[number], unknown>>;

export interface ReusedId {
  readonly event: IngestEvent;
  /** Where the later version is stored, or null when only logged. */
  readonly storedAs: string | null;
}

const isEntry = ({ eventType }: EventIdentity): boolean => eventType === ENTRY_EVENT_TYPE;

/** An entry's reason code can follow our own bots' results, so it does not count for entries. */
const fingerprint = (identity: EventIdentity): string =>
  JSON.stringify(
    WATCHED_FIELDS.filter((field) => field !== 'reasonCode' || !isEntry(identity)).map(
      (field) => identity[field] ?? null
    )
  );

/** RelayDesk could write the same time in another format. */
function toInstant(time: unknown): unknown {
  const timeMs = typeof time === 'string' ? Date.parse(time) : NaN;
  return Number.isNaN(timeMs) ? (time ?? null) : timeMs;
}

/**
 * Tells events apart. A message stays the same event while its text and time
 * do, whatever RelayDesk adds to it later: stored twice, an exit could sell twice.
 */
function eventKey(identity: EventIdentity): string {
  const { eventType, contract, occurredAt, reasonCode, messagePreview } = identity;
  const content = messagePreview ? [messagePreview] : [contract, isEntry(identity) ? null : reasonCode];
  return JSON.stringify([eventType, toInstant(occurredAt), ...content].map((value) => value ?? null));
}

export const variantIdOf = ({ externalId, raw }: IngestEvent): string =>
  `${externalId}~${createHash('sha256').update(eventKey(raw)).digest('hex').slice(0, VARIANT_HASH_LENGTH)}`;

/**
 * Pick the events to store. `events` is oldest first; `stored` holds what the
 * database has under each event's id and variant id, null when it is unknown.
 *
 * A changed version of the same event is logged but not stored: as a second
 * event it would be bought or sold a second time. That goes for any entry.
 */
export function selectUnseen(
  events: readonly IngestEvent[],
  stored: ReadonlyMap<string, EventIdentity | null>
): { unseen: IngestEvent[]; reused: ReusedId[] } {
  const known = new Map(stored);
  const unseen: IngestEvent[] = [];
  const reused: ReusedId[] = [];
  const take = (event: IngestEvent): void => {
    unseen.push(event);
    known.set(event.externalId, event.raw);
  };

  for (const event of events) {
    const first = known.get(event.externalId);
    if (first === undefined) {
      take(event);
      continue;
    }
    if (first === null || fingerprint(first) === fingerprint(event.raw)) continue;
    const variantId = variantIdOf(event);
    const second = known.get(variantId);
    if (second === null || (second && fingerprint(second) === fingerprint(event.raw))) continue;
    const isSameEvent =
      second !== undefined || (isEntry(first) && isEntry(event.raw)) || eventKey(first) === eventKey(event.raw);
    reused.push({ event, storedAs: isSameEvent ? null : variantId });
    if (!isSameEvent) take({ ...event, externalId: variantId });
  }
  return { unseen, reused };
}
