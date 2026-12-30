// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ViewedAccountContext } from '../lib/accounts'
import type {
  AccountSummary,
  AccountsResponse,
  AlpacaAccountSummary,
  BrokerConnectResult,
  BrokerStatus,
  Caller,
  TradeSettings,
} from '../lib/api'
import { Route } from './settings'

const api = vi.hoisted(() => ({
  TRADER_URL: '',
  authHeadersFor: (accountId: string) => ({ 'x-viewed-account': accountId }),
  fetchAccounts: vi.fn<() => Promise<AccountsResponse>>(),
  fetchBrokerStatus: vi.fn<() => Promise<BrokerStatus>>(),
  fetchSettings: vi.fn<() => Promise<TradeSettings>>(),
  fetchCallers: vi.fn<() => Promise<Caller[]>>(async () => []),
  fetchPortfolio: vi.fn(async () => ({ portfolioValueUsd: 1000, buyingPowerUsd: 500, openPositions: 0 })),
  connectBroker: vi.fn<(options: { force: boolean }) => Promise<BrokerConnectResult>>(),
  submitBrokerRedirect: vi.fn(),
  disconnectBroker: vi.fn(),
}))
vi.mock('../lib/api', () => api)
// Reached through AccountMenu (the page borrows its AccountBadge); it reads
// the stored session as it loads.
vi.mock('../lib/auth', () => ({
  signOut: vi.fn(),
  useAuth: () => ({ email: 'owner@example.com', isLoading: false, session: null }),
}))

const SETTINGS: TradeSettings = {
  executionMode: 'approval',
  equitySmallPct: 1,
  equityMediumPct: 2,
  equityFullPct: 3,
  optionsSmallPct: 1,
  optionsMediumPct: 2,
  optionsFullPct: 3,
  optionsLottoPct: 1,
  maxSingleContractPct: 5,
  maxTradesPerDay: 5,
  cooldownSeconds: 0,
  allowedTickers: [],
  blockedTickers: [],
  minConfidence: 0.5,
  regularHoursOnly: true,
  allowLottoTrades: false,
  buyUnpricedCallouts: false,
  slippagePct: 5,
  followedCallerIds: null,
  maxLossPct: null,
  maxLossUsd: null,
  maxDailyLossPct: null,
  maxDailyLossUsd: null,
  exitMode: 'caller',
  trimLevels: [],
}

const robinhood: AccountSummary = {
  id: 'account-robinhood',
  label: 'Robinhood',
  institution: 'robinhood',
  isPaper: false,
  connected: false,
  needsReconnect: false,
  executionMode: 'approval',
  followedCallerCount: 1,
}
const paper: AlpacaAccountSummary = {
  ...robinhood,
  id: 'account-paper',
  label: 'Alpaca Paper',
  institution: 'alpaca-paper',
  isPaper: true,
  externalAccountId: 'alpaca-account-1',
}

interface Viewing {
  canConnectAlpacaPaper: boolean
  /** The Alpaca account's state when it is the one viewed; Robinhood is viewed otherwise. */
  paper?: Pick<AccountSummary, 'connected' | 'needsReconnect'>
}
const list = ({ canConnectAlpacaPaper, paper: paperState }: Viewing): AccountsResponse => ({
  selectedAccountId: paperState ? paper.id : robinhood.id,
  brokers: [
    { adapter: 'robinhood', account: robinhood },
    { adapter: 'alpaca', accounts: { [paper.id]: { ...paper, ...paperState } } },
  ],
  canConnectAlpacaPaper,
})

const DISCONNECTED = { connected: false, needsReconnect: false }
const CONNECTED = { connected: true, needsReconnect: false }

/** What the status route says of any account without stored credentials. */
const noCredentials: BrokerStatus = {
  connected: false,
  authUrl: null,
  tokenState: 'missing',
  executionMode: 'approval',
}

const SettingsPage = Route.options.component!

