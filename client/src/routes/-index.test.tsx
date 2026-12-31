// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { AccountGate } from '../components/AccountGate'
import type {
  AccountsResponse,
  BookResponse,
  Caller,
  CalloutItem,
  Decision,
  TrackedPosition,
  TradeSettings,
} from '../lib/api'
import { Route } from './index'

const listViewing = (selectedAccountId: string): AccountsResponse => ({
  selectedAccountId,
  brokers: [],
  canConnectAlpacaPaper: false,
})

const api = vi.hoisted(() => ({
  fetchAccounts: vi.fn<() => Promise<AccountsResponse>>(),
  setAccountChangedHandler: vi.fn(),
  fetchBook: vi.fn<() => Promise<BookResponse>>(),
  fetchCallers: vi.fn<() => Promise<Caller[]>>(),
  fetchCallouts: vi.fn<() => Promise<CalloutItem[]>>(async () => []),
  fetchPortfolio: vi.fn(async () => ({ portfolioValueUsd: 1000, openPositions: 0 })),
  fetchSettings: vi.fn<() => Promise<Pick<TradeSettings, 'followedCallerIds'>>>(async () => ({
    followedCallerIds: ['caller-harvey'],
  })),
  approveTrade: vi.fn(),
  rejectTrade: vi.fn(),
}))
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  ...api,
}))
// The test plays the stream's part by writing the caches it fills.
vi.mock('../lib/stream', () => ({ useTraderStream: vi.fn() }))

const HARVEY: Caller = {
  id: 'caller-harvey',
  authorId: 'harvey',
  displayName: 'Harvey',
  avatarUrl: null,
  lastSeenAt: '2026-11-11T14:00:00.000Z',
}

const EMPTY_BOOK: BookResponse = {
  period: 'today',
  today: '2026-11-11',
  asOf: '2026-11-11T15:00:00.000Z',
  open: [],
  closed: [],
}

/** What an account with nothing in it reads as once it HAS loaded. */
const REAL_ZEROS = ['Open 0', 'Closed today 0', 'no closes yet', '+$0', 'No trades yet.']

const Dashboard = Route.options.component!

async function renderDashboard() {
  // The router plugin splits a route's component into its own chunk; the
  // router loads it before rendering, and so does this.
  await Dashboard.preload?.()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AccountGate>
          <Dashboard />
        </AccountGate>
      ),
    }),
    history: createMemoryHistory(),
  })
  await router.load()
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  )
  return { queryClient, ...utils }
}

/** The book request, left unanswered until the test answers it. */
function pendingBook(): (book: BookResponse) => void {
  let answer: (book: BookResponse) => void = () => {}
  api.fetchBook.mockImplementation(() => new Promise<BookResponse>((resolve) => (answer = resolve)))
  return (book) => answer(book)
}

const kpiValue = (container: HTMLElement, label: string): string | null | undefined =>
  Array.from(container.querySelectorAll('p'))
    .find((p) => p.textContent === label)
    ?.nextElementSibling?.textContent

function expectPlaceholders(container: HTMLElement): void {
  const text = container.textContent ?? ''
  for (const zero of REAL_ZEROS) expect(text, zero).not.toContain(zero)
  for (const label of ['Day P&L', 'Winners', 'Losers', 'Win rate']) {
    expect(kpiValue(container, label), label).toBe('—')
  }
  expect(text).toContain('Open —')
  expect(text).toContain('Closed today —')
  // The open entries and My trades each say they are loading.
  expect(text.match(/Loading…/g)?.length).toBeGreaterThanOrEqual(2)
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchAccounts.mockResolvedValue(listViewing('account-robinhood'))
  api.fetchCallouts.mockResolvedValue([])
  api.fetchCallers.mockResolvedValue([HARVEY])
})

afterEach(() => {
  cleanup()
})

test('a busy portfolio notice clears on the next scheduled portfolio poll', async () => {
  const PORTFOLIO_POLL_MS = 3 * 60_000
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    api.fetchBook.mockResolvedValue(EMPTY_BOOK)
    api.fetchPortfolio
      .mockRejectedValueOnce(new Error('the broker is busy'))
      .mockResolvedValue({ portfolioValueUsd: 20, openPositions: 0 })
    const { container } = await renderDashboard()
    await waitFor(() =>
      expect(container.textContent).toContain('Portfolio unavailable (the broker is busy)'),
    )
    expect(api.fetchPortfolio).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PORTFOLIO_POLL_MS)
    })
    await waitFor(() => expect(container.textContent).not.toContain('Portfolio unavailable'))
    expect(container.textContent).toContain('$20.00')
  } finally {
    vi.useRealTimers()
  }
})

