// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

// The Caller menu lists the same names as the rows these tests look for.
configure({ defaultIgnore: 'script, style, option' })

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
  order: {
    symbol: 'NVDA',
    side: 'buy',
    assetType: 'equity',
    quantity: 4,
    orderType: 'market',
    limitPrice: null,
    option: null,
    orderId: null,
    status: null,
  },
}

const DEMON: Caller = {
  id: 'caller-demon',
  authorId: 'demon',
  displayName: 'Demon',
  avatarUrl: null,
  lastSeenAt: '2026-12-29T15:00:00.000Z',
}

function renderInbox(initialScope: CallerSelection = 'following') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Harness() {
    const [scope, setScope] = useState(initialScope)
    return <ActivityInbox scope={scope} onScopeChange={setScope} />
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Harness }),
    history: createMemoryHistory(),
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ViewedAccountContext value={ACCOUNT_ID}>
        <RouterProvider router={router as never} />
      </ViewedAccountContext>
    </QueryClientProvider>,
  )
  return queryClient
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchCallers.mockResolvedValue([DEMON])
  api.fetchSettings.mockResolvedValue({ followedCallerIds: ['caller-demon'] })
  api.fetchCallouts.mockResolvedValue([
    { ...callout('demon-1', 'Demon', 'Buying NVDA here'), decision: PENDING },
    callout('bishop-1', 'Bishop', 'Buying TSLA here'),
  ])
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
})

afterEach(() => {
  cleanup()
})

test("Following waits for the settings; everyone's activity never stands in", async () => {
  let answerSettings: (settings: FollowingSettings) => void = () => {}
  api.fetchSettings.mockImplementation(() => new Promise((resolve) => (answerSettings = resolve)))
  api.fetchCallouts.mockResolvedValue([
    callout('demon-1', 'Demon', 'Buying NVDA here'),
    callout('bishop-1', 'Bishop', 'Buying TSLA here'),
  ])
  renderInbox()
  await waitFor(() => expect(api.fetchSettings).toHaveBeenCalled())
  await act(async () => {})
  expect(await screen.findByText('Loading…')).toBeTruthy()
  expect(screen.queryByText('Demon')).toBeNull()

  await act(async () => answerSettings({ followedCallerIds: ['caller-demon'] }))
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

test('Callers that cannot be read say why instead of showing everyone', async () => {
  api.fetchCallers.mockRejectedValue(new Error('trader unreachable'))
  renderInbox()
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Callers unavailable (trader unreachable)',
  )
  expect(screen.queryByText('Bishop')).toBeNull()
})

test('an account that follows nobody is pointed at the Callers page', async () => {
  api.fetchSettings.mockResolvedValue({ followedCallerIds: [] })
  api.fetchCallouts.mockResolvedValue([callout('bishop-1', 'Bishop', 'Buying TSLA here')])
  renderInbox()
  expect(await screen.findByText(/follows nobody yet/)).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Callers page' }).getAttribute('href')).toBe('/callers')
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
  await waitFor(() => expect(api.approveTrade).toHaveBeenCalledWith('demon-1', ACCOUNT_ID, undefined))

  // The stream delivers the outcome.
  act(() => {
    queryClient.setQueryData<Decision[]>(['decisions'], [
      { ...PENDING, kind: 'submitted', reason: 'bought 4 NVDA' },
    ])
  })
  expect(await within(drawer).findByText('bought 4 NVDA')).toBeTruthy()
  expect(within(drawer).queryByRole('button', { name: 'Approve' })).toBeNull()
})

const deliverDecisions = (queryClient: QueryClient, decisions: Decision[]) =>
  act(() => {
    queryClient.setQueryData<Decision[]>(['decisions'], decisions)
  })
const openDetails = (row: RegExp) => {
  fireEvent.click(screen.getByRole('button', { name: row }))
  return screen.getByRole('dialog', { name: 'What happened' })
}

test('a decision about a message not loaded yet fetches the feed, once', async () => {
  const queryClient = renderInbox()
  await screen.findByText('Demon')
  api.fetchCallouts.mockResolvedValue([
    callout('demon-2', 'Demon', 'Out of AMD'),
    { ...callout('demon-1', 'Demon', 'Buying NVDA here'), decision: PENDING },
  ])
  const skipped: Decision = { ...PENDING, messageId: 'demon-2', kind: 'risk_rejected', order: null, reason: 'too late' }
  deliverDecisions(queryClient, [skipped, PENDING])
  expect(await screen.findByText('too late')).toBeTruthy()
  expect(api.fetchCallouts).toHaveBeenCalledTimes(2)

  // Older than the feed reaches: asked for once, not on every frame after.
  const ancient: Decision = { ...skipped, messageId: 'ancient' }
  deliverDecisions(queryClient, [skipped, PENDING, ancient])
  await waitFor(() => expect(api.fetchCallouts).toHaveBeenCalledTimes(3))
  deliverDecisions(queryClient, [{ ...skipped, reason: 'still too late' }, PENDING, ancient])
  await screen.findByText('still too late')
  expect(api.fetchCallouts).toHaveBeenCalledTimes(3)
})

test('a parked trade the feed no longer reaches is still listed and can be approved', async () => {
  api.fetchCallouts.mockResolvedValue([callout('chatter', 'Bishop', 'gm')])
  api.approveTrade.mockResolvedValue({})
  const queryClient = renderInbox()
  await screen.findByRole('button', { name: /^All/ })
  deliverDecisions(queryClient, [PENDING])

  expect(await screen.findByText('awaiting approval: buy 4 NVDA')).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Needs attention/ }).textContent).toContain('1')
  const drawer = openDetails(/^Details of NVDA/)
  fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(api.approveTrade).toHaveBeenCalledWith('demon-1', ACCOUNT_ID, undefined))

  // Resolved, it is no longer kept in the list; the open drawer says how it ended.
  deliverDecisions(queryClient, [{ ...PENDING, kind: 'submitted', reason: 'bought 4 NVDA' }])
  expect(await within(drawer).findByText('bought 4 NVDA')).toBeTruthy()
})

