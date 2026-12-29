import type { Decision } from './api'

type MaybeDecision = Decision | null | undefined

/** Approved, but the broker never confirmed it: the order may have been placed. */
export const isOrderUnknown = (decision: MaybeDecision): boolean => decision?.code === 'order_unknown'

/** Only the user can settle it: by answering, or by checking their broker account. */
export const needsUser = (decision: MaybeDecision): boolean =>
  decision?.kind === 'pending_approval' || isOrderUnknown(decision)

const FINALITY = { waiting: 0, unknown: 1, settled: 2 } as const

function finality(decision: Decision): number {
  if (decision.kind === 'pending_approval') return FINALITY.waiting
  return isOrderUnknown(decision) ? FINALITY.unknown : FINALITY.settled
}

/**
 * The later of two copies of one trade's outcome. A trade never goes back to
 * waiting, so whichever copy has moved further on is the later one, whether
 * the stream is down or a poll has yet to run. Otherwise the live one is.
 */
export function latestDecision(live: MaybeDecision, polled: MaybeDecision): Decision | undefined {
  if (!live || !polled) return live ?? polled ?? undefined
  return finality(polled) > finality(live) ? polled : live
}
