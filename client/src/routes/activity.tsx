import { createFileRoute } from '@tanstack/react-router'

import { ActivityInbox } from '../components/activity/ActivityInbox'
import {
  callerSelectionFromKey,
  callerSelectionKey,
  type CallerSelection,
} from '../lib/book'

interface ActivitySearch {
  /** Whose activity, as callerSelectionKey writes it. Absent = Following. */
  scope?: string
}

export const Route = createFileRoute('/activity')({
  validateSearch: (search: Record<string, unknown>): ActivitySearch =>
    typeof search.scope === 'string' ? { scope: search.scope } : {},
  component: ActivityPage,
  ssr: false,
})

function ActivityPage() {
  const { scope } = Route.useSearch()
  const navigate = Route.useNavigate()

  const changeScope = (selection: CallerSelection): void => {
    void navigate({
      search: selection === 'following' ? {} : { scope: callerSelectionKey(selection) },
      replace: true,
    })
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold text-white">Activity</h1>
        <p className="mt-2 text-sm text-ink-400">
          Recent callouts and what this account did with each one.
        </p>
      </header>
      <ActivityInbox
        scope={scope === undefined ? 'following' : callerSelectionFromKey(scope)}
        onScopeChange={changeScope}
      />
    </div>
  )
}
