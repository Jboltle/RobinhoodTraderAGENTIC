import type { Caller } from '../../lib/api'
import {
  callerSelectionFromKey,
  callerSelectionKey,
  type CallerSelection,
} from '../../lib/book'

interface CallerScopeSelectProps {
  label: string
  callers: readonly Caller[]
  value: CallerSelection
  onChange: (value: CallerSelection) => void
}

/** Whose entries a screen shows: Following, everyone, or one Caller. */
export function CallerScopeSelect({ label, callers, value, onChange }: CallerScopeSelectProps) {
  // A linked Caller the roster does not list (or has not loaded yet) still
  // needs an option, or the browser would show "Following" for it.
  const unlistedId =
    typeof value !== 'string' && !callers.some((c) => c.authorId === value.authorId)
      ? value.authorId
      : null

  return (
    <label className="flex items-center gap-2 text-xs text-ink-400">
      {label}
      <select
        value={callerSelectionKey(value)}
        onChange={(e) => onChange(callerSelectionFromKey(e.target.value))}
        className="rounded-lg border border-ink-600 bg-ink-800 px-3 py-2 text-sm text-white focus:border-brand focus:outline-none"
      >
        <option value="following">Following</option>
        <option value="all">Everyone</option>
        {unlistedId !== null && (
          <option value={callerSelectionKey({ authorId: unlistedId })}>Caller {unlistedId}</option>
        )}
        {callers.map(
          ({ id, authorId, displayName }) =>
            authorId !== null && (
              <option key={id} value={callerSelectionKey({ authorId })}>
                {displayName}
              </option>
            ),
        )}
      </select>
    </label>
  )
}
