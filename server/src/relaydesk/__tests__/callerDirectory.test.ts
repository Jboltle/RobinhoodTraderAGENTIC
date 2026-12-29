import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordSignals, type CallerTables, type FeedChange, type NamedCaller, type Signal } from '../callerDirectory.js';
import type { IngestEvent } from '../types.js';
import { NOW } from './activityItems.js';

const EXAMPLE = 'id of examplealerts';
const TEST_NAME = 'Example Alerts (Testing)';

let signals: Map<string, Signal>;
let callers: Map<string, NamedCaller>;
let newestEntries: Map<string, Date>;
let touched: string[];
let changes: FeedChange[];
let tables: CallerTables;

const minutesAfter = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000);

const eventOf = (signalId: string | null, callerLabel: string | null, eventType: string, occurredAt: Date | null): IngestEvent => ({
  externalId: `${signalId}-${eventType}`,
  occurredAt,
  signalId,
  callerLabel,
  raw: { eventType, signalId, signalName: callerLabel },
});
const entry = (signalId: string | null, name: string | null, occurredAt: Date | null = NOW): IngestEvent =>
  eventOf(signalId, name, 'entry', occurredAt);
const message = (signalId: string, name: string): IngestEvent => eventOf(signalId, name, 'source_message', NOW);

/** Also stores the events, as the caller of `recordSignals` does next. */
async function record(...events: IngestEvent[]): Promise<ReadonlySet<string>> {
  const known = await recordSignals(tables, events, (found) => changes.push(...found));
  for (const { signalId, occurredAt, raw } of events) {
    if (signalId === null || !occurredAt || raw.eventType !== 'entry') continue;
    if (occurredAt > (newestEntries.get(signalId) ?? new Date(0))) newestEntries.set(signalId, occurredAt);
  }
  return known;
}

beforeEach(() => {
  vi.useFakeTimers({ now: minutesAfter(60) });
  signals = new Map();
  callers = new Map();
  newestEntries = new Map();
  touched = [];
  changes = [];
  tables = {
    readSignals: async (signalIds) => new Map([...signals].filter(([signalId]) => signalIds.includes(signalId))),
    readNewestEntryTimes: async () => newestEntries,
    findOrCreateCallers: async (identities) => {
      for (const { nameKey, displayName } of identities) {
        if (!callers.has(nameKey)) callers.set(nameKey, { id: `id of ${nameKey}`, displayName });
      }
      return callers;
    },
    saveSignals: async (changed) => changed.forEach((signal, signalId) => signals.set(signalId, signal)),
    touchSignals: async (unchanged) => void touched.push(...unchanged.keys()),
    touchCallers: async () => undefined,
  };
  return () => vi.useRealTimers();
});

describe('a new feed', () => {
  it('gives every risk feed of a Caller the same Caller, and each its own label', async () => {
    await record(entry('a', 'Example Alerts'), entry('b', 'Example Alerts — High Risk'), entry('c', 'Example Alerts — Speculative'));

    expect([...callers.keys()]).toEqual(['examplealerts']);
    expect([...signals.values()]).toEqual([
      { signalId: 'a', signalName: 'Example Alerts', riskLabel: null, isTest: false, callerId: EXAMPLE },
      { signalId: 'b', signalName: 'Example Alerts — High Risk', riskLabel: 'High Risk', isTest: false, callerId: EXAMPLE },
      { signalId: 'c', signalName: 'Example Alerts — Speculative', riskLabel: 'Speculative', isTest: false, callerId: EXAMPLE },
    ]);
  });

  it('is reported once, with the Caller it got', async () => {
    await record(entry('a', 'Example Alerts — High Risk'));
    await record(entry('a', 'Example Alerts — High Risk', minutesAfter(1)));

    expect(changes).toEqual([
      {
        kind: 'added',
        signalId: 'a',
        signalName: 'Example Alerts — High Risk',
        callerName: 'Example Alerts',
        isLabelInCallerName: false,
      },
    ]);
  });

  it('is reported as doubtful when its risk label stays in the name', async () => {
    await record(entry('a', 'Example Alerts (High Risk)'));

    expect(changes).toMatchObject([{ callerName: 'Example Alerts (High Risk)', isLabelInCallerName: true }]);
  });

  it('has no Caller when it is a test feed from the start, also after a rename', async () => {
    await expect(record(entry('t', TEST_NAME))).resolves.toEqual(new Set(['t']));
    await record(entry('t', 'Example Alerts', minutesAfter(1)));

    expect(callers.size).toBe(0);
    expect(signals.get('t')).toMatchObject({ signalName: 'Example Alerts', isTest: true, callerId: null });
    expect(changes).toMatchObject([{ kind: 'added', callerName: null }, { kind: 'renamed', effect: 'still_without_caller' }]);
  });

  it.each(['Some Author', 'Example Alerts'])('takes no name from a message, known or not: %s', async (name) => {
    await record(entry('a', 'Example Alerts'));
    await expect(record(message('b', name))).resolves.toEqual(new Set());

    expect([...signals.keys()]).toEqual(['a']);
    expect([...callers.keys()]).toEqual(['examplealerts']);
  });

  it('gets its name from its entry, whatever its messages say before, beside or after it', async () => {
    await record(message('b', 'Some Author'));
    await record(message('b', 'Some Author'), entry('b', 'Example Alerts — High Risk'), message('b', 'Some Author'));
    await record(message('b', 'Some Author'));

    expect(signals.get('b')).toMatchObject({ signalName: 'Example Alerts — High Risk', callerId: EXAMPLE });
  });

  it('gets no row from an entry without a name or without a signal', async () => {
    await expect(record(entry('a', null), entry(null, 'Example Alerts'))).resolves.toEqual(new Set());

    expect(signals.size).toBe(0);
  });
});

