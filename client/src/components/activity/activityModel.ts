/**
 * What one callout became for the viewed account: the inbox tab it falls
 * under, its state badge, and the sentence explaining it.
 */
import type { CalloutItem, Decision, RejectionCode } from '../../lib/api'
import type { CallerSelection } from '../../lib/book'
import { isShownToFollower } from '../../lib/following'
import { contractText, orderStateLabel, type OrderStateLabel } from '../TradesTable'

export type ActivityCategory = 'trades' | 'attention' | 'not_traded' | 'other'

export interface ActivityItem {
  callout: CalloutItem
  /** Null when the pipeline recorded nothing for this account. */
  decision: Decision | null
  category: ActivityCategory
}

export type ActivityTab = 'all' | ActivityCategory

export const TAB_LABELS: Record<ActivityTab, string> = {
  all: 'All',
  trades: 'Trades',
  attention: 'Needs attention',
  not_traded: 'Did not trade',
  other: 'Other',
}

export const TAB_ORDER: readonly ActivityTab[] = [
  'all',
  'trades',
  'attention',
  'not_traded',
  'other',
]

export const REASON_LABELS: Record<RejectionCode, string> = {
  parse_failed: 'Could not read',
  not_callout: 'Not a callout',
  missing_contract: 'Contract missing',
  invalid_sizing: 'Unusable size',
  low_confidence: 'Low confidence',
  parse_inconsistent: 'Unclear callout',
  ticker_blocked: 'Ticker blocked',
  ticker_not_allowed: 'Ticker not allowed',
  lotto_blocked: 'Lottos off',
  ticker_invalid: 'Unknown ticker',
  price_mismatch: 'Price mismatch',
  own_targets: 'Using your targets',
  ambiguous_exit: 'Unclear exit',
  broker_unavailable: 'Broker disconnected',
  outside_market_hours: 'Market closed',
  daily_cap_reached: 'Daily trade cap',
  cooldown_active: 'Cooldown',
  insufficient_capital: 'Not enough buying power',
  futures_not_enabled: 'Futures off',
  daily_loss_limit: 'Daily loss limit',
  execution_error: 'Order failed',
}

export function categorize(
  callout: Pick<CalloutItem, 'parseStatus'>,
  decision: Decision | null,
): ActivityCategory {
  if (decision === null) {
    if (callout.parseStatus === 'not_callout') return 'other'
    // Unread text can hide an exit from a position this account still has.
    return callout.parseStatus === 'failed' ? 'attention' : 'not_traded'
  }
  switch (decision.kind) {
    case 'submitted':
      return hasEndedUnfilled(decision) ? 'not_traded' : 'trades'
    case 'max_loss_exit':
      return 'trades'
    case 'pending_approval':
    case 'parser_error':
      return 'attention'
    case 'execution_failed':
    case 'risk_rejected':
    case 'rejected':
    case 'missed':
      return 'not_traded'
    case 'not_callout':
      return 'other'
  }
}

/** Cancelled or refused by the broker with nothing bought or sold. */
const hasEndedUnfilled = ({ order }: Decision): boolean =>
  orderStateLabel(order).tone === 'loss' && !order?.filledQuantity

export function buildActivity(
  callouts: readonly CalloutItem[],
  decisionByMessageId: ReadonlyMap<string, Decision>,
): ActivityItem[] {
  return callouts.map((callout) => {
    const decision = decisionByMessageId.get(callout.messageId) ?? null
    return { callout, decision, category: categorize(callout, decision) }
  })
}

export function isInScope(
  { callout }: ActivityItem,
  scope: CallerSelection,
  followedCallerIds: readonly string[] | null,
): boolean {
  if (scope === 'all') return true
  if (scope === 'following') return isShownToFollower(callout.authorId, followedCallerIds)
  return callout.authorId === scope.authorId
}

/** Case-insensitive match on what the row and its drawer show. */
export function matchesSearch(item: ActivityItem, search: string): boolean {
  const needle = search.trim().toLowerCase()
  if (needle === '') return true
  const { callout, decision } = item
  return [callout.authorName, callout.content, activityContract(item), decision?.reason]
    .some((text) => text?.toLowerCase().includes(needle))
}

export const activityContract = ({ decision }: ActivityItem): string =>
  decision ? contractText(decision) : '—'

export const activitySide = ({ callout, decision }: ActivityItem): 'buy' | 'sell' | null =>
  decision?.order?.side ?? decision?.action ?? callout.parse?.action ?? null

export function activityState({ callout, decision }: ActivityItem): OrderStateLabel {
  if (decision === null) {
    if (callout.parseStatus === 'failed') return { text: 'not read', tone: 'loss' }
    return { text: callout.parseStatus === 'not_callout' ? 'not a callout' : 'not traded', tone: 'muted' }
  }
  switch (decision.kind) {
    case 'submitted':
      return orderStateLabel(decision.order)
    case 'max_loss_exit':
      return { text: 'max loss exit', tone: 'loss' }
    case 'pending_approval':
      return { text: 'needs approval', tone: 'muted' }
    case 'execution_failed':
      return { text: 'failed', tone: 'loss' }
    case 'parser_error':
      return { text: 'not read', tone: 'loss' }
    case 'risk_rejected':
      return { text: 'skipped', tone: 'muted' }
    case 'rejected':
      return { text: 'rejected by you', tone: 'muted' }
    case 'missed':
      return { text: 'missed', tone: 'muted' }
    case 'not_callout':
      return { text: 'not a callout', tone: 'muted' }
  }
}

/** One sentence on why the callout ended where it did. */
export function explainActivity({ callout, decision }: ActivityItem): string {
  if (decision !== null) return decision.reason
  switch (callout.parseStatus) {
    case 'not_callout':
      return 'No trade in this message.'
    case 'failed':
      return 'This message could not be read as a trade, so nothing was placed for anyone.'
    default:
      return 'Nothing was recorded for this account. That happens when it did not follow the Caller, or was not connected, when the callout arrived.'
  }
}
