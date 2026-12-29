import { fmtPremium } from '../../lib/book'
import { callerPrice } from '../../lib/callerPrice'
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
  onSelect: (item: ActivityItem) => void
}

const STATE_HEADING = 'State'
const HEADINGS = ['Time', 'Caller', 'Side', 'Contract', 'Caller $', STATE_HEADING, 'What happened']

/** One line per callout, newest first; a row opens its detail drawer. */
export function ActivityLedger({ items, onSelect }: ActivityLedgerProps) {
  return (
    <div className="overflow-x-auto rounded-xl border border-ink-600 bg-ink-800">
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-ink-400">
          <tr>
            {HEADINGS.map((heading) => (
              <th
                key={heading}
                className={`px-4 py-3 font-medium whitespace-nowrap ${
                  heading === STATE_HEADING ? 'max-sm:hidden' : ''
                }`}
              >
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <LedgerRow key={item.messageId} item={item} onSelect={() => onSelect(item)} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function LedgerRow({ item, onSelect }: { item: ActivityItem; onSelect: () => void }) {
  const { callout, decision, caller } = item
  const side = activitySide(item)
  const theirPrice = callerPrice(callout ?? undefined, side)
  const explanation = explainActivity(item)
  const time = callout?.timestamp ?? decision?.at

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
          aria-label={
            callout ? `Details of ${callout.authorName}'s callout` : `Details of ${activityContract(item)}`
          }
          className="rounded text-ink-400 hover:text-white"
        >
          {time ? new Date(time).toLocaleString(undefined, SHORT_TIME) : '—'}
        </button>
        {/* A phone shows only the first columns, so the state goes in one of them. */}
        <span className="mt-1 block sm:hidden">
          <ActivityStateBadge item={item} />
        </span>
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
      <td className="px-4 py-3 whitespace-nowrap max-sm:hidden">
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
