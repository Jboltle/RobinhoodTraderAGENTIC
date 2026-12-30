/**
 * What a stored RelayDesk event means for the trader (docs: spec 0002, "Judging
 * an event"). Pure, and makes no broker call, so one event never holds up the
 * next. The mapper reads the alert; this adds what only the stored event tells:
 * its age, its Caller and whether its feed is a test.
 */
import { validateTicker, type Callout, type OptionContract } from '../../shared/types.js';
import { RELAYDESK_ENTRY_EVENT, RelayDeskActivityItemSchema, readContractText } from '../../relaydesk/alert.js';
import type { RelayDeskActivityItem } from '../../relaydesk/alert.js';
import {
  isPossibleExit,
  mapRelayDeskAlertToCallout,
  type RelayDeskFailureCode,
  type RelayDeskVerdict,
} from '../../relaydesk/mapAlertToCallout.js';
import type { ExitReading, SoldTotal } from '../../relaydesk/messageReading.js';

const MS_PER_MINUTE = 60_000;
/** A buy older than this is never sent: its price is gone. */
export const LATE_AFTER_MS = 2 * MS_PER_MINUTE;
/** Our clock and RelayDesk's may differ this much. Anything dated further ahead has an unknown age. */
export const MAX_AHEAD_MS = MS_PER_MINUTE;

export interface StoredEvent {
  readonly id: string;
  /** RelayDesk's own time for the event. */
  readonly occurredAt: Date | null;
  readonly callerId: string | null;
  /** The feed has a test name now. With a Caller, it was renamed to one. */
  readonly isTest: boolean;
  /** Null once the payload was cleared. */
  readonly raw: unknown;
}

/** The contract an exit names, with what could not be read left out. Shown in the notice to its holders. */
export interface ExitContract {
  readonly symbol: string;
  readonly option?: Partial<OptionContract>;
}

type FailureCode = RelayDeskFailureCode | 'renamed_to_test' | 'invalid_time';

export type Verdict =
  | { readonly disposition: 'callout'; readonly parse: Callout }
  | { readonly disposition: 'not_callout'; readonly reason: string }
  | { readonly disposition: 'missed'; readonly reason: string }
  | {
      readonly disposition: 'failed';
      readonly code: FailureCode;
      readonly reason: string;
      /** Of an entry nobody could buy: a later exit that names only this ticker may mean it. Null for an exit. */
      readonly ticker: string | null;
      readonly exitContract: ExitContract | null;
    };

export interface Judgement {
  readonly verdict: Verdict;
  /** Its holders are told to check it when it is not sold by itself. */
  readonly isPossibleExit: boolean;
  readonly soldTotal: SoldTotal | null;
}

export function judge(event: StoredEvent, now: Date): Judgement {
  const mapped = mapRelayDeskAlertToCallout(event.raw);
  const item = RelayDeskActivityItemSchema.safeParse(event.raw).data;
  if (!item) return other(mappedFailure(mapped, null));

  if (event.isTest && event.callerId === null) {
    return other({ disposition: 'not_callout', reason: 'posted by a test feed' });
  }
  if (event.isTest && item.eventType === RELAYDESK_ENTRY_EVENT) {
    return other(entryFailure('renamed_to_test', 'the feed now has a test name, so nothing is bought from it', item));
  }
  // Before the date: a possible exit with any other code would tell its holders nothing.
  if (isPossibleExit(event.raw, mapped)) return judgeExit(event, mapped, item, now);

  const timeProblem = findTimeProblem(event.occurredAt, now);
  if (timeProblem !== null) return other(entryFailure('invalid_time', timeProblem, item));
  if (mapped.disposition === 'not_callout') return other({ disposition: 'not_callout', reason: mapped.reason });
  if (mapped.disposition === 'failed' || mapped.kind !== 'entry') return other(mappedFailure(mapped, item));
  return other(judgeAge(mapped.callout, event.occurredAt, now));
}

