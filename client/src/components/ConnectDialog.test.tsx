// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ConnectBanner } from './ConnectBanner'
import { ConnectDialog } from './ConnectDialog'
import type {
  AccountSummary,
  AccountsResponse,
  AlpacaAccountSummary,
  BrokerConnectResult,
  BrokerStatus,
} from '../lib/api'

const api = vi.hoisted(() => ({
  fetchBrokerStatus: vi.fn<() => Promise<BrokerStatus>>(),
  connectBroker: vi.fn<(options: { force: boolean }) => Promise<BrokerConnectResult>>(),
  submitBrokerRedirect: vi.fn<(url: string) => Promise<void>>(),
  fetchAccounts: vi.fn<() => Promise<AccountsResponse>>(),
  fetchAlpacaPaper: vi.fn<(accountId: string) => Promise<AlpacaAccountSummary>>(),
}))
vi.mock('../lib/api', () => api)

const AUTH_URL = 'https://robinhood.com/mcp/trading?state=abc'
const READ_ONLY_REFUSAL =
  'Robinhood cannot be connected from this environment (TRADE_EXECUTION_MODE=read_only)'

const robinhood: AccountSummary = {
  id: 'account-robinhood',
  label: 'Robinhood',
  institution: 'robinhood',
  isPaper: false,
  connected: false,
  needsReconnect: false,
  executionMode: 'immediate',
  followedCallerCount: 1,
}
const paper: AlpacaAccountSummary = {
  ...robinhood,
  id: 'account-paper',
  label: 'Alpaca Paper',
  institution: 'alpaca-paper',
  isPaper: true,
  connected: true,
  executionMode: 'approval',
  externalAccountId: 'alpaca-account-1',
}

interface ListOptions {
  canConnectAlpacaPaper: boolean
  robinhoodConnected?: boolean
  /** The owner's Alpaca paper account, when they have one; `viewed` makes it the one shown. */
  paper?: AlpacaAccountSummary
  viewed?: string
}
const accountList = (options: ListOptions): AccountsResponse => ({
  selectedAccountId: options.viewed ?? robinhood.id,
  brokers: [
    { adapter: 'robinhood', account: { ...robinhood, connected: options.robinhoodConnected ?? false } },
    ...(options.paper
      ? [{ adapter: 'alpaca' as const, accounts: { [options.paper.id]: options.paper } }]
      : []),
  ],
  canConnectAlpacaPaper: options.canConnectAlpacaPaper,
})
const OWNER = accountList({ canConnectAlpacaPaper: true })

const disconnected: BrokerStatus = {
  connected: false,
  authUrl: null,
  tokenState: 'missing',
  executionMode: 'immediate',
}

