// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { useTraderStream } from './stream'

const reportUnauthorized = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({
  TRADER_URL: '',
  reportUnauthorized,
  authHeaders: () => ({ authorization: 'Bearer a-token' }),
}))

/** One GET /api/stream the hook opened: its abort signal and a way to push frames into it. */
interface OpenedStream {
  signal: AbortSignal
  push(frame: string): void
  fail(error: Error): void
}

let opened: OpenedStream[]

beforeEach(() => {
  opened = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const encoder = new TextEncoder()
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController
        },
      })
      opened.push({
        signal: init.signal!,
        push: (frame) => controller.enqueue(encoder.encode(frame)),
        fail: (error) => controller.error(error),
      })
      return new Response(body, { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const decisionsFrame = (decisions: unknown[]): string =>
  `event: decisions\ndata: ${JSON.stringify(decisions)}\n\n`

interface StreamProps {
  enabled: boolean
  viewedAccountId: string | undefined
}

function renderStream(initialProps: StreamProps) {
  const queryClient = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const hook = renderHook(
    ({ enabled, viewedAccountId }: StreamProps) => useTraderStream(enabled, viewedAccountId),
    { wrapper, initialProps },
  )
  return { queryClient, ...hook }
}

test('opens nothing until it is enabled', async () => {
  const { rerender } = renderStream({ enabled: false, viewedAccountId: undefined })
  expect(opened).toHaveLength(0)

  rerender({ enabled: true, viewedAccountId: 'account-robinhood' })
  await waitFor(() => expect(opened).toHaveLength(1))
})

test('a switch closes the stream and opens one for the new account', async () => {
  const { queryClient, rerender } = renderStream({
    enabled: true,
    viewedAccountId: 'account-robinhood',
  })
  await waitFor(() => expect(opened).toHaveLength(1))
  opened[0].push(decisionsFrame([{ messageId: 'robinhood-trade' }]))
  await waitFor(() =>
    expect(queryClient.getQueryData(['decisions'])).toEqual([{ messageId: 'robinhood-trade' }]),
  )

  rerender({ enabled: true, viewedAccountId: 'account-paper' })

  expect(opened[0].signal.aborted).toBe(true)
  await waitFor(() => expect(opened).toHaveLength(2))
  expect(opened[1].signal.aborted).toBe(false)
  opened[1].push(decisionsFrame([{ messageId: 'paper-trade' }]))
  await waitFor(() =>
    expect(queryClient.getQueryData(['decisions'])).toEqual([{ messageId: 'paper-trade' }]),
  )
})

test('a frame still arriving on the closed stream never reaches the cache', async () => {
  const { queryClient, rerender } = renderStream({
    enabled: true,
    viewedAccountId: 'account-robinhood',
  })
  await waitFor(() => expect(opened).toHaveLength(1))

  rerender({ enabled: true, viewedAccountId: 'account-paper' })
  await waitFor(() => expect(opened).toHaveLength(2))
  // The previous account's stream delivers one last frame after the switch.
  opened[0].push(decisionsFrame([{ messageId: 'robinhood-trade' }]))
  opened[1].push(`event: stage\ndata: ${JSON.stringify({ messageId: 'm', ticker: 'TSLA', stage: 'parsing', at: 'now' })}\n\n`)

  // The new stream's frame has been applied, so the old one has been read too.
  await waitFor(() => expect(queryClient.getQueryData(['trade-stage'])).toMatchObject({ ticker: 'TSLA' }))
  expect(queryClient.getQueryData(['decisions'])).toBeUndefined()
})

test('a stream the server refuses signs this browser out; any other failure only retries', async () => {
  const refusal = vi.fn(async () => new Response(null, { status: 502 }))
  vi.stubGlobal('fetch', refusal)
  const { unmount } = renderStream({ enabled: true, viewedAccountId: 'account-robinhood' })
  await waitFor(() => expect(refusal).toHaveBeenCalled())
  unmount()
  expect(reportUnauthorized).not.toHaveBeenCalled()

  refusal.mockResolvedValue(new Response(null, { status: 401 }))
  renderStream({ enabled: true, viewedAccountId: 'account-robinhood' })
  await waitFor(() => expect(reportUnauthorized).toHaveBeenCalledTimes(1))
})

test('a failed positions read keeps the last positions and says why; the next good read clears it', async () => {
  const { queryClient } = renderStream({ enabled: true, viewedAccountId: 'account-paper' })
  await waitFor(() => expect(opened).toHaveLength(1))
  const performanceFrame = (event: { positions: unknown[] | null; error: string | null }): string =>
    `event: performance\ndata: ${JSON.stringify(event)}\n\n`

  opened[0].push(performanceFrame({ positions: [{ symbol: 'AAPL' }], error: null }))
  opened[0].push(performanceFrame({ positions: [], error: 'the broker is busy' }))
  await waitFor(() => expect(queryClient.getQueryData(['performance-error'])).toBe('the broker is busy'))
  expect(queryClient.getQueryData(['performance'])).toEqual([{ symbol: 'AAPL' }])

  opened[0].push(performanceFrame({ positions: [], error: null }))
  await waitFor(() => expect(queryClient.getQueryData(['performance-error'])).toBeNull())
  expect(queryClient.getQueryData(['performance'])).toEqual([])
})

test('rerendering with the same account keeps the stream open', async () => {
  const { rerender } = renderStream({ enabled: true, viewedAccountId: 'account-robinhood' })
  await waitFor(() => expect(opened).toHaveLength(1))

  rerender({ enabled: true, viewedAccountId: 'account-robinhood' })

  expect(opened[0].signal.aborted).toBe(false)
  expect(opened).toHaveLength(1)
})

describe('an outage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const PAST_NOTICE_MS = 6_000
  const isDown = (queryClient: QueryClient) => queryClient.getQueryData(['live-updates-down'])

  test.each([
    ['is refused', async () => new Response('no', { status: 502 })],
    ['never answers', () => new Promise<Response>(() => {})],
  ])('a stream that %s is reported down, and up again once decisions arrive', async (_, answer) => {
    const working = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(answer)
    const { queryClient, rerender } = renderStream({ enabled: true, viewedAccountId: 'a' })
    expect(isDown(queryClient)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(PAST_NOTICE_MS)
    expect(isDown(queryClient)).toBe(true)

    vi.mocked(fetch).mockImplementation(working)
    rerender({ enabled: true, viewedAccountId: 'b' })
    await vi.advanceTimersByTimeAsync(PAST_NOTICE_MS)
    opened.at(-1)!.push(decisionsFrame([]))
    await vi.advanceTimersByTimeAsync(0)
    expect(isDown(queryClient)).toBe(false)
    await vi.advanceTimersByTimeAsync(PAST_NOTICE_MS)
    expect(isDown(queryClient)).toBe(false)
  })

  test('performance frames clear the outage banner without a decisions snapshot', async () => {
    const { queryClient } = renderStream({ enabled: true, viewedAccountId: 'a' })
    await vi.advanceTimersByTimeAsync(PAST_NOTICE_MS)
    expect(isDown(queryClient)).toBe(true)

    opened[0]!.push(
      `event: performance\ndata: ${JSON.stringify({ positions: [{ symbol: 'AAPL' }], error: null })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(isDown(queryClient)).toBe(false)
  })

  test('a dropped stream is not left down once the next connection sends decisions', async () => {
    const { queryClient } = renderStream({ enabled: true, viewedAccountId: 'a' })
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveLength(1)

    opened[0]!.fail(new Error('write failed'))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened).toHaveLength(2)
    opened[1]!.push(decisionsFrame([]))
    await vi.advanceTimersByTimeAsync(0)

    expect(isDown(queryClient)).not.toBe(true)
    await vi.advanceTimersByTimeAsync(PAST_NOTICE_MS)
    expect(isDown(queryClient)).toBe(false)
  })

  test('what the stream sent outlives a long visit to a page that does not read it', async () => {
    const { queryClient } = renderStream({ enabled: true, viewedAccountId: 'a' })
    await vi.advanceTimersByTimeAsync(0)
    opened[0].push(decisionsFrame([{ messageId: 'waiting' }]))
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(queryClient.getQueryData(['decisions'])).toEqual([{ messageId: 'waiting' }])
  })
})
