/**
 * The Activity page: every callout from the Callers this account follows and
 * what came of each, reading the same feed the dashboard does.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'

import type { CallerSelection } from '../../lib/book'
import {
  CALLOUT_FEED_SIZE,
  LIVE_DOWN_TEXT,
  useCalloutFeed,
  type CalloutFeed,
} from '../../lib/calloutFeed'
import { needsUser } from '../../lib/decisions'
import { CallerScopeSelect } from '../callers/CallerScopeSelect'
import { callersByAuthorId } from '../../lib/following'
import { Notice } from '../Notice'
import { ActivityDetailDrawer } from './ActivityDetailDrawer'
import { ActivityLedger } from './ActivityLedger'
import {
  TAB_LABELS,
  TAB_ORDER,
  buildActivity,
  isInScope,
  matchesSearch,
  type ActivityItem,
  type ActivityTab,
} from './activityModel'

interface ActivityInboxProps {
  scope: CallerSelection
  onScopeChange: (scope: CallerSelection) => void
}

export function ActivityInbox({ scope, onScopeChange }: ActivityInboxProps) {
  const feed = useCalloutFeed()
  const { callouts, callers, settings, followedAuthors, decisionByMessageId } = feed
  const [tab, setTab] = useState<ActivityTab>('all')
  const [search, setSearch] = useState('')
  const [opened, setOpened] = useState<ActivityItem | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const rosterByAuthorId = useMemo(
    () => callersByAuthorId(callers.data ?? []),
    [callers.data],
  )
  const activity = useMemo(
    () => buildActivity(callouts.data ?? [], decisionByMessageId, rosterByAuthorId),
    [callouts.data, decisionByMessageId, rosterByAuthorId],
  )

  // Until the settings and the Callers load, whom the account follows is unknown, and
  // everyone's activity must not stand in for the Following view. A trade that
  // needs the user is listed all the same, whatever could not be read.
  const isAwaitingFollowing = scope === 'following' && followedAuthors.ids === undefined
  const followed = followedAuthors.ids ?? null
  const isPartial = callouts.data === undefined || isAwaitingFollowing
  const isLoading = callouts.isPending || (isAwaitingFollowing && followedAuthors.isPending)
  const matching = activity.filter(
    (item) =>
      (isAwaitingFollowing ? needsUser(item.decision) : isInScope(item, scope, followed)) &&
      matchesSearch(item, search),
  )
  const visible = matching.filter((item) => tab === 'all' || item.category === tab)
  const problems = feedProblems(feed, scope)

  const closeDrawer = (): void => {
    setOpened(null)
    // The browser returns focus to the row's button, unless a mouse opened the
    // drawer or the row is gone.
    if (document.activeElement === document.body) listRef.current?.focus()
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <CallerScopeSelect
          label="Whose activity"
          callers={callers.data ?? []}
          value={scope}
          onChange={onScopeChange}
        />
        <input
          type="search"
          aria-label="Search activity"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Ticker, Caller or reason"
          className="w-56 rounded-lg border border-ink-600 bg-ink-800 px-3 py-2 text-sm text-white placeholder:text-ink-500 focus:border-brand focus:outline-none"
        />
      </div>

      <ActivityTabs items={isPartial ? undefined : matching} tab={tab} onChange={setTab} />
      <p className="text-xs text-ink-400">
        Covers the latest {CALLOUT_FEED_SIZE} messages from all Callers, and any trade waiting for
        your approval.
      </p>

      {problems.map(({ text, retry }) => (
        <div
          key={text}
          className="flex flex-wrap items-center gap-3 rounded-xl border border-ink-600 bg-ink-800 px-4 py-3 text-sm"
        >
          <span role="alert" className="text-loss">
            {text}
          </span>
          {retry && (
            <button type="button" onClick={retry} className="text-brand hover:underline">
              Try again
            </button>
          )}
        </div>
      ))}

      <div ref={listRef} tabIndex={-1} aria-label="Activity" role="region" className="outline-none">
        {visible.length > 0 && <ActivityLedger items={visible} onSelect={setOpened} />}
        {visible.length === 0 && !isPartial && (
          <Notice>{emptyMessage(scope, settings.data?.followedCallerIds.length === 0, search, tab)}</Notice>
        )}
        {visible.length === 0 && isLoading && <Notice>Loading…</Notice>}
      </div>

      {opened && (
        <ActivityDetailDrawer
          key={opened.messageId}
          item={latestVersion(opened, activity, decisionByMessageId)}
          onClose={closeDrawer}
        />
      )}
    </div>
  )
}

/**
 * The open item as it is now. Looked up in everything, not in what the filters
 * leave, and kept when it is in neither: an answered trade changes tab, and an
 * old one leaves the feed, while its drawer is still being read.
 */
function latestVersion(
  opened: ActivityItem,
  activity: readonly ActivityItem[],
  decisionByMessageId: CalloutFeed['decisionByMessageId'],
): ActivityItem {
  return (
    activity.find((item) => item.messageId === opened.messageId) ?? {
      ...opened,
      decision: decisionByMessageId.get(opened.messageId) ?? opened.decision,
    }
  )
}

interface FeedProblem {
  text: string
  /** Null when it is already being retried. */
  retry: (() => void) | null
}

/** What could not be read. Rows already loaded stay, so each says if they may be old. */
function feedProblems(
  { callouts, settings, callers, isLiveDown }: CalloutFeed,
  scope: CallerSelection,
): FeedProblem[] {
  const sources = [
    { name: 'Activity', query: callouts },
    ...(scope === 'following' ? [{ name: 'Followed Callers', query: settings }] : []),
    { name: 'Callers', query: callers },
  ]
  const liveDown: FeedProblem[] = isLiveDown ? [{ text: LIVE_DOWN_TEXT, retry: null }] : []
  const unread = sources.flatMap(({ name, query }): FeedProblem[] =>
    query.error
      ? [
          {
            text: `${name} ${query.data === undefined ? 'unavailable' : 'may be out of date'} (${query.error.message})`,
            retry: () => void query.refetch(),
          },
        ]
      : [],
  )
  return [...liveDown, ...unread]
}

function ActivityTabs({
  items,
  tab,
  onChange,
}: {
  /** Undefined unless everything was read: the tabs then show no counts. */
  items: readonly ActivityItem[] | undefined
  tab: ActivityTab
  onChange: (tab: ActivityTab) => void
}) {
  return (
    <div role="group" aria-label="Filter activity" className="flex flex-wrap items-center gap-2">
      {TAB_ORDER.map((key) => {
        const isActive = tab === key
        const count = items?.filter((item) => key === 'all' || item.category === key).length
        return (
          <button
            key={key}
            type="button"
            aria-pressed={isActive}
            onClick={() => onChange(key)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              isActive ? 'bg-brand/15 text-brand' : 'bg-ink-700 text-ink-400 hover:text-white'
            }`}
          >
            {TAB_LABELS[key]}
            {count !== undefined && <span className="ml-1.5 opacity-70">{count}</span>}
          </button>
        )
      })}
    </div>
  )
}

function emptyMessage(
  scope: CallerSelection,
  isFollowingNobody: boolean,
  search: string,
  tab: ActivityTab,
): ReactNode {
  if (scope === 'following' && isFollowingNobody) {
    return (
      <>
        This account follows nobody yet. Choose who to copy on the{' '}
        <Link to="/callers" className="text-brand hover:underline">
          Callers page
        </Link>
        .
      </>
    )
  }
  if (search.trim() !== '' || tab !== 'all') return 'Nothing matches these filters.'
  return 'No recent activity.'
}
