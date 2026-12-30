import type { Decision } from './api'

type MaybeDecision = Decision | null | undefined

/** Sent, but the broker never confirmed it: the order may have been placed. */
export const isOrderUnknown = (decision: MaybeDecision): boolean => decision?.code === 'order_unknown'

/** Only the user can settle it: by answering, or by checking their broker account. */
export const needsUser = (decision: MaybeDecision): boolean =>
  decision?.kind === 'pending_approval' || isOrderUnknown(decision)

/** Broker states after which an order will never change again, besides `filled`. */
export const DEAD_ORDER_STATES = new Set(['cancelled', 'canceled', 'rejected', 'failed', 'expired'])

const FINALITY = { waiting: 0, sending: 1, unknown: 2, working: 3, settled: 4 } as const

function isWorking({ kind, order }: Decision): boolean {
  if (kind !== 'submitted' && kind !== 'max_loss_exit') return false
  const status = order?.status?.toLowerCase() ?? ''
  return status !== 'filled' && !DEAD_ORDER_STATES.has(status)
}

function finality(decision: Decision): number {
  if (decision.kind === 'pending_approval') return FINALITY.waiting
  if (isOrderUnknown(decision)) return FINALITY.unknown
  if (decision.kind === 'sending') return FINALITY.sending
  return isWorking(decision) ? FINALITY.working : FINALITY.settled
}

const filledSoFar = (decision: Decision): number => decision.order?.filledQuantity ?? 0

/** Above zero when `a` has moved further on than `b`. */
const progressBeyond = (a: Decision, b: Decision): number =>
  finality(a) - finality(b) || filledSoFar(a) - filledSoFar(b)

/**
 * The later of two copies of one trade's outcome. A trade only moves forward,
 * from waiting to sent to working to filled, so whichever copy is further on is the
 * later one, whether the stream is down or a poll has yet to run. Otherwise
 * the live one is.
 */
export function latestDecision(live: MaybeDecision, polled: MaybeDecision): Decision | undefined {
  if (!live || !polled) return live ?? polled ?? undefined
  return progressBeyond(polled, live) > 0 ? polled : live
}
