/**
 * Keeps `caller_signals` up to date, from which a database trigger gives every
 * new event its Caller. Call it before storing the events.
 *
 * Only entries name a signal: messages carry other names, so one that came
 * first would split a Caller in two. Until its first entry a signal has no row,
 * and its events are stored without a Caller. A row that exists keeps its
 * Caller, so a wrong grouping can be corrected in the database.
 *
 * Every step is one statement that is safe to repeat. A Caller without signals
 * does no harm if a later step fails.
 */
import { identifyCaller, type CallerIdentity } from './callerIdentity.js';
import type { SignalRisk } from './schema.js';
import { isEntry, type IngestEvent } from './types.js';

/** One row of `caller_signals`. */
export interface Signal {
  readonly signalId: string;
  readonly signalName: string;
  readonly riskLabel: SignalRisk | null;
  readonly isTest: boolean;
  /** Null only for a test feed, so that nobody can follow it. */
  readonly callerId: string | null;
}

export type Signals = ReadonlyMap<string, Signal>;
/** Caller ids by name key. */
export type CallersByName = ReadonlyMap<string, string>;

export interface CallerTables {
  readSignals(signalIds: readonly string[]): Promise<Signals>;
  /** Keeps those that exist. Returns the id of each. */
  findOrCreateCallers(callers: readonly CallerIdentity[]): Promise<CallersByName>;
  saveSignals(signals: Signals): Promise<void>;
  /** Only notes that the signals were heard from, so that it cannot undo a correction made since they were read. */
  touchSignals(signals: Signals): Promise<void>;
  touchCallers(callerIds: readonly string[]): Promise<void>;
}

/** What an entry says about its signal. */
interface NamedSignal {
  readonly signalId: string;
  readonly signalName: string;
  readonly identity: CallerIdentity;
}

/** A signal whose entries now carry another Caller's name, or a test feed's. */
export interface RenamedSignal {
  readonly signalId: string;
  readonly oldName: string;
  readonly newName: string;
  /** Has no Caller now. If false, it kept the one it had. */
  readonly isTest: boolean;
}

export interface RecordedSignals {
  /** The signals that have a row, test feeds included. */
  readonly signalIds: ReadonlySet<string>;
  readonly renamed: readonly RenamedSignal[];
}

const unique = (values: readonly (string | null)[]): string[] => [
  ...new Set(values.filter((value) => value !== null)),
];

function toNamedSignals(events: readonly IngestEvent[]): NamedSignal[] {
  return events.flatMap(({ signalId, callerLabel, raw }) => {
    const identity = isEntry(raw) ? identifyCaller(callerLabel) : null;
    return signalId !== null && callerLabel !== null && identity ? [{ signalId, signalName: callerLabel, identity }] : [];
  });
}

/** Saves what the events show about their signals. */
export async function recordSignals(tables: CallerTables, events: readonly IngestEvent[]): Promise<RecordedSignals> {
  const known = await tables.readSignals(unique(events.map(({ signalId }) => signalId)));
  const named = toNamedSignals(events);
  const callersByName = await tables.findOrCreateCallers(
    named.filter(({ signalId, identity }) => !known.has(signalId) && !identity.isTest).map(({ identity }) => identity)
  );
  const changed = toChangedSignals(named, known, callersByName);
  const unchanged = new Map([...known].filter(([signalId]) => !changed.has(signalId)));

  await tables.saveSignals(changed);
  await tables.touchSignals(unchanged);
  await tables.touchCallers(unique([...changed.values(), ...unchanged.values()].map(({ callerId }) => callerId)));
  return {
    signalIds: new Set([...known.keys(), ...changed.keys()]),
    renamed: [...changed.values()].flatMap((signal) => toRenamed(known.get(signal.signalId), signal)),
  };
}

function toRenamed(before: Signal | undefined, { signalId, signalName, isTest }: Signal): RenamedSignal[] {
  if (!before || identifyCaller(before.signalName)?.nameKey === identifyCaller(signalName)?.nameKey) return [];
  return [{ signalId, oldName: before.signalName, newName: signalName, isTest }];
}

function toChangedSignals(named: readonly NamedSignal[], known: Signals, callersByName: CallersByName): Signals {
  const changed = new Map<string, Signal>();
  for (const { signalId, signalName, identity } of named) {
    const signal = changed.get(signalId) ?? known.get(signalId);
    // The row already answers for this name, perhaps as a person corrected it.
    if (signal?.signalName === signalName) continue;

    // Once a test feed, always one: only a person may decide that it can be traded.
    const isTest = identity.isTest || signal?.isTest === true;
    const callerId = isTest ? null : (signal?.callerId ?? callersByName.get(identity.nameKey) ?? null);
    if (isTest || callerId !== null) {
      changed.set(signalId, { signalId, signalName, riskLabel: identity.riskLabel, isTest, callerId });
    }
  }
  return changed;
}
