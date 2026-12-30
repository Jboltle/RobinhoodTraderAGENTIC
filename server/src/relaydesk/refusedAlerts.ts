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

export const REFUSAL_ALERT_INTERVAL_MS = 5 * 60_000;
const WHAT_TO_DO = 'What to do: docs/ops/ingest-health-alerts.md#when-an-alert-fires.';

function describe({ externalId, signalId, signalName, callerName, isEntry, code }: RefusedEvent): string {
  const feed = signalId === null ? 'no feed named' : `feed ${signalName === null ? 'unknown' : `"${signalName}"`} (${signalId})`;
  const caller = callerName === null ? 'no Caller' : `Caller "${callerName}"`;
  const effect = isEntry
    ? 'It is an entry, so nobody bought it.'
    : 'It is not an entry, so an exit may have been missed.';
  return `EVENT REFUSED: the database could not store ${externalId} from ${caller}, ${feed}. Error code ${code}. ${effect}`;
}

/**
 * Alerts about the first refusal at once, and then about all later ones together
 * every few minutes. A lasting cause refuses every page of a catch-up, and other
 * alerts wait behind these.
 */
export function createRefusalAlerts(alerts: OneOffAlerts): (refused: readonly RefusedEvent[]) => void {
  let unsent: RefusedEvent[] = [];
  let isCollecting = false;
  const sendAll = (): void => {
    isCollecting = unsent.length > 0;
    if (!isCollecting) return;
    // Retries in the background and never rejects.
    void alerts.send([...unsent.map(describe), WHAT_TO_DO].join('\n'));
    unsent = [];
    setTimeout(sendAll, REFUSAL_ALERT_INTERVAL_MS).unref();
  };
  return (refused) => {
    unsent.push(...refused);
    if (!isCollecting) sendAll();
  };
}