test('figures that have not loaded read as placeholders, on first load and after an account switch', async () => {
  let answerBook = pendingBook()
  const { container, queryClient } = await renderDashboard()

  // First load: the account list has answered and nothing else has yet. The
  // book has been asked for by then, so the answer below has someone waiting.
  await waitFor(() => {
    expectPlaceholders(container)
    expect(api.fetchBook).toHaveBeenCalledTimes(1)
  })

  // The book answers and the stream delivers its first snapshot: an account
  // with nothing in it now reads as real zeros.
  await act(async () => {
    answerBook(EMPTY_BOOK)
    queryClient.setQueryData<Decision[]>(['decisions'], [])
  })
  await waitFor(() => expect(container.textContent).toContain('Open 0'))
  for (const zero of REAL_ZEROS) expect(container.textContent, zero).toContain(zero)

  // The account list names another account: AccountGate empties every cache
  // (useResetOnAccountSwitch), so it is back to placeholders until the new
  // account's figures arrive.
  answerBook = pendingBook()
  await act(async () => {
    queryClient.setQueryData<AccountsResponse>(['accounts'], listViewing('account-paper'))
  })
  await waitFor(() => {
    expectPlaceholders(container)
    expect(api.fetchBook).toHaveBeenCalledTimes(2)
  })

  await act(async () => {
    answerBook(EMPTY_BOOK)
    queryClient.setQueryData<Decision[]>(['decisions'], [])
  })
  await waitFor(() => expect(container.textContent).toContain('Open 0'))
  expect(container.textContent).toContain('No trades yet.')
})

const position = (overrides: Partial<TrackedPosition>): TrackedPosition => ({
  messageId: 'm',
  authorId: 'harvey',
  ticker: 'SPY',
  option: { optionType: 'call', strike: 680, expiration: '2026-11-13' },
  entryPrice: 1,
  nominalQty: 50,
  openedAt: '2026-11-11T14:00:00.000Z',
  closedAt: null,
  closedBy: null,
  exitPrice: null,
  lastMark: null,
  lastMarkAt: null,
  highestPct: null,
  highestPrice: null,
  ladder: [],
  fills: [],
  result: null,
  remainingQty: 50,
  realizedPnl: 0,
  unrealizedPnl: null,
  pctNow: null,
  ...overrides,
})

/**
 * Two Callers' entries; the account follows harvey only.
 * Following: Open 1, nothing closed, Day P&L -$100.
 * Everyone:  Open 2, one close,      Day P&L -$500.
 */
const TWO_CALLER_BOOK: BookResponse = {
  ...EMPTY_BOOK,
  open: [
    position({ messageId: 'harvey-open', authorId: 'harvey', ticker: 'QQQ', unrealizedPnl: -100 }),
    position({ messageId: 'swift-open', authorId: 'swift', ticker: 'TSLA', unrealizedPnl: -900 }),
  ],
  closed: [
    position({
      messageId: 'swift-closed',
      authorId: 'swift',
      ticker: 'NVDA',
      closedAt: '2026-11-11T15:00:00.000Z',
      result: 'win',
      realizedPnl: 500,
    }),
  ],
}

function expectBookPlaceholders(container: HTMLElement): void {
  const text = container.textContent ?? ''
  for (const label of ['Day P&L', 'Winners', 'Losers', 'Win rate']) {
    expect(kpiValue(container, label), label).toBe('—')
  }
  expect(text).toContain('Open —')
  expect(text).toContain('Closed today —')
  // No entry of any Caller is listed.
  for (const ticker of ['QQQ', 'TSLA', 'NVDA']) expect(text, ticker).not.toContain(ticker)
}

function expectEveryonesBook(container: HTMLElement): void {
  const text = container.textContent ?? ''
  expect(kpiValue(container, 'Day P&L')).toBe('-$500')
  expect(text).toContain('Open 2')
  expect(text).toContain('Closed today 1')
  for (const ticker of ['QQQ', 'TSLA', 'NVDA']) expect(text, ticker).toContain(ticker)
}

