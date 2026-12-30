// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { ViewedAccountContext } from '../../lib/accounts'
import { setAccessTokenSource } from '../../lib/api'
import type { Caller, TradeSettings } from '../../lib/api'
import { CallerDirectory } from './CallerDirectory'

const ACCOUNT_ID = 'account-1'

/** The fields these tests look at; the page passes the rest through untouched. */
type SavedSettings = Pick<TradeSettings, 'followedCallerIds' | 'maxTradesPerDay'>

const api = vi.hoisted(() => ({
  fetchCallers: vi.fn<() => Promise<Caller[]>>(),
  fetchCallouts: vi.fn(async () => []),
  fetchSettings: vi.fn<() => Promise<SavedSettings>>(),
}))
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  ...api,
}))

const caller = (id: string, displayName: string): Caller => ({
  id,
  authorId: `author-of-${id}`,
  displayName,
  avatarUrl: null,
  lastSeenAt: '2026-12-29T15:00:00.000Z',
})

/** The trader's side of GET /api/settings and of the PUT that saves Following alone. */
let stored: SavedSettings
const put = vi.fn(async (_url: string, init: RequestInit) => {
  stored = { ...stored, ...(JSON.parse(init.body as string) as Partial<SavedSettings>) }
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
  return router
}

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save following' }))
const followButton = (name: string) => screen.getByRole('button', { name: `Follow ${name}` })
const isFollowed = (name: string) => followButton(name).getAttribute('aria-pressed') === 'true'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', put)
  setAccessTokenSource(() => 'a-session')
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
  expect(JSON.parse(put.mock.calls[0]![1].body as string)).toEqual({
    followedCallerIds: ['demon', 'bishop'],
  })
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

test('a Caller without a Discord id can be followed, and has no activity to link to', async () => {
  api.fetchCallers.mockResolvedValue([caller('demon', 'Demon'), { ...caller('relay', 'Relay'), authorId: null }])
  await renderDirectory()
  expect(screen.getAllByRole('link', { name: 'Recent activity' })).toHaveLength(1)
  fireEvent.click(followButton('Relay'))
  save()
  await waitFor(() => expect(stored.followedCallerIds).toEqual(['demon', 'relay']))
})

test('a refused save says why and keeps the edit', async () => {
  put.mockResolvedValueOnce(Response.json({ error: 'You are viewing another account now.', code: 'account_changed' }, { status: 409 }))
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  fireEvent.click(screen.getByRole('button', { name: 'Save following' }))
  expect((await screen.findByRole('alert')).textContent).toBe('You are viewing another account now.')
  expect(isFollowed('Bishop')).toBe(true)
  expect(stored.followedCallerIds).toEqual(['demon'])
})

test("saving a follow keeps another tab's unfollow", async () => {
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  stored = { ...stored, followedCallerIds: [] }
  save()
  await screen.findByText('Saved.')
  expect(stored.followedCallerIds).toEqual(['bishop'])
  expect([isFollowed('Demon'), isFollowed('Bishop')]).toEqual([false, true])
})

test("saving an unfollow keeps another tab's follow", async () => {
  await renderDirectory()
  fireEvent.click(followButton('Demon'))
  stored = { ...stored, followedCallerIds: ['demon', 'bishop'] }
  save()
  await screen.findByText('Saved.')
  expect(stored.followedCallerIds).toEqual(['bishop'])
})

test('Clear all follows nobody, whoever another tab added', async () => {
  await renderDirectory()
  fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  stored = { ...stored, followedCallerIds: ['demon', 'bishop'] }
  save()
  await screen.findByText('Saved.')
  expect(stored.followedCallerIds).toEqual([])
})

test('nothing can be edited while a save runs, so no edit is lost to it', async () => {
  let finishSave: () => void = () => {}
  put.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => (finishSave = resolve))
    stored = { ...stored, followedCallerIds: ['demon', 'bishop'] }
    return Response.json({ settings: stored })
  })
  await renderDirectory()
  fireEvent.click(followButton('Bishop'))
  save()
  await waitFor(() => expect(put).toHaveBeenCalled())

  for (const name of ['Clear all', 'Select all', 'Follow Demon', 'Discard']) {
    expect(screen.getByRole('button', { name }).hasAttribute('disabled'), name).toBe(true)
  }
  finishSave()
  await screen.findByText('Saved.')
  expect(screen.getByRole('button', { name: 'Clear all' }).hasAttribute('disabled')).toBe(false)
})

test('the saved list shows even when nothing can be read after the save', async () => {
  await renderDirectory()
  fireEvent.click(followButton('Demon'))
  put.mockImplementationOnce(async () => {
    stored = { ...stored, followedCallerIds: [] }
    api.fetchSettings.mockRejectedValue(new Error('trader unreachable'))
    return Response.json({ settings: stored })
  })
  save()
  await screen.findByText('Saved.')
  expect(isFollowed('Demon')).toBe(false)
})

test('leaving with unsaved changes asks first; without any it does not', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const router = await renderDirectory()
  await act(() => router.navigate({ to: '/', search: { visit: 1 } as never }))
  expect(confirm).not.toHaveBeenCalled()

  fireEvent.click(followButton('Bishop'))
  void router.navigate({ to: '/', search: { visit: 2 } as never })
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
  expect(router.state.location.search).toEqual({ visit: 1 })
  expect(isFollowed('Bishop')).toBe(true)
})

test('followed Callers come first and stay put while edited; search narrows by name', async () => {
  stored = { ...stored, followedCallerIds: ['bishop'] }
  await renderDirectory()
  const order = () =>
    screen.getAllByRole('button', { name: /^Follow / }).map((b) => b.getAttribute('aria-label'))
  expect(order()).toEqual(['Follow Bishop', 'Follow Demon'])
  fireEvent.click(followButton('Bishop'))
  expect(order()).toEqual(['Follow Bishop', 'Follow Demon'])

  fireEvent.change(screen.getByLabelText('Search Callers'), { target: { value: 'dem' } })
  expect(order()).toEqual(['Follow Demon'])
})

test('Select all keeps a followed Caller the roster does not list, and says there is one', async () => {
  stored = { ...stored, followedCallerIds: ['unlisted'] }
  await renderDirectory()
  expect(screen.getByText('Following 0 of 2 Callers, and 1 not listed here')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
  save()
  await screen.findByText('Saved.')
  expect(stored.followedCallerIds).toEqual(['unlisted', 'demon', 'bishop'])
})
