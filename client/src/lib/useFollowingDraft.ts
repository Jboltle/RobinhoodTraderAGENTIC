import { useCallback, useMemo, useState } from 'react'

import type { Caller } from './api'
import {
  CLEAR_ALL_EDIT,
  NO_FOLLOWING_EDIT,
  applyFollowingEdit,
  isSameFollowing,
  selectAllEdit,
  toggleInEdit,
} from './following'
import type { FollowingChange } from './settingsSync'

export interface FollowingDraft {
  /** The saved list with the unsaved edit applied: what the page shows. */
  followed: string[] | null
  hasChanges: boolean
  /** What to hand to a save. */
  change: FollowingChange
  toggle: (authorId: string) => void
  selectAll: () => void
  clearAll: () => void
  discard: () => void
}

/** An edit to Following that stays unsaved until the page saves it. */
export function useFollowingDraft(
  saved: string[] | null,
  roster: readonly Caller[] | undefined,
): FollowingDraft {
  const [edit, setEdit] = useState(NO_FOLLOWING_EDIT)
  const rosterIds = useMemo(() => (roster ?? []).map((caller) => caller.authorId), [roster])
  const followed = useMemo(() => applyFollowingEdit(saved, edit, rosterIds), [saved, edit, rosterIds])

  return {
    followed,
    hasChanges: !isSameFollowing(followed, saved),
    change: { edit, rosterIds },
    toggle: useCallback(
      (authorId) => setEdit((current) => toggleInEdit(current, saved, rosterIds, authorId)),
      [saved, rosterIds],
    ),
    selectAll: () => setEdit(selectAllEdit(rosterIds)),
    clearAll: () => setEdit(CLEAR_ALL_EDIT),
    discard: () => setEdit(NO_FOLLOWING_EDIT),
  }
}