const chooseBook = (container: HTMLElement, whose: 'following' | 'all'): void => {
  fireEvent.change(container.querySelector('select')!, { target: { value: whose } })
}

test("the Following book waits for the account's settings; everyone's figures never stand in", async () => {
  const answerBook = pendingBook()
  let answerSettings: (settings: Pick<TradeSettings, 'followedCallerIds'>) => void = () => {}
  api.fetchSettings.mockImplementationOnce(() => new Promise((resolve) => (answerSettings = resolve)))
  const { container } = await renderDashboard()
  await waitFor(() => {
    expect(api.fetchBook).toHaveBeenCalledTimes(1)
    expect(api.fetchSettings).toHaveBeenCalledTimes(1)
  })

  // The book has answered; whom the account follows is not known yet.
  await act(async () => answerBook(TWO_CALLER_BOOK))
  await waitFor(() => expect(container.textContent).toContain('marks as of'))
  expectBookPlaceholders(container)
  expect(container.textContent).toContain('Loading…')

  // Everyone's book does not depend on the settings: it shows at once, and
  // going back to Following is back to placeholders.
  chooseBook(container, 'all')
  expectEveryonesBook(container)
  chooseBook(container, 'following')
  expectBookPlaceholders(container)

  await act(async () => answerSettings({ followedCallerIds: ['caller-harvey'] }))
  await waitFor(() => expect(container.textContent).toContain('Open 1'))
  expect(kpiValue(container, 'Day P&L')).toBe('-$100')
  expect(container.textContent).toContain('Closed today 0')
  expect(container.textContent).toContain('QQQ')
  expect(container.textContent).not.toContain('TSLA')
})

test('settings that cannot be read leave the Following book as placeholders and say why', async () => {
  const answerBook = pendingBook()
  api.fetchSettings.mockImplementationOnce(async () => {
    throw new Error('trader unreachable')
  })
  const { container } = await renderDashboard()
  await waitFor(() => expect(api.fetchBook).toHaveBeenCalledTimes(1))
  await act(async () => answerBook(TWO_CALLER_BOOK))

  await waitFor(() =>
    expect(container.textContent).toContain('Followed Callers unavailable (trader unreachable)'),
  )
  expectBookPlaceholders(container)

  chooseBook(container, 'all')
  expectEveryonesBook(container)
  expect(container.textContent).not.toContain('Followed Callers unavailable')
})

test('Callers that cannot be read leave the Following book as placeholders and say why', async () => {
  api.fetchCallers.mockRejectedValue(new Error('trader unreachable'))
  api.fetchBook.mockResolvedValue(TWO_CALLER_BOOK)
  const { container } = await renderDashboard()
  await waitFor(() =>
    expect(container.textContent).toContain('Followed Callers unavailable (trader unreachable)'),
  )
  expectBookPlaceholders(container)
})

