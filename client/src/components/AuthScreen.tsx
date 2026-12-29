/**
 * Sign in, shown in place of the dashboard when there is no session.
 *
 * There is no way to choose or reset a password here: the operator sets it.
 */
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'

import { signIn } from '../lib/auth'

export function AuthScreen() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  const submit = useMutation({
    mutationFn: () => signIn(email.trim(), password),
    onError: () => setPassword(''),
  })

  const canSubmit = email.trim().length > 0 && password.length > 0 && !submit.isPending

  return (
    <main className="flex min-h-screen items-center justify-center bg-ink-900 px-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center gap-2.5">
          <span className="flex size-7 items-center justify-center rounded-full bg-brand/25">
            <span className="size-3 rounded-full bg-brand" />
          </span>
          <span className="text-sm font-semibold tracking-widest text-white">
            RH TRADER
          </span>
        </div>

        <h1 className="text-2xl font-semibold text-white">Sign in</h1>
        <p className="mt-2 text-sm text-ink-400">
          This dashboard is invite-only. Ask the owner to set or reset your password.
        </p>

        <form
          className="mt-6 flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (canSubmit) submit.mutate()
          }}
        >
          <label className="flex flex-col gap-1.5 text-xs text-ink-400">
            Email
            <input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
              required
            />
          </label>

          <label className="flex flex-col gap-1.5 text-xs text-ink-400">
            Password
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass}
              required
            />
          </label>

          <button
            type="submit"
            disabled={!canSubmit}
            className="mt-2 rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-ink-900 transition-opacity hover:bg-brand/80 disabled:opacity-50"
          >
            {submit.isPending ? 'Signing in…' : 'Sign in'}
          </button>

          {submit.isError && (
            <p role="alert" className="text-sm text-loss">{(submit.error as Error).message}</p>
          )}
        </form>
      </div>
    </main>
  )
}

const inputClass =
  'w-full rounded-lg border border-ink-600 bg-ink-700 px-3 py-2 text-sm text-white transition-colors focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/25'
