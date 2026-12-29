import { ActivityItemSchema, type ActivityItem, type IngestEvent } from './types.js';

/**
 * The idempotency key, unique per event. RelayDesk's item `id` is separate from
 * its `alertId`, so an entry and its exit should arrive as two items. If a
 * capture shows one `id` reused for a later event, add here what tells the two
 * apart: until then the later event would be dropped as a duplicate.
 */
const externalIdOf = (item: ActivityItem): string => item.id;

/**
 * Read one activity item, or null when it has no usable id. An unreadable time
 * stays null and is never replaced by the capture time: staleness is judged on
 * it, and an old alert would look fresh enough to trade.
 */
export function toIngestEvent(item: unknown): IngestEvent | null {
  const parsed = ActivityItemSchema.safeParse(item);
  if (!parsed.success) return null;
  const { occurredAt, signalId, signalName } = parsed.data;
  return {
    externalId: externalIdOf(parsed.data),
    occurredAt: occurredAt ? new Date(occurredAt) : null,
    caller: signalId ? { relaydeskCallerId: signalId, displayName: signalName ?? signalId } : null,
    callerLabel: signalName ?? null,
    raw: item as Record<string, unknown>,
  };
}
