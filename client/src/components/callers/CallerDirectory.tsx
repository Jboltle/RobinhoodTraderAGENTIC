/**
 * The Callers page (docs/specs/0001-caller-following.md): who posts callouts,
 * and which of them this account copies. Edits stay a draft until Save,
 * because the saved list decides whose trades the server places.
 */
import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'

import { ACCOUNTS_QUERY_KEY, useViewedAccountId } from '../../lib/accounts'
import type { Caller, CalloutItem } from '../../lib/api'
import { callerSelectionKey } from '../../lib/book'
import { useCalloutFeed } from '../../lib/calloutFeed'
import { isSameFollowing, toggleCaller } from '../../lib/following'
import { saveFollowing } from '../../lib/settingsSync'
import { SHORT_TIME } from '../TradesTable'
import { CallerAvatar } from './CallerAvatar'
import { FollowingSummary } from './FollowingSummary'

const noticeClass =
  'rounded-xl border border-ink-600 bg-ink-800 px-4 py-6 text-center text-sm'

export function CallerDirectory() {
  const { callers, callouts, settings } = useCalloutFeed()
  const queryClient = useQueryClient()
  const accountId = useViewedAccountId()
  /** Undefined until something is edited; `null` is a real value ("everyone"). */
  const [draft, setDraft] = useState<string[] | null | undefined>(undefined)

  const save = useMutation({
    mutationFn: (followed: string[] | null) => saveFollowing(followed, accountId),
    onSuccess: async () => {
      void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
      await queryClient.invalidateQueries({ queryKey: ['settings'] })
      setDraft(undefined)
    },
    // Refused when another tab switched accounts: re-reading the list brings
    // this page onto the account now selected.
    onError: () => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY }),
  })

  const calloutCounts = useMemo(() => countCallouts(callouts.data ?? []), [callouts.data])

  const failure = callers.error ?? settings.error
  if (callers.data === undefined || settings.data === undefined) {
    return failure ? (
      <p role="alert" className={`${noticeClass} text-loss`}>
        Failed to load Callers: {failure.message}
      </p>
    ) : (
      <p className={`${noticeClass} text-ink-400`}>Loading Callers…</p>
    )
  }

  const roster = callers.data
  const rosterIds = roster.map((c) => c.authorId)
  const saved = settings.data.followedCallerIds
  const followed = draft === undefined ? saved : draft
  const hasUnsavedChanges = !isSameFollowing(followed, saved)
  const isUnfollowing =
    followed !== null && (saved ?? rosterIds).some((id) => !followed.includes(id))

  const edit = (next: string[] | null | undefined): void => {
    save.reset()
    setDraft(next)
  }

  return (
    <div className="flex flex-col gap-4">
      <FollowingSummary followed={followed} roster={roster} onChange={edit} />

      {roster.length === 0 ? (
        <p className={`${noticeClass} text-ink-400`}>
          No Callers yet. Each one appears here after their first message.
        </p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {roster.map((caller) => (
            <CallerCard
              key={caller.authorId}
              caller={caller}
              followed={followed === null || followed.includes(caller.authorId)}
              calloutCount={callouts.data && (calloutCounts.get(caller.authorId) ?? 0)}
              disabled={save.isPending}
              onToggle={() => edit(toggleCaller(followed, rosterIds, caller.authorId))}
            />
          ))}
        </ul>
      )}

      {hasUnsavedChanges && (
        <div className="sticky bottom-4 flex flex-wrap items-center gap-3 rounded-xl border border-brand/40 bg-ink-800 px-5 py-3">
          <p className="min-w-0 flex-1 text-sm text-ink-400">
            {save.isError ? (
              <span role="alert" className="text-loss">
                {save.error.message}
              </span>
            ) : (
              'Not saved yet. Trades follow the new list from the next callout after you save.'
            )}
            {/* The server's Following gate runs before it looks at the Action,
                so an unfollowed Caller's Sell is dropped too. */}
            {isUnfollowing && (
              <span className="mt-1 block text-warn">
                You are unfollowing someone. If you hold a position from them, their trims and
                sells will no longer be copied, so you would have to close it yourself.
              </span>
            )}
          </p>
          <button
            type="button"
            disabled={save.isPending}
            onClick={() => edit(undefined)}
            className="rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-400 transition-colors hover:text-white disabled:opacity-50"
          >
            Discard
          </button>
          <button
            type="button"
            disabled={save.isPending}
            onClick={() => save.mutate(followed)}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-ink-900 transition-colors hover:bg-brand/80 disabled:opacity-50"
          >
            {save.isPending ? 'Saving…' : 'Save following'}
          </button>
        </div>
      )}
      {!hasUnsavedChanges && save.isSuccess && (
        <p role="status" className="text-sm text-gain">
          Saved.
        </p>
      )}
    </div>
  )
}

interface CallerCardProps {
  caller: Caller
  followed: boolean
  /** Undefined while the feed is loading. */
  calloutCount: number | undefined
  disabled: boolean
  onToggle: () => void
}

function CallerCard({ caller, followed, calloutCount, disabled, onToggle }: CallerCardProps) {
  return (
    <li className="flex items-center gap-4 rounded-xl border border-ink-600 bg-ink-800 p-4">
      <CallerAvatar caller={caller} followed={followed} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-white" title={caller.displayName}>
          {caller.displayName}
        </p>
        <p className="mt-0.5 text-xs text-ink-400">
          Last seen {new Date(caller.lastSeenAt).toLocaleString(undefined, SHORT_TIME)}
        </p>
        <Link
          to="/activity"
          search={{ scope: callerSelectionKey({ authorId: caller.authorId }) }}
          className="mt-0.5 inline-block text-xs text-brand hover:underline"
        >
          {calloutCount === undefined
            ? 'Recent activity'
            : `${calloutCount} recent callout${calloutCount === 1 ? '' : 's'}`}
        </Link>
      </div>
      <button
        type="button"
        aria-pressed={followed}
        aria-label={`Follow ${caller.displayName}`}
        disabled={disabled}
        onClick={onToggle}
        className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
          followed
            ? 'bg-brand/15 text-brand hover:bg-brand/25'
            : 'border border-ink-600 text-ink-400 hover:text-white'
        }`}
      >
        {followed ? 'Following' : 'Follow'}
      </button>
    </li>
  )
}

/** Trade callouts per Caller among the recent ones the feed holds. */
function countCallouts(callouts: readonly CalloutItem[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const { authorId, parseStatus } of callouts) {
    if (authorId === null || parseStatus !== 'parsed') continue
    counts.set(authorId, (counts.get(authorId) ?? 0) + 1)
  }
  return counts
}
