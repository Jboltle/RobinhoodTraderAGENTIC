/** Tells the operator about events we could not store, which nothing can trade or copy any more. */
import type { OneOffAlerts } from '../ops/oneOffAlert.js';

export interface RefusedEvent {
  readonly externalId: string;
  readonly signalId: string | null;
  /** As stored for the signal. The event's own name can be the value that was refused. Null for an unknown feed. */
  readonly signalName: string | null;
  /** Null for a feed without a Caller. */
  readonly callerName: string | null;
  readonly isEntry: boolean;
  /** SQLSTATE. */
  readonly code: string | null;
}

const WHAT_TO_DO = 'What to do: docs/ops/ingest-health-alerts.md#when-an-alert-fires.';

function describe({ externalId, signalId, signalName, callerName, isEntry, code }: RefusedEvent): string {
  const feed = signalId === null ? 'no feed named' : `feed ${signalName === null ? 'unknown' : `"${signalName}"`} (${signalId})`;
  const caller = callerName === null ? 'no Caller' : `Caller "${callerName}"`;
  const effect = isEntry
    ? 'It is an entry, so nobody bought it.'
    : 'It is not an entry, so an exit may have been missed.';
  return `EVENT REFUSED: the database could not store ${externalId} from ${caller}, ${feed}. Error code ${code}. ${effect}`;
}

/** One alert for all of them: whatever refuses one event can refuse a whole page. */
export function reportRefusedEvents(refused: readonly RefusedEvent[], alerts: OneOffAlerts): void {
  // Retries in the background and never rejects.
  void alerts.send([...refused.map(describe), WHAT_TO_DO].join('\n'));
}
