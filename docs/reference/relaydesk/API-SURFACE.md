# RelayDesk API surface (reference)

Prepared Dec 28, 2026. Companion to [TRADING-FLOWS.md](./TRADING-FLOWS.md). Reference for our own interface design; not a client to build.

**Status: documented surface only. The private REST and live-update API behind sign-in is not recorded here.** Nothing in this file came from a signed-in session.

**Evidence base.**
- Interfaces RelayDesk documents publicly: the signal webhook, the MCP connector, the Discord bot. Source pages are keyed as in [TRADING-FLOWS.md → Sources](./TRADING-FLOWS.md#sources).
- Machine-readable files RelayDesk publishes: `/.well-known/api-catalog`, `/llms.txt`, `/llms-full.txt`, both `robots.txt` files.
- Response headers and HTML of pages served to any signed-out visitor.
- Our side: `server/src/trader/server.ts`, `auth.ts`, `events.ts`.

**Requests made to `app.relaydesk.io`, all signed out, all GET:** `/dashboard` (the plan's entry point; returns the app shell), `/robots.txt`, and `/api/openapi.json` (the URL RelayDesk's own API catalog advertises; 404). `/dashboard` and `/api/` are disallowed for crawlers in that `robots.txt`, which was read after those two requests. Nothing else under a disallowed path was requested, the app's JavaScript bundle was not downloaded, and no private endpoint was probed.

**Labels.** **[doc]** stated in a public RelayDesk page. **[seen]** in a public response to a signed-out request. **[inferred]** a reading, not a statement. **[open]** needs a signed-in session.

**Redaction.** This file holds no token, cookie, webhook URL, connector URL, account number or email address. Rules for any later capture are in [section 9](#9-rules-for-a-signed-in-capture).

---

## 1. Bottom line

1. **RelayDesk documents three interfaces, and none of them is an order API.** Inbound: a per-signal webhook. Assistant access: an MCP connector that can read and draft but "can't place, change or cancel an order". Community: Discord slash commands that "do not place broker orders".
2. **The published API catalog points at an OpenAPI file that is not there.** `https://www.relaydesk.io/.well-known/api-catalog` names `https://app.relaydesk.io/api/openapi.json`; on Dec 28, 2026 it answers 404. There is no public REST reference.
3. **The webhook contract is small, fully documented, and fails open.** Anything that is not an exact exit word is an entry ([section 3](#3-signal-webhook-inbound-documented)). That is the most instructive thing in this file for us, as a thing not to do.
4. **The MCP connector is the sanctioned route to the data model.** It exposes bots, trades, signals, positions, balances and analytics under a consent screen with separate read, edit and ask-to-start permissions ([section 4](#4-mcp-connector-documented)).
5. **The private web API is an open row, and there is a ToS question in front of it.** See [TRADING-FLOWS.md §13](./TRADING-FLOWS.md#13-terms-of-service-constraint).

---

## 2. Topology

| Host | What it is | Evidence |
| --- | --- | --- |
| `www.relaydesk.io` | Marketing site and docs. Next.js on Vercel behind Cloudflare. Content from Sanity. | **[seen]** `x-powered-by: Next.js`, `x-vercel-id`, `server: cloudflare`; CSP allows `*.sanity.io` |
| `app.relaydesk.io` | The application. A single-page app: an HTML shell with `<div id="root">` and one hashed module script under `/assets/`, with `vendor-react` and `types` chunks preloaded. Served through Railway behind Cloudflare, `cache-control: no-store`, `x-frame-options: DENY`. | **[seen]** shell HTML; `x-railway-edge`, `x-railway-request-id` |
| `app.relaydesk.io/api/*` | Same-origin API. The 404 body for an unknown path is the stock Express one (`Cannot GET …`), so the SPA and the API are most likely one Node/Express-style service. | **[seen]** 404 body; **[inferred]** the rest |
| `relay-desk.betteruptime.com` | Status page | **[seen]** api-catalog `status` link |

**Third parties [seen]** (marketing CSP and app shell): PostHog (analytics), Intercom (support chat), FirstPromoter (affiliate attribution, on both hosts), Resend (email), Google Ads / Analytics, Reddit and Meta pixels, Trustpilot.

**App routes named in public files.** `app.relaydesk.io/robots.txt` allows `/login` and `/signup` and disallows `/dashboard`, `/admin`, `/api/`, `/webhook/`, `/bots`, `/brokers`, `/profile`, `/settings`, `/attached_assets/`. The docs name `/trades`. Navigation groups named in the docs: Bots, Signals, Trades, Live monitor, Activity; Analytics, Research, News, Insight; Accounts, Relay, Settings, Billing, Terminal, Learn. The full route map is **[open]** and belongs in `APP-ARCHITECTURE.md`.

**Published machine-readable entry points [seen]**

| URL | Content |
| --- | --- |
| `www.relaydesk.io/.well-known/api-catalog` | RFC 9727 linkset: `service-desc` → `app.relaydesk.io/api/openapi.json` (404), `service-doc` → `/docs`, `status` → Better Uptime |
| `www.relaydesk.io/llms.txt`, `/llms-full.txt` | Site index and a one-file content snapshot, with a content-permission note |
| `www.relaydesk.io/<page>.md` | Markdown twins of pricing, integrations, how-it-works and each broker page. The two docs pages tested have none (404). |
| `Link:` header on the home page | Advertises the api-catalog, both `llms` files and `/docs` |

---

## 3. Signal webhook (inbound, documented)

Source: `webhook-payload` (Dec 6, 2026), `tradingview-setup`, `create-signal`, `security-permissions`, `signal-exits`.

**Endpoint.** One URL per signal, generated at creation, copied from the signal's Actions menu. It survives edits to the signal. The path is not documented; `/webhook/` in the app's `robots.txt` is the likely prefix **[inferred]**.

**Authentication.** The URL is the credential: "anyone who has the URL can send alerts to it" (`security-permissions`). The marketing security page says "Webhook endpoints validate signatures to block spoofed traffic", and `/communities` says creators can send through "a signed webhook". TradingView cannot sign a webhook, so signing most likely applies to the creator path only **[inferred]**. An older page (`signal-exits`, Apr 2026) describes a per-bot "webhook token" used to build the URL; the Dec 2026 pages describe per-signal URLs only.

**Request.** HTTP POST. Body up to 64 KB. `Content-Type` must be `application/json` or `text/plain`.

**Body semantics**

| Body | Meaning |
| --- | --- |
| Empty | Entry |
| Any text (for example `Order buy @ 100 filled on SPY`) | Entry |
| `{"action":"entry"}`, or a JSON object with no `action` | Entry |
| Exactly `exit`, `close`, `sell` or `flat` (any case, surrounding whitespace ignored, one pair of double quotes ignored) | Full exit, on Signal-managed or Merged bots only |
| `{"action":"exit"}` or `{"action":"close"}` | Full exit, same condition |
| `{"action":"<level>"}`, for example `tp1` | Closes that level's share of the **remaining** position. Level names are case-insensitive. Plain-text `tp1` is an entry. |
| `{"action":"buy"}` or any action that is not a level on the bot | Takes the exit path, closes nothing, and is not an entry |
| `sell SPY`, `sell 2`, `Sell!`, `exit.`, `exit long` | Entry |

**Fields read from a JSON object** (all optional)

| Field | Accepted | Use |
| --- | --- | --- |
| `action` | `entry`, `exit`, `close`, or a level name | Defaults to `entry` |
| `direction` | `long`, `short` | |
| `symbol` | A ticker | Stored with the signal. Each bot trades its own symbol and ignores an alert naming another. |
| `message` | Free text | Stored |
| `timestamp` | String | Stored |
| anything else | | Stored and ignored. `side` is explicitly not read. |

**Precedence.** A signal's Default Direction (Defer to Bot, Calls Only, Puts Only) outranks the bot's direction.

**Duplicates.** A second alert for the same signal within five seconds "counts as a duplicate. RelayDesk accepts it but doesn't run it again."

**Responses**

| Status | Cause |
| --- | --- |
| 400 | No `Content-Type`, a type other than the two accepted, or `application/json` that is not a valid JSON object |
| 404 | The URL matches no signal |
| 410 | The signal is archived |
| 413 | Body over 64 KB |
| success | Code and body not documented **[open]** |

A rejected message for a known signal is saved and shown in Signal History with status Rejected. An exit for a bot with no open trade is "silently skipped". An unknown level name is logged as `unknown signal name 'X' — configure signal exit levels in bot settings` and changes nothing.

**The fail-open edge.** Invalid JSON sent as `application/json` is rejected. The same invalid JSON sent as `text/plain`, which is what TradingView does when the message does not parse, is read as text, and text is an entry. A typo in an exit alert opens a position.

---

## 4. MCP connector (documented)

Source: `ai-assistants` (Dec 17, 2026), changelog v3.8.2, `/roadmap`.

**Endpoint.** A per-account **Connector URL** copied from Settings → AI connections. The URL itself is **[open]** and, being per-account, should be treated as sensitive.

**Auth.** OAuth with a RelayDesk sign-in and consent screen. For Grok the docs give a public client: Client ID `relay-grok`, no secret, PKCE. Command-line tools get pre-filled commands; for the Grok CLI or API a token is created on the same page and "shown once".

**Permissions on the consent screen**

| Permission | Default |
| --- | --- |
| Read the account | Ticked |
| Edit bots and signals | Ticked |
| Ask to start a live bot | **Unticked** |

Changing permissions means disconnecting and connecting again.

**Capabilities**

| Can | Cannot |
| --- | --- |
| Read bots, trades, signals, positions, balances, analytics | Place, change or cancel an order |
| Market data: quotes, charts, option chains, GEX, screener, earnings calendar | Send a signal |
| Create bots **as drafts**; change, pause, archive, restore bots | Start a bot without approval |
| Create and change signals | Remove a stop loss |
| Set up paper variants of one bot (up to four, each changing up to three settings) | Move money; add or remove a broker account |
| What-if replay of up to 25 alerts from the last 30 days, nothing saved | Edit shared, track-record, platform or community objects, or chart bots |

**Approval object.** To start a bot the assistant gets a RelayDesk link valid for 10 minutes. The page shows paper or live, symbol, broker account, size and stop loss. If the bot changed after the link was made, a new link is needed. An assistant's edit to a running bot pauses it until re-approved.

**Plan enforcement.** A setting the plan does not include is not saved, and the assistant is told which one and what to use instead.

**Tool names and schemas.** **[open]** Any MCP client lists them with the standard `tools/list` call once the account holder connects. This is the route RelayDesk built for reading this data; it does not involve recording the web app's traffic.

---

## 5. Discord bot (documented)

Source: `discord-integration` (Nov 25, 2026), `/communities`.

Seventeen slash commands, enabled per community: `/gex`, `/levels`, `/max-pain`, `/expected-move`, `/flow`, `/pin` (symbol, optional horizon of Today, 7, 30 or 60 days); `/vrp`, `/prob` (7, 30 or 60 days); `/earnings`, `/gap`, `/vix`, `/market-status`; `/access`, `/help`, `/support`, `/bug`, `/feature`. Plus scheduled market briefs, news and release posts.

Account link: Settings → Connect Discord (Discord OAuth), then `/access` reports RelayDesk access and managed roles. One Discord account per RelayDesk account. Role checks gate partner access.

"Discord commands do not place broker orders." Call ingestion from a community's channels is a partner-side setup, not a documented interface.

---

## 6. Sign-in and session (documented)

Source: `/security`, `/features`, `quick-start`, changelog.

| Aspect | Stated |
| --- | --- |
| Identity | Firebase Authentication: Google, Apple, or email and password. Email verification required. Optional TOTP two-factor. |
| Session | HttpOnly cookie, SameSite set, Secure only. Seven-day expiry. PostgreSQL-backed session store. Invalidated on logout or password reset. |
| Transport | TLS 1.3, HTTPS enforced |
| Tenancy | User scoping at the database level, "no cross-account queries" |
| Broker credentials | OAuth for seven brokers. Robinhood: login passed to Robinhood once, approved in the Robinhood app, an encrypted session kept. Tokens encrypted at rest (AES-256) and never logged. Account numbers shown as last four characters. |
| Broker scope | Trading and account reads only; no withdrawals or transfers |

How the Firebase token becomes the session cookie, refresh behaviour and CSRF handling are **[open]**.

---

## 7. Data model as the docs describe it

No schema was seen. This is the vocabulary a client would have to carry, assembled from the docs **[inferred]**.

| Entity | Attributes named in the docs |
| --- | --- |
| Signal | name, ticker, description, default direction, webhook URL, archived; counts of signals received and bots connected, last fired; source (own, provided, community) |
| Inbound alert | signal, received time, raw body and extra fields, classification (entry, exit, level), status (including Rejected, duplicate), one decision per connected bot |
| Bot | name, asset class (fixed at creation), contract type, mode (Paper, Live), broker connection, signal, symbol, expiry, direction, contract selection, sizing type and amount, exit mode, TP levels (profit, close), stop, breakeven, progressive mode, trailing, time stop, time windows, EOD close, skips, daily loss cap and calculation, max spread, max IV, cooldown, entry order type, order timeout; status (draft, active, paused, archived); folder; notes; change log; kind (regular, chart bot, shared copy, track record) |
| Decision | bot, alert, outcome (traded, skipped), reason with the bot's values |
| Order | what was sent to the broker; type; timeout; state |
| Fill | what the broker executed; partial fills |
| Trade | bot, entry, remaining quantity, exits with reason (TP level, stop, trailing, time, EOD, signal exit, manual), realised P&L, breakeven price, opened date, MFE, MAE, R-multiple, exit efficiency, time to profit; "Outcome unavailable" |
| Broker connection | broker, paper or live, health ("Needs you"), last four of the account number, buying power |
| Workspace | per-page tab layouts, modules and their positions |
| Shared Bot | version, track record (a linked paper bot), community |
| Approval | target bot, summary, ten-minute expiry, invalidated by a bot change |

---

## 8. Live updates (documented)

| Claim | Source |
| --- | --- |
| "WebSocket-powered live tracking" of positions | changelog v0.9.0, Aug 2025 |
| "Intelligent polling (500 ms when active, 2 s when idle)" for position monitoring | changelog v1.2.0, Oct 2025 |
| "Event-driven … real-time WebSocket position monitoring" | `llms-full.txt`, Dec 2026 |
| Live monitor P&L updates without refresh; a payoff diagram with a live spot marker | changelog v1.3.0, v3.1.0 |
| Watchlist prices stream live | changelog, Jul 15, 2026 |
| Monitor as "an event stream of quotes, fills, risk changes and exits" | `mobile` |

The first two rows describe the server watching the broker, not the browser watching the server. Which transport the browser uses, channel or event names, payloads, and reconnect behaviour are all **[open]**.

---

## 9. Rules for a signed-in capture

Nothing has been captured. If the account holder decides to go ahead after reading [TRADING-FLOWS.md §13](./TRADING-FLOWS.md#13-terms-of-service-constraint), these apply to whatever lands in this file.

**Never written to the repo, the Project store, or a message:** cookies and `Set-Cookie` values; `Authorization` headers; Firebase ID and refresh tokens; CSRF tokens; signal webhook URLs and bot webhook tokens (they are credentials); the MCP Connector URL and any token created on the AI connections page; broker account numbers and broker-side ids; email addresses; raw HAR files.

**Written in their place:** the literal `<redacted>` for secrets, and stable placeholders for ids (`<signalId>`, `<botId>`, `<tradeId>`, `<accountId>`) so shapes stay readable.

**Recorded per request:** method, path template, query parameter names, request and response field names with types, status codes, pagination style. Values only where they are enums.

**Behaviour limits:** read-only navigation in Paper; no write request replayed outside the browser; no endpoint called that the UI did not call; no enumeration of ids.

**Table to fill** (one row per observed call; empty until then)

| Flow ([TRADING-FLOWS.md](./TRADING-FLOWS.md) section) | Method and path template | Request fields | Response fields | Live channel |
| --- | --- | --- | --- | --- |
| | | | | |

---

## 10. What this says about our own surface

Our routes today (`server/src/trader/server.ts`, `auth.ts`): `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/accounts`, `POST /api/accounts/select`, `GET /api/broker/status`, `POST /api/broker/connect`, `POST /api/broker/callback`, `POST /api/broker/disconnect`, `POST /api/snaptrade/link`, `POST /api/snaptrade/sync`, `GET /api/decisions`, `GET /api/callouts`, `POST /api/trades/:messageId/approve`, `POST /api/trades/:messageId/reject`, `GET /api/callers`, `GET /api/recaps/performance`, `GET /api/book`, `GET` and `PUT /api/settings`, `GET /api/portfolio`, `GET /api/trades/performance`, `GET /api/stream` (SSE: `decisions`, `stage`, `book`, `performance`, heartbeat comments), `GET /health`.

| Their documented behaviour | Ours | Take |
| --- | --- | --- |
| Inbound signal is an authenticated-by-URL POST with a five-field vocabulary | Inbound is a `messages` row written by the Listener; no HTTP ingest | If a signed creator webhook is ever added, it needs its own secret, not a URL |
| Unrecognised input defaults to **entry** | Unrecognised input is Disposition `not_callout`; an Average or Info is not a Callout | Keep failing closed. Their own docs show what failing open costs. |
| 404 unknown, 410 archived, 413 too large, 400 malformed; rejected payloads kept and shown | Dispositions `failed` and `missed` on the row | Same idea: every input leaves a visible record |
| Duplicate inside five seconds accepted and not re-run | Message id is the idempotency key | A time window catches a Caller double-posting; ids do not |
| Order and fill are separate, with "Outcome unavailable" | `trader/fills.ts` reads fills back; status `unconfirmed` on accept | Expose the distinction in `GET /api/decisions` consumers |
| Approval link: ten-minute expiry, void if the target changed | `POST /api/trades/:messageId/approve` submits the parked order as sized, refuses on a stale broker session or a kill switch, deliberately does not re-run risk rules, and has no expiry | Add an expiry; see [TRADING-FLOWS.md §12.2](./TRADING-FLOWS.md#122-ai-assistant-it-asks-you-approve) |
| Assistant scopes: read / edit / ask-to-start-live, the last off by default; no order placement, no stop removal, at any scope | Session token is all-or-nothing | A model for any future token or assistant access |
| Plan limit violations are refused with the setting named and an alternative | n/a | Error bodies that name the field and the fix |
| Live updates to the browser **[open]** | SSE over `fetch` with a bearer header (`client/src/lib/stream.ts`), `decisions` resent whole on each change | Nothing to take until observed |
