import { useQuery, type QueryKey, type UseQueryResult } from '@tanstack/react-query'

import { fetchLiveLimit, type Decision, type LiveLimitAnswer } from './api'

/** The price moves, so the size on screen has to stay close to what Approve would send. */
export const LIVE_LIMIT_POLL_MS = 15_000

export const liveLimitKey = (accountId: string, messageId: string): QueryKey => ['live-limit', accountId, messageId]

/** Nobody had a price when it came in: the size and limit come from the broker while it waits. */
export const waitsForPrice = ({ kind, order }: Decision): boolean =>
  kind === 'pending_approval' && order !== null && order.quantity === null

/** Read only while something shows the trade. Every place that shows it shares one poll. */
export const useLiveLimit = (decision: Decision, accountId: string): UseQueryResult<LiveLimitAnswer> =>
  useQuery({
    queryKey: liveLimitKey(accountId, decision.messageId),
    queryFn: () => fetchLiveLimit(decision.messageId, accountId),
    enabled: waitsForPrice(decision),
    refetchInterval: LIVE_LIMIT_POLL_MS,
    staleTime: LIVE_LIMIT_POLL_MS,
    retry: false,
  })
