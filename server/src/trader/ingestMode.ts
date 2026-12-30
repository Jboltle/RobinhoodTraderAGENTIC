/** Whether this database is on the RelayDesk greenfield path (ingest_events, no Discord Listener). */
export interface IngestModeProbe {
  readonly hasIngestEvents: boolean;
  readonly hasMessages: boolean;
}

/** Row shape from {@link INGEST_MODE_PROBE_SQL}. */
export interface IngestModeProbeRow {
  readonly has_ingest_events: boolean;
  readonly has_messages: boolean;
}

export function toIngestModeProbe(row: IngestModeProbeRow): IngestModeProbe {
  return { hasIngestEvents: row.has_ingest_events, hasMessages: row.has_messages };
}

export const INGEST_MODE_PROBE_SQL = `select
  to_regclass('public.ingest_events') is not null as has_ingest_events,
  to_regclass('public.messages') is not null as has_messages`;

export function usesIngestPipeline(probe: IngestModeProbe): boolean {
  return probe.hasIngestEvents && !probe.hasMessages;
}