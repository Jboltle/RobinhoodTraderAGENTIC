import { expect, test } from 'vitest'

import {
  CLEAR_ALL_EDIT,
  NO_FOLLOWING_EDIT,
  applyFollowingEdit,
  discordDefaultAvatarUrl,
  followedAuthorIds,
  isSameFollowing,
  isShownToFollower,
  resolveTradeCaller,
  selectAllEdit,
  toggleInEdit,
} from './following'

const ROSTER = ['1', '2', '3']

/** The list after clicking these Callers in turn, applied to `savedByThen`. */
function clicked(saved: string[], ids: string[], savedByThen = saved): string[] {
  const edit = ids.reduce((so, id) => toggleInEdit(so, saved, id), NO_FOLLOWING_EDIT)
  return applyFollowingEdit(savedByThen, edit)
}

test('clicking toggles membership, and clicking twice changes nothing', () => {
  expect(clicked(['1', '3'], ['3'])).toEqual(['1'])
  expect(clicked(['1'], ['2'])).toEqual(['1', '2'])
  expect(clicked(['1'], ['2', '2'])).toEqual(['1'])
})

test('an edit lands on the list as it is when saved, not as it was when clicked', () => {
  expect(clicked(['1'], ['2'], [])).toEqual(['2'])
  expect(clicked(['1'], ['1'], ['1', '3'])).toEqual(['3'])
})

test('Select all keeps a followed Caller the roster does not list; Clear all keeps nobody', () => {
  expect(applyFollowingEdit(['unlisted'], selectAllEdit(ROSTER))).toEqual(['unlisted', '1', '2', '3'])
  expect(applyFollowingEdit([], selectAllEdit(ROSTER))).toEqual(ROSTER)
  expect(applyFollowingEdit(['1', 'unlisted'], CLEAR_ALL_EDIT)).toEqual([])
  const oneAfterClear = toggleInEdit(CLEAR_ALL_EDIT, ['1', '2'], '1')
  expect(applyFollowingEdit(['1', '2'], oneAfterClear)).toEqual(['1'])
})

test('a followed Caller is matched to messages by author id, or by roster id when RelayDesk has no Discord id', () => {
  const roster = [
    { id: 'caller-1', authorId: '111' },
    { id: 'caller-2', authorId: '222' },
    { id: 'caller-3', authorId: null },
  ]
  expect(followedAuthorIds(['caller-2', 'caller-3', 'unlisted'], roster)).toEqual(['222', 'caller-3'])
  expect(isShownToFollower('222', ['222'])).toBe(true)
  expect(isShownToFollower('caller-3', ['caller-3'])).toBe(true)
  expect(isShownToFollower('111', ['222'])).toBe(false)
  expect(isShownToFollower(null, ['222'])).toBe(true)
})

const CALLOUTS = new Map([
  ['hit', { authorId: '111', authorName: 'Ingest Name' }],
  ['unknown', { authorId: '222', authorName: 'Ingest Only' }],
  ['legacy', { authorId: null, authorName: 'Legacy Poster' }],
  ['blank', { authorId: null, authorName: '  ' }],
])
const ROSTER_BY_ID = new Map([
  ['111', { displayName: 'Roster Name', avatarUrl: 'https://cdn.example/a.png' }],
])

test('resolveTradeCaller uses roster name and avatar when the author is known', () => {
  expect(resolveTradeCaller('hit', CALLOUTS, ROSTER_BY_ID)).toEqual({
    name: 'Roster Name',
    avatarUrl: 'https://cdn.example/a.png',
  })
})

test('resolveTradeCaller falls back to the callout name and Discord default avatar', () => {
  expect(resolveTradeCaller('unknown', CALLOUTS, ROSTER_BY_ID)).toEqual({
    name: 'Ingest Only',
    avatarUrl: discordDefaultAvatarUrl('222'),
  })
})

test('resolveTradeCaller shows a legacy name with no avatar', () => {
  expect(resolveTradeCaller('legacy', CALLOUTS, ROSTER_BY_ID)).toEqual({
    name: 'Legacy Poster',
    avatarUrl: null,
  })
})

test('resolveTradeCaller is null when the callout or author is missing', () => {
  expect(resolveTradeCaller('missing', CALLOUTS, ROSTER_BY_ID)).toBeNull()
  expect(resolveTradeCaller('blank', CALLOUTS, ROSTER_BY_ID)).toBeNull()
})

test('isSameFollowing ignores order', () => {
  expect(isSameFollowing(['1', '2'], ['2', '1'])).toBe(true)
  expect(isSameFollowing(['1'], ['1', '2'])).toBe(false)
})
