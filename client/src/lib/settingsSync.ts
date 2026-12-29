/**
 * Settings write path, isolated on purpose. Save goes to the trader's
 * PUT /api/settings, which upserts the caller's single settings row and is
 * picked up by the next callout. The form initializes from GET /api/settings
 * (fully resolved values), so every save writes a complete snapshot.
 * `accountId` is the account the form was loaded for: the server refuses the
 * save when that is no longer the selected one.
 */
import {
  TRADER_URL,
  authHeadersFor,
  fetchSettings,
  type TradeSettings,
  type TradeSettingsInput,
} from './api'

export async function saveSettings(
  settings: TradeSettingsInput,
  accountId: string,
): Promise<TradeSettings> {
  const res = await fetch(`${TRADER_URL}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...authHeadersFor(accountId) },
    body: JSON.stringify(settings),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`PUT /api/settings failed: ${res.status} ${body}`)
  }
  const { settings: saved } = (await res.json()) as { settings: TradeSettings }
  return saved
}

/**
 * Save only whom the account follows. PUT /api/settings replaces the whole
 * row and an absent field falls back to its default, so the other settings are
 * read again here rather than taken from a cache that may predate a change
 * made in another tab.
 */
export async function saveFollowing(
  followedCallerIds: string[] | null,
  accountId: string,
): Promise<TradeSettings> {
  const current = await fetchSettings()
  return saveSettings({ ...current, followedCallerIds }, accountId)
}
