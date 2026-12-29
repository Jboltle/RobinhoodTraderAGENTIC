import type { Caller } from '../../lib/api'

interface FollowingSummaryProps {
  followed: string[] | null
  roster: readonly Caller[]
  onChange: (value: string[] | null) => void
}

/** "Following 4 of 7 Callers", with Select all and Clear all beside it. */
export function FollowingSummary({ followed, roster, onChange }: FollowingSummaryProps) {
  const followedCount = roster.filter((c) => followed?.includes(c.authorId)).length
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs">
      <span className="text-ink-400">
        {followed === null
          ? 'Following everyone — including Callers added later'
          : `Following ${followedCount} of ${roster.length} Callers`}
      </span>
      {/* The explicit roster, not `null`: a Caller added later must never be
          followed without the user choosing them. */}
      <button
        type="button"
        className="text-brand hover:underline"
        onClick={() => onChange(roster.map((c) => c.authorId))}
      >
        Select all
      </button>
      <button
        type="button"
        className="text-ink-400 hover:underline"
        onClick={() => onChange([])}
      >
        Clear all
      </button>
    </div>
  )
}
