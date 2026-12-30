// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ViewedAccountContext } from '../lib/accounts'
import type { Decision, LiveLimitAnswer } from '../lib/api'
import { LIVE_LIMIT_POLL_MS } from '../lib/liveLimit'
import { Outcome } from './TradesTable'

const ACCOUNT_ID = 'account-1'

const { StillPending, ...api } = vi.hoisted(() => ({
  StillPending: class extends Error {},
  approveTrade: vi.fn(),
  rejectTrade: vi.fn(),
  fetchLiveLimit: vi.fn<(messageId: string, accountId: string) => Promise<LiveLimitAnswer>>(),
}))
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  ...api,
  isStillPending: (error: unknown) => error instanceof StillPending,
}))

const WAITING: Decision = {
  at: '2026-12-29T15:00:01.000Z',
  messageId: 'event-1',
  kind: 'pending_approval',
  code: null,
  reason: 'waiting',
  ticker: 'XYZ',
  action: 'buy',
  order: {
    symbol: 'XYZ',
    side: 'buy',
    assetType: 'option',
    quantity: null,
    orderType: 'limit',
    limitPrice: null,
    option: { optionType: 'call', strike: 100, expiration: '2027-03-19' },
    orderId: null,
    status: null,
  },
}
const NO_PRICE: LiveLimitAnswer = { liveLimit: null, reason: null }
const priced = (quantity: number, limitPrice: number): LiveLimitAnswer => ({
  liveLimit: { quantity, limitPrice },
  reason: null,
})

/** `copies`: the banner, the table and the card can all show one trade. */
async function show(decision = WAITING, copies = 1) {
  const queryClient = new QueryClient()
  render(
    <QueryClientProvider client={queryClient}>
      <ViewedAccountContext value={ACCOUNT_ID}>
        {Array.from({ length: copies }, (_, index) => (
          <Outcome key={index} decision={decision} />
        ))}
      </ViewedAccountContext>
    </QueryClientProvider>,
  )
  await settle()
}
/** The extra millisecond is React Query's own delay before it redraws. */
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms + 1))
const isOff = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name }).disabled
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  api.approveTrade.mockResolvedValue({})
  api.rejectTrade.mockResolvedValue({})
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('Approve turns on once the broker has a price, and sends the size on screen', async () => {
  api.fetchLiveLimit.mockResolvedValueOnce(NO_PRICE).mockResolvedValue(priced(2, 1.05))
  await show()
  expect([isOff('Approve'), isOff('Reject')]).toEqual([true, false])
  screen.getByText(/no live price yet/)

  await settle(LIVE_LIMIT_POLL_MS)
  screen.getByText('Buy 2, limit about $1.05. The final limit may differ slightly.')
  await press('Approve')
  expect(api.approveTrade).toHaveBeenCalledExactlyOnceWith('event-1', ACCOUNT_ID, 2)
})

test('Reject works without a price', async () => {
  api.fetchLiveLimit.mockResolvedValue(NO_PRICE)
  await show()
  await press('Reject')
  expect(api.rejectTrade).toHaveBeenCalledExactlyOnceWith('event-1', ACCOUNT_ID)
})

test('a price that goes away or cannot be read turns Approve off again, until the next one', async () => {
  api.fetchLiveLimit
    .mockResolvedValueOnce(priced(2, 0.525))
    .mockResolvedValueOnce({ liveLimit: null, reason: 'Paper is not connected' })
    .mockResolvedValueOnce(priced(2, 0.525))
    .mockRejectedValueOnce(new Error('trader unreachable'))
    .mockResolvedValue(priced(3, 0.35))
  await show()
  screen.getByText(/limit about \$0\.525\./)
  expect(isOff('Approve')).toBe(false)

  await settle(LIVE_LIMIT_POLL_MS)
  screen.getByText('Paper is not connected')
  expect(isOff('Approve')).toBe(true)

  await settle(LIVE_LIMIT_POLL_MS)
  expect(isOff('Approve')).toBe(false)
  await settle(LIVE_LIMIT_POLL_MS)
  screen.getByText('The price could not be read: trader unreachable')
  expect([isOff('Approve'), isOff('Reject')]).toEqual([true, false])

  await settle(LIVE_LIMIT_POLL_MS)
  screen.getByText(/Buy 3, limit about \$0\.35\./)
  expect(isOff('Approve')).toBe(false)
})

test('a refused approval says why beside the buttons and reads the price again', async () => {
  api.fetchLiveLimit.mockResolvedValueOnce(priced(2, 1.05)).mockResolvedValue(NO_PRICE)
  api.approveTrade.mockRejectedValue(new StillPending('no quote right now'))
  await show()
  await press('Approve')
  await settle()
  expect(screen.getByRole('alert').textContent).toBe('no quote right now')
  screen.getByText(/no live price yet/)
  expect(isOff('Approve')).toBe(true)
})

test('one trade shown in several places is asked about once per poll', async () => {
  api.fetchLiveLimit.mockResolvedValue(priced(2, 1.05))
  await show(WAITING, 3)
  expect(api.fetchLiveLimit).toHaveBeenCalledExactlyOnceWith('event-1', ACCOUNT_ID)
  await settle(LIVE_LIMIT_POLL_MS)
  expect(api.fetchLiveLimit).toHaveBeenCalledTimes(2)
})

test('a trade that came with a size asks for nothing and is approved as before', async () => {
  await show({ ...WAITING, order: { ...WAITING.order!, quantity: 4, limitPrice: 1.25 } })
  await settle(LIVE_LIMIT_POLL_MS)
  expect(api.fetchLiveLimit).not.toHaveBeenCalled()
  await press('Approve')
  expect(api.approveTrade).toHaveBeenCalledExactlyOnceWith('event-1', ACCOUNT_ID, undefined)
})
