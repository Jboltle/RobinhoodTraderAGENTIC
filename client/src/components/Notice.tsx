import type { ReactNode } from 'react'

/** A boxed line in place of content: loading, empty, or why there is nothing. */
export function Notice({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'loss' }) {
  return (
    <div
      role={tone === 'loss' ? 'alert' : undefined}
      className={`rounded-xl border border-ink-600 bg-ink-800 px-4 py-6 text-center text-sm ${
        tone === 'loss' ? 'text-loss' : 'text-ink-400'
      }`}
    >
      {children}
    </div>
  )
}
