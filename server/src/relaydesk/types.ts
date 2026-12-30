/**
 * What the worker reads from RelayDesk and what it stores. The schemas ask for
 * as little as ingest needs; everything else in an item survives in `raw`.
 */
import { z } from 'zod';

export interface IngestEvent {
  /** The idempotency key: RelayDesk's activity item id, or a stand-in for one we cannot use as it is. */
  readonly externalId: string;
  /** RelayDesk's time for the event, never ours; null when it has no readable one. */
  readonly occurredAt: Date | null;
  /**
   * RelayDesk's signal, which is not a Caller: one Caller can have several, and
   * their exits arrive under only one of them. See callerIdentity.ts.
   */
  readonly signalId: string | null;
  /** The signal's name as sent, for display. It identifies no one. */
  readonly callerLabel: string | null;
  /** The activity item as received, apart from characters and extreme nesting that jsonb cannot hold. */
  readonly raw: Record<string, unknown>;
}

export const ENTRY_EVENT_TYPE = 'entry';

export const isEntry = ({ eventType }: { readonly eventType?: unknown }): boolean => eventType === ENTRY_EVENT_TYPE;

export type GapReason = 'limit_reached' | 'history_ended';

/** Events RelayDesk may have published between these times were never read. */
export interface IngestGap {
  readonly from: Date;
  readonly to: Date;
  readonly reason: GapReason;
}

/** Longer ones are no RelayDesk id, and Postgres could not index them. */
const SIGNAL_ID_MAX_LENGTH = 200;

export const ActivityItemSchema = z.looseObject({
  id: z.string().min(1),
  occurredAt: z.iso.datetime({ offset: true }).nullish().catch(null),
  signalId: z.string().min(1).max(SIGNAL_ID_MAX_LENGTH).nullish().catch(null),
  signalName: z.string().min(1).nullish().catch(null),
});

export const ActivityPageSchema = z.object({
  activityEnabled: z.boolean().optional().catch(undefined),
  items: z.array(z.unknown()),
  /** Its type and end-of-list value have not been captured. */
  nextCursor: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((cursor) => (cursor === null || cursor === undefined || cursor === '' ? null : String(cursor))),
});
export type ActivityPage = z.infer<typeof ActivityPageSchema>;

/** Both envelopes on RelayDesk's socket: `{ type }` messages and `{ event }` engine events. */
export const SocketFrameSchema = z.object({
  type: z.string().optional(),
  event: z.string().optional(),
  data: z.object({ symbol: z.string().optional().catch(undefined) }).optional().catch(undefined),
});
