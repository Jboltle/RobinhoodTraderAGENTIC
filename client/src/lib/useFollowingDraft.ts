import { useCallback, useMemo, useState } from 'react'

import type { Caller } from './api'
import {
  CLEAR_ALL_EDIT,
  NO_FOLLOWING_EDIT,
  applyFollowingEdit,
  isSameFollowing,
  selectAllEdit,
  toggleInEdit,
  type FollowingEdit,
} from './following'

export interface FollowingDraft {
  /** The saved list with the unsaved edit applied: what the page shows. */
  followed: string[]
  hasChanges: boolean
  /** What to hand to a save. */
  change: FollowingEdit
  toggle: (callerId: string) => void
  selectAll: () => void
  clearAll: () => void
  discard: () => void
}

/** An edit to Following that stays unsaved until the page saves it. */
export function useFollowingDraft(
  saved: readonly string[],
  roster: readonly Caller[] | undefined,
): FollowingDraft {
  const [edit, setEdit] = useState(NO_FOLLOWING_EDIT)
  const rosterIds = useMemo(() => (roster ?? []).map((caller) => caller.id), [roster])
  const followed = useMemo(() => applyFollowingEdit(saved, edit), [saved, edit])

  return {
    followed,
    hasChanges: !isSameFollowing(followed, saved),
    change: edit,
    toggle: useCallback(
      (callerId) => setEdit((current) => toggleInEdit(current, saved, callerId)),
      [saved],
    ),
    selectAll: () => setEdit(selectAllEdit(rosterIds)),
    clearAll: () => setEdit(CLEAR_ALL_EDIT),
    discard: () => setEdit(NO_FOLLOWING_EDIT),
  }
}
