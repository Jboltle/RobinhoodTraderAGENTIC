/**
 * Live dashboard updates over SSE (GET /api/stream on the trader). Events are
 * written into the TanStack Query cache under the same keys the routes already
 * read, so components consume them through their existing useQuery calls.
 *
 * Read with fetch rather than EventSource: EventSource cannot set an
 * Authorization header, and the alternative — putting the access token in the
 * query string — writes a live credential into every access log between here
 * and the server. The cost is that reconnection is ours to handle, which is
 * the retry loop below; the server re-sends a full snapshot on connect, so
 * there is no catch-up logic beyond reconnecting.
 */
import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'

import {
  TRADER_URL,
  authHeaders,
  reportUnauthorized,
  type Decision,
  type PerformanceRow,
  type StageEvent,
} from './api'

const RECONNECT_DELAY_MS = 3000
/** Longer than one reconnect, so a server restart does not flash a warning. */
const OUTAGE_NOTICE_MS = 5000

const STREAM_FED_KEYS = [
  'decisions',
  'trade-stage',
  'performance',
  'performance-error',
  'live-updates-down',
]

interface PerformanceEvent {
  positions: PerformanceRow[] | null
  error: string | null
}

/**
 * The server's stream follows the account that was selected when it opened,
 * so a change of `viewedAccountId` closes it and opens a new one.
 */
export function useTraderStream(enabled: boolean, viewedAccountId: string | undefined): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!enabled) return
    // Nothing refetches these, so a long stay on a page that does not read
    // them must not drop them from the cache.
    for (const key of STREAM_FED_KEYS) queryClient.setQueryDefaults([key], { gcTime: Infinity })
    const abort = new AbortController()
    void streamUntilAborted(queryClient, abort.signal)
    return () => abort.abort()
  }, [queryClient, enabled, viewedAccountId])
}

async function streamUntilAborted(
  queryClient: QueryClient,
  signal: AbortSignal,
): Promise<void> {
  const outage = trackOutage(queryClient, signal)
  outage.awaitSnapshot()
  while (!signal.aborted) {
    try {
      const response = await fetch(`${TRADER_URL}/api/stream`, {
        headers: { ...authHeaders(), accept: 'text/event-stream' },
        signal,
      })
      if (response.status === 401) reportUnauthorized()
      if (!response.ok || !response.body) {
        throw new Error(`stream failed: ${response.status}`)
      }
      await readFrames(
        response.body,
        (event, data) => {
          // A frame already read when the stream was closed belongs to the
          // account that was being viewed then; it must not reach the cache.
          if (signal.aborted) return
          applyEvent(queryClient, event, data)
          outage.end()
        },
        () => {
          if (!signal.aborted) outage.end()
        },
      )
    } catch {
      // Server restart, sleep, token refresh mid-flight: retry until unmounted.
    }
    if (signal.aborted) return
    outage.awaitSnapshot()
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS))
  }
}

interface OutageTracker {
  /** The stream is not delivering: say so unless a snapshot comes soon. */
  awaitSnapshot: () => void
  end: () => void
}

/** One wait spans every retry of an outage, and a connection that opens but stays silent. */
function trackOutage(queryClient: QueryClient, signal: AbortSignal): OutageTracker {
  let notice: ReturnType<typeof setTimeout> | undefined
  const setDown = (isDown: boolean): void => {
    queryClient.setQueryData<boolean>(['live-updates-down'], isDown)
  }
  signal.addEventListener('abort', () => clearTimeout(notice), { once: true })
  return {
    awaitSnapshot: () => {
      notice ??= setTimeout(() => setDown(true), OUTAGE_NOTICE_MS)
    },
    end: () => {
      clearTimeout(notice)
      notice = undefined
      setDown(false)
    },
  }
}

/** Split an SSE byte stream into (event, data) pairs on blank-line boundaries. */
async function readFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (event: string, data: string) => void,
  onComment?: () => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })

    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf('\n\n')

      let event = 'message'
      const dataLines: string[] = []
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice('event:'.length).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim())
        // Anything else is a comment (the server's heartbeat) — ignore it.
      }
      if (dataLines.length > 0) onFrame(event, dataLines.join('\n'))
      else if (frame.trimStart().startsWith(':')) onComment?.()
    }
  }
}

function applyEvent(queryClient: QueryClient, event: string, data: string): void {
  switch (event) {
    case 'decisions':
      queryClient.setQueryData<Decision[]>(['decisions'], JSON.parse(data) as Decision[])
      return
    case 'stage': {
      const stage = JSON.parse(data) as StageEvent
      // 'done' clears the banner; the decisions frame that follows carries the
      // outcome. Only the latest in-flight trade is tracked.
      queryClient.setQueryData<StageEvent | null>(
        ['trade-stage'],
        stage.stage === 'done' ? null : stage,
      )
      return
    }
    case 'performance': {
      const { positions, error } = JSON.parse(data) as PerformanceEvent
      // An error keeps the last good snapshot, even when the frame also
      // carries an empty list. Applying that list is how a 429 turned the
      // card into $0.00. The next good frame replaces the snapshot and
      // clears the reason.
      if (error) {
        queryClient.setQueryData<string | null>(['performance-error'], error)
        return
      }
      queryClient.setQueryData<PerformanceRow[]>(['performance'], positions ?? [])
      queryClient.setQueryData<string | null>(['performance-error'], null)
      return
    }
    case 'book':
      // A change notice, not a snapshot: the book is shared and each tab has
      // its own period, so every ['book', period] query refetches itself.
      void queryClient.invalidateQueries({ queryKey: ['book'] })
      return
  }
}
