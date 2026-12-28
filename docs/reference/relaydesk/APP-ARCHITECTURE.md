# RelayDesk app architecture

How the RelayDesk web app (`app.relaydesk.io`) is put together: routes, shell, shared UI, data loading, real-time updates and session handling. It is a reference for design decisions in `client/` and `server/`, not a source of endpoints. [`ADOPTION.md`](./ADOPTION.md) decides what this project takes from it.

Prepared 2026-12-28 against the build served that day (HTML `last-modified` 2026-12-27 19:07 UTC, entry chunk `main-Cnibeadz.js`).

## Evidence and limits

| Source | What it covers | State |
| --- | --- | --- |
| Public bundle | The HTML shell, 599 JS/CSS chunks under `/assets/` (14 MB), fetched as any browser fetches them and read as text. Nothing from it is executed or stored in this repo. | Done |
| Signed-out runtime | Headless Chrome on `/dashboard`, `/login`, `/signup` at 1440 and 390 px wide: requests, storage names, redirects. | Done |
| Signed-in runtime | Request order after sign-in, response shapes, socket traffic, which shell an account gets. | **Not done.** The signed-in browser is held by another worker; section 12 lists what it has to confirm. |

Everything below is read from the bundle unless a line says "observed". The bundle shows what the client is built to do. It does not show what the server sends, how often, or which feature flags an account has. Statements that depend on those are marked **unverified**.

No key, token or identifier value from the bundle appears here. Vendors are named; their project keys are not.

"Brix" is RelayDesk's own name, visible in chunk names and test ids, for its newer shell and page kit. "Legacy" is the older one. Both ship in the same build.

## 1. Stack

| Concern | What RelayDesk uses |
| --- | --- |
| Build | Vite, single-page app, no server rendering. Every unknown path returns the same 2.7 KB HTML shell. |
| UI runtime | React 18.3.1 |
| Routing | TanStack Router, code-defined route tree, `defaultPreload: "intent"` |
| Server state | TanStack Query, one client for the app |
| Client state | React context for theme, trading mode and dashboard layout; module-level stores read with `useSyncExternalStore` for live positions and shell state. No Redux, Zustand or Jotai. |
| Validation | Zod schemas on route search params, stored preferences and, in Brix pages, on every response |
| Styling | Tailwind with shadcn/ui-style components over Radix primitives; `class-variance-authority` variants; Lucide icons |
| Tables | TanStack Table for column sizing only; no row virtualization library |
| Charts | Recharts for P&L and analytics, KLineCharts for price charts |
| Auth | Firebase Authentication (email and password, Google, Apple) on a first-party auth domain |
| Real-time | One WebSocket at `/ws` on the app origin; a Web Worker parses high-volume frames |
| Streaming | `fetch` reading a `text/event-stream` body for the assistant only |
| Hosting | Cloudflare in front of Railway; marketing site on a separate host |
| Telemetry | PostHog proxied through `/ingest` on the app origin (events, exception capture, surveys, experiments), Better Stack for logs, FirstPromoter and a Reddit pixel for attribution |
| Exports | jsPDF with autotable and html2canvas, loaded only by the pages that export |

## 2. Routes and areas

The tree has a root route, five public children and one pathless `_app` layout that guards everything else.

