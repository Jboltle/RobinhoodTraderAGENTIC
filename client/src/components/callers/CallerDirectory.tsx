/**
 * The Callers page (docs/specs/0001-caller-following.md): who posts callouts,
 * and which of them this account copies. Edits stay a draft until Save,
 * because the saved list decides whose trades the server places.
 */
import { memo, useCallback, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useBlocker } from '@tanstack/react-router'

import { ACCOUNTS_QUERY_KEY, useViewedAccountId } from '../../lib/accounts'
import type { Caller } from '../../lib/api'
import { callerSelectionKey } from '../../lib/book'
import { useFollowingQueries } from '../../lib/calloutFeed'
import type { FollowingEdit } from '../../lib/following'
import { cacheSavedSettings, saveFollowing } from '../../lib/settingsSync'
import { useFollowingDraft } from '../../lib/useFollowingDraft'
import { Notice } from '../Notice'
import { SHORT_TIME } from '../TradesTable'
import { CallerAvatar } from './CallerAvatar'
import { FollowingSummary } from './FollowingSummary'

const LEAVE_WARNING = 'Your changes to whom you follow are not saved. Leave without saving?'

/** One array for every render while the settings load, so nothing derived from it changes. */
const NOBODY: readonly string[] = []

export function CallerDirectory() {
  const { callers, settings } = useFollowingQueries()
  const queryClient = useQueryClient()
  const accountId = useViewedAccountId()
  const saved = settings.data?.followedCallerIds ?? NOBODY
  const draft = useFollowingDraft(saved, callers.data)
  const [search, setSearch] = useState('')

  const save = useMutation({
    mutationFn: (change: FollowingEdit) => saveFollowing(change, accountId),
    onSuccess: async (settingsNow) => {
      await cacheSavedSettings(queryClient, settingsNow, accountId)
      draft.discard()
    },
    // Refused when another tab switched accounts: re-reading the list brings
    // this page onto the account now selected.
    onError: () => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY }),
  })

  useBlocker({
    shouldBlockFn: () => !window.confirm(LEAVE_WARNING),
    enableBeforeUnload: draft.hasChanges,
    disabled: !draft.hasChanges,
  })

  // By the saved list, not the draft: a card must not move away as it is clicked.
  const followedFirst = useMemo(() => {
    const roster = callers.data ?? []
    return [
      ...roster.filter((caller) => saved.includes(caller.id)),
      ...roster.filter((caller) => !saved.includes(caller.id)),
    ]
  }, [callers.data, saved])

  const { toggle } = draft
  const { reset } = save
  const toggleCaller = useCallback(
    (callerId: string) => {
      reset()
      toggle(callerId)
    },
    [reset, toggle],
  )

  if (callers.data === undefined || settings.data === undefined) {
    const failure = callers.error ?? settings.error
    return failure ? (
      <Notice tone="loss">Failed to load Callers: {failure.message}</Notice>
    ) : (
      <Notice>Loading Callers…</Notice>
    )
  }

  const roster = callers.data
  const { followed } = draft
  const isUnfollowing = saved.some((id) => !followed.includes(id))
  const needle = search.trim().toLowerCase()
  const shown = followedFirst.filter((caller) => caller.displayName.toLowerCase().includes(needle))

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-4">
        <input
          type="search"
          aria-label="Search Callers"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Caller name"
          className="w-56 rounded-lg border border-ink-600 bg-ink-800 px-3 py-2 text-sm text-white placeholder:text-ink-500 focus:border-brand focus:outline-none"
        />
        <FollowingSummary draft={draft} roster={roster} disabled={save.isPending} />
      </div>

      {roster.length === 0 ? (
        <Notice>No Callers yet. Each one appears here after their first message.</Notice>
      ) : shown.length === 0 ? (
        <Notice>No Caller has that name.</Notice>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((caller) => (
            <CallerCard
              key={caller.id}
              caller={caller}
              followed={followed.includes(caller.id)}
              disabled={save.isPending}
              onToggle={toggleCaller}
            />
          ))}
        </ul>
      )}

      {draft.hasChanges && (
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
            onClick={() => {
              save.reset()
              draft.discard()
            }}
            className="rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-400 transition-colors hover:text-white disabled:opacity-50"
          >
            Discard
          </button>
          <button
            type="button"
            disabled={save.isPending}
            onClick={() => save.mutate(draft.change)}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-ink-900 transition-colors hover:bg-brand/80 disabled:opacity-50"
          >
            {save.isPending ? 'Saving…' : 'Save following'}
          </button>
        </div>
      )}
      {!draft.hasChanges && save.isSuccess && (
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
  disabled: boolean
  onToggle: (callerId: string) => void
}

/** Memoized: a roster of hundreds must not re-render whole for one click. */
const CallerCard = memo(function CallerCard({ caller, followed, disabled, onToggle }: CallerCardProps) {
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
        {caller.authorId !== null && (
          <Link
            to="/activity"
            search={{ scope: callerSelectionKey({ authorId: caller.authorId }) }}
            className="mt-0.5 inline-block text-xs text-brand hover:underline"
          >
            Recent activity
          </Link>
        )}
      </div>
      <button
        type="button"
        aria-pressed={followed}
        aria-label={`Follow ${caller.displayName}`}
        disabled={disabled}
        onClick={() => onToggle(caller.id)}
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
})
