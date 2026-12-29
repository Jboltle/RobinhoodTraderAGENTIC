// @vitest-environment jsdom
import { cleanup, renderHook, act } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { Session } from './api'

const STORAGE_KEY = 'rh-trader-session'
const OLD_SESSION: Session = { token: 'old-token', email: 'user@example.com' }
const NEW_SESSION: Session = { token: 'new-token', email: 'user@example.com' }

const storedSession = (): Session | null =>
  JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Session | null

/** A tab opened while `session` was stored: auth.tsx reads it once, on load. */
async function openTab(session: Session | null) {
  if (session) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  vi.resetModules()
  const [auth, api] = [await import('./auth'), await import('./api')]
  return { ...auth, ...api, view: renderHook(() => auth.useAuth()) }
}

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('signs in with the email and the password', async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(NEW_SESSION))
  vi.stubGlobal('fetch', fetchMock)
  const tab = await openTab(null)

  await act(() => tab.signIn('user@example.com', ' a password, spaces kept '))

  expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({
    email: 'user@example.com',
    password: ' a password, spaces kept ',
  })
  expect(tab.view.result.current.session).toEqual(NEW_SESSION)
  expect(window.localStorage.getItem(STORAGE_KEY)).not.toContain('password')
})

test('a refused session returns the tab to sign-in and forgets the session', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'expired' }, { status: 401 })))
  const tab = await openTab(OLD_SESSION)
  expect(tab.view.result.current.session).toEqual(OLD_SESSION)

  await act(() => tab.fetchSettings().catch(() => {}))

  expect(tab.view.result.current.session).toBeNull()
  expect(storedSession()).toBeNull()
})

test('a tab left open does not throw away the session another tab has since signed in with', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'expired' }, { status: 401 })))
  const tab = await openTab(OLD_SESSION)
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(NEW_SESSION))

  await act(() => tab.fetchSettings().catch(() => {}))

  expect(tab.view.result.current.session).toBeNull()
  expect(storedSession()).toEqual(NEW_SESSION)
})
