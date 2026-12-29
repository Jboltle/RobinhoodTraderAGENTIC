import { createFileRoute } from '@tanstack/react-router'

import { CallerDirectory } from '../components/callers/CallerDirectory'

export const Route = createFileRoute('/callers')({ component: CallersPage, ssr: false })

function CallersPage() {
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold text-white">Callers</h1>
        <p className="mt-2 text-sm text-ink-400">
          Choose whose callouts this account copies. Nobody else&apos;s are traded.
        </p>
      </header>
      <CallerDirectory />
    </div>
  )
}
