// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ViewedAccountContext } from '../../lib/accounts'
import type { Caller, TradeSettings } from '../../lib/api'
import { CallerDirectory } from './CallerDirectory'

const ACCOUNT_ID = 'account-1'

/** The fields these tests look at; the page passes the rest through untouched. */
type SavedSettings = Pick<TradeSettings, 'followedCallerIds' | 'maxTradesPerDay'>

const api = vi.hoisted(() => ({
  TRADER_URL: '',
  authHeadersFor: vi.fn((accountId: string) => ({ 'x-viewed-account': accountId })),
  fetchCallers: vi.fn<() => Promise<Caller[]>>(),
  fetchCallouts: vi.fn(async () => []),
  fetchSettings: vi.fn<() => Promise<SavedSettings>>(),
}))
vi.mock('../../lib/api', () => api)

const caller = (authorId: string, displayName: string): Caller => ({
  authorId,
  displayName,
  avatarUrl: null,
  lastSeenAt: '2026-12-29T15:00:00.000Z',
})

/** The trader's side of GET and PUT /api/settings. */
let stored: SavedSettings
const put = vi.fn(async (_url: string, init: RequestInit) => {
  stored = JSON.parse(init.body as string) as SavedSettings
  return Response.json({ settings: stored })
})

async function renderDirectory() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createRouter({
    routeTree: createRootRoute({ component: CallerDirectory }),
    history: createMemoryHistory(),
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ViewedAccountContext value={ACCOUNT_ID}>
        <RouterProvider router={router as never} />
      </ViewedAccountContext>
    </QueryClientProvider>,
  )
  await screen.findByText('Demon')
}

const followButton = (name: string) => screen.getByRole('button', { name: `Follow ${name}` })
const isFollowed = (name: string) => followButton(name).getAttribute('aria-pressed') === 'true'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', put)
  stored = { followedCallerIds: ['demon'], maxTradesPerDay: 5 }
  api.fetchSettings.mockImplementation(async () => stored)
  api.fetchCallers.mockResolvedValue([caller('demon', 'Demon'), caller('bishop', 'Bishop')])
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('a follow is a draft until saved, and saving leaves the other settings alone', async () => {
  await renderDirectory()
  expect([isFollowed('Demon'), isFollowed('Bishop')]).toEqual([true, false])

  fireEvent.click(followButton('Bishop'))
  expect(isFollowed('Bishop')).toBe(true)
  expect(put).not.toHaveBeenCalled()

  // Changed in another tab since this page loaded: the save must keep it.
  stored = { ...stored, maxTradesPerDay: 2 }
  fireEvent.click(screen.getByRole('button', { name: 'Save following' }))
  await screen.findByText('Saved.')

  expect(stored).toEqual({ followedCallerIds: ['demon', 'bishop'], maxTradesPerDay: 2 })
  expect(put.mock.calls[0]![1].headers).toMatchObject({ 'x-viewed-account': ACCOUNT_ID })
  expect(screen.queryByRole('button', { name: 'Save following' })).toBeNull()
})

test('undoing an edit, by hand or with Discard, leaves nothing to save', async () => {
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  fireEvent.click(followButton('Bishop'))
  expect(screen.queryByRole('button', { name: 'Save following' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  expect(isFollowed('Demon')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(isFollowed('Demon')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Save following' })).toBeNull()
})

test('unfollowing warns that exits stop being copied; following does not', async () => {
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  expect(screen.queryByText(/no longer be copied/)).toBeNull()
  fireEvent.click(followButton('Demon'))
  expect(screen.getByText(/no longer be copied/)).toBeTruthy()
})

test('unfollowing one Caller from "everyone" follows the rest by name', async () => {
  stored = { ...stored, followedCallerIds: null }
  await renderDirectory()
  fireEvent.click(followButton('Demon'))
  fireEvent.click(screen.getByRole('button', { name: 'Save following' }))
  await waitFor(() => expect(stored.followedCallerIds).toEqual(['bishop']))
})

test('a refused save says why and keeps the edit', async () => {
  put.mockResolvedValueOnce(new Response('account changed', { status: 409 }))
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  fireEvent.click(screen.getByRole('button', { name: 'Save following' }))
  expect((await screen.findByRole('alert')).textContent).toContain('409 account changed')
  expect(isFollowed('Bishop')).toBe(true)
  expect(stored.followedCallerIds).toEqual(['demon'])
})
