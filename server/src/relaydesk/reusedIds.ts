/**
 * What to do when RelayDesk sends an id we already stored with different
 * content. Across 7,790 real items it never has, but an exit hidden behind its
 * entry's id would otherwise be dropped as a duplicate without a word.
 */
import { createHash } from 'node:crypto';

import type { IngestEvent } from './types.js';

const ENTRY_EVENT_TYPE = 'entry';
const VARIANT_HASH_LENGTH = 16;

/** The fields that make it a different event. Others, such as bot counts, change as RelayDesk works on it. */
export const IDENTITY_FIELDS = ['eventType', 'contract', 'occurredAt', 'reasonCode'] as const;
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
    IDENTITY_FIELDS.filter((field) => field !== 'reasonCode' || !isEntry(identity)).map(
      (field) => identity[field] ?? null
    )
  );

export const variantIdOf = ({ externalId, raw }: IngestEvent): string =>
  `${externalId}~${createHash('sha256').update(fingerprint(raw)).digest('hex').slice(0, VARIANT_HASH_LENGTH)}`;

/**
 * Pick the events to store. `events` is oldest first; `stored` holds what the
 * database has under each event's id and variant id, null when it is unknown.
 *
 * A changed entry is logged but not stored: as a second event it would be
 * bought a second time.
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
    const variantId = variantIdOf(event);
    if (first === null || fingerprint(first) === fingerprint(event.raw) || known.has(variantId)) continue;
    const isChangedEntry = isEntry(first) && isEntry(event.raw);
    reused.push({ event, storedAs: isChangedEntry ? null : variantId });
    if (!isChangedEntry) take({ ...event, externalId: variantId });
  }
  return { unseen, reused };
}
