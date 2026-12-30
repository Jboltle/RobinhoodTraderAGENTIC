/**
 * Settings write path, isolated on purpose. Save goes to the trader's
 * PUT /api/settings, which writes the account's settings and is
 * picked up by the next callout. The form initializes from GET /api/settings
 * (fully resolved values), so every save writes a complete snapshot, except
 * for whom the account follows: that is also edited on the Callers page, so it
 * is sent only when it was edited, and the server keeps it otherwise.
 * `accountId` is the account the form was loaded for: the server refuses the
 * save when that is no longer the selected one.
 */
import type { QueryClient } from '@tanstack/react-query'

import { ACCOUNTS_QUERY_KEY } from './accounts'
import {
  fetchSettings,
  putFollowing,
  putSettings,
  type AccountsResponse,
  type TradeSettings,
  type TradeSettingsInput,
} from './api'
import { applyFollowingEdit, type FollowingEdit } from './following'

export async function saveSettings(
  settings: Omit<TradeSettingsInput, 'followedCallerIds'>,
  accountId: string,
  following?: FollowingEdit,
): Promise<TradeSettings> {
  const body: TradeSettingsInput = following
    ? { ...settings, followedCallerIds: await followedAfter(following) }
    : settings
  return putSettings(body, accountId)
}

/** Save only whom the account follows; the server leaves every other setting alone. */
export async function saveFollowing(
  following: FollowingEdit,
  accountId: string,
): Promise<TradeSettings> {
  return putFollowing(await followedAfter(following), accountId)
}

/** Read again rather than taken from a cache that may predate a change made in another tab. */
async function followedAfter(edit: FollowingEdit): Promise<string[]> {
  const { followedCallerIds } = await fetchSettings()
  return applyFollowingEdit(followedCallerIds, edit)
}

/**
 * Show what a save answered with, instead of asking again: a failed read after
 * a good save would leave the old values on screen beside "Saved.".
 */
export async function cacheSavedSettings(
  queryClient: QueryClient,
  saved: TradeSettings,
  accountId: string,
): Promise<void> {
  // The account menu shows the execution mode and whether anyone is followed.
  void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
  const viewed = queryClient.getQueryData<AccountsResponse>(ACCOUNTS_QUERY_KEY)?.selectedAccountId
  // The account was switched while the save ran: the cache is the new one's.
  if (viewed !== undefined && viewed !== accountId) return
  // A read that started before the save would put the old values back.
  await queryClient.cancelQueries({ queryKey: ['settings'] })
  queryClient.setQueryData(['settings'], saved)
}