test.each<CallerSelection>(['following', { authorId: 'bishop' }])(
  'a parked trade from a Caller outside the scope still shows (%j)',
  async (scope) => {
    api.fetchSettings.mockResolvedValue({ followedCallerIds: [] })
    renderInbox(scope)
    expect(await screen.findByText('awaiting approval: buy 4 NVDA')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Needs attention/ }).textContent).toContain('1')
  },
)

test('the page says how far back it looks', async () => {
  renderInbox()
  expect(await screen.findByText(/latest 100 messages from all Callers/)).toBeTruthy()
})

test('an open drawer outlives its row leaving the feed', async () => {
  const queryClient = renderInbox('all')
  await screen.findByText('Bishop')
  const drawer = openDetails(/^Details of Bishop/)
  act(() => {
    queryClient.setQueryData<CalloutItem[]>(['callouts'], [callout('newer', 'Demon', 'gm')])
  })
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Details of Bishop/ })).toBeNull())
  expect(drawer.isConnected).toBe(true)
  expect(drawer.textContent).toContain('Buying TSLA here')
})

test('an answer the poll brings wins over a parked copy the stream left behind', async () => {
  const queryClient = renderInbox()
  await screen.findByText('Demon')
  deliverDecisions(queryClient, [PENDING])
  const answered: Decision = { ...PENDING, kind: 'submitted', reason: 'bought 4 NVDA' }
  act(() => {
    queryClient.setQueryData<CalloutItem[]>(['callouts'], [
      { ...callout('demon-1', 'Demon', 'Buying NVDA here'), decision: answered },
    ])
  })
  expect(await screen.findByText('bought 4 NVDA')).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Needs attention/ }).textContent).toContain('0')
})

test('a parked trade with no order can only be rejected', async () => {
  api.fetchCallouts.mockResolvedValue([
    { ...callout('demon-1', 'Demon', 'Out of it all'), decision: { ...PENDING, order: null } },
  ])
  renderInbox()
  await screen.findByText('Demon')
  const drawer = openDetails(/^Details of Demon/)
  const isDisabled = (name: string) =>
    within(drawer).getByRole('button', { name }).hasAttribute('disabled')
  expect([isDisabled('Approve'), isDisabled('Reject')]).toEqual([true, false])
})