const PARKED: Decision = {
  at: '2026-11-11T14:00:01.000Z',
  messageId: 'harvey-open',
  kind: 'pending_approval',
  code: null,
  reason: 'awaiting approval: buy 4 QQQ',
  ticker: 'QQQ',
  action: 'buy',
  order: {
    symbol: 'QQQ',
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
const CALLOUT: CalloutItem = {
  messageId: 'harvey-open',
  channelId: 'c1',
  channelName: 'alerts',
  authorId: 'harvey',
  authorName: 'Harvey',
  timestamp: '2026-11-11T14:00:00.000Z',
  content: 'Buying QQQ',
  embeds: [],
  parseStatus: 'parsed',
  parse: { action: 'buy', limitPrice: null },
  decision: null,
}
const bookWith = (decision: Decision): BookResponse => ({
  ...EMPTY_BOOK,
  open: [position({ messageId: 'harvey-open', ticker: 'QQQ', decision })],
})

test.each([
  ['is approved', () => api.approveTrade.mockResolvedValue({})],
  ['was already handled elsewhere', () =>
    api.approveTrade.mockRejectedValue(new Error('no trade awaiting approval for that callout'))],
])('the position card stops offering Approve once the trade %s', async (_, answerApproval) => {
  answerApproval()
  const bought: Decision = { ...PARKED, kind: 'submitted', reason: 'bought 4 QQQ' }
  api.fetchBook.mockResolvedValue(bookWith(PARKED))
  const { container, queryClient } = await renderDashboard()
  const page = within(container)
  await act(async () => {
    queryClient.setQueryData<Decision[]>(['decisions'], [PARKED])
  })
  // The banner, the position card and My trades each offer it.
  await waitFor(() => expect(page.getAllByRole('button', { name: 'Approve' })).toHaveLength(3))

  api.fetchBook.mockResolvedValue(bookWith(bought))
  fireEvent.click(page.getAllByRole('button', { name: 'Approve' })[0]!)
  await waitFor(() => expect(api.approveTrade).toHaveBeenCalledTimes(1))
  // The stream is down and brings no outcome: the card has it from the book.
  const card = within(container.querySelector<HTMLElement>('article')!)
  await waitFor(() => expect(card.queryAllByRole('button', { name: /Approve|Working/ })).toEqual([]))
})

test('a trade handled in another tab stops being offered everywhere at once', async () => {
  const callout = { ...CALLOUT, decision: PARKED }
  api.fetchBook.mockResolvedValue(bookWith(PARKED))
  api.fetchCallouts.mockResolvedValue([callout])
  const { container, queryClient } = await renderDashboard()
  const page = within(container)
  await act(async () => {
    queryClient.setQueryData<Decision[]>(['decisions'], [PARKED])
  })
  // The banner, the position card, My trades and the callout card.
  await waitFor(() => expect(page.getAllByRole('button', { name: 'Approve' })).toHaveLength(4))

  await act(async () => {
    queryClient.setQueryData<Decision[]>(['decisions'], [{ ...PARKED, kind: 'submitted', reason: 'bought 4 QQQ' }])
  })
  await waitFor(() => expect(page.queryAllByRole('button', { name: 'Approve' })).toEqual([]))
})

test('with live updates down, the dashboard says waiting trades may be missing', async () => {
  api.fetchBook.mockResolvedValue(EMPTY_BOOK)
  const { container, queryClient } = await renderDashboard()
  await waitFor(() => expect(container.textContent).toContain('Open 0'))
  expect(container.textContent).not.toContain('Live updates are down')
  await act(async () => {
    queryClient.setQueryData(['live-updates-down'], true)
  })
  await waitFor(() =>
    expect(container.textContent).toContain('waiting for your approval may be missing'),
  )
})

const DAY_MS = 24 * 60 * 60_000
const waitingSince = (messageId: string, daysAgo: number): Decision => ({
  ...PARKED,
  messageId,
  at: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
})

test('each Approve says when the trade was called, and how old it is once that is days', async () => {
  const old = waitingSince('harvey-open', 30)
  api.fetchBook.mockResolvedValue({
    ...EMPTY_BOOK,
    open: [position({ messageId: old.messageId, ticker: 'QQQ', openedAt: old.at, decision: old })],
  })
  const { container, queryClient } = await renderDashboard()
  await act(async () => {
    queryClient.setQueryData<Decision[]>(['decisions'], [old, { ...waitingSince('new', 0), ticker: 'AMD' }])
  })
  await waitFor(() => expect(container.querySelector('article')?.textContent).toMatch(/Called .+\(30 days ago\)/))
  const rows = Array.from(container.querySelectorAll('section li'))
  expect(rows.find((row) => row.textContent?.startsWith('QQQ'))?.textContent).toMatch(/Called .+\(30 days ago\)/)
  const fresh = rows.find((row) => row.textContent?.startsWith('AMD'))?.textContent
  expect(fresh).toMatch(/Called /)
  expect(fresh).not.toContain('ago')
})

test('the banner lists the newest waiting trades and links to Activity for the rest', async () => {
  api.fetchBook.mockResolvedValue(EMPTY_BOOK)
  const { container, queryClient } = await renderDashboard()
  await act(async () => {
    queryClient.setQueryData<Decision[]>(
      ['decisions'],
      Array.from({ length: 8 }, (_, n) => ({ ...waitingSince(`waiting-${n}`, n), reason: `waiting ${n}` })),
    )
  })
  const heading = await within(container).findByText('8 trades awaiting your approval')
  const banner = heading.closest('section')!
  expect(Array.from(banner.querySelectorAll('li'), (row) => row.textContent?.match(/waiting \d/)?.[0])).toEqual(
    [0, 1, 2, 3, 4].map((n) => `waiting ${n}`),
  )
  const link = within(banner).getByRole('link', { name: 'See the other 3 in Activity' })
  expect(link.getAttribute('href')).toBe('/activity')
})
