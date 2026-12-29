import { QueryClient } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'

import type { AccountsResponse, TradeSettings } from './api'
import { cacheSavedSettings } from './settingsSync'

vi.mock('./api', () => ({ TRADER_URL: '' }))

const viewing = (selectedAccountId: string): AccountsResponse => ({
  selectedAccountId,
  brokers: [],
  canConnectAlpacaPaper: false,
})
const following = (id: string) => ({ followedCallerIds: [id] }) as TradeSettings

test('a save that answers after an account switch never lands in the new account', async () => {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['accounts'], viewing('account-paper'))
  queryClient.setQueryData(['settings'], following('paper-caller'))

  await cacheSavedSettings(queryClient, following('robinhood-caller'), 'account-robinhood')
  expect(queryClient.getQueryData(['settings'])).toEqual(following('paper-caller'))

  await cacheSavedSettings(queryClient, following('new-caller'), 'account-paper')
  expect(queryClient.getQueryData(['settings'])).toEqual(following('new-caller'))
})
