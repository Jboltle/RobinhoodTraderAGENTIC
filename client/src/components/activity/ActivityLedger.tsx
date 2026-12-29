import type { Caller } from '../../lib/api'
import { callerPrice } from '../../lib/callerPrice'
import { fmtPremium } from '../../lib/book'
import { resolveTradeCaller } from '../../lib/following'
import { CallerCell, SHORT_TIME, SideChip } from '../TradesTable'
import { ActivityStateBadge, ReasonBadge } from './ActivityBadges'
import {
  activityContract,
  activitySide,
  explainActivity,
  type ActivityItem,
} from './activityModel'

interface ActivityLedgerProps {
  items: readonly ActivityItem[]
  rosterByAuthorId: ReadonlyMap<string, Caller>
  onSelect: (messageId: string) => void
}

/** One line per callout, newest first; a row opens its detail drawer. */
export function ActivityLedger({ items, rosterByAuthorId, onSelect }: ActivityLedgerProps) {
  return (
    <div className="overflow-x-auto rounded-xl border border-ink-600 bg-ink-800">
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-ink-400">
          <tr>
            {['Time', 'Caller', 'Side', 'Contract', 'Caller $', 'State', 'What happened'].map(
              (heading) => (
                <th key={heading} className="px-4 py-3 font-medium whitespace-nowrap">
                  {heading}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <LedgerRow
              key={item.callout.messageId}
              item={item}
              rosterByAuthorId={rosterByAuthorId}
              onSelect={() => onSelect(item.callout.messageId)}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function LedgerRow({
  item,
  rosterByAuthorId,
  onSelect,
}: {
  item: ActivityItem
  rosterByAuthorId: ReadonlyMap<string, Caller>
  onSelect: () => void
}) {
  const { callout, decision } = item
  const side = activitySide(item)
  const theirPrice = callerPrice(callout, side)
  const caller = resolveTradeCaller(
    callout.messageId,
    new Map([[callout.messageId, callout]]),
    rosterByAuthorId,
  )
  const explanation = explainActivity(item)

  return (
    <tr
      onClick={onSelect}
      className="cursor-pointer border-t border-ink-600 transition-colors hover:bg-ink-700/40"
    >
      <td className="px-4 py-3 whitespace-nowrap">
        {/* The row's click is for the mouse; this button is what the keyboard
            and screen readers reach. Its click bubbles to the row. */}
        <button
          type="button"
          aria-label={`Details of ${callout.authorName}'s callout`}
          className="rounded text-ink-400 hover:text-white"
        >
          {new Date(callout.timestamp).toLocaleString(undefined, SHORT_TIME)}
        </button>
      </td>
      <td className="max-w-40 px-4 py-3">
        <CallerCell caller={caller} />
      </td>
      <td className="px-4 py-3">
        <SideChip side={side ?? '—'} />
      </td>
      <td className="px-4 py-3 font-medium whitespace-nowrap text-white">
        {activityContract(item)}
      </td>
      <td className="px-4 py-3">{theirPrice === null ? '—' : `$${fmtPremium(theirPrice)}`}</td>
      <td className="px-4 py-3 whitespace-nowrap">
        <ActivityStateBadge item={item} />
      </td>
      <td className="max-w-72 px-4 py-3">
        <span className="flex items-center gap-2">
          {decision?.code && (
            <span className="shrink-0">
              <ReasonBadge code={decision.code} />
            </span>
          )}
          <span className="truncate text-xs text-ink-400" title={explanation}>
            {explanation}
          </span>
        </span>
      </td>
    </tr>
  )
}
