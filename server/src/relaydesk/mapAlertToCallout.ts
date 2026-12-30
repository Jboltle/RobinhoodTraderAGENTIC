import { z } from 'zod';

import { CalloutSchema, optionLabel, type Callout, type RiskLabel } from '../shared/types.js';
import type { MessageDisposition } from '../trader/db.js';
import {
  RELAYDESK_ENTRY_EVENT,
  RELAYDESK_ENTRY_KIND,
  RELAYDESK_MANAGEMENT_REASON,
  RELAYDESK_MESSAGE_EVENT,
  RELAYDESK_MESSAGE_KIND,
  RELAYDESK_NEEDS_CORRECTION_STATE,
  RELAYDESK_RECAP_REASON,
  RELAYDESK_UNKNOWN_EVENT,
  RelayDeskActivityItemSchema,
  RelayDeskAlertSchema,
  RelayDeskMessageSchema,
  type RelayDeskActivityItem,
  type RelayDeskAlert,
} from './alert.js';
import type { ExitReading } from './messageReading.js';
import { readMessage } from './readMessage.js';

/** Structured fields are validated, not inferred, so no minConfidence setting may reject them. */
const STRUCTURED_CONFIDENCE = 1;

/** Reasons quote the payload, which has no length limit of its own. */
const MAX_REASON_LENGTH = 500;

/** Why an item failed. Stable: counts and filters key on these, not on the reason text. */
export type RelayDeskFailureCode =
  /** A missing, malformed or contradictory field: a real mapping failure. */
  | 'invalid_alert'
  /** RelayDesk itself says the item is wrong, however complete it looks. */
  | 'needs_correction'
  /** An entry that does not name its feed. It belongs to no Caller, so nobody can follow it and nobody may buy it. */
  | 'missing_caller'
  /** An entry that does not say which contract to buy. */
  | 'missing_contract'
  /** Labelled an entry, but not the way observed entries are. */
  | 'unrecognized_entry'
  /** Neither an entry nor a message. */
  | 'unsupported_event'
  /** A message that may announce a sale, but is conditional, negated, contradictory or unclear, or needs correction. */
  | 'exit_unmatched'
  /** RelayDesk says it is about a position the Caller holds, but we find no action in it. */
  | 'management_message';

/**
 * The verdict on one RelayDesk activity item. `missed` is absent: staleness is
 * the poller's call, not the mapper's. Nor does it name the Caller: that is on
 * the stored event, and the trader needs it to match an exit to an open trade.
 */
export type RelayDeskVerdict =
  | {
      readonly disposition: Extract<MessageDisposition, 'callout'>;
      readonly kind: 'entry';
      readonly callout: Callout;
      /** Carries the idempotency key and the event time, which a Callout does not. */
      readonly alert: RelayDeskAlert;
    }
  | (ExitReading & { readonly disposition: Extract<MessageDisposition, 'callout'> })
  | {
      readonly disposition: Extract<MessageDisposition, 'not_callout'>;
      readonly kind: 'average' | 'no_action';
      readonly reason: string;
    }
  | {
      readonly disposition: Extract<MessageDisposition, 'failed'>;
      readonly code: RelayDeskFailureCode;
      readonly reason: string;
    };

/**
 * Turn one raw RelayDesk activity item into a Callout, or say why it is not
 * one. Pure and synchronous: no LLM, no Jev, no I/O. Never throws on bad input.
 */
export function mapRelayDeskAlertToCallout(raw: unknown): RelayDeskVerdict {
  const item = RelayDeskActivityItemSchema.safeParse(raw);
  if (!item.success) return invalidAlert(item.error);

  const verdict = judgeItem(raw, item.data);
  return needsCorrection(item.data) ? refuseMarked(verdict, item.data) : verdict;
}

function judgeItem(raw: unknown, item: RelayDeskActivityItem): RelayDeskVerdict {
  if (item.eventType === RELAYDESK_ENTRY_EVENT) return judgeEntry(raw, item);
  if (isTextMessage(item)) return judgeMessage(raw, item);
  return failed('unsupported_event', `unsupported event type ${item.eventType ?? 'missing'}`);
}

const needsCorrection = ({ state }: RelayDeskActivityItem): boolean =>
  state?.trim().toLowerCase() === RELAYDESK_NEEDS_CORRECTION_STATE;

/** Nothing marked ever trades, but a possible exit keeps the code that asks holders to check it. */
const refuseMarked = (verdict: RelayDeskVerdict, item: RelayDeskActivityItem): RelayDeskVerdict =>
  mayBeExit(verdict, item)
    ? failed('exit_unmatched', 'RelayDesk marked this item as needing correction; possible exit, not traded')
    : failed('needs_correction', 'RelayDesk marked this item as needing correction');

/** Whether a verdict is about something that may have closed a position, so its holders must hear of it. */
export function isPossibleExit(raw: unknown, verdict: RelayDeskVerdict): boolean {
  const item = RelayDeskActivityItemSchema.safeParse(raw);
  return item.success && mayBeExit(verdict, item.data);
}