async function renderSettings(viewing: Viewing, status: BrokerStatus = noCredentials) {
  const accounts = list(viewing)
  api.fetchAccounts.mockResolvedValue(accounts)
  api.fetchBrokerStatus.mockResolvedValue(status)
  // The router plugin splits a route's component into its own chunk.
  await SettingsPage.preload?.()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ViewedAccountContext value={accounts.selectedAccountId}>
        <SettingsPage />
      </ViewedAccountContext>
    </QueryClientProvider>,
  )
  const heading = await utils.findByText(/ connection$/)
  await waitFor(() => expect(api.fetchBrokerStatus).toHaveBeenCalled())
  const card = heading.closest('section') ?? heading.parentElement!
  await waitFor(() => expect(card.textContent).not.toContain('Checking…'))
  return {
    ...utils,
    card,
    /** The names of the card's own buttons, in order; its dialog's are not the card's. */
    controls: () =>
      Array.from(card.querySelectorAll('button'))
        .filter((button) => button.closest('dialog') === null)
        .map((button) => button.textContent),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchSettings.mockResolvedValue(SETTINGS)
  api.connectBroker.mockResolvedValue({ connected: false, authUrl: null })
  const proto = HTMLDialogElement.prototype
  proto.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  proto.close = function close() {
    this.removeAttribute('open')
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('a sign-in that cannot connect other brokers sees the Robinhood card as it always was', async () => {
  const disconnected = await renderSettings({ canConnectAlpacaPaper: false })
  expect(disconnected.card.textContent).toContain('Not connected')
  expect(disconnected.controls()).toEqual(['Connect a broker'])
  fireEvent.click(disconnected.getByRole('button', { name: 'Connect a broker' }))
  fireEvent.click(await disconnected.findByRole('button', { name: /Robinhood/ }))
  await waitFor(() => expect(api.connectBroker).toHaveBeenCalledWith({ force: false }, expect.anything()))
  cleanup()

  const connected = await renderSettings(
    { canConnectAlpacaPaper: false },
    { ...noCredentials, connected: true, tokenState: 'valid' },
  )
  expect(connected.card.textContent).toContain('Connected')
  expect(connected.controls()).toEqual(['Reconnect', 'Disconnect'])
})

test('one that can is offered the choice from a Robinhood account that is not connected', async () => {
  const utils = await renderSettings({ canConnectAlpacaPaper: true })
  expect(utils.controls()).toEqual(['Connect a broker'])

  fireEvent.click(utils.getByRole('button', { name: 'Connect a broker' }))

  await utils.findByRole('group', { name: 'What to connect' })
  expect(api.connectBroker).not.toHaveBeenCalled()
})

test('a disconnected Alpaca account offers the choice', async () => {
  const utils = await renderSettings({ canConnectAlpacaPaper: true, paper: DISCONNECTED })
  expect(utils.card.textContent).toContain('Not connected')
  expect(utils.controls()).toEqual(['Connect a broker'])

  fireEvent.click(utils.getByRole('button', { name: 'Connect a broker' }))

  await utils.findByRole('group', { name: 'What to connect' })
  expect(api.connectBroker).not.toHaveBeenCalled()
})

test('the default trim targets can be saved, and so can any whole percentage', async () => {
  const trimLevels = [25, 50, 75, 100].map((gainPct) => ({ gainPct, portionPct: 25 }))
  api.fetchSettings.mockResolvedValue({ ...SETTINGS, trimLevels })
  const utils = await renderSettings({ canConnectAlpacaPaper: false })
  const form = utils.getByRole('button', { name: 'Save settings' }).closest('form')!
  const gain = utils.getByLabelText('Target 1 gain (%)') as HTMLInputElement
  expect(gain.value).toBe('25')

  expect(form.checkValidity()).toBe(true)

  fireEvent.change(gain, { target: { value: '26' } })
  expect(form.checkValidity()).toBe(true)
})

test('the same account, for a sign-in that may not add Alpaca paper: said, with nothing to press', async () => {
  const utils = await renderSettings({ canConnectAlpacaPaper: false, paper: DISCONNECTED })
  expect(utils.card.textContent).toContain('Not connected')
  expect(utils.controls()).toEqual([])
})

test('a connected Alpaca account reads Connected and can disconnect', async () => {
  const utils = await renderSettings({ canConnectAlpacaPaper: true, paper: CONNECTED })
  expect(utils.card.textContent).toContain('Connected')
  expect(utils.card.textContent).not.toContain('Not connected')
  expect(utils.controls()).toEqual(['Disconnect'])
})

const caller = (authorId: string, displayName: string): Caller => ({
  authorId,
  displayName,
  avatarUrl: null,
  lastSeenAt: '2026-12-29T15:00:00.000Z',
})

/** Records what each save sends; the trader keeps a Following list it is not sent. */
function stubSave() {
  const put = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json({ settings: { ...SETTINGS, ...JSON.parse(init.body as string) } }),
  )
  vi.stubGlobal('fetch', put)
  return () => JSON.parse(put.mock.calls[0]![1].body as string) as Partial<TradeSettings>
}

test('saving settings says nothing about Following unless it was edited here', async () => {
  const sentBody = stubSave()
  const utils = await renderSettings({ canConnectAlpacaPaper: false })
  fireEvent.change(utils.getByLabelText('Max trades per day'), { target: { value: '3' } })
  fireEvent.click(utils.getByRole('button', { name: 'Save settings' }))
  await utils.findByText('Saved.')
  expect(sentBody()).toMatchObject({ maxTradesPerDay: 3 })
  expect(sentBody()).not.toHaveProperty('followedCallerIds')
})

test('an edit to Following here is applied to the list as it is when saving', async () => {
  const sentBody = stubSave()
  api.fetchCallers.mockResolvedValue([caller('demon', 'Demon'), caller('bishop', 'Bishop')])
  api.fetchSettings.mockResolvedValue({ ...SETTINGS, followedCallerIds: ['demon'] })
  const utils = await renderSettings({ canConnectAlpacaPaper: false })
  fireEvent.click(await utils.findByTitle('Unfollow Demon'))
  // Bishop was followed on the Callers page, in another tab.
  api.fetchSettings.mockResolvedValue({ ...SETTINGS, followedCallerIds: ['demon', 'bishop'] })
  fireEvent.click(utils.getByRole('button', { name: 'Save settings' }))
  await utils.findByText('Saved.')
  expect(sentBody().followedCallerIds).toEqual(['bishop'])
})

test('callouts with no stated price are skipped until turned on, and slippage says which buys it is for', async () => {
  const sentBody = stubSave()
  const utils = await renderSettings({ canConnectAlpacaPaper: false })
  const whenUnpriced = utils.getByLabelText('When a callout states no price') as HTMLSelectElement
  const slippage = utils.getByLabelText('Slippage (%), for buys with no stated price') as HTMLInputElement
  expect(whenUnpriced.selectedOptions[0]!.textContent).toBe('Skip it')
  expect(slippage).toMatchObject({ value: '5', min: '0', max: '10' })
  expect(slippage.closest('section')!.textContent).toContain('It applies only to buys with no stated price')

  fireEvent.change(whenUnpriced, { target: { value: 'true' } })
  fireEvent.change(slippage, { target: { value: '2.5' } })
  fireEvent.click(utils.getByRole('button', { name: 'Save settings' }))

  await utils.findByText('Saved.')
  expect(sentBody()).toMatchObject({ buyUnpricedCallouts: true, slippagePct: 2.5 })
})