const other = (verdict: Verdict): Judgement => ({ verdict, isPossibleExit: false, soldTotal: null });

const isReadable = (time: Date | null): time is Date => time !== null && Number.isFinite(time.getTime());

function findTimeProblem(occurredAt: Date | null, now: Date): string | null {
  if (!isReadable(occurredAt)) return 'has no time we can read, so its age is unknown';
  return occurredAt.getTime() - now.getTime() > MAX_AHEAD_MS
    ? `is dated in the future (${occurredAt.toISOString()}), so its age is unknown`
    : null;
}

function judgeAge(callout: Callout, occurredAt: Date | null, now: Date): Verdict {
  const ageMs = isReadable(occurredAt) ? now.getTime() - occurredAt.getTime() : Infinity;
  if (ageMs <= LATE_AFTER_MS) return { disposition: 'callout', parse: callout };
  return {
    disposition: 'missed',
    reason: `reached the trader ${Math.round(ageMs / MS_PER_MINUTE)} minutes after it was posted, too late to buy at its price`,
  };
}

/**
 * Nothing is sold on a Caller's exit yet: matching one to the Caller's open
 * trade is a later step of the move to these tables. Until then every exit is
 * flagged, so that its holders are told instead of it being dropped.
 */
function judgeExit(event: StoredEvent, mapped: RelayDeskVerdict, item: RelayDeskActivityItem, now: Date): Judgement {
  const reading = mapped.disposition === 'callout' && mapped.kind !== 'entry' ? mapped : null;
  const exitContract = reading ? namedByReading(reading) : namedByItem(item);
  return {
    verdict: {
      disposition: 'failed',
      code: 'exit_unmatched',
      reason: exitReason(event, mapped, exitContract, now),
      ticker: null,
      exitContract,
    },
    isPossibleExit: true,
    soldTotal: reading?.soldTotal ?? null,
  };
}

function exitReason(event: StoredEvent, mapped: RelayDeskVerdict, named: ExitContract | null, now: Date): string {
  if (event.callerId === null) return 'possible exit from a feed that has no Caller yet, not traded';
  const timeProblem = findTimeProblem(event.occurredAt, now);
  if (timeProblem !== null) return `possible exit that ${timeProblem}, not traded`;
  if (mapped.disposition === 'failed') return mapped.reason;
  return `exit in ${named?.symbol ?? 'an unknown ticker'} that was not matched to a trade, not traded`;
}

function namedByReading({ target }: ExitReading): ExitContract {
  switch (target.kind) {
    case 'contract':
      return { symbol: target.ticker, option: target.option };
    case 'partial_contract':
      return { symbol: target.ticker, option: target.stated };
    case 'ticker':
      return { symbol: target.ticker };
  }
}

/** Null whenever the ticker is in doubt: then everyone holding something from this Caller is told. */
function namedByItem(item: RelayDeskActivityItem): ExitContract | null {
  const symbol = symbolOf(item);
  const contract = readContractText(item.contract);
  if (contract) {
    return symbol === null || symbol === contract.ticker ? { symbol: contract.ticker, option: contract.option } : null;
  }
  return symbol !== null && validateTicker(symbol) ? { symbol } : null;
}

function symbolOf({ symbol }: RelayDeskActivityItem): string | null {
  if (typeof symbol !== 'string') return null;
  return symbol.trim().toUpperCase() || null;
}

const entryFailure = (code: FailureCode, reason: string, item: RelayDeskActivityItem | null): Verdict => ({
  disposition: 'failed',
  code,
  reason,
  ticker: item && symbolOf(item),
  exitContract: null,
});

function mappedFailure(mapped: RelayDeskVerdict, item: RelayDeskActivityItem | null): Verdict {
  return mapped.disposition === 'failed'
    ? entryFailure(mapped.code, mapped.reason, item)
    : entryFailure('invalid_alert', 'the alert could not be read', item);
}
