/**
 * Keeps `caller_signals` up to date, from which database triggers give every
 * event its Caller. Call it before storing the events.
 *
 * Only entries name a signal: messages carry other names, so one that came
 * first would split a Caller in two. Until its first entry a signal has no row,
 * and its events have no Caller. A row that exists keeps its Caller, so a wrong
 * grouping can be corrected in the database.
 *
 * Every step is one statement that is safe to repeat. A Caller without signals
 * does no harm if a later step fails.
 */
import { identifyCaller, type CallerIdentity, type RiskLabel } from './callerIdentity.js';
import { isEntry, type IngestEvent } from './types.js';

/** One row of `caller_signals`. */
export interface Signal {
  readonly signalId: string;
  readonly signalName: string;
  readonly riskLabel: RiskLabel | null;
  /** Nothing is bought from it. With a Caller, their exits from it still count. */
  readonly isTest: boolean;
  /** Null only for a signal that was a test feed from the start, so that nobody can follow it. */
  readonly callerId: string | null;
}

export type Signals = ReadonlyMap<string, Signal>;

export interface NamedCaller {
  readonly id: string;
  readonly displayName: string;
}

/** By name key. */
export type CallersByName = ReadonlyMap<string, NamedCaller>;

export interface CallerTables {
  readSignals(signalIds: readonly string[]): Promise<Signals>;
  /** The time of each signal's newest stored entry. Leaves out signals without one. */
  readNewestEntryTimes(signalIds: readonly string[]): Promise<ReadonlyMap<string, Date>>;
  /** Keeps those that exist. */
  findOrCreateCallers(callers: readonly CallerIdentity[]): Promise<CallersByName>;
  /** Never changes the Caller of a signal that has a row. */
  saveSignals(signals: Signals): Promise<void>;
  /** Only notes that the signals were heard from, so that it cannot undo a correction made since they were read. */
  touchSignals(signals: Signals): Promise<void>;
  touchCallers(callerIds: readonly string[]): Promise<void>;
}

export type RenameEffect = 'kept_caller' | 'buys_blocked' | 'buys_restored' | 'still_blocked' | 'still_without_caller';

/** Something about a feed that a person should look at. */
export type FeedChange =
  | {
      readonly kind: 'added';
      readonly signalId: string;
      readonly signalName: string;
      /** Null for a test feed. */
      readonly callerName: string | null;
      /** The Caller's name still holds a risk label, so this may be a second row for a Caller we have. */
      readonly isLabelInCallerName: boolean;
    }
  | {
      readonly kind: 'renamed';
      readonly signalId: string;
      readonly oldName: string;
      readonly newName: string;
      readonly effect: RenameEffect;
    }
  /** It may be an exit, and nobody can tell whose. */
  | { readonly kind: 'message_from_unknown'; readonly signalId: string | null };

/** What the newest entry in one read says about its signal. */
interface NamedSignal {
  readonly signalId: string;
  readonly signalName: string;
  readonly identity: CallerIdentity;
  /** Null when the entry has no readable time, so that it cannot be newer than another. */
  readonly namedAt: Date | null;
}

const unique = (values: readonly (string | null)[]): string[] => [
  ...new Set(values.filter((value) => value !== null)),
];

/** A time in the future is a broken one: it would beat every later name. */
const notInFuture = (time: Date | null): Date | null => time && new Date(Math.min(time.getTime(), Date.now()));

const isNewer = (time: Date | null, than: Date | null | undefined): boolean =>
  time !== null && (!than || time.getTime() > than.getTime());

function toNamedSignals(events: readonly IngestEvent[]): Map<string, NamedSignal> {
  const newest = new Map<string, NamedSignal>();
  for (const { signalId, callerLabel, occurredAt, raw } of events) {
    const identity = isEntry(raw) ? identifyCaller(callerLabel) : null;
    if (signalId === null || callerLabel === null || !identity) continue;
    const namedAt = notInFuture(occurredAt);
    const other = newest.get(signalId);
    if (!other || isNewer(namedAt, other.namedAt)) {
      newest.set(signalId, { signalId, signalName: callerLabel, identity, namedAt });
    }
  }
  return newest;
}