| Path | Guard | Notes |
| --- | --- | --- |
| `/` | none | Signed-in goes to `/dashboard`; otherwise the browser leaves for the marketing site |
| `/login`, `/signup`, `/reset-password` | none | One screen each |
| `/onboarding` | signed in, not billing-locked | Outside the shell |
| `/dashboard` | app | Brix overview workspace, or the legacy dashboard (section 3) |
| `/dashboard/preview`, `/dashboard/classic` | app | Force one dashboard experience |
| `/bots` | app | Search: `expand`, `status=paused` |
| `/bots/new`, `/bots/$id` | app | Bot builder |
| `/bots/$id/overview` | app | Per-bot overview |
| `/bots/library`, `/bots/library/$listingId`, `/bots/library/$listingId/compare` | app + community membership | `beforeLoad` fetches the user's communities and sends non-members to `/bots` |
| `/bots/compare` | app | Redirects to `/bots` |
| `/signals` | app | Search: `create`, `new`, `symbol`, `webhook`, `returnTo` |
| `/signals/relaydesk/$id`, `/signals/$id/history` | app | Signal story and history. History search: `alertId`, `botId`, `view`, `import`, `segment`, `search` |
| `/trades`, `/trades/$id`, `/trades/live-monitor` | app | History, detail, live monitor |
| `/activity` | app | Link shown only with the `activity_inbox` flag |
| `/analytics` | app | |
| `/research`, `/terminal`, `/insight`, `/news` | app | `/terminal` and `/insight` links are flag-gated |
| `/accounts` | app | Search: `account`, `mode=paper|live` |
| `/settings` | app | Search: `tab`, `env=paper` |
| `/billing`, `/billing/payment-methods`, `/billing/invoices` | app | |
| `/billing-locked`, `/welcome` | app + plan state | Reached only by redirect |
| `/assistant` | app | Search: `c` (conversation) |
| `/learn`, `/learn/$pathId` | app | Search: `q` |
| `/strategies`, `/tape-atlas`, `/market-intelligence`, `/meridian` | app | Redirects kept for old links |

There is no admin area in this app. An account flagged as admin gets a menu link to a separate admin origin.

**Guards.** `beforeLoad` on `_app` runs in this order: not signed in or no profile → `/login`; plan state says locked → the lock or welcome page unless the path is on an allowlist; `onboardingRequired` → `/onboarding` (a return from checkout is let through). The `_app` guard reads the router context `{ auth, profile }`, which the component above the router fills from the auth hook and the profile query, so it never fetches. The community-library guard is the one guard that does.

**Search params are validated state.** Every route that takes search params has a `validateSearch` that whitelists keys, caps string lengths and drops anything else. Filters, open dialogs, selected tabs and selected accounts live in the URL, so a link restores the view.

**Code splitting.** Each page is a lazy chunk. A failed chunk load (a deploy replaced the file) triggers one `location.reload()`, rate-limited to once a minute through a `sessionStorage` timestamp.

**Two implementations per page.** Most `_app` routes are declared as `es(pageId, LegacyPage)`. At render the wrapper picks the Brix page when the shell is Brix and the per-page flag `brix_page_<pageId>` is on, and the legacy page otherwise. The choice is cached per user for the session so a flag refresh cannot swap a page under the user.

## 3. App shell

Three shells exist. Which one renders is decided per session:

| Shell | When | Layout |
| --- | --- | --- |
| Phone | The media query `(min-width: 1024px) and (hover: hover)` is false, so any touch device and any window under 1024 px | 56 px header, content, bottom tab bar (Home, Bots, Trades, Monitor) and a "More" tray for the rest |
| Legacy desktop | Desktop, flag `brix_shell` off | Fixed top header with horizontal nav |
| Brix desktop | Desktop, flag `brix_shell` on | Left rail, market ribbon, content canvas, right assistant panel |

Which shell the owner's account gets is **unverified**.

**Legacy desktop header**, left to right: logo; nav links Dashboard, Bots, Signals, Activity (flagged), Trades, Live Monitor, Analytics, News, Research, Assistant; then market status, watchlist button, theme toggle, the Paper/Live switch and the account menu (Accounts, Settings, Billing, Log out). Below 1536 px Live Monitor, Analytics, News and Research collapse into a "More" dropdown grouped as "Trading Tools" and "Analysis Tools". Header height is 52 px on one row and 92 px with a second row, and grows to between 101 and 189 px when it wraps on very narrow windows; the value is published as the CSS variable `--rd-shell-header-bottom` so sticky page headers can offset from it. A status rail sits at the bottom of the window with a clock.

