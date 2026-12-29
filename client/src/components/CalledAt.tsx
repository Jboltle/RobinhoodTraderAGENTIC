import { SHORT_TIME } from './TradesTable'

const DAY_MS = 24 * 60 * 60_000

/**
 * When the callout behind a waiting trade was made, beside its Approve. A
 * waiting trade never expires, so one from days ago says how old it is.
 */
export function CalledAt({ at }: { at: string }) {
  const days = Math.floor((Date.now() - Date.parse(at)) / DAY_MS)
  return (
    <time dateTime={at} className={`text-xs whitespace-nowrap ${days > 0 ? 'text-warn' : 'text-ink-400'}`}>
      Called {new Date(at).toLocaleString(undefined, SHORT_TIME)}
      {days > 0 && ` (${days} day${days === 1 ? '' : 's'} ago)`}
    </time>
  )
}
