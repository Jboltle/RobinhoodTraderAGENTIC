/** Stored RelayDesk events for tests. Every value is invented, in the observed shape. */
import commentary from '../../../relaydesk/__fixtures__/commentary.placeholder.json' with { type: 'json' };
import entry from '../../../relaydesk/__fixtures__/entry.placeholder.json' with { type: 'json' };
import management from '../../../relaydesk/__fixtures__/management.placeholder.json' with { type: 'json' };
import type { StoredEvent } from '../judge.js';

export const NOW = new Date('2026-01-05T15:30:30.000Z');
export const CALLER_ID = '11111111-1111-4111-8111-111111111111';

export const secondsAgo = (seconds: number, now = NOW): Date => new Date(now.getTime() - seconds * 1_000);

type Raw = Readonly<Record<string, unknown>>;

/** An event whose payload carries the same time as its column, as the worker stores it. */
const stored = (raw: Raw, overrides: Partial<StoredEvent>): StoredEvent => {
  const occurredAt = overrides.occurredAt === undefined ? secondsAgo(10) : overrides.occurredAt;
  return {
    id: 'event-1',
    callerId: CALLER_ID,
    isTest: false,
    raw: { ...raw, occurredAt: occurredAt?.toISOString() ?? null },
    ...overrides,
    occurredAt,
  };
};

export const entryEvent = (raw: Raw = {}, overrides: Partial<StoredEvent> = {}): StoredEvent =>
  stored({ ...entry, ...raw }, overrides);

export const messageEvent = (messagePreview: string, overrides: Partial<StoredEvent> = {}, raw: Raw = {}): StoredEvent =>
  stored({ ...commentary, messagePreview, ...raw }, overrides);

export const trimEvent = (overrides: Partial<StoredEvent> = {}): StoredEvent => stored(management, overrides);
