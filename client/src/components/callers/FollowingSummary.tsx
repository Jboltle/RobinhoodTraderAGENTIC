import type { Caller } from '../../lib/api'
import type { FollowingDraft } from '../../lib/useFollowingDraft'

interface FollowingSummaryProps {
  draft: FollowingDraft
  roster: readonly Caller[]
  disabled: boolean
}

/** "Following 4 of 7 Callers", with Select all and Clear all beside it. */
export function FollowingSummary({ draft, roster, disabled }: FollowingSummaryProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs">
      <span className="text-ink-400">{describeFollowing(draft.followed, roster)}</span>
      <button
        type="button"
        disabled={disabled || roster.length === 0}
        className="text-brand hover:underline disabled:opacity-50"
        onClick={draft.selectAll}
      >
        Select all
      </button>
      <button
        type="button"
        disabled={disabled}
        className="text-ink-400 hover:underline disabled:opacity-50"
        onClick={draft.clearAll}
      >
        Clear all
      </button>
    </div>
  )
}

function describeFollowing(followed: string[] | null, roster: readonly Caller[]): string {
  if (followed === null) return 'Following everyone — including Callers added later'
  const listed = roster.filter((caller) => followed.includes(caller.authorId)).length
  const unlisted = followed.length - listed
  const summary = `Following ${listed} of ${roster.length} Callers`
  return unlisted === 0 ? summary : `${summary}, and ${unlisted} not listed here`
}