/**
 * Saves what the events show about their signals. Returns the signals that have
 * a row, test feeds included. `onChanges` is called as soon as the changes are
 * saved: a later step can fail, and a retry finds nothing new to report.
 */
export async function recordSignals(
  tables: CallerTables,
  events: readonly IngestEvent[],
  onChanges: (changes: readonly FeedChange[]) => void
): Promise<ReadonlySet<string>> {
  const known = await tables.readSignals(unique(events.map(({ signalId }) => signalId)));
  const named = [...toNamedSignals(events).values()];
  const added = named.filter(({ signalId }) => !known.has(signalId));
  const callersByName = await tables.findOrCreateCallers(
    added.filter(({ identity }) => !identity.isTest).map(({ identity }) => identity)
  );
  const renamed = await withoutOldNames(
    tables,
    // The row already answers for its name, perhaps as a person corrected it.
    named.filter(({ signalId, signalName }) => known.has(signalId) && known.get(signalId)?.signalName !== signalName)
  );

  const updates = [
    ...added.flatMap((signal) => addSignal(signal, callersByName)),
    ...renamed.flatMap((signal) => renameSignal(signal, known.get(signal.signalId))),
  ];
  const saved = new Map(updates.map(({ signal }) => [signal.signalId, signal]));
  await tables.saveSignals(saved);
  const changes = updates.flatMap(({ change }) => (change ? [change] : []));
  if (changes.length > 0) onChanges(changes);

  const unchanged = new Map([...known].filter(([signalId]) => !saved.has(signalId)));
  await tables.touchSignals(unchanged);
  await tables.touchCallers(unique([...saved.values(), ...unchanged.values()].map(({ callerId }) => callerId)));
  return new Set([...known.keys(), ...saved.keys()]);
}

/** A catch-up reads old entries after new ones. */
async function withoutOldNames(tables: CallerTables, renamed: readonly NamedSignal[]): Promise<NamedSignal[]> {
  const newestStored = await tables.readNewestEntryTimes(renamed.map(({ signalId }) => signalId));
  return renamed.filter(({ signalId, namedAt }) => isNewer(namedAt, newestStored.get(signalId)));
}

interface SignalUpdate {
  readonly signal: Signal;
  readonly change: FeedChange | null;
}

function addSignal({ signalId, signalName, identity }: NamedSignal, callersByName: CallersByName): SignalUpdate[] {
  const { isTest, riskLabel, isLabelInName } = identity;
  const caller = isTest ? null : callersByName.get(identity.nameKey);
  if (caller === undefined) return [];
  return [
    {
      signal: { signalId, signalName, riskLabel, isTest, callerId: caller?.id ?? null },
      change: {
        kind: 'added',
        signalId,
        signalName,
        callerName: caller?.displayName ?? null,
        isLabelInCallerName: isLabelInName,
      },
    },
  ];
}

function renameSignal({ signalId, signalName, identity }: NamedSignal, before: Signal | undefined): SignalUpdate[] {
  if (!before) return [];
  const oldIdentity = identifyCaller(before.signalName);
  // A mark that the old name does not explain is a person's decision, so it stays.
  const isMarkedByHand = before.isTest && oldIdentity?.isTest !== true;
  const isTest = before.callerId === null || identity.isTest || isMarkedByHand;
  const signal: Signal = { signalId, signalName, riskLabel: identity.riskLabel, isTest, callerId: before.callerId };
  const isSameName = oldIdentity?.nameKey === identity.nameKey && before.isTest === isTest;
  return [
    {
      signal,
      change: isSameName
        ? null
        : {
            kind: 'renamed',
            signalId,
            oldName: before.signalName,
            newName: signalName,
            effect: renameEffect(before, signal),
          },
    },
  ];
}

function renameEffect(before: Signal, after: Signal): RenameEffect {
  if (after.callerId === null) return 'still_without_caller';
  if (after.isTest) return before.isTest ? 'still_blocked' : 'buys_blocked';
  return before.isTest ? 'buys_restored' : 'kept_caller';
}
