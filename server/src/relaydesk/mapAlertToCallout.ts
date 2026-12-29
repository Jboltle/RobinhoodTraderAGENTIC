import { z } from 'zod';

import { CalloutSchema, optionLabel, type Callout } from '../shared/types.js';
import type { MessageDisposition } from '../trader/db.js';
import {
  RELAYDESK_COMMENTARY_EVENT,
  RELAYDESK_ENTRY_EVENT,
  RELAYDESK_ENTRY_KIND,
  RELAYDESK_MANAGEMENT_REASON,
  RelayDeskActivityItemSchema,
  RelayDeskAlertSchema,
  type RelayDeskActivityItem,
  type RelayDeskAlert,
} from './alert.js';

/** Structured fields are validated, not inferred, so no minConfidence setting may reject them. */
const STRUCTURED_CONFIDENCE = 1;

/** Reasons quote the payload, which has no length limit of its own. */
const MAX_REASON_LENGTH = 500;

/** Why an item failed. Stable: counts and filters key on these, not on the reason text. */
export type RelayDeskFailureCode =
  /** A missing, malformed or contradictory field: a real mapping failure. */
  | 'invalid_alert'
  /** A readable entry that states no price. Traded, it would be a market order with no cap. */
  | 'missing_price'
  /** Labelled an entry, but not the way observed entries are. */
  | 'unrecognized_entry'
  /** Neither an entry nor plain commentary: a possible exit or trim. */
  | 'unsupported_event'
  /** About a position the Caller already holds: a possible exit, often just an update. */
  | 'management_message';

/**
 * The verdict on one RelayDesk activity item. `missed` is absent: staleness is
 * the poller's call, not the mapper's.
 */
export type RelayDeskVerdict =
  | {
      readonly disposition: Extract<MessageDisposition, 'callout'>;
      readonly callout: Callout;
      /** Carries the idempotency key and the Caller, which a Callout does not. */
      readonly alert: RelayDeskAlert;
    }
  | {
      readonly disposition: Extract<MessageDisposition, 'not_callout'>;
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

  // Before the entry check, so a management item can never trade whatever its event type.
  if (item.data.reasonCode === RELAYDESK_MANAGEMENT_REASON) {
    return failed('management_message', 'message about a position the Caller already holds; possible exit, not traded');
  }
  if (item.data.eventType !== RELAYDESK_ENTRY_EVENT) return judgeNonEntry(item.data);
  if (!isLabelledLikeObservedEntries(item.data)) {
    const { kind, reasonCode } = item.data;
    return failed('unrecognized_entry', `entry has kind ${kind ?? 'none'} and reason code ${reasonCode ?? 'none'}`);
  }

  const alert = RelayDeskAlertSchema.safeParse(raw);
  if (!alert.success) return invalidAlert(alert.error);

  const { alertPrice } = alert.data;
  if (alertPrice === null || alertPrice === undefined) {
    return failed('missing_price', `entry for ${contractLabel(alert.data)} states no price`);
  }

  const callout = CalloutSchema.safeParse(toEntryCallout(alert.data, alertPrice));
  if (!callout.success) return invalidAlert(callout.error);

  return { disposition: 'callout', callout: callout.data, alert: alert.data };
}

const isAbsent = (field: unknown): boolean => field === null || field === undefined;

const isLabelledLikeObservedEntries = ({ kind, reasonCode }: RelayDeskActivityItem): boolean =>
  kind === RELAYDESK_ENTRY_KIND && isAbsent(reasonCode);

/**
 * Only commentary that names nothing tradable is chatter. No capture has shown
 * what an exit or trim looks like, so anything else fails visibly: filed as
 * chatter, it would leave a follower holding with no trace of why.
 */
function judgeNonEntry({ eventType, symbol, contract }: RelayDeskActivityItem): RelayDeskVerdict {
  if (eventType === RELAYDESK_COMMENTARY_EVENT && isAbsent(symbol) && isAbsent(contract)) {
    return { disposition: 'not_callout', reason: 'commentary that names no symbol or contract' };
  }
  return failed('unsupported_event', `unsupported event type ${eventType ?? 'missing'}`);
}

const contractLabel = ({ contract }: RelayDeskAlert): string => `${contract.ticker} ${optionLabel(contract.option)}`;

function toEntryCallout(alert: RelayDeskAlert, limitPrice: number): z.input<typeof CalloutSchema> {
  const { ticker, option } = alert.contract;
  const caller = alert.signalName ?? alert.signalId;
  return {
    isCallout: true,
    assetType: 'option',
    action: 'buy',
    isAddition: false,
    ticker,
    orderType: 'limit',
    limitPrice,
    sizeHint: null,
    positionSize: null,
    option,
    confidence: STRUCTURED_CONFIDENCE,
    rationale: `RelayDesk entry from ${caller}: ${contractLabel(alert)} at $${limitPrice}`,
  };
}

const failed = (code: RelayDeskFailureCode, reason: string): RelayDeskVerdict => ({
  disposition: 'failed',
  code,
  reason: reason.slice(0, MAX_REASON_LENGTH),
});

const invalidAlert = (error: z.ZodError): RelayDeskVerdict => failed('invalid_alert', z.prettifyError(error));