function mayBeExit(verdict: RelayDeskVerdict, { eventType }: RelayDeskActivityItem): boolean {
  if (verdict.disposition === 'callout') return verdict.kind !== 'entry';
  if (verdict.disposition === 'not_callout') return false;
  const isUnclassified = isAbsent(eventType) || eventType === RELAYDESK_UNKNOWN_EVENT;
  return verdict.code === 'exit_unmatched' || (verdict.code === 'unsupported_event' && !isUnclassified);
}

const isAbsent = (field: unknown): boolean => field === null || field === undefined;

const namesFeed = ({ signalName }: RelayDeskActivityItem): boolean =>
  !isAbsent(signalName) && !(typeof signalName === 'string' && signalName.trim() === '');

const isLabelledLikeObservedEntries = ({ kind, reasonCode }: RelayDeskActivityItem): boolean =>
  kind === RELAYDESK_ENTRY_KIND && isAbsent(reasonCode);

/** No message has carried a structured symbol or contract. One that does may be an exit we'd misread from its text. */
const isTextMessage = ({ kind, eventType, symbol, contract }: RelayDeskActivityItem): boolean =>
  kind === RELAYDESK_MESSAGE_KIND && eventType === RELAYDESK_MESSAGE_EVENT && isAbsent(symbol) && isAbsent(contract);

function judgeEntry(raw: unknown, item: RelayDeskActivityItem): RelayDeskVerdict {
  // First, whatever else is wrong: the operator is alerted by this code, and later exits in the ticker depend on it.
  if (!namesFeed(item)) {
    return failed('missing_caller', 'entry does not name its feed, so it belongs to no Caller and nobody may buy it');
  }

  if (!isLabelledLikeObservedEntries(item)) {
    const { kind, reasonCode } = item;
    return failed('unrecognized_entry', `entry has kind ${kind ?? 'none'} and reason code ${reasonCode ?? 'none'}`);
  }

  if (isAbsent(item.contract)) {
    const subject = typeof item.symbol === 'string' ? `entry for ${item.symbol}` : 'entry';
    return failed('missing_contract', `${subject} names no contract, so it does not say what to buy`);
  }

  const alert = RelayDeskAlertSchema.safeParse(raw);
  if (!alert.success) return invalidAlert(alert.error);

  const callout = CalloutSchema.safeParse(toEntryCallout(alert.data));
  if (!callout.success) return invalidAlert(callout.error);

  return { disposition: 'callout', kind: 'entry', callout: callout.data, alert: alert.data };
}

function judgeMessage(raw: unknown, { reasonCode }: RelayDeskActivityItem): RelayDeskVerdict {
  const message = RelayDeskMessageSchema.safeParse(raw);
  if (!message.success) return invalidAlert(message.error);

  const reading = readMessage({
    text: message.data.messagePreview,
    occurredAt: new Date(message.data.occurredAt),
    isTruncated: message.data.messagePreviewTruncated,
    isRecap: reasonCode === RELAYDESK_RECAP_REASON,
  });
  switch (reading.kind) {
    case 'trim':
    case 'full_exit':
    case 'close_or_trim':
      return { disposition: 'callout', ...reading };
    case 'average':
      return {
        disposition: 'not_callout',
        kind: 'average',
        reason: 'the Caller averaged into a position; never copied',
      };
    case 'unclear':
      return failed('exit_unmatched', `message ${reading.problem}; possible exit, not traded`);
    case 'no_action':
      // Our patterns may not know the wording, so a message RelayDesk files under positions is never dropped silently.
      return reasonCode === RELAYDESK_MANAGEMENT_REASON
        ? failed(
            'management_message',
            'message about a position the Caller already holds, with no action we can read; possible exit, not traded'
          )
        : { disposition: 'not_callout', kind: 'no_action', reason: 'message that announces no trade' };
  }
}

const contractLabel = ({ contract }: RelayDeskAlert): string => `${contract.ticker} ${optionLabel(contract.option)}`;

function toEntryCallout(alert: RelayDeskAlert): z.input<typeof CalloutSchema> {
  const { ticker, option } = alert.contract;
  const limitPrice = alert.alertPrice ?? null;
  const riskLabel = readRiskLabel(alert.signalName);
  const price = limitPrice === null ? 'with no stated price' : `at $${limitPrice}`;
  return {
    isCallout: true,
    assetType: 'option',
    action: 'buy',
    isAddition: false,
    ticker,
    orderType: 'limit',
    limitPrice,
    ...(limitPrice === null && { unpriced: true as const }),
    sizeHint: null,
    positionSize: null,
    option,
    isRisky: riskLabel !== null,
    riskLabel,
    confidence: STRUCTURED_CONFIDENCE,
    rationale: `RelayDesk entry from ${alert.signalName}: ${contractLabel(alert)} ${price}`,
  };
}

/** The feed's name is the only place RelayDesk states the risk. */
function readRiskLabel(feedName: string): RiskLabel | null {
  if (/\bhigh[\s-]+risk\b/i.test(feedName)) return 'High Risk';
  return /\bspeculative\b/i.test(feedName) ? 'Speculative' : null;
}

const failed = (code: RelayDeskFailureCode, reason: string): RelayDeskVerdict => ({
  disposition: 'failed',
  code,
  reason: reason.slice(0, MAX_REASON_LENGTH),
});

const invalidAlert = (error: z.ZodError): RelayDeskVerdict => failed('invalid_alert', z.prettifyError(error));