describe('a renamed feed', () => {
  beforeEach(async () => {
    await record(entry('a', 'Example Alerts'));
    changes = [];
  });

  it('keeps its Caller, and is reported once', async () => {
    await record(entry('a', 'Other Alerts — High Risk', minutesAfter(1)));
    await record(entry('a', 'Other Alerts — High Risk', minutesAfter(2)));

    expect(signals.get('a')).toMatchObject({ callerId: EXAMPLE, riskLabel: 'High Risk' });
    expect(changes).toEqual([
      { kind: 'renamed', signalId: 'a', oldName: 'Example Alerts', newName: 'Other Alerts — High Risk', effect: 'kept_caller' },
    ]);
  });

  it('is not reported when only the label, case, spaces or dashes change', async () => {
    await record(entry('a', 'EXAMPLE-alerts — High Risk', minutesAfter(1)));

    expect(signals.get('a')).toMatchObject({ callerId: EXAMPLE, riskLabel: 'High Risk' });
    expect(changes).toEqual([]);
  });

  it('is blocked for buys by a test name, and by nothing else, until it is renamed back', async () => {
    await record(entry('a', TEST_NAME, minutesAfter(1)));
    expect(signals.get('a')).toMatchObject({ isTest: true, callerId: EXAMPLE });

    await record(entry('a', 'Example Alerts', minutesAfter(2)));
    expect(signals.get('a')).toMatchObject({ isTest: false, callerId: EXAMPLE });
    expect(changes).toMatchObject([{ effect: 'buys_blocked' }, { effect: 'buys_restored' }]);
  });

  it('is reported even if a later step fails, because a retry finds nothing new', async () => {
    tables = { ...tables, touchCallers: () => Promise.reject(new Error('lock timeout')) };

    await expect(record(entry('a', TEST_NAME, minutesAfter(1)))).rejects.toThrow('lock timeout');
    expect(changes).toMatchObject([{ effect: 'buys_blocked' }]);
  });

  it('is not reported before the new name is saved', async () => {
    tables = { ...tables, saveSignals: () => Promise.reject(new Error('lock timeout')) };

    await expect(record(entry('a', TEST_NAME, minutesAfter(1)))).rejects.toThrow('lock timeout');
    expect(changes).toEqual([]);
  });

  it.each([
    ['older than a stored one', minutesAfter(-30)],
    ['of the same time', NOW],
    ['without a readable time', null],
  ])('does not get its name from an entry %s', async (_label, occurredAt) => {
    await record(entry('a', TEST_NAME, occurredAt));

    expect(signals.get('a')).toMatchObject({ signalName: 'Example Alerts', isTest: false });
    expect(changes).toEqual([]);
  });

  it('gets the newest name in one read, whatever the order', async () => {
    await record(entry('a', 'Newest Name', minutesAfter(3)), entry('a', TEST_NAME, minutesAfter(2)));

    expect(signals.get('a')).toMatchObject({ signalName: 'Newest Name', isTest: false });
  });

  it('does not keep a name for good because its entry was dated in the future', async () => {
    await record(entry('a', 'Newer Name', new Date('2099-01-01T00:00:00Z')));
    newestEntries.set('a', new Date());
    vi.advanceTimersByTime(60_000);
    await record(entry('a', 'Newest Name', new Date()));

    expect(signals.get('a')?.signalName).toBe('Newest Name');
  });
});

describe('a row that a person changed', () => {
  const rowOf = (row: Partial<Signal>): Signal => ({
    signalId: 'a',
    signalName: 'Example Bot',
    riskLabel: null,
    isTest: false,
    callerId: 'chosen',
    ...row,
  });

  it('keeps its Caller, and still follows the name', async () => {
    signals.set('a', rowOf({}));
    await record(entry('a', 'Example Bot'));
    expect(signals.get('a')).toEqual(rowOf({}));

    await record(entry('a', 'Example Bot — High Risk', minutesAfter(1)));
    expect(signals.get('a')).toMatchObject({ riskLabel: 'High Risk', callerId: 'chosen' });
    expect(callers.size).toBe(0);
  });

  it('stays cleared, though its name says test', async () => {
    const cleared = rowOf({ signalName: 'Testing Example' });
    signals.set('a', cleared);
    await record(entry('a', 'Testing Example'));

    expect(signals.get('a')).toEqual(cleared);
  });

  it('stays blocked through a rename when a person blocked it under a real name', async () => {
    signals.set('a', rowOf({ isTest: true }));
    await record(entry('a', 'Other Name'));

    expect(signals.get('a')).toMatchObject({ signalName: 'Other Name', isTest: true, callerId: 'chosen' });
    expect(changes).toMatchObject([{ effect: 'still_blocked' }]);
  });

  it('gets nothing but a new time while its name is the same', async () => {
    const row = rowOf({});
    signals.set('a', row);
    await record(entry('a', 'Example Bot'), message('a', 'Some Author'));

    expect(signals.get('a')).toBe(row);
    expect(touched).toEqual(['a']);
  });
});
