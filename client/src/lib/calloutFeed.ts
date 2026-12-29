/**
 * The callouts and what this account did about them, as every feed-shaped
 * screen (Dashboard, Activity, Callers) reads them. One place, so the screens
 * share cache entries and cannot disagree on an outcome.
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { UseQueryResult } from '@tanstack/react-query'

import { fetchCallers, fetchCallouts, fetchSettings } from './api'
import type { Caller, CalloutItem, Decision, TradeSettings } from './api'

const FEED_POLL_MS = 60_000

export interface CalloutFeed {
  decisions: UseQueryResult<Decision[]>
  callouts: UseQueryResult<CalloutItem[]>
  settings: UseQueryResult<TradeSettings>
  callers: UseQueryResult<Caller[]>
  /** This account's latest outcome per callout message. */
  decisionByMessageId: Map<string, Decision>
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

  // ponytail: both sources are the most recent page (50 decisions, 100
  // callouts), so an older open entry can read "not traded" after a busy day.
  // Upgrade path: a decisions lookup by message ids on /api/book.
  const decisionByMessageId = useMemo(() => {
    const map = new Map<string, Decision>()
    for (const item of callouts.data ?? []) if (item.decision) map.set(item.messageId, item.decision)
    for (const decision of decisions.data ?? []) map.set(decision.messageId, decision)
    return map
  }, [callouts.data, decisions.data])

  return { decisions, callouts, settings, callers, decisionByMessageId }
}
