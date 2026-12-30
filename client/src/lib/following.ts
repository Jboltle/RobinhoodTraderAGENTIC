import type { Caller } from './api'

/**
 * An unsaved edit to Following, kept as what changed rather than as the
 * resulting list, so that saving applies it to whatever the list is by then:
 * another tab may have followed or unfollowed someone in the meantime.
 */
export interface FollowingEdit {
  /** Clear all: start from nobody, not from the saved list. */
  cleared: boolean
  follow: readonly string[]
  unfollow: readonly string[]
}

export const NO_FOLLOWING_EDIT: FollowingEdit = { cleared: false, follow: [], unfollow: [] }
export const CLEAR_ALL_EDIT: FollowingEdit = { ...NO_FOLLOWING_EDIT, cleared: true }

/** Everyone on the roster now: a Caller added later must never be followed unchosen. */
export const selectAllEdit = (rosterIds: readonly string[]): FollowingEdit => ({
  ...NO_FOLLOWING_EDIT,
  follow: rosterIds,
})

/** The list an edit leads to. */
export function applyFollowingEdit(saved: readonly string[], edit: FollowingEdit): string[] {
  const followed = new Set(edit.cleared ? [] : saved)
  for (const id of edit.unfollow) followed.delete(id)
  for (const id of edit.follow) followed.add(id)
  return [...followed]
}

/** The edit after one more click on a Caller; clicking twice leaves no trace of them. */
export function toggleInEdit(
  edit: FollowingEdit,
  saved: readonly string[],
  callerId: string,
): FollowingEdit {
  const without: FollowingEdit = {
    ...edit,
    follow: edit.follow.filter((id) => id !== callerId),
    unfollow: edit.unfollow.filter((id) => id !== callerId),
  }
  const wasFollowed = applyFollowingEdit(saved, edit).includes(callerId)
  const isUndone = applyFollowingEdit(saved, without).includes(callerId) !== wasFollowed
  if (isUndone) return without
  return wasFollowed
    ? { ...without, unfollow: [...without.unfollow, callerId] }
    : { ...without, follow: [...without.follow, callerId] }
}

/**
 * The followed Callers by the id their messages carry. Following names a Caller
 * by `id`; a message, a position and a trade know only its author.
 */
export function followedAuthorIds(
  followedCallerIds: readonly string[],
  roster: readonly Pick<Caller, 'id' | 'authorId'>[],
): string[] {
  return roster.flatMap(({ id, authorId }) =>
    authorId !== null && followedCallerIds.includes(id) ? [authorId] : [],
  )
}

/**
 * Whether a Following view shows something this author posted. `null` is
 * "not known yet", which hides nothing; rows stored before author identity was
 * kept have no author to filter on, so they stay visible.
 */
export function isShownToFollower(
  authorId: string | null,
  followedAuthors: readonly string[] | null,
): boolean {
  return authorId == null || followedAuthors === null || followedAuthors.includes(authorId)
}

/** Same Callers followed, whatever the order. */
export function isSameFollowing(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id))
}

/** Discord derives which of its 6 default avatars a user gets from their ID. */
export function discordDefaultAvatarUrl(authorId: string | null): string {
  // A Caller with no Discord id, or a malformed one, gets the first.
  const index = authorId !== null && /^\d+$/.test(authorId) ? (BigInt(authorId) >> 22n) % 6n : 0n
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`
}

export interface TradeCallerFace {
  name: string
  avatarUrl: string | null
}

type RosterFaces = ReadonlyMap<string, { displayName: string; avatarUrl: string | null }>

/** The roster by the id its messages carry; a Caller without one posted nothing the screens show. */
export const callersByAuthorId = (roster: readonly Caller[]): Map<string, Caller> =>
  new Map(roster.flatMap((caller) => (caller.authorId === null ? [] : [[caller.authorId, caller] as const])))

/** Who posted a callout; null when it carries no author identity at all. */
export function callerFace(
  callout: { authorId: string | null; authorName: string },
  rosterByAuthorId: RosterFaces,
): TradeCallerFace | null {
  if (callout.authorId) {
    const roster = rosterByAuthorId.get(callout.authorId)
    return {
      name: roster?.displayName || callout.authorName,
      avatarUrl: roster?.avatarUrl ?? discordDefaultAvatarUrl(callout.authorId),
    }
  }

  const name = callout.authorName.trim()
  if (!name) return null
  return { name, avatarUrl: null }
}

/**
 * Resolve the Trades-table Caller cell from the feed Callout + Settings roster.
 * No Callout, or a Callout with no author identity → null (render as —).
 */
export function resolveTradeCaller(
  messageId: string,
  calloutByMessageId: ReadonlyMap<string, { authorId: string | null; authorName: string }>,
  rosterByAuthorId: RosterFaces,
): TradeCallerFace | null {
  const callout = calloutByMessageId.get(messageId)
  return callout ? callerFace(callout, rosterByAuthorId) : null
}
