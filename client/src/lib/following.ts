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

/** The explicit roster, not `null`: a Caller added later must never be followed unchosen. */
export const selectAllEdit = (rosterIds: readonly string[]): FollowingEdit => ({
  ...NO_FOLLOWING_EDIT,
  follow: rosterIds,
})

export const isFollowed = (followed: readonly string[] | null, authorId: string): boolean =>
  followed === null || followed.includes(authorId)

/**
 * The list an edit leads to. `null` means "follow everyone, including future
 * Callers", so any edit to it starts from every Caller on the roster now.
 */
export function applyFollowingEdit(
  saved: string[] | null,
  edit: FollowingEdit,
  rosterIds: readonly string[],
): string[] | null {
  if (!edit.cleared && edit.follow.length === 0 && edit.unfollow.length === 0) return saved
  const followed = new Set(edit.cleared ? [] : (saved ?? rosterIds))
  for (const id of edit.unfollow) followed.delete(id)
  for (const id of edit.follow) followed.add(id)
  return [...followed]
}

/** The edit after one more click on a Caller; clicking twice leaves no trace of them. */
export function toggleInEdit(
  edit: FollowingEdit,
  saved: string[] | null,
  rosterIds: readonly string[],
  authorId: string,
): FollowingEdit {
  const without: FollowingEdit = {
    ...edit,
    follow: edit.follow.filter((id) => id !== authorId),
    unfollow: edit.unfollow.filter((id) => id !== authorId),
  }
  const wasFollowed = isFollowed(applyFollowingEdit(saved, edit, rosterIds), authorId)
  const isUndone = isFollowed(applyFollowingEdit(saved, without, rosterIds), authorId) !== wasFollowed
  if (isUndone) return without
  return wasFollowed
    ? { ...without, unfollow: [...without.unfollow, authorId] }
    : { ...without, follow: [...without.follow, authorId] }
}

/**
 * Whether a Following view shows something this author posted. `null` is
 * "follow everyone"; rows stored before author identity was kept have no
 * author to filter on, so they stay visible.
 */
export function isShownToFollower(
  authorId: string | null,
  followed: readonly string[] | null,
): boolean {
  return authorId == null || isFollowed(followed, authorId)
}

/** Same Callers followed, whatever the order. `null` equals only `null`. */
export function isSameFollowing(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.length === b.length && a.every((id) => b.includes(id))
}

/** Discord derives which of its 6 default avatars a user gets from their ID. */
export function discordDefaultAvatarUrl(authorId: string): string {
  // A non-numeric id (malformed input) gets index 0 instead of a BigInt throw.
  const index = /^\d+$/.test(authorId) ? (BigInt(authorId) >> 22n) % 6n : 0n
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`
}

export interface TradeCallerFace {
  name: string
  avatarUrl: string | null
}

type RosterFaces = ReadonlyMap<string, { displayName: string; avatarUrl: string | null }>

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