**Brix desktop**:

- Left rail, 176 px expanded or 84 px compact. Expanded by default at 1440 px and wider; the user's choice is stored and wins. Four groups separated by hairlines: Dashboard; Bots, Signals, Trades, Live monitor, Activity; Analytics, Research, Terminal, Insight, News; Accounts, Settings, Learn. Under them: a "Relay" assistant button, a market-session chip, the account chip showing Paper or Live, and the collapse toggle.
- Ribbon across the top of the content: four index quotes (reorderable, hideable), session clock with countdown, data-freshness label, "viewing" context (environment and account scope), watchlist button.
- Canvas: the only scrolling region. Side padding is 24 px under 1180 px wide, 40 px up to 2560 px, 56 px above.
- Right panel, 420 px, for the assistant.
- One banner slot above the canvas. Its height is measured with a `ResizeObserver` and published as `--brix-banner-height`.

**Shared by all shells**

- Skip-to-content link and a single `<main id="main-content">`.
- Global banners in fixed priority: account deletion, unpaid invoice, trial countdown, partner grace period, broken broker connection ("Monitoring is paused until you reconnect"). Billing banners are suppressed on the billing-lock pages.
- Paper/Live is a global mode, not a page filter. Switching to Live shows a confirmation ("Live uses real money") with a "don't show again" checkbox; without the live entitlement the same control opens an upgrade dialog. The mode is part of most query keys.
- A locked plan disables nav links in place with a hint and a lock icon; it does not hide them.
- There are no breadcrumbs. Detail pages carry a back link.
- Themes: light, dark, and a third class `tron`; stored in `localStorage` and applied as a class on `<html>`.

**Breakpoints that carry behaviour**

| Width | Effect |
| --- | --- |
| < 768 px | Lists default to card grid instead of table (per-page, per-user preference stored) |
| < 1024 px or no hover | Phone shell |
| 1180 px | Brix canvas padding step |
| 1440 px | Brix rail expands by default |
| 1536 px | Legacy header shows all nav links |
| 2560 px | Brix canvas padding step |

## 4. Shared UI kit

- **Primitives.** Radix: Dialog, AlertDialog, DropdownMenu, Popover, HoverCard, Tooltip, Select, Tabs, Switch, Checkbox, RadioGroup, Toggle, Collapsible, ScrollArea, Progress, Avatar, Separator, Label, Toast. Sheets are Radix Dialog with side variants; on phones they come from the bottom with rounded top corners.
- **Tokens.** Three CSS-variable families: `--rd-*` (desktop, about 1,300 uses), `--ph-*` (phone) and `--r8-*`/`--brix-*` (Brix surfaces). Inter for text, JetBrains Mono with tabular numerals for figures. Brix sets `font-variant-numeric: tabular-nums` on the whole shell.
- **Toasts.** One visible at a time. Destructive toasts pass through a sanitizer that replaces raw server or broker text with a fixed sentence per HTTP status or per known broker message (buying power, market closed, wash trade, rate limit, timeout). Strings that look like codes, SQL, URLs or identifiers never reach the user.
- **Tables.** Column widths are resizable and stored per table in `localStorage`; resizing borrows from the neighbouring column so the total stays fixed. A shared filter bar and saved views (Analytics, Trades) sit above tables. Desktop shows a table and phones a card list of the same rows.
- **Module states (Brix).** Every Brix module renders from one discriminated state: `loading`, `empty` (sentence, optional action), `error` (retry; can keep showing partial data), `unauthorized`, `gated` (by flag or by live entitlement), `disconnected` (names the broker; can keep showing last data), `ready` (data plus freshness). A "Last available · as of …" label appears when data is stale. A module cannot invent its own loading or error look.
- **Loading.** Route-level `Suspense` with skeletons shaped like the page; a full-page spinner only while auth resolves.
- **Errors.** Named error boundaries around the app root, the router and the assistant widget, so the assistant can fail without taking the page down. The boundary also recognises a stale lazy chunk and reloads instead of showing an error.
- **Example data.** Empty accounts see fixture rows whose ids all start with `example-`. A guard in the request wrapper and the socket `send` throws if any `example-` id appears in a URL, query or body, so fixtures cannot be acted on.
- **Guided tours and hints.** Elements carry `data-tour` anchors; tour and hint progress is stored server-side per user.
- **Global search.** There is no search across pages. Search is symbol lookup only: the query runs once the input has two characters, keyed by the text so repeats are served from cache.

## 5. Data layer

**One request wrapper.** Every call goes through `apiRequest(method, path, body, { signal, ifMatch })`. It attaches the bearer token, sends JSON, and on failure throws one `ApiError` carrying `status`, the parsed body and `retryAfterSeconds` (from `Retry-After` as seconds or a date). A 204 or empty body returns `null`. A 403 whose body has `requiresTermsAcceptance` fires a window event that reopens the terms dialog.

**Query client defaults**

| Option | Value |
| --- | --- |
| `queryFn` | `GET` of the query key joined with `/`, so a key is usually the path |
| `staleTime` | `Infinity` |
| `refetchInterval` | off |
| `refetchOnWindowFocus` | off |
| `retry` | off for queries and mutations |

Nothing refetches unless a query opts in or something invalidates it. Freshness comes from three places: the socket (section 6), per-query polling, and invalidation after mutations.

**Polling that queries opt into**

| Data | Interval | Notes |
| --- | --- | --- |
| Dashboard stats | 30 s | 2 s while the response says `balanceRefreshing` |
| Dashboard chart, index quotes | 30 s | |
| Market status, ribbon quotes | 60 s | |
| Trade history table | 30 s | |
| Open trades, bots (Accounts page) | 60 s | |
| Research symbol, screeners | 60 s | Screeners do not poll in a background tab |
| Options flow, gamma exposure | Server-chosen `refreshAfterMs`, default 8 to 15 s | 60 s after an error; never in a background tab |
| Insight | 15 s | Only while enabled; refetches on focus |
| Signal source activity | 5 s | Only while its view is open |
| Averaging request on a trade | 2 s | Only until the request reaches a terminal status |
| Feature flags | `staleTime` 30 s | Refetches on mount and on focus |
| Assistant insights | 10 min | |

Intervals are often functions of the last response, which is how "poll fast while pending, then stop" is written. Whether the server honours or throttles these is **unverified**.

**Lists.** Long lists use cursor-based infinite queries: the response carries `nextCursor`, and the next page is requested with it. Trade history asks for 50 rows a page, stops at 10,000 rows or at the total the first page reported, de-duplicates by id across pages, and only the first page carries totals and the summary. Its pager also accepts offset paging; which one the server uses is **unverified**. Activity, community catalog and discussion follow the same shape; invoices page by "starting after the last id". Whether pages load on scroll or on a button is **unverified**.

**After a mutation.** The common pattern is server-first: wait for the response, then invalidate the affected keys (about 220 invalidation sites). Optimistic updates (`onMutate` with rollback) are used only where the result is cheap to predict: bot start and pause, position-row controls, cloning a bot, installing a community bot, tour and checklist dismissal, billing toggles. An order or exit is never shown as done before the server says so; the row shows a pending state instead (section 6).

**Account and mode scope.** The trading mode is in the query key (`["/api/dashboard/stats", mode]`), so Paper and Live data are cached side by side and a switch is instant. When the signed-in user changes, every user-scoped key is removed from the cache before anything renders. A change of entitlements invalidates the same set without cancelling requests in flight.

**Brix endpoint registry.** Brix pages do not write query keys by hand. A registry lists 78 read endpoints, each with a Zod schema for its params, a function that builds the key, a function that builds the path, whether the key is per-user, and optionally the one hook that owns it. A module reads through `useModuleQuery({ endpoint, params, select, pollMs })`, which refuses an unregistered endpoint or one owned by another hook. `select` parses the payload; a payload that fails its schema becomes a module error, is logged, and doubles the poll interval up to 60 s until a good payload arrives.

**Stored layouts with conflict detection.** Brix workspaces (a grid of `{ id, type, x, y, w, h, cfg }` items per page) are saved to the server with `If-Match` and an etag. A 409 returns the current copy and the client reports a conflict instead of overwriting; a local backup is kept in `localStorage`. The legacy dashboard stores its widget grid in `localStorage` only, one layout per mode.

**Module boundaries** (from chunk names, as hints)

| Area | Loads | Shared with |
| --- | --- | --- |
| Dashboard | stats, chart, open trades, bots, executions, indices | position rail, bot controls |
| Bots and builder | bots, broker connections, trading limits, strategies; builder is the largest page chunk (706 KB) | community library |
| Trades | history (paged), totals, detail, executions, monitoring status | position controls, share dialog, PDF export |
| Live monitor | open trades plus socket position ticks | position store |
| Research and terminal | symbol, candles, options chain, flow, gamma exposure, fundamentals tabs | chart panel, symbol search, watchlists |
| Signals and activity | strategies, story, history summary, activity feed | activity list |
| Accounts and settings | broker connections, balances, profile, notification preferences | broker logos |
| Assistant | conversations, streamed replies, insights | opens from every shell |
| Billing | status, subscriptions, invoices, payment methods | Stripe.js |

Position controls, the chart panel and symbol search are separate chunks imported by several pages, so the "act on a position" surface is one component wherever it appears. The quote surface (research) and the position surface (trades, monitor) share the chart and nothing else.

## 6. Real-time layer

**Transport.** One WebSocket per tab, to `/ws` on the app origin, opened by a provider above the router as soon as the user is signed in. Pages never open sockets; they subscribe to the provider with a handler, an optional list of message types, and optional filters (`tradeIds`, `botId`).

**Handshake and liveness**

1. On open the client sends `{ type: "auth", token }` with a fresh ID token. It adds `signalEvents: true` when the signal feed is wanted, and re-sends `auth` on the open socket if that changes later.
2. The server answers `authenticated`, or `auth_error` / `auth_required`.
3. The client sends `{ type: "ping" }` every 25 s and drops `pong`.
4. On close: reconnect after 1 s, doubling to a 30 s cap. After 3 failed attempts the shell shows a "stale" banner; after 10 it stops and asks for a page refresh.

**Two envelopes arrive on the same socket**

| Envelope | Shape | Messages |
| --- | --- | --- |
| Engine events | `{ v: 1, event, trade_id, ts, data }` | `signal_received`, `signal_rejected`, `entry_filled`, `entry_rejected`, `entry_cancelled`, `tp_filled`, `sl_triggered`, `sl_moved`, `exit_requested`, `partial_exit`, `closed`, `position_update`, `exit_error` |
| Typed messages | `{ type, … }` | `position_updates_batch`, `bot_update`, `trade_update`, `broker_auth_failed`, `broker_reauth_required`, `entitlements_changed`, `notification`, `research_quote`, `research_options`, plus subscription acknowledgements and errors |

An engine event with a version other than 1 is not interpreted: the client refetches everything instead. An unknown event name does the same.

**Client to server**: `auth`, `ping`, `research_subscribe` and `research_unsubscribe` with `symbols` or option contract ids. Quotes are the only thing a page subscribes to by name. Positions, fills and bot changes arrive for the signed-in user without a subscription.

**Parsing and back-pressure.** Frames are sorted by a regular expression on their first bytes, before any JSON parsing. Position batches, bot and trade updates, broker auth failures, errors and every engine event are parsed on the main thread. Everything else (quotes, mostly) goes to a Web Worker that parses and applies a limit of 100 messages a second. At most 256 frames wait on the worker; beyond that, frames are dropped. If the worker fails the client falls back to the main thread. A second 100-a-second limiter runs in the provider, with the same exemption for the critical types.

**What each event does to the cache**

| Event | Patch in place | Invalidate | Toast |
| --- | --- | --- | --- |
| `entry_filled` | trade row in every trades list and its detail | trade detail and executions; trades lists; onboarding state; dashboard stats and chart | "Entry Filled" with fill price |
| `tp_filled` | same | trade detail and executions; dashboard stats and chart; bots, trade history, trade summaries, analytics | "TP1 Hit" with realized P&L |
| `partial_exit` | same, and clears the row's pending action | as `tp_filled`, plus trades lists | only when the event carries a summary |
| `closed` | same, and drops the live position | as `partial_exit`, plus onboarding state | "Trade Closed" with P&L |
| `sl_triggered` | marks the row "exit triggered" | trade detail and executions; throttled list refetch | destructive, with trigger price |
| `sl_moved` | trade row | trade detail | none |
| `exit_requested` | marks the row "exit triggered" unless the source was a manual reduce or take-profit | trade detail; throttled list refetch | none |
| `entry_rejected`, `entry_cancelled` | none | trades lists, onboarding state | reason, sanitized; destructive for a rejection |
| `exit_error` | sets an error on the row for 10 s | trade detail; throttled list refetch | destructive |
| `signal_received`, `signal_rejected` | none | none; passed to subscribers only, and only when the signal feed was requested | none |
| `bot_update`, `trade_update` | none | trades, bots, stats, chart, trade history, trade summaries, analytics (throttled) | none |
| `broker_auth_failed`, `broker_reauth_required` | none | broker connections | destructive, with a Reconnect action for Robinhood |
| `entitlements_changed` | none | every user-scoped key | none |
| `notification` | none | none | title and message from the server |

Rules that keep this cheap:

- Invalidations use `refetchType: "active"`, so only queries on screen refetch.
- List refetches are coalesced to one per 500 ms.
- While the socket is connected and authenticated, `tp_filled` and `sl_moved` patch rows and skip the trades-list refetch; the list refetch runs only when the socket is not healthy. Full refetches are the fallback for a broken socket, not the normal path.
- Position ticks for a trade already marked "exit triggered" are discarded, so a closing row does not keep moving.
- Toasts are de-duplicated on `event:trade_id:ts` over the last 500 events, so a replay after reconnect does not toast twice.
- A handler that throws is caught per subscriber; the user gets a "Live update interrupted" toast and other subscribers still run.
- After a reconnect, the first `authenticated` reply triggers one catch-up: refetch the activity feed, the user-scoped queries and any open trade detail.

**Live position store.** `position_updates_batch` does not go through the query cache. A module-level store keyed by trade id holds the latest mark per open trade (`currentPrice`, `entryPrice`, `currentPnL`, `currentPnLPercent`, `remainingContracts`, `priceSource`, `timestamp`) and the last 100 prices for a sparkline. Components subscribe per trade id through `useSyncExternalStore`, so one tick re-renders one row.

- A tick older than the last applied tick for that trade is dropped.
- Notifications are batched to one per animation frame, and sent immediately when the tab is hidden.
- Closed trades leave a tombstone (1,000 kept) so a late tick cannot revive a closed row.
- Exit state machine per row: `exit triggered` → after 15 s with no result, `broker slow` → cleared by `closed`, by `exit_error`, or after 60 s.

**Other patterns**

- `useSharedEngineRefetch(endpoint, events)`: many components can ask for "refetch this endpoint when these events arrive". Registrations are reference-counted per endpoint key and share one 1 s timer, so ten modules produce one refetch.
- Auto-refreshing feeds check three things before fetching: the tab is visible, the element is inside the viewport, and at least 5 s have passed.
- Research quote updates are throttled to one state update per 200 ms.
- Live monitor has an opt-in alert for a position moving beyond ±20%: a short tone (rising for a gain, falling for a loss) and, if the user granted permission, a browser notification. It is off until the user turns sound on, which is also when permission is requested.
- The assistant streams over `POST` with `fetch`, reading `data:` lines until `[DONE]`; event types are `conversation_id`, `text`, `tool_call`, `tool_result`, `suggested_actions`. One automatic retry.

How often the server sends position batches, and what the socket sends with no open positions, is **unverified**.

## 7. Auth and session

- **Identity** is Firebase Authentication. The SDK keeps its own session in IndexedDB (observed signed-out: databases `firebaseLocalStorageDb` and `firebase-heartbeat-database` exist before sign-in). Sign-in methods: Google, Apple, email and password, with a 6-digit second-factor code step on the login screen. New email accounts must verify their address; the verification and password-reset emails are sent by RelayDesk's own API, not by Firebase.
- **Server session.** After Firebase reports a user, the client posts the ID token once per user to a login endpoint. A 503 is retried up to 6 times honouring `Retry-After` (1 to 30 s) under a "Signing you in…" toast; a 403 for a deleted, suspended or banned account signs the user out with a specific message. Only after that succeeds does the profile query run.
- **Every request** carries `Authorization: Bearer <ID token>`. The token getter is registered once and calls the SDK's `getIdToken()` per request, so refresh is the SDK's job and no request code handles expiry. The socket gets its token the same way on every connect.
- **Signed in** means both a Firebase user and a loaded profile. The router is not mounted until that is known (a full-page spinner shows meanwhile), which is why the shell guard can be synchronous.
- **Signed-out behaviour, observed.** Loading `/dashboard` signed out makes no API call and opens no socket: the guard redirects to `/login` from local state alone. The only cookies readable by script are analytics and attribution ones.
- **Loss of session.** When auth drops, the app navigates to `/login` and logs whether that was an explicit sign-out or a dropped session. A 401 from the API surfaces as "Your session has expired. Sign in again to continue."; the client does not retry it.
- **Sign-out** clears the Brix workspace keys from `localStorage` and signs out of Firebase. User-scoped queries are removed when the user id changes.
- **Terms acceptance** is a blocking dialog rendered by the root route, driven by the profile and re-triggered by the 403 described in section 5.
- **Plan and flags.** One flags endpoint returns `flags`, `tier` and `limits`. The client uses it for three different things: showing nav links, choosing Brix or legacy pages, and gating paid features (live trading, advanced bot settings, individual brokers). The flag list names about 40 features.

Whether the login endpoint also sets an HTTP-only cookie, and how a 401 mid-session behaves after a long idle, are **unverified**.

## 8. Answers to the adoption map's capture questions

| Id in [`ADOPTION.md`](./ADOPTION.md) | Answer | Section |
| --- | --- | --- |
| S1 Navigation shell | Three shells: phone tab bar, legacy top header, Brix left rail with ribbon. No breadcrumbs. Breakpoints at 768, 1024 (with hover), 1180, 1440, 1536, 2560 px. | 3 |
| S2 Global search | Symbol lookup only, from two characters, one request per distinct text. | 4 |
| S3 Shared UI kit | Radix with shadcn-style components; one toast at a time with sanitized errors; resizable persisted columns; one state union for loading, empty, error, gated, disconnected and ready. | 4 |
| S4 Feature module boundaries | One lazy chunk per page; position controls, chart and symbol search are shared chunks; quote and position surfaces share only the chart. | 5 |
| D1 List loading | Cursor-based infinite queries, 50 rows a page for trade history, de-duplicated by id. Scroll or button: unverified. | 5 |
| D2 Cache update after a trade action | Server-first. The row shows "exit triggered", then the socket event patches the row and invalidates dependants. Optimistic only for cheap toggles. | 5, 6 |
| D3 Per-account cache scope | Mode is in the query key; both modes stay cached. User change removes user-scoped keys. | 5 |
| R1 Live positions and P&L | Socket batches into a per-trade store outside the query cache; one row re-renders per tick, one notification per frame. Cadence: unverified. | 6 |
| R2 Live quotes and watchlist | Named subscriptions over the same socket (`research_subscribe`), throttled to one update per 200 ms on the client. Symbol count limits: unverified. | 6 |
| R3 Transport | One WebSocket per tab for everything; polling as opt-in fallback; `fetch` streaming for the assistant. Reconnect 1 s doubling to 30 s, stale banner at 3 failures, stop at 10. | 6 |
| R5 Fill and error notifications | Toasts built from the event, de-duplicated across replays; broker text mapped to fixed sentences. Live monitor adds an opt-in tone and browser notification for a position moving beyond ±20%. No unread badge. | 4, 6 |
| X1 Session handling | Firebase ID token as bearer on every request and in the socket's first message; refresh owned by the SDK; one login post per user. | 7 |

