/**
 * Settings write path, isolated on purpose. Save goes to the trader's
 * PUT /api/settings, which upserts the caller's single settings row and is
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
  TRADER_URL,
  authHeadersFor,
  fetchSettings,
  reportUnauthorized,
  type AccountsResponse,
  type TradeSettings,
  type TradeSettingsInput,
} from './api'
import { applyFollowingEdit, type FollowingEdit } from './following'

export interface FollowingChange {
  edit: FollowingEdit
  rosterIds: readonly string[]
}

export async function saveSettings(
  settings: Omit<TradeSettingsInput, 'followedCallerIds'>,
  accountId: string,
  following?: FollowingChange,
): Promise<TradeSettings> {
  const body: TradeSettingsInput = following
    ? { ...settings, followedCallerIds: await followedAfter(following) }
    : settings
  return putSettings('/api/settings', body, accountId)
}

/** Save only whom the account follows; the server leaves every other setting alone. */
export async function saveFollowing(
  following: FollowingChange,
  accountId: string,
): Promise<TradeSettings> {
  const followedCallerIds = await followedAfter(following)
  return putSettings('/api/settings/following', { followedCallerIds }, accountId)
}

/** Read again rather than taken from a cache that may predate a change made in another tab. */
async function followedAfter({ edit, rosterIds }: FollowingChange): Promise<string[] | null> {
  const { followedCallerIds } = await fetchSettings()
  return applyFollowingEdit(followedCallerIds, edit, rosterIds)
}

async function putSettings(
  path: string,
  body: TradeSettingsInput,
  accountId: string,
): Promise<TradeSettings> {
  const res = await fetch(`${TRADER_URL}${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...authHeadersFor(accountId) },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    if (res.status === 401) reportUnauthorized()
    throw new Error(`PUT ${path} failed: ${res.status} ${await res.text()}`)
  }
  const { settings: saved } = (await res.json()) as { settings: TradeSettings }
  return saved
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
