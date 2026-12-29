/**
 * The Activity page: every callout from the Callers this account follows and
 * what came of each, reading the same feed the dashboard does.
 */
import { useMemo, useState } from 'react'

import type { CallerSelection } from '../../lib/book'
import { useCalloutFeed } from '../../lib/calloutFeed'
import { CallerScopeSelect } from '../callers/CallerScopeSelect'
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
  const { callouts, callers, settings, decisionByMessageId } = useCalloutFeed()
  const [tab, setTab] = useState<ActivityTab>('all')
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const activity = useMemo(
    () => callouts.data && buildActivity(callouts.data, decisionByMessageId),
    [callouts.data, decisionByMessageId],
  )
  const rosterByAuthorId = useMemo(
    () => new Map((callers.data ?? []).map((c) => [c.authorId, c])),
    [callers.data],
  )

  // Until the settings load, whom the account follows is unknown, and
  // everyone's activity must not stand in for the Following view.
  const isAwaitingFollowing = scope === 'following' && settings.data === undefined
  const followedCallerIds = settings.data?.followedCallerIds ?? null
  const matching = isAwaitingFollowing
    ? undefined
    : activity?.filter(
        (item) => isInScope(item, scope, followedCallerIds) && matchesSearch(item, search),
      )
  const visible = matching?.filter((item) => tab === 'all' || item.category === tab)
  // Looked up in everything, not in what the filters leave: approving a trade
  // from the drawer moves it to another tab and must not close the drawer.
  const selected = activity?.find((item) => item.callout.messageId === selectedId)

  const failure =
    (activity === undefined && callouts.error && `Activity unavailable (${callouts.error.message})`) ||
    (isAwaitingFollowing &&
      settings.error &&
      `Followed Callers unavailable (${settings.error.message})`) ||
    null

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

      <ActivityTabs items={matching} tab={tab} onChange={setTab} />

      {visible === undefined ? (
        failure ? (
          <Notice tone="loss">{failure}</Notice>
        ) : (
          <Notice>Loading…</Notice>
        )
      ) : visible.length === 0 ? (
        <Notice>{emptyMessage(scope, followedCallerIds, search, tab)}</Notice>
      ) : (
        <ActivityLedger
          items={visible}
          rosterByAuthorId={rosterByAuthorId}
          onSelect={setSelectedId}
        />
      )}

      {selected && (
        <ActivityDetailDrawer
          key={selected.callout.messageId}
          item={selected}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  )
}

function ActivityTabs({
  items,
  tab,
  onChange,
}: {
  /** Undefined while loading: the tabs then show no counts. */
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
  followedCallerIds: readonly string[] | null,
  search: string,
  tab: ActivityTab,
): string {
  if (scope === 'following' && followedCallerIds?.length === 0) {
    return 'This account follows nobody yet. Choose who to copy on the Callers page.'
  }
  if (search.trim() !== '' || tab !== 'all') return 'Nothing matches these filters.'
  return 'No recent activity.'
}

function Notice({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'muted' | 'loss' }) {
  return (
    <div
      role={tone === 'loss' ? 'alert' : undefined}
      className={`rounded-xl border border-ink-600 bg-ink-800 px-4 py-6 text-center text-sm ${
        tone === 'loss' ? 'text-loss' : 'text-ink-400'
      }`}
    >
      {children}
    </div>
  )
}
