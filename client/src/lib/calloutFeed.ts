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

const FEED_POLL_MS = 60_000
/** How many messages GET /api/callouts returns; mirrors DEFAULT_CALLOUTS_LIMIT in server/src/trader/server.ts. */
export const CALLOUT_FEED_SIZE = 100

/** Who can be followed, and whom this account follows. */
export interface FollowingQueries {
  settings: UseQueryResult<TradeSettings>
  callers: UseQueryResult<Caller[]>
}

export interface CalloutFeed extends FollowingQueries {
  decisions: UseQueryResult<Decision[]>
  callouts: UseQueryResult<CalloutItem[]>
  /** This account's latest outcome per callout message. */
  decisionByMessageId: Map<string, Decision>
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
  return { settings, callers }
}

export function useCalloutFeed(): CalloutFeed {
  // No queryFn/polling: hydrated and kept live by the SSE stream
  // (lib/stream.ts) — snapshot on connect, pushes thereafter.
  const decisions = useQuery<Decision[]>({
    queryKey: ['decisions'],
    enabled: false,
  })
  // Every callout the pipeline has recorded, each carrying this user's own
  // outcome. Polled: the SSE stream carries decisions, not the callouts
  // themselves, so a message that produced no decision arrives on this query.
  const callouts = useQuery<CalloutItem[]>({
    queryKey: ['callouts'],
    queryFn: fetchCallouts,
    refetchInterval: FEED_POLL_MS,
    retry: false,
  })
  const { settings, callers } = useFollowingQueries()
  useFetchUnseenCallouts(callouts.data, decisions.data)

  // ponytail: both sources are the most recent page (50 decisions, 100
  // callouts), so an older open entry can read "not traded" after a busy day.
  // Upgrade path: a decisions lookup by message ids on /api/book.
  const decisionByMessageId = useMemo(() => {
    const map = new Map<string, Decision>()
    for (const item of callouts.data ?? []) if (item.decision) map.set(item.messageId, item.decision)
    for (const decision of decisions.data ?? []) {
      // With the stream down its copy goes stale, and a trade once resolved is
      // never parked again: the polled outcome is the later one.
      const polled = map.get(decision.messageId)
      const isStale = decision.kind === 'pending_approval' && polled && polled.kind !== decision.kind
      if (!isStale) map.set(decision.messageId, decision)
    }
    return map
  }, [callouts.data, decisions.data])

  return { decisions, callouts, settings, callers, decisionByMessageId }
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