/** jsdom's <dialog> is incomplete; showModal/close must flip the open flag. */
function stubDialog() {
  const proto = HTMLDialogElement.prototype
  proto.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  proto.close = function close() {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}

function renderDialog() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = vi.fn()
  const tree = (open: boolean) => (
    <QueryClientProvider client={queryClient}>
      <ConnectDialog open={open} force={false} onClose={onClose} />
    </QueryClientProvider>
  )
  const utils = render(tree(true))
  return {
    ...utils,
    onClose,
    dialog: () => utils.container.querySelector('dialog')!,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchBrokerStatus.mockResolvedValue(disconnected)
  api.connectBroker.mockResolvedValue({ connected: false, authUrl: AUTH_URL })
  api.submitBrokerRedirect.mockResolvedValue(undefined)
  api.fetchAccounts.mockResolvedValue(OWNER)
  api.fetchAlpacaPaper.mockResolvedValue(paper)
  vi.stubGlobal('open', vi.fn())
  stubDialog()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

// ---- The choice ---------------------------------------------------------------

test('a sign-in that may add Alpaca paper chooses first, and nothing starts until it does', async () => {
  const utils = renderDialog()

  const robinhoodChoice = await utils.findByRole('button', { name: /^Robinhood/ })
  const alpacaChoice = utils.getByRole('button', { name: /^Alpaca paper/ })
  expect(utils.getByRole('group', { name: 'What to connect' }).contains(alpacaChoice)).toBe(true)
  expect(alpacaChoice.textContent).toContain('A new account starts in approval mode')
  expect(utils.dialog().getAttribute('aria-label')).toBe('Connect an account')
  // Keyboard: focus lands on the first choice, and both are plain buttons.
  expect(document.activeElement).toBe(robinhoodChoice)

  expect(api.connectBroker).not.toHaveBeenCalled()
  expect(api.fetchAlpacaPaper).not.toHaveBeenCalled()
})

test('everyone else goes straight to the Robinhood login, with no choice shown', async () => {
  api.fetchAccounts.mockResolvedValue(accountList({ canConnectAlpacaPaper: false }))
  const utils = renderDialog()

  await waitFor(() => expect(api.connectBroker).toHaveBeenCalledWith({ force: false }, expect.anything()))
  expect(utils.queryByRole('button', { name: /^Alpaca paper/ })).toBeNull()
  expect(utils.dialog().getAttribute('aria-label')).toBe('Connect Robinhood')
  // There was no choice to go back to.
  await waitFor(() => expect(utils.container.querySelector(`a[href="${AUTH_URL}"]`)).not.toBeNull())
  expect(utils.queryByRole('button', { name: 'Back' })).toBeNull()
})

test('an account list that cannot be read also goes straight to Robinhood', async () => {
  api.fetchAccounts.mockRejectedValue(new Error('trader unreachable'))
  renderDialog()

  await waitFor(() => expect(api.connectBroker).toHaveBeenCalled())
})

// ---- Robinhood, after choosing it ----------------------------------------------

test('choosing Robinhood runs the Robinhood login as before', async () => {
  const utils = renderDialog()

  fireEvent.click(await utils.findByRole('button', { name: /^Robinhood/ }))

  await waitFor(() => expect(api.connectBroker).toHaveBeenCalledWith({ force: false }, expect.anything()))
  await waitFor(() => expect(utils.container.querySelector(`a[href="${AUTH_URL}"]`)).not.toBeNull())
  expect(utils.container.textContent).toContain('Authorize in Robinhood')
  expect(api.fetchAlpacaPaper).not.toHaveBeenCalled()
})

test('the Robinhood choice reads Reconnect when Robinhood is already connected', async () => {
  api.fetchAccounts.mockResolvedValue(accountList({ canConnectAlpacaPaper: true, robinhoodConnected: true }))
  const utils = renderDialog()

  expect(await utils.findByRole('button', { name: /^Reconnect Robinhood/ })).not.toBeNull()
})

test('on a deployment that refuses the Robinhood login, choosing it shows that refusal', async () => {
  api.connectBroker.mockRejectedValue(new Error(READ_ONLY_REFUSAL))
  const utils = renderDialog()

  fireEvent.click(await utils.findByRole('button', { name: /^Robinhood/ }))

  await waitFor(() => expect(utils.container.textContent).toContain(READ_ONLY_REFUSAL))
})

test('Back from the Robinhood step returns to the choice, where Alpaca paper can be chosen', async () => {
  api.connectBroker.mockRejectedValue(new Error(READ_ONLY_REFUSAL))
  const utils = renderDialog()

  fireEvent.click(await utils.findByRole('button', { name: /^Robinhood/ }))
  await waitFor(() => expect(utils.container.textContent).toContain(READ_ONLY_REFUSAL))

  fireEvent.click(utils.getByRole('button', { name: 'Back' }))

  const alpacaChoice = await utils.findByRole('button', { name: /^Alpaca paper/ })
  expect(utils.container.textContent).not.toContain(READ_ONLY_REFUSAL)
  expect(utils.dialog().getAttribute('aria-label')).toBe('Connect an account')
  expect(utils.onClose).not.toHaveBeenCalled()
  // Keyboard: focus is back on the first choice.
  expect(document.activeElement).toBe(utils.getByRole('button', { name: /^Robinhood/ }))

  fireEvent.click(alpacaChoice)
  await waitFor(() => expect(api.fetchAlpacaPaper).toHaveBeenCalledExactlyOnceWith(robinhood.id))
})

test('Back forgets what the Robinhood step showed; choosing Robinhood again asks the trader again', async () => {
  const utils = renderDialog()
  const authorizeLink = (): Element | null => utils.container.querySelector(`a[href="${AUTH_URL}"]`)
  fireEvent.click(await utils.findByRole('button', { name: /^Robinhood/ }))
  await waitFor(() => expect(authorizeLink()).not.toBeNull())
  // A code was handed in, and something else is half typed in the box.
  const pasteBox = (): HTMLInputElement => utils.container.querySelector('input')!
  fireEvent.change(pasteBox(), { target: { value: 'http://127.0.0.1:8788/oauth/callback?code=a&state=s' } })
  fireEvent.click(utils.getByRole('button', { name: 'Finish connecting' }))
  await waitFor(() => expect(utils.container.textContent).toContain('Code submitted'))
  fireEvent.change(pasteBox(), { target: { value: 'half-typed' } })

  fireEvent.click(utils.getByRole('button', { name: 'Back' }))
  await utils.findByRole('button', { name: /^Alpaca paper/ })

  // The trader still holds the authorization it started and hands out the same link.
  let answer: (result: BrokerConnectResult) => void = () => {}
  api.connectBroker.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  fireEvent.click(utils.getByRole('button', { name: /^Robinhood/ }))

  await waitFor(() => expect(api.connectBroker).toHaveBeenCalledTimes(2))
  // Nothing of the first visit is on screen while it answers.
  expect(authorizeLink()).toBeNull()
  expect(utils.container.textContent).toContain('Starting…')

  answer({ connected: false, authUrl: AUTH_URL })
  await waitFor(() => expect(authorizeLink()).not.toBeNull())
  expect(pasteBox().value).toBe('')
  expect(utils.container.textContent).not.toContain('Code submitted')
})

// ---- Alpaca paper ----------------------------------------------------------------

test('Alpaca paper adds the account for the viewed one, reads the list again and closes', async () => {
  const utils = renderDialog()
  await utils.findByRole('button', { name: /^Alpaca paper/ })
  const listReadsBefore = api.fetchAccounts.mock.calls.length

  fireEvent.click(utils.getByRole('button', { name: /^Alpaca paper/ }))

  await waitFor(() => expect(utils.onClose).toHaveBeenCalled())
  expect(api.fetchAlpacaPaper).toHaveBeenCalledExactlyOnceWith(robinhood.id)
  expect(api.fetchAccounts.mock.calls.length).toBeGreaterThan(listReadsBefore)
  expect(api.connectBroker).not.toHaveBeenCalled()
})

test('an Alpaca paper request that fails says why and keeps the dialog open', async () => {
  api.fetchAlpacaPaper.mockRejectedValueOnce(new Error('Alpaca paper is not configured.'))
  const utils = renderDialog()

  fireEvent.click(await utils.findByRole('button', { name: /^Alpaca paper/ }))

  expect((await utils.findByRole('alert')).textContent).toContain('Alpaca paper is not configured.')
  expect(utils.dialog().open).toBe(true)
  expect(utils.onClose).not.toHaveBeenCalled()
})

// ---- Where the banner starts a new connection -----------------------------------

function renderBanner() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ConnectBanner />
    </QueryClientProvider>,
  )
  return { queryClient, ...utils }
}

