import type { Callout, ExitPortion } from '../../shared/types.js';
import type { DiscordEnvelope } from '../../shared/types.js';
import { mapRelayDeskAlertToCallout, type RelayDeskVerdict } from '../../relaydesk/mapAlertToCallout.js';
import type { ExitReading } from '../../relaydesk/messageReading.js';
import { isSoldOut } from '../../relaydesk/messageReading.js';
import type { MessageDisposition } from '../db.js';

const RELAYDESK_CHANNEL = 'relaydesk';

/** One line for the activity feed from a stored RelayDesk payload. */
export function relayDeskPreview(raw: Record<string, unknown>): string {
  const preview = raw.messagePreview;
  if (typeof preview === 'string' && preview.trim() !== '') return preview.trim();
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : null;
  const signalName = typeof raw.signalName === 'string' ? raw.signalName : null;
  const eventType = typeof raw.eventType === 'string' ? raw.eventType : 'alert';
  const head = [signalName, symbol, eventType].filter(Boolean).join(' · ');
  return head || 'RelayDesk alert';
}

export function relayDeskEnvelope(input: {
  externalId: string;
  occurredAt: Date | null;
  capturedAt: Date;
  callerId: string | null;
  callerName: string;
  raw: Record<string, unknown>;
}): DiscordEnvelope {
  const at = (input.occurredAt ?? input.capturedAt).toISOString();
  return {
    messageId: input.externalId,
    channelId: RELAYDESK_CHANNEL,
    channelName: 'RelayDesk',
    guildId: null,
    authorId: input.callerId ?? '',
    authorName: input.callerName,
    authorAvatarUrl: null,
    content: relayDeskPreview(input.raw),
    embeds: [],
    timestamp: at,
    replyToMessageId: null,
  };
}

function exitPortionOf(verdict: ExitReading): ExitPortion | undefined {
  if (verdict.kind === 'full_exit') return { kind: 'all' };
  if (verdict.soldTotal && isSoldOut(verdict.soldTotal)) return { kind: 'all' };
  return undefined;
}

function exitToCallout(verdict: ExitReading, rationale: string): Callout {
  const ticker =
    verdict.target.kind === 'ticker'
      ? verdict.target.ticker
      : verdict.target.ticker;
  const option = verdict.target.kind === 'contract' ? verdict.target.option : null;
  return {
    isCallout: true,
    assetType: 'option',
    action: 'sell',
    isAddition: false,
    ticker,
    option,
    tickerOnlyExit: verdict.target.kind === 'ticker' ? true : undefined,
    orderType: 'market',
    limitPrice: null,
    sizeHint: null,
    positionSize: null,
    confidence: 1,
    rationale,
    exitPortion: exitPortionOf(verdict),
  };
}

/** Structured mapper output the options pipeline can execute. */
export function relayDeskVerdictToCallout(mapped: RelayDeskVerdict): Callout | null {
  if (mapped.disposition !== 'callout') return null;
  if (mapped.kind === 'entry') return mapped.callout;
  return exitToCallout(mapped, `RelayDesk ${mapped.kind}`);
}

export function mapIngestEvent(raw: Record<string, unknown>): RelayDeskVerdict {
  return mapRelayDeskAlertToCallout(raw);
}

export interface IngestParsedVerdict {
  readonly status: Exclude<MessageDisposition, 'recap'>;
  readonly callout: Callout | null;
  readonly parseError: string | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
}

export function ingestParsedVerdict(mapped: RelayDeskVerdict): IngestParsedVerdict {
  if (mapped.disposition === 'callout') {
    const callout = relayDeskVerdictToCallout(mapped);
    if (!callout) {
      return {
        status: 'failed',
        callout: null,
        parseError: null,
        failureCode: 'invalid_alert',
        failureReason: 'RelayDesk exit could not be turned into a trade',
      };
    }
    return { status: 'callout', callout, parseError: null, failureCode: null, failureReason: null };
  }
  if (mapped.disposition === 'not_callout') {
    return { status: 'not_callout', callout: null, parseError: null, failureCode: null, failureReason: mapped.reason };
  }
  return {
    status: 'failed',
    callout: null,
    parseError: null,
    failureCode: mapped.code,
    failureReason: mapped.reason,
  };
}