import {
  HeadContent,
  Link,
  Scripts,
  createRootRouteWithContext,
} from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'
import {
  Activity,
  CalendarDays,
  ChartColumn,
  LayoutDashboard,
  Search,
  Settings,
  Users,
} from 'lucide-react'

import TanStackQueryDevtools from '../integrations/tanstack-query/devtools'

import { AccountGate } from '../components/AccountGate'
import { AccountBadge, AccountMenu } from '../components/AccountMenu'
import { AuthScreen } from '../components/AuthScreen'
import { ConnectBanner } from '../components/ConnectBanner'
import { useSelectedAccount } from '../lib/accounts'
import { useAuth } from '../lib/auth'

import appCss from '../styles.css?url'

import type { QueryClient } from '@tanstack/react-query'
import type { PerformanceRow } from '../lib/api'

interface MyRouterContext {
  queryClient: QueryClient
}

export const Route = createRootRouteWithContext<MyRouterContext>()({
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: 'RH Trader',
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
      { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
      {
        rel: 'preconnect',
        href: 'https://fonts.gstatic.com',
        crossOrigin: 'anonymous',
      },
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Golos+Text:wght@400;500;600&display=swap',
      },
    ],
  }),
  shellComponent: RootDocument,
})

const navLinkClass =
  'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-ink-400 transition-colors hover:bg-ink-700/60 hover:text-white [&.active]:bg-brand/8 [&.active]:text-brand'

const NAV_ITEMS = [
  { to: '/', label: 'Dashboard', shortLabel: 'Dashboard', Icon: LayoutDashboard },
  { to: '/activity', label: 'Activity', shortLabel: 'Activity', Icon: Activity },
  { to: '/callers', label: 'Callers', shortLabel: 'Callers', Icon: Users },
  { to: '/recaps', label: 'Recaps', shortLabel: 'Recaps', Icon: CalendarDays },
  { to: '/performance', label: 'Performance & Metrix', shortLabel: 'Performance', Icon: ChartColumn },
  { to: '/settings', label: 'Settings', shortLabel: 'Settings', Icon: Settings },
] as const

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-ink-900 font-sans text-white antialiased">
        <AuthGate>{children}</AuthGate>
        <TanStackDevtools
          config={{
            position: 'bottom-right',
          }}
          plugins={[
            {
              name: 'Tanstack Router',
              render: <TanStackRouterDevtoolsPanel />,
            },
            TanStackQueryDevtools,
          ]}
        />
        <Scripts />
      </body>
    </html>
  )
}

/**
 * The route guard. `/` and `/settings` are only ever rendered inside this, so
 * there is no signed-out path to them — and no window where the dashboard
 * mounts and fires unauthenticated requests while a redirect is in flight.
 */
function AuthGate({ children }: { children: React.ReactNode }) {
  const { session, isLoading } = useAuth()

  if (isLoading) {
    return (
      <main className="flex min-h-screen items-center justify-center text-sm text-ink-400">
        Loading…
      </main>
    )
  }
  if (!session) return <AuthScreen />

  return (
    <div className="flex min-h-screen">
      <SideNav />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopHeader />
        <main className="mx-auto w-full max-w-6xl flex-1 px-8 py-6">
          {/* The stream is the only thing that opens a connection on its
              own; it lives in AccountGate, so it waits for a session (this
              branch) rather than reconnecting in a loop against a 401. */}
          <AccountGate>
            {/* On every app open with a session, check the viewed account's
                stored connection and prompt to connect when there is none —
                whichever route they landed on. */}
            <ConnectBanner />
            {children}
          </AccountGate>
        </main>
      </div>
    </div>
  )
}

function SideNav() {
  return (
    <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-ink-600 bg-ink-900 px-4 py-5 max-md:hidden">
      <div className="mb-8 flex items-center gap-2.5 px-2">
        <span className="flex size-7 items-center justify-center rounded-full bg-brand/25">
          <span className="size-3 rounded-full bg-brand" />
        </span>
        <span className="text-sm font-semibold tracking-widest">RH TRADER</span>
      </div>

      <nav className="flex flex-col gap-1">
        {NAV_ITEMS.map(({ to, label, Icon }) => (
          <Link key={to} to={to} className={navLinkClass}>
            <Icon className="size-4" />
            {label}
          </Link>
        ))}
      </nav>

      <div className="mt-auto">
        <AccountSummaryCard />
      </div>
    </aside>
  )
}

function AccountSummaryCard() {
  const account = useSelectedAccount()
  // No queryFn: the cache is hydrated and kept live by the SSE stream
  // (lib/stream.ts), same as the dashboard route.
  const performance = useQuery<PerformanceRow[]>({
    queryKey: ['performance'],
    enabled: false,
  })
  const positions = performance.data ?? []
  // ponytail: "portfolio balance" approximated as market value of tracked
  // positions (options x100). Upgrade path: a real account-balance endpoint.
  const balance = positions.reduce((sum, p) => {
    if (p.currentPrice === null) return sum
    const multiplier = p.assetType === 'option' ? 100 : 1
    return sum + p.currentPrice * p.quantity * multiplier
  }, 0)

  return (
    <div className="rounded-xl border border-ink-600 bg-ink-800 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="truncate text-sm font-medium text-white" title={account?.label}>
          {account?.label ?? '—'}
        </p>
        {account && <AccountBadge isPaper={account.isPaper} />}
      </div>
      <p className="text-xs text-ink-400">Portfolio Balance</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">
        {performance.isSuccess
          ? balance.toLocaleString('en-US', {
              style: 'currency',
              currency: 'USD',
            })
          : '—'}
      </p>
      <p className="mt-3 text-xs text-ink-400">Open Positions</p>
      <p className="mt-0.5 text-sm font-medium tabular-nums">
        {performance.isSuccess ? positions.length : '—'}
      </p>
    </div>
  )
}

function TopHeader() {
  return (
    <header className="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-ink-600 bg-ink-900 px-8">
      <span className="text-sm font-medium text-ink-400 md:hidden">
        RH TRADER
      </span>
      {/* At phone width the links are wider than the header, so they
          scroll inside the nav and the account menu stays on screen. The
          padding (cancelled by the margin) keeps a link's focus outline from
          being clipped by the scroll box.
          ponytail: the last links need a sideways swipe there. Upgrade path:
          a phone-sized nav of its own (icons, or a bar under the header). */}
      <nav className="flex gap-1 max-sm:-m-1 max-sm:min-w-0 max-sm:overflow-x-auto max-sm:p-1 max-sm:[scrollbar-width:none] md:hidden">
        {NAV_ITEMS.map(({ to, shortLabel }) => (
          <Link key={to} to={to} className={navLinkClass}>
            {shortLabel}
          </Link>
        ))}
      </nav>
      <label className="ml-auto flex w-64 items-center gap-2 rounded-lg border border-ink-600 bg-ink-700 px-3 py-2 focus-within:border-brand max-sm:hidden">
        <Search className="size-4 shrink-0 text-ink-400" />
        <input
          type="search"
          placeholder="Search"
          className="w-full bg-transparent text-sm text-white placeholder:text-ink-400 focus:outline-none"
        />
      </label>
      <AccountMenu />
    </header>
  )
}