const disconnectedPaper: AlpacaAccountSummary = { ...paper, connected: false }

test('the banner opens the choice for a sign-in that may add Alpaca paper, under a name that fits it', async () => {
  const utils = renderBanner()

  fireEvent.click(await utils.findByRole('button', { name: 'Connect a broker' }))

  await utils.findByRole('group', { name: 'What to connect' })
  expect(utils.queryByRole('button', { name: 'Connect Robinhood' })).toBeNull()
  expect(api.connectBroker).not.toHaveBeenCalled()
  expect(api.fetchAlpacaPaper).not.toHaveBeenCalled()
})

test('a sign-in that may not add Alpaca paper, viewing a disconnected Alpaca account, is offered nothing', async () => {
  api.fetchAccounts.mockResolvedValue(
    accountList({ canConnectAlpacaPaper: false, paper: disconnectedPaper, viewed: disconnectedPaper.id }),
  )
  const utils = renderBanner()

  await waitFor(() => expect(utils.container.textContent).toContain(`${disconnectedPaper.label} not connected`))
  expect(utils.queryByRole('button')).toBeNull()
})

test('the banner believes the account list about an Alpaca account, not the status', async () => {
  // The status route only knows stored Robinhood credentials: it says "not connected" throughout.
  api.fetchAccounts.mockResolvedValue(
    accountList({ canConnectAlpacaPaper: true, paper: disconnectedPaper, viewed: disconnectedPaper.id }),
  )
  const utils = renderBanner()
  await waitFor(() => expect(utils.container.textContent).toContain(`${disconnectedPaper.label} not connected`))

  api.fetchAccounts.mockResolvedValue(
    accountList({ canConnectAlpacaPaper: true, paper, viewed: paper.id }),
  )
  await utils.queryClient.invalidateQueries({ queryKey: ['accounts'] })

  await waitFor(() => expect(utils.container.textContent).toBe(''))
})
