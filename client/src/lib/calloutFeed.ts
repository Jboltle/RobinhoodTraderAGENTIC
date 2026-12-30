/**
 * The callouts and what this account did about them, as every feed-shaped
 * screen (Dashboard, Activity, Callers) reads them. One place, so the screens
 * share cache entries and cannot disagree on an outcome.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { UseQueryResult } from '@tanstack/react-query'

import { fetchCallers, fetchCallouts, fetchSettings } from './api'
import type { Caller, CalloutItem, Decision, TradeSettings } from './api'
import { latestDecision } from './decisions'
import { followedAuthorIds } from './following'

const FEED_POLL_MS = 60_000
/** How many messages GET /api/callouts returns; mirrors DEFAULT_CALLOUTS_LIMIT in server/src/trader/server.ts. */
export const CALLOUT_FEED_SIZE = 100
/** Only the stream brings a waiting trade the feed no longer reaches. */
export const LIVE_DOWN_TEXT =
  'Live updates are down, reconnecting. Trades waiting for your approval may be missing.'

/** Whom this account follows, by the id their messages carry. */
export interface FollowedAuthors {
  /** Undefined until it is known: everyone's figures must not stand in for the account's own. */
  ids: readonly string[] | undefined
  isPending: boolean
  error: Error | null
}

/** Who can be followed, and whom this account follows. */
export interface FollowingQueries {
  settings: UseQueryResult<TradeSettings>
  callers: UseQueryResult<Caller[]>
  followedAuthors: FollowedAuthors
}

export interface CalloutFeed extends FollowingQueries {
  decisions: UseQueryResult<Decision[]>
  callouts: UseQueryResult<CalloutItem[]>
  /** This account's latest outcome per callout message. */
  decisionByMessageId: Map<string, Decision>
  /** The stream has gone without a snapshot long enough to say so. */
  isLiveDown: boolean
}

export function useFollowingQueries(): FollowingQueries {
  // Following drives what the screens DISPLAY; the trade gate is server-side.
  const settings = useQuery<TradeSettings>({
    queryKey: ['settings'],
    queryFn: fetchSettings,
    retry: false,
  })
  const callers = useQuery<Caller[]>({
    queryKey: ['callers'],
    queryFn: fetchCallers,
    retry: false,
  })
  const followedAuthors = useMemo(
    () => readFollowedAuthors(settings, callers),
    [settings.data, settings.error, callers.data, callers.error],
  )
  return { settings, callers, followedAuthors }
}

function readFollowedAuthors(
  settings: UseQueryResult<TradeSettings>,
  callers: UseQueryResult<Caller[]>,
): FollowedAuthors {
  const followed = settings.data?.followedCallerIds
  // Nobody followed needs no roster to look up.
  const ids =
    followed?.length === 0 ? followed : followed && callers.data && followedAuthorIds(followed, callers.data)
  const error = ids === undefined ? (settings.error ?? callers.error) : null
  return { ids, isPending: ids === undefined && error === null, error }
}

export function useCalloutFeed(): CalloutFeed {
  // No queryFn/polling: hydrated and kept live by the SSE stream
  // (lib/stream.ts) — snapshot on connect, pushes thereafter.
  const decisions = useQuery<Decision[]>({
    queryKey: ['decisions'],
    enabled: false,
  })
  const isLiveDown = useQuery<boolean>({ queryKey: ['live-updates-down'], enabled: false }).data === true
  // Every callout the pipeline has recorded, each carrying this user's own
  // outcome. Polled: the SSE stream carries decisions, not the callouts
  // themselves, so a message that produced no decision arrives on this query.
  const callouts = useQuery<CalloutItem[]>({
    queryKey: ['callouts'],
    queryFn: fetchCallouts,
    refetchInterval: FEED_POLL_MS,
    retry: false,
  })
  const { settings, callers, followedAuthors } = useFollowingQueries()
  useFetchUnseenCallouts(callouts.data, decisions.data)

  // ponytail: both sources are the most recent page (50 decisions besides the
  // waiting ones, 100 callouts), so an older open entry can read "not traded"
  // after a busy day. Upgrade path: a decisions lookup by message ids on /api/book.
  const decisionByMessageId = useMemo(() => {
    const map = new Map<string, Decision>()
    for (const item of callouts.data ?? []) if (item.decision) map.set(item.messageId, item.decision)
    for (const live of decisions.data ?? []) {
      map.set(live.messageId, latestDecision(live, map.get(live.messageId)) ?? live)
    }
    return map
  }, [callouts.data, decisions.data])

  return { decisions, callouts, settings, callers, followedAuthors, decisionByMessageId, isLiveDown }
}

/**
 * A decision arrives the moment it is made, its message with the next poll.
 * One that names a message not loaded yet fetches the feed now. Each message is
 * asked for once: an old one may be further back than the feed reaches.
 */
function useFetchUnseenCallouts(
  callouts: CalloutItem[] | undefined,
  decisions: Decision[] | undefined,
): void {
  const queryClient = useQueryClient()
  const askedFor = useRef(new Set<string>())

  useEffect(() => {
    if (!callouts || !decisions) return
    const loaded = new Set(callouts.map((callout) => callout.messageId))
    const unseen = decisions
      .map((decision) => decision.messageId)
      .filter((id) => !loaded.has(id) && !askedFor.current.has(id))
    if (unseen.length === 0) return
    for (const id of unseen) askedFor.current.add(id)
    void queryClient.invalidateQueries({ queryKey: ['callouts'] })
  }, [queryClient, callouts, decisions])
}
