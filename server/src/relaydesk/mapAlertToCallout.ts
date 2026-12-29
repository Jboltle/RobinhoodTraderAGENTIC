import { z } from 'zod';

import { CalloutSchema, optionLabel, type Callout } from '../shared/types.js';
import type { MessageDisposition } from '../trader/db.js';
import {
  RELAYDESK_ENTRY_EVENT,
  RELAYDESK_MANAGEMENT_REASON,
  RelayDeskActivityItemSchema,
  RelayDeskAlertSchema,
  type RelayDeskAlert,
} from './alert.js';

/** Structured fields are validated, not inferred, so no minConfidence setting may reject them. */
const STRUCTURED_CONFIDENCE = 1;

/** Why an item failed. Stable: counts and filters key on these, not on the reason text. */
export type RelayDeskFailureCode =
  /** A missing, malformed or contradictory field: a real mapping failure. */
  | 'invalid_alert'
  /** Names a contract under an event type we do not map. */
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

  const { eventType, reasonCode, contract } = item.data;
  // Before the entry check, so a management item can never trade whatever its event type.
  if (reasonCode === RELAYDESK_MANAGEMENT_REASON) {
    return failed('management_message', 'message about a position the Caller already holds; possible exit, not traded');
  }
  if (eventType !== RELAYDESK_ENTRY_EVENT) return judgeNonEntry(eventType, contract);

  const alert = RelayDeskAlertSchema.safeParse(raw);
  if (!alert.success) return invalidAlert(alert.error);

  const callout = CalloutSchema.safeParse(toEntryCallout(alert.data));
  if (!callout.success) return invalidAlert(callout.error);

  return { disposition: 'callout', callout: callout.data, alert: alert.data };
}

/**
 * An item that names a contract without being an entry is probably an exit or
 * trim, whose shape no capture has confirmed. It fails visibly: filed as
 * chatter, a follower would be left holding with no trace of why.
 */
function judgeNonEntry(eventType: string | null | undefined, contract: unknown): RelayDeskVerdict {
  const label = eventType ?? 'missing';
  if (contract === null || contract === undefined) {
    return { disposition: 'not_callout', reason: `event type ${label} names no contract` };
  }
  return failed('unsupported_event', `unsupported event type ${label} names a contract`);
}

function toEntryCallout(alert: RelayDeskAlert): z.input<typeof CalloutSchema> {
  const { ticker, option } = alert.contract;
  const limitPrice = alert.alertPrice ?? null;
  const caller = alert.signalName ?? alert.signalId;
  const price = limitPrice === null ? 'at market' : `at $${limitPrice}`;
  return {
    isCallout: true,
    assetType: 'option',
    action: 'buy',
    isAddition: false,
    ticker,
    orderType: limitPrice === null ? 'market' : 'limit',
    limitPrice,
    sizeHint: null,
    positionSize: null,
    option,
    confidence: STRUCTURED_CONFIDENCE,
    rationale: `RelayDesk entry from ${caller}: ${ticker} ${optionLabel(option)} ${price}`,
  };
}

const failed = (code: RelayDeskFailureCode, reason: string): RelayDeskVerdict => ({
  disposition: 'failed',
  code,
  reason,
});

const invalidAlert = (error: z.ZodError): RelayDeskVerdict => failed('invalid_alert', z.prettifyError(error));
