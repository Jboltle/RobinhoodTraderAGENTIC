// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ViewedAccountContext } from '../../lib/accounts'
import type { Caller, CalloutItem, Decision, TradeSettings } from '../../lib/api'
import type { CallerSelection } from '../../lib/book'
import { ActivityInbox } from './ActivityInbox'

type FollowingSettings = Pick<TradeSettings, 'followedCallerIds'>

const api = vi.hoisted(() => ({
  fetchCallers: vi.fn<() => Promise<Caller[]>>(),
  fetchCallouts: vi.fn<() => Promise<CalloutItem[]>>(),
  fetchSettings: vi.fn<() => Promise<FollowingSettings>>(),
  approveTrade: vi.fn(),
  rejectTrade: vi.fn(),
}))
vi.mock('../../lib/api', () => api)

const ACCOUNT_ID = 'account-1'

const callout = (messageId: string, author: string, content: string): CalloutItem => ({
  messageId,
  channelId: 'c1',
  channelName: 'alerts',
  authorId: author.toLowerCase(),
  authorName: author,
  timestamp: '2026-12-29T15:00:00.000Z',
  content,
  embeds: [],
  parseStatus: 'parsed',
  parse: { action: 'buy', limitPrice: 2.4 },
  decision: null,
})

const PENDING: Decision = {
  at: '2026-12-29T15:00:01.000Z',
  messageId: 'demon-1',
  kind: 'pending_approval',
  code: null,
  reason: 'awaiting approval: buy 4 NVDA',
  ticker: 'NVDA',
  action: 'buy',
  order: null,
}

function renderInbox(initialScope: CallerSelection = 'following') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Harness() {
    const [scope, setScope] = useState(initialScope)
    return <ActivityInbox scope={scope} onScopeChange={setScope} />
  }
  render(
    <QueryClientProvider client={queryClient}>
      <ViewedAccountContext value={ACCOUNT_ID}>
        <Harness />
      </ViewedAccountContext>
    </QueryClientProvider>,
  )
  return queryClient
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchCallers.mockResolvedValue([])
  api.fetchSettings.mockResolvedValue({ followedCallerIds: ['demon'] })
  api.fetchCallouts.mockResolvedValue([
    { ...callout('demon-1', 'Demon', 'Buying NVDA here'), decision: PENDING },
    callout('bishop-1', 'Bishop', 'Buying TSLA here'),
  ])
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '')
  }
})

afterEach(() => {
  cleanup()
})

test("Following waits for the settings; everyone's activity never stands in", async () => {
  let answerSettings: (settings: FollowingSettings) => void = () => {}
  api.fetchSettings.mockImplementation(() => new Promise((resolve) => (answerSettings = resolve)))
  renderInbox()
  await waitFor(() => expect(api.fetchSettings).toHaveBeenCalled())
  await act(async () => {})
  expect(screen.getByText('Loading…')).toBeTruthy()
  expect(screen.queryByText('Demon')).toBeNull()

  await act(async () => answerSettings({ followedCallerIds: ['demon'] }))
  expect(await screen.findByText('Demon')).toBeTruthy()
  expect(screen.queryByText('Bishop')).toBeNull()

  fireEvent.change(screen.getByLabelText('Whose activity'), { target: { value: 'all' } })
  expect(screen.getByText('Bishop')).toBeTruthy()
})

test('settings that cannot be read say why instead of showing everyone', async () => {
  api.fetchSettings.mockRejectedValue(new Error('trader unreachable'))
  renderInbox()
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Followed Callers unavailable (trader unreachable)',
  )
  expect(screen.queryByText('Bishop')).toBeNull()
})

test('an account that follows nobody is pointed at the Callers page', async () => {
  api.fetchSettings.mockResolvedValue({ followedCallerIds: [] })
  renderInbox()
  expect(await screen.findByText(/follows nobody yet/)).toBeTruthy()
})

test('tabs narrow the rows to one outcome', async () => {
  renderInbox('all')
  await screen.findByText('Bishop')
  fireEvent.click(screen.getByRole('button', { name: /^Did not trade/ }))
  expect(screen.getByText('Bishop')).toBeTruthy()
  expect(screen.queryByText('Demon')).toBeNull()
})

test('the drawer approves a parked trade and stays open once it changes tab', async () => {
  api.approveTrade.mockResolvedValue({})
  const queryClient = renderInbox()
  await screen.findByText('Demon')
  fireEvent.click(screen.getByRole('button', { name: /^Needs attention/ }))
  fireEvent.click(screen.getByRole('button', { name: "Details of Demon's callout" }))

  const drawer = screen.getByRole('dialog', { name: 'What happened' })
  expect(drawer.textContent).toContain('Buying NVDA here')
  fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(api.approveTrade).toHaveBeenCalledWith('demon-1', ACCOUNT_ID))

  // The stream delivers the outcome.
  act(() => {
    queryClient.setQueryData<Decision[]>(['decisions'], [
      { ...PENDING, kind: 'submitted', reason: 'bought 4 NVDA' },
    ])
  })
  expect(await within(drawer).findByText('bought 4 NVDA')).toBeTruthy()
  expect(within(drawer).queryByRole('button', { name: 'Approve' })).toBeNull()
})
