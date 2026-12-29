import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { PostgresIngestStore } from '../store.js';
import type { IngestEvent } from '../types.js';
import { NOW } from './activityItems.js';

interface Statement {
  readonly text: string;
  readonly params: readonly unknown[];
}

/** Records what would be sent to Postgres; every query finds nothing. */
function recordingClient(): { client: postgres.Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe: (text: string, params: readonly unknown[]) => {
      statements.push({ text, params });
      return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
    },
    begin: (run: (tx: unknown) => Promise<unknown>) => run(client),
  };
  return { client: client as unknown as postgres.Sql, statements };
}

const eventFrom = (externalId: string, relaydeskCallerId: string): IngestEvent => ({
  externalId,
  occurredAt: NOW,
  caller: { relaydeskCallerId, displayName: relaydeskCallerId },
  callerLabel: relaydeskCallerId,
  raw: { id: externalId },
});

describe('PostgresIngestStore', () => {
  it.each([
    ['callers', ['signal-a', 'signal-b', 'signal-c']],
    ['ingest_events', ['event-1', 'event-2', 'event-3']],
  ])('writes %s in a fixed order, so overlapping workers cannot deadlock', async (table, keys) => {
    const { client, statements } = recordingClient();
    await new PostgresIngestStore(client).insertNew([
      eventFrom('event-3', 'signal-b'),
      eventFrom('event-1', 'signal-c'),
      eventFrom('event-2', 'signal-a'),
    ]);

    const insert = statements.find(({ text }) => text.startsWith(`insert into "${table}"`));
    const writtenKeys = insert?.params.filter((param) => keys.includes(String(param)));
    expect([...new Set(writtenKeys)]).toEqual(keys);
  });
});
