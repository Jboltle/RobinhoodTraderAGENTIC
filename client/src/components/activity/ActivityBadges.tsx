import type { RejectionCode } from '../../lib/api'
import { needsUser } from '../../lib/decisions'
import { TONE_CLASS, chipClass } from '../TradesTable'
import { REASON_LABELS, activityState, type ActivityItem } from './activityModel'

export function ActivityStateBadge({ item }: { item: ActivityItem }) {
  if (needsUser(item.decision)) {
    return <span className={`${chipClass} bg-warn/10 text-warn`}>{activityState(item).text}</span>
  }
  const { text, tone } = activityState(item)
  return <span className={`${chipClass} ${TONE_CLASS[tone]}`}>{text}</span>
}

/** A server newer than this page can send a code with no label: show it as is. */
export function ReasonBadge({ code }: { code: RejectionCode }) {
  return (
    <span className={`${chipClass} bg-ink-700 text-ink-400`} title={code}>
      {REASON_LABELS[code] ?? code}
    </span>
  )
}