R4 and the T-series belong to `TRADING-FLOWS.md`. X2 belongs to `API-SURFACE.md`; for scale, the bundle references 243 distinct API paths in 45 families, the largest being community bots, research, billing, bots and trades.

## 9. Where each pattern meets this repo

Pointers only. Verdicts and scale impact are in [`ADOPTION.md`](./ADOPTION.md).

| RelayDesk pattern | Closest thing here today |
| --- | --- |
| Guarded layout route with auth and profile in router context | [`client/src/routes/__root.tsx`](../../../client/src/routes/__root.tsx) renders `AuthScreen` when there is no session |
| Left rail that collapses, phone tab bar | `SideNav` and `TopHeader` in the same file; under `md` the links move into a scrolling header |
| Query defaults of "never stale, never refetch" with the socket as the source of freshness | `new QueryClient()` with library defaults in [`client/src/integrations/tanstack-query/root-provider.tsx`](../../../client/src/integrations/tanstack-query/root-provider.tsx) |
| One real-time provider that patches and invalidates the query cache by event type | [`client/src/lib/stream.ts`](../../../client/src/lib/stream.ts): SSE over `fetch`, snapshots written with `setQueryData`, `book` invalidated |
| Backoff with a visible stale state and a stop | Same file: fixed 3 s retry, no stale state |
| Per-row live store outside the query cache | Positions arrive as a full `performance` snapshot into one query key |
| Sanitized error sentences | Error text handling lives per component |
| Endpoint registry with schemas and a single query hook | Typed functions in [`client/src/lib/api.ts`](../../../client/src/lib/api.ts) |

## 10. Things RelayDesk does that are costs, not patterns

- Two page implementations and two shells ship together (the entry chunk is 1.87 MB before any page). The per-page flag machinery exists to migrate between them.
- Two message envelopes share one socket, and two rate limiters guard it.
- Client-side rate limiting and a parsing worker imply the server sends more than a tab can render. That is load this project does not have and should not create.
- The flags endpoint is read for navigation, page choice and entitlement at once, and refetches on every window focus.

## 11. Captures

Screenshots, HAR files and recordings are not committed: `docs/reference/relaydesk/captures/` is ignored by git. The signed-out login screen was captured at 1440 and 390 px and is kept outside the repo.

## 12. Open items for the signed-in session

Read-only checks. No orders, bot changes, mode switches or saved settings.

1. Which shell renders at 1440 px for the owner's account (`data-testid="brix-shell"` or `"app-shell"`), and which pages are Brix.
2. Request order from sign-in to first paint of `/dashboard`, and which of the polling intervals in section 5 appear on the wire.
3. Socket traffic on `/dashboard`, `/trades/live-monitor` and `/research` for 90 s each: message types and rate, with the market open and closed.
4. Whether Trades loads the next page on scroll or on a button.
5. Whether the login response sets an HTTP-only cookie (cookie name only).
6. Behaviour after the tab has been open longer than one ID-token lifetime (about an hour).
7. Screenshots of `/dashboard` and `/trades` at 2560, 1440, 1180, 1024, 768 and 390 px.
