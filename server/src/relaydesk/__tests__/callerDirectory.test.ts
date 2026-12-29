import { beforeEach, describe, expect, it } from 'vitest';

import { recordSignals, type CallerTables, type RecordedSignals, type Signal } from '../callerDirectory.js';
import type { IngestEvent } from '../types.js';
import { NOW } from './activityItems.js';

let signals: Map<string, Signal>;
let callers: Map<string, string>;
let touched: string[];

const tables: CallerTables = {
  readSignals: async (signalIds) => new Map([...signals].filter(([signalId]) => signalIds.includes(signalId))),
  findOrCreateCallers: async (identities) => {
    for (const { nameKey } of identities) if (!callers.has(nameKey)) callers.set(nameKey, `id of ${nameKey}`);
    return callers;
  },
  saveSignals: async (changed) => changed.forEach((signal, signalId) => signals.set(signalId, signal)),
  touchSignals: async (unchanged) => void touched.push(...unchanged.keys()),
  touchCallers: async () => undefined,
};

const eventOf = (signalId: string | null, callerLabel: string | null, eventType: string, kind = 'signal'): IngestEvent => ({
  externalId: `${signalId}-${eventType}`,
  occurredAt: NOW,
  signalId,
  callerLabel,
  raw: { kind, eventType, signalId, signalName: callerLabel },
});
const entry = (signalId: string | null, name: string | null): IngestEvent => eventOf(signalId, name, 'entry');
const message = (signalId: string, name: string): IngestEvent =>
  eventOf(signalId, name, 'source_message', 'source_observation');

const record = (...events: IngestEvent[]): Promise<RecordedSignals> => recordSignals(tables, events);

const EXAMPLE = 'id of examplealerts';

beforeEach(() => {
  signals = new Map();
  callers = new Map();
  touched = [];
});

describe('recordSignals', () => {
  it('gives every risk feed of a Caller the same Caller, and each its own label', async () => {
    await record(entry('a', 'Example Alerts'), entry('b', 'Example Alerts — High Risk'), entry('c', 'Example Alerts — Speculative'));

    expect([...callers.keys()]).toEqual(['examplealerts']);
    expect([...signals.values()]).toEqual([
      { signalId: 'a', signalName: 'Example Alerts', riskLabel: null, isTest: false, callerId: EXAMPLE },
      { signalId: 'b', signalName: 'Example Alerts — High Risk', riskLabel: 'High Risk', isTest: false, callerId: EXAMPLE },
      { signalId: 'c', signalName: 'Example Alerts — Speculative', riskLabel: 'Speculative', isTest: false, callerId: EXAMPLE },
    ]);
  });

  it('gives a test feed no Caller', async () => {
    await expect(record(entry('t', 'Example Alerts (Testing)'))).resolves.toEqual({ signalIds: new Set(['t']), renamed: [] });

    expect(callers.size).toBe(0);
    expect(signals.get('t')).toMatchObject({ isTest: true, callerId: null });
  });

  it.each([[['Example Alerts', 'Example Alerts (Testing)']], [['Example Alerts (Testing)', 'Example Alerts']]])(
    'keeps a signal that was ever a test feed one, in the same fetch and later: %j',
    async (names) => {
      await record(...names.map((name) => entry('a', name)));
      expect(signals.get('a')).toMatchObject({ isTest: true, callerId: null });

      await record(entry('a', 'Example Alerts'));
      expect(signals.get('a')).toMatchObject({ isTest: true, callerId: null });
    }
  );

  it('keeps the Caller of a signal that gets another name, and reports it once', async () => {
    await record(entry('a', 'Example Alerts'), entry('b', 'Other Alerts'));
    const { renamed } = await record(entry('a', 'Other Alerts — High Risk'));

    expect(renamed).toEqual([{ signalId: 'a', oldName: 'Example Alerts', newName: 'Other Alerts — High Risk', isTest: false }]);
    expect(signals.get('a')).toMatchObject({ callerId: EXAMPLE, riskLabel: 'High Risk' });
    await expect(record(entry('a', 'Other Alerts — High Risk'))).resolves.toMatchObject({ renamed: [] });
  });

  it('reports no new name when only the label, case, spaces or dashes change', async () => {
    await record(entry('a', 'Example Alerts'));

    await expect(record(entry('a', 'EXAMPLE-alerts — High Risk'))).resolves.toMatchObject({ renamed: [] });
    expect(signals.get('a')).toMatchObject({ callerId: EXAMPLE, riskLabel: 'High Risk' });
  });

  it('takes the Caller away when a real signal turns into a test feed, and reports it', async () => {
    await record(entry('a', 'Example Alerts'));
    await expect(record(entry('a', 'Example Alerts (Testing)'))).resolves.toMatchObject({
      renamed: [{ signalId: 'a', isTest: true }],
    });

    expect(signals.get('a')).toMatchObject({ isTest: true, callerId: null });
  });

  it.each(['Some Author', 'Example Alerts'])('takes no name from a message, known or not: %s', async (name) => {
    await record(entry('a', 'Example Alerts'));
    await expect(record(message('b', name))).resolves.toEqual({ signalIds: new Set(), renamed: [] });

    expect([...signals.keys()]).toEqual(['a']);
    expect([...callers.keys()]).toEqual(['examplealerts']);
  });

  it('names a signal by its entry, whatever its messages say before, beside or after it', async () => {
    await record(message('b', 'Some Author'));
    await record(message('b', 'Some Author'), entry('b', 'Example Alerts — High Risk'), message('b', 'Some Author'));
    await record(message('b', 'Some Author'));

    expect(signals.get('b')).toMatchObject({ signalName: 'Example Alerts — High Risk', callerId: EXAMPLE });
    expect([...callers.keys()]).toEqual(['examplealerts']);
  });

  it('keeps a Caller corrected in the database, and still follows the name', async () => {
    const corrected: Signal = { signalId: 'a', signalName: 'Example Bot', riskLabel: null, isTest: false, callerId: 'corrected' };
    signals.set('a', corrected);
    await record(entry('a', 'Example Bot'));
    expect(signals.get('a')).toEqual(corrected);

    await record(entry('a', 'Example Bot — High Risk'));
    expect(signals.get('a')).toMatchObject({ riskLabel: 'High Risk', callerId: 'corrected' });
    expect(callers.size).toBe(0);
  });

  it('keeps a feed that a person cleared, though its name says test', async () => {
    const cleared: Signal = { signalId: 'a', signalName: 'Testing Example', riskLabel: null, isTest: false, callerId: 'cleared' };
    signals.set('a', cleared);
    await record(entry('a', 'Testing Example'));

    expect(signals.get('a')).toEqual(cleared);
  });

  it('writes nothing but the time for a signal that has not changed', async () => {
    await record(entry('a', 'Example Alerts'));
    const before = signals.get('a');
    await record(entry('a', 'Example Alerts'), message('a', 'Some Author'));

    expect(signals.get('a')).toBe(before);
    expect(touched).toEqual(['a']);
  });

  it('has no row for an entry without a name or without a signal', async () => {
    await expect(record(entry('a', null), entry(null, 'Example Alerts'))).resolves.toEqual({ signalIds: new Set(), renamed: [] });

    expect(signals.size).toBe(0);
  });
});
