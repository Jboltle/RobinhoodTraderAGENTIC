/**
 * What the worker reads from RelayDesk and what it stores. The schemas ask for
 * as little as ingest needs; everything else in an item survives in `raw`.
 */
import { z } from 'zod';

/** RelayDesk's signal, the nearest thing it has to a Caller. */
export interface IngestCaller {
  readonly relaydeskCallerId: string;
  readonly displayName: string;
}

export interface IngestEvent {
  /** RelayDesk's activity item id: the idempotency key. */
  readonly externalId: string;
  /** RelayDesk's time for the event, never ours; null when it has no readable one. */
  readonly occurredAt: Date | null;
  /** Null when the item names no signal; such an event can never be followed. */
  readonly caller: IngestCaller | null;
  /** The Caller's name as sent, for display. It identifies no one. */
  readonly callerLabel: string | null;
  /** The activity item as received. */
  readonly raw: Record<string, unknown>;
}

export const ActivityItemSchema = z.looseObject({
  id: z.string().min(1),
  occurredAt: z.iso.datetime({ offset: true }).nullish().catch(null),
  signalId: z.string().min(1).nullish().catch(null),
  signalName: z.string().min(1).nullish().catch(null),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

export const ActivityPageSchema = z.object({
  items: z.array(z.unknown()),
  /** Its type and end-of-list value have not been captured. */
  nextCursor: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((cursor) => (cursor === null || cursor === undefined || cursor === '' ? null : String(cursor))),
});
export type ActivityPage = z.infer<typeof ActivityPageSchema>;

/** Both envelopes on RelayDesk's socket: `{ type }` messages and `{ v, event }` engine events. */
export const SocketFrameSchema = z.object({
  type: z.string().optional(),
  v: z.number().optional(),
  event: z.string().optional(),
});
