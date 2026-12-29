import { createHash } from 'node:crypto';

import { ActivityItemSchema, type IngestEvent } from './types.js';

/** Postgres cannot index much more than 2,700 bytes. RelayDesk's ids are far shorter. */
export const EXTERNAL_ID_MAX_LENGTH = 500;
/** RelayDesk did not exist before this, so an earlier time is a broken one. */
const EARLIEST_REAL_TIME = new Date('2000-01-01T00:00:00Z');

/** RelayDesk's ids have not repeated across 7,790 real items. See reusedIds.ts for when one does. */
const externalIdOf = (id: string): string =>
  id.length <= EXTERNAL_ID_MAX_LENGTH ? id : `sha256:${createHash('sha256').update(id).digest('hex')}`;

function toRealTime(time: string | null | undefined): Date | null {
  if (!time) return null;
  const date = new Date(time);
  return date >= EARLIEST_REAL_TIME ? date : null;
}

/**
 * Read one activity item, or null when it has no usable id. An unreadable time
 * stays null and is never replaced by the capture time: staleness is judged on
 * it, and an old alert would look fresh enough to trade.
 */
export function toIngestEvent(item: unknown): IngestEvent | null {
  const parsed = ActivityItemSchema.safeParse(item);
  if (!parsed.success) return null;
  const { id, occurredAt, signalId, signalName } = parsed.data;
  return {
    externalId: externalIdOf(id),
    occurredAt: toRealTime(occurredAt),
    signalId: signalId ?? null,
    callerLabel: signalName ?? null,
    raw: item as Record<string, unknown>,
  };
}