test('a failed refresh keeps the rows, says they may be old, and can be retried', async () => {
  const queryClient = renderInbox('all')
  await screen.findByText('Bishop')
  api.fetchCallouts.mockRejectedValueOnce(new Error('trader unreachable'))
  await act(() => queryClient.refetchQueries({ queryKey: ['callouts'] }))
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Activity may be out of date (trader unreachable)',
  )
  expect(screen.getByText('Bishop')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

test('only a press that starts on the backdrop closes the drawer', async () => {
  renderInbox('all')
  await screen.findByText('Bishop')
  const drawer = openDetails(/^Details of Bishop/)
  // Selecting the message text and letting go outside ends in a click on the dialog.
  fireEvent.pointerDown(within(drawer).getByText('Buying TSLA here'))
  fireEvent.click(drawer)
  expect(drawer.isConnected).toBe(true)

  fireEvent.pointerDown(drawer)
  fireEvent.click(drawer)
  expect(drawer.isConnected).toBe(false)
})

test.each([
  ['the callouts', () => api.fetchCallouts.mockRejectedValue(new Error('down')), /^Details of NVDA/],
  ['the settings', () => api.fetchSettings.mockRejectedValue(new Error('down')), /^Details of Demon/],
])('a waiting trade stays listed when %s cannot be read', async (_, breakRead, row) => {
  breakRead()
  const queryClient = renderInbox()
  expect((await screen.findByRole('alert')).textContent).toContain('unavailable (down)')
  deliverDecisions(queryClient, [PENDING])

  expect(await screen.findByText('awaiting approval: buy 4 NVDA')).toBeTruthy()
  expect(screen.queryByText('Bishop')).toBeNull()
  expect(within(openDetails(row)).getByRole('button', { name: 'Approve' })).toBeTruthy()
  // Nothing is known about the rest, so no tab claims a count of it.
  expect(screen.getByRole('button', { name: /^Did not trade/ }).textContent).toBe('Did not trade')
})

test('with live updates down, the page says waiting trades may be missing', async () => {
  api.fetchCallouts.mockResolvedValue([])
  const queryClient = renderInbox()
  await screen.findByText('No recent activity.')
  act(() => {
    queryClient.setQueryData(['live-updates-down'], true)
  })
  expect((await screen.findByRole('alert')).textContent).toMatch(/waiting for your approval may be missing/)
})

test.each(['sending', 'execution_failed'] as const)('a trade saved as %s whose order state is unknown says so and needs attention', async (kind) => {
  const unknown: Decision = {
    ...PENDING,
    kind,
    code: 'order_unknown',
    reason: 'The order may have been placed: check your broker account.',
  }
  api.fetchSettings.mockResolvedValue({ followedCallerIds: [] })
  api.fetchCallouts.mockResolvedValue([])
  const queryClient = renderInbox()
  await screen.findByText(/follows nobody yet/)
  deliverDecisions(queryClient, [unknown])

  await screen.findByText(unknown.reason)
  expect(screen.getByRole('button', { name: /^Needs attention/ }).textContent).toContain('1')
  expect(screen.getAllByText('order state unknown').length).toBeGreaterThan(0)
  expect(screen.queryByText('failed')).toBeNull()
  const drawer = openDetails(/^Details of NVDA/)
  expect(drawer.textContent).not.toContain('0 of 4')
  expect(within(drawer).queryByRole('button', { name: 'Approve' })).toBeNull()
})

test('a trade whose order was just sent counts as a trade and asks nothing of the user', async () => {
  const sent: Decision = { ...PENDING, kind: 'sending', reason: 'Sent to your broker. Waiting for its answer.' }
  const queryClient = renderInbox('all')
  await screen.findByText(PENDING.reason)
  deliverDecisions(queryClient, [sent])

  await screen.findByText(sent.reason)
  expect(screen.getByRole('button', { name: /^Needs attention/ }).textContent).not.toContain('1')
  expect(screen.getAllByText('sent').length).toBeGreaterThan(0)
})

test('the drawer says when a waiting trade was called, also without its message', async () => {
  api.fetchCallouts.mockResolvedValue([])
  const queryClient = renderInbox('all')
  await screen.findByText('No recent activity.')
  const DAY_MS = 24 * 60 * 60_000
  deliverDecisions(queryClient, [{ ...PENDING, at: new Date(Date.now() - 30 * DAY_MS).toISOString() }])
  await screen.findByText('awaiting approval: buy 4 NVDA')
  expect(openDetails(/^Details of NVDA/).textContent).toMatch(/Called .+\(30 days ago\)/)
})

test('a fill the stream missed shows once the feed has it', async () => {
  const working: Decision = { ...PENDING, kind: 'submitted', order: { ...PENDING.order!, status: 'queued' } }
  const filled: Decision = { ...working, order: { ...working.order!, status: 'filled', averageFillPrice: 172.5 } }
  const nvda = callout('demon-1', 'Demon', 'Buying NVDA here')
  api.fetchCallouts.mockResolvedValue([{ ...nvda, decision: working }])
  const queryClient = renderInbox()
  await screen.findByText('Demon')
  deliverDecisions(queryClient, [working])
  expect(screen.getAllByText('working').length).toBeGreaterThan(0)

  api.fetchCallouts.mockResolvedValue([{ ...nvda, decision: filled }])
  await act(() => queryClient.invalidateQueries({ queryKey: ['callouts'] }))
  expect((await screen.findAllByText('filled @ $172.50')).length).toBeGreaterThan(0)
  expect(screen.queryByText('working')).toBeNull()
})
