# Scaling review

What limits rh-discord-trader as connected accounts grow, what is already a known ceiling, and what to change first. It also says which RelayDesk-style UI patterns are safe to adopt before those changes and which make the limits worse.

## Verdict

- **Nothing found breaks at today's size.** The design ceiling is one trader process per database, and the README says so (`README.md:297`).
- **What is not documented is how coupled accounts are inside that process.** The poller handles one Message at a time and waits for every account's execution before it reads the next. One slow broker session therefore delays the next Callout for everyone, and a Callout older than 120 s is recorded `missed`, not traded.
- **One cost grows with time even at a fixed account count.** `listOpenOptionLots` reads an account's whole trade history on every 15 s sweep.
- **Broker traffic is the unknown.** A model from the code puts one account with Max Loss on and one dashboard tab open at about 74 Robinhood calls a minute. The repo holds no Robinhood rate limit, so nobody knows the account count at which that fails.
- **Five changes come first (P0).** All five stay inside the single process and none needs a schema change. The larger work (separate processes, a job queue, a market-data feed) is P1 and is only needed towards 100× accounts.

## Evidence

| | |
|---|---|
| Commit read | `2f3fd86`, the base of this branch. It is 17 commits behind `main` (`407a3bd`); see [Drift from main](#drift-from-main) |
| Method | Read-only source audit. Nothing was run under load and no query plan was taken |
| Inputs | A five-scout cavecrew audit (broker registry, pipeline and poller, server stream and events, client stream, database), a scaling-auditor dry run on "add a live positions grid", and a separate read of the same code for this document. The three agree except where [Where the audits differ](#where-the-audits-differ) says otherwise |
| Library defaults | `node_modules` was absent. Defaults come from the published packages at the lock-file versions: postgres 3.4.9, fastify 5.10.0, `@modelcontextprotocol/sdk` 1.29.0 |

**Classes.** Every finding is one of three:

- **Documented ceiling (C)**: a `ponytail:` comment, the README or an ADR already names it, usually with its upgrade path.
- **New risk (N)**: nothing in the repo names it.
- **False alarm**: it looks like a scale problem and is bounded.

**Scale tiers.** Production had 8 broker connections when the accounts migration was written (`README.md:316`). In this document 10× means 80 to 100 accounts and 100× means 800 to 1,000.

**Volume baseline.** Between Jul 28 and Oct 21 production captured 9,619 Messages, of which 2,207 were Callouts, and wrote 3,098 trade rows from Sep 22 (`docs/reports/2026-10-21-swift-trades-reverse-engineering.md:8`). That is about 113 Messages and 26 Callouts a day, and about 107 trade rows a day across all accounts. Messages and Callouts do not grow with accounts. Trade rows do.

## 1. Deployment model today

The server is one process tree. `server/src/index.ts` starts the trader (`:48`), then the Listener (`:61-66`), and shuts the whole tree down when either child exits (`:115-123`). The trader itself is one Node process that holds everything: the poller, the pipeline, the broker registry, the HTTP API, the dashboard stream, and the Max Loss, ladder, fill and book monitors (`server/src/trader/index.ts`). The dashboard is a separate service, so a UI deploy never restarts broker sessions.

Railway runs one replica of each (`.railway/railway.ts:32`, `:69`). The trader has 0.5 vCPU and 1 GB; Postgres has 1 vCPU, 1 GB and a 5 GB volume (`.railway/railway.ts:19-21`, `:32-33`).

### What a second trader instance would do

| Part | With two instances | Class |
|---|---|---|
| Callout fan-out | Safe. A Message is claimed by one instance, and `(account_id, message_id)` is unique | False alarm (`server/src/trader/poller.ts:21-28`, `server/src/trader/db.ts:713-729`) |
| Robinhood sessions | The two fight over each account's rotating refresh token | C (`server/src/trader/poller.ts:159-164`) |
| Listener | The supervisor would start a second Discord session on the same user token | C (`README.md:297`) |
| Max Loss, ladder, fill and book sweeps | No claim and no leader, so both instances sweep. The ladder's decision id carries `Date.now()` (`server/src/trader/ladderMonitor.ts:149`), so the unique index does not stop two sells of one level | N12 |
| Dashboard events | An in-process `EventEmitter`. A tab sees only what its own instance emitted, and its cached history and lots go stale after a fill recorded elsewhere | C (`server/src/trader/events.ts:33`), N12 |
| Pending OAuth state | Process-local. The callback must reach the instance that started the flow | N12 (`server/src/trader/robinhood/mcpClient.ts:81-91`) |
| Auth sessions | Safe. They are rows in Postgres | False alarm |

A redeploy that overlaps the old and new container counts as two instances for its duration.

**Implication.** Adding replicas is not an option today, and only a warning log (`server/src/trader/poller.ts:159-164`) and the Railway replica count prevent it. Growth has to come from making the one process cheaper per account first (P0), then from splitting it by role (P1-5).

## 2. Multi-tenant fan-out

A Message is parsed once and executed once per connected account (`server/src/trader/pipeline/index.ts:73-85`). The parse cost does not grow with accounts: one Jev call with a 1,500 ms budget (`server/src/trader/pipeline/jev.ts:158`). Channel chatter writes no trade rows (`pipeline/index.ts:130-141`), and an account that does not follow the Caller is skipped without a row (`:386-395`).

Who receives a Callout is decided by `supportedAccounts` (`server/src/trader/broker/registry.ts:82-84`), which is `listConnectedAccounts` filtered to the adapters this deployment has. Each account's work runs on its own promise chain, so one account never has two orders in flight (`pipeline/index.ts:87-89`).

### New risks

**N1. Head-of-line stall.** The poller handles rows one at a time and awaits `process` (`server/src/trader/poller.ts:100-108`, `:154-156`), and `process` returns only when every account has settled (`pipeline/index.ts:144-148`). A tool call passes no timeout (`server/src/trader/robinhood/mcpClient.ts:335`), so the SDK's 60 s default applies, and each call is tried up to 3 times (`server/src/trader/robinhood/tools.ts:726-759`). One hung session can hold the poller for minutes. Staleness is 120 s measured when the row is handled (`poller.ts:56`, `:154`), so every Message queued behind the stall is `missed` for all accounts. Max Loss scans run on the same per-account chain (`server/src/trader/maxLoss.ts:155-158`), so a Callout also waits for a scan in flight on that account.
- Today: possible, unlikely. 10×: the chance that some session hangs on a given Callout grows with the account count. 100×: expected during any broker slowdown.

**N2. Missed storm.** A stale Message skips the parse (`pipeline/index.ts:188-191`), so chatter is not filtered out, and each account that follows the author gets a `missed` row and a dashboard event (`:397-405`, `:798-811`). After an outage or an N1 stall, the drain costs stale Messages × following accounts in writes, through the same pool the live path uses, and fresh Callouts arriving during the drain can go stale too.
- Today: a few hundred rows after a long outage. 100×: tens of thousands.

**N9. Recap narration runs on the poller.** A changed recap awaits `refreshRecapInsights` (`poller.ts:137-143`), which makes one LLM call per window for five windows, in sequence, with no timeout (`server/src/trader/recaps/insights.ts:79-98`). Trade Messages behind a recap row wait, and past 120 s they are `missed`. Independent of account count.

**N10. Poison row.** A row that throws aborts the tick and is retried every second with no attempt cap (`poller.ts:96-99`, `:205-216`). The comment covers transient database trouble only. Low likelihood, total stall.

**N5. Monitor latency grows linearly.** The fill sweep reads one account at a time (`server/src/trader/fills.ts:123-132`), and so does the ladder sweep, with one mark per open lot (`server/src/trader/ladderMonitor.ts:75`). Max Loss runs every account at once on a 15 s interval with no overlap guard (`maxLoss.ts:132-141`, `:155-170`).
- 10×: fill status and own-target sells lag. 100×: the ladder sweep runs far past its 15 s period.

**N6. Uncapped bursts to Robinhood.** The fan-out, the Max Loss sweep and the boot-time session restore (`registry.ts:108-127`) each fire every account at once from one egress address. The only retry is 250 ms then 500 ms (`tools.ts:726-727`), which adds load under throttling. There is no 429 handling on this path.

### Broker request model

Read from the code, not measured. P is an account's open positions.

| Source | Calls | Cadence | Per minute at P = 3 |
|---|---|---|---|
| Max Loss scan, accounts with a cap set, market hours only | 4 + P (positions 3, orders 1, one mark each) | 15 s | 28 |
| Dashboard stream, per open tab | 4 + P | 10 s | 42 |
| Dashboard header, per open tab | 4 | 60 s | 4 |

One capped account with one tab open is about 74 calls a minute. At 10× that is about 5,900 a minute (roughly 100 a second) if every account has a cap and a tab, and about 2,200 with no tabs open. At 100× it is ten times that. Robinhood's limit per token and per address is unknown, so these figures say what to measure, not when it fails (P0-4).

### Gating on `listConnectedAccounts`

`listConnectedAccounts` (`server/src/trader/db.ts:675-693`) is read once per Message, once per sweep of each monitor, once per shared-quote pick (`server/src/trader/broker/quotes.ts:86`), and in three places to test a single account: every stream connection once a minute, `readConnection`, and the connection cache (`server/src/trader/server.ts:787`, `:983`, `:1053`). The three single-account uses are documented ceilings. The rows are small and exclude the credentials blob, so the per-Message and per-sweep reads are a false alarm. The per-tab read is tabs × accounts rows a minute and is worth the existence query the comment names (P1-8).

The row already carries the account's settings, yet the pipeline and each monitor call `getSettings` again per account (`pipeline/index.ts:384`, `maxLoss.ts:205`). That is one avoidable query per account per Callout and per sweep.

## 3. In-memory state

Every item here is lost on restart and invisible to a second instance. Memory size is not the problem: each map is one small entry per account or per instrument. The problems are lifecycle and single-process assumptions.

| State | Where | Upgrade path named in the code | Class |
|---|---|---|---|
| Broker registry: one open MCP transport per account, never evicted | `server/src/trader/broker/registry.ts:33-36` | An LRU that closes the transport on eviction | C1 |
| Pending OAuth: the auth URL and manual-paste state per session; one loopback callback port, so a second concurrent connect falls back to paste | `server/src/trader/robinhood/mcpClient.ts:81-91`, `:227-231` | None named | C2 |
| Stream subscribers: three timers and three listeners per connection; N tabs means N× broker reads | `server/src/trader/server.ts:776-778` | One shared loop per account, gated on client count | C3 |
| Event bus | `server/src/trader/events.ts:33-34` | Real pub/sub | C4 |
| Per-account order chains | `server/src/trader/pipeline/index.ts:87-89` | Drop idle chains | C5 |
| Entry verdict per Message | `server/src/trader/pipeline/index.ts:687-688` | A TTL | C5 |
| Max Loss in-flight closes; a restart can send one sell twice | `server/src/trader/maxLoss.ts:124-127` | Persist the keys, poll order status | C6 |
| Max Loss entry history and its subscription per account | `server/src/trader/maxLoss.ts:378-381` | Invalidate from a Postgres NOTIFY on trade writes | C6 |
| Mark cache, never pruned; concurrent misses each call the broker | `server/src/trader/broker/quotes.ts:80-83` | Prune on a timer, share the in-flight read | C7 |
| Spaced-read maps per metered account | `server/src/trader/broker/requestBudget.ts:52-53` | Drop on disconnect | C5 |
| Recap refresh single-flight | `server/src/trader/recaps/insights.ts:53-55` | An advisory lock or a flag | C8 |

Two points the comments do not cover:

- **The registry's upgrade path is larger than its comment suggests (N14).** `drop` removes the map entry and does not close the client (`registry.ts:69`), and `BrokerSession` has no `close` (`server/src/trader/broker/types.ts:151-158`). Eviction needs that method added to the interface and both adapters first.
- **The stream's performance tick has no overlap guard.** `setInterval` calls `pushPerformance` every 10 s whether or not the last read finished (`server.ts:779`), so a slow broker stacks reads, each with up to 3 attempts per call.

Not measured: heap per broker session. Each session keeps its own copy of the tool list and schemas (`mcpClient.ts:78-79`) and its own option id cache (`tools.ts:60`). At 100× on a 1 GB container this needs a number before it can be called safe.

## 4. Database

**Access.** The trader connects as the database owner over one postgres.js client and is not subject to row-level security; tenant scoping is done in `db.ts`, where every per-account query leads with the account id (`server/src/trader/db.ts:1-14`). RLS is enabled on every table with no policies, so any other role is denied by default. This is sound and costs nothing at query time. It does mean a missing `accountId` filter in `db.ts` is the only thing between tenants, so new queries there need that check in review.

**Growth.**

| Table | Grows with | Note |
|---|---|---|
| `trades` | Accounts × followed Callouts × time | The only table that grows with accounts. About 107 rows a day today, so about 10,700 a day at 100× |
| `messages` | Messages captured, with the raw payload | About 113 a day, independent of accounts |
| `tracked_callouts` | Callouts | Each open one is rewritten on every 15 s book sweep that reprices it |
| `recaps`, `sessions` | Time | Small |

Nothing is ever deleted, archived or partitioned (N13). At today's volume that is a slow burn. It matters because it feeds N3 and N7.

### New risks

**N3. `listOpenOptionLots` reads the account's whole history.** The query filters on account id only, joins `messages`, and folds the rows in JavaScript (`db.ts:476-498`). It runs every 15 s per account with Max Loss on (`maxLoss.ts:225`), every 15 s per ladder account (`ladderMonitor.ts:95`), on each sell (`pipeline/index.ts:433`), and per tab on connect and after each decision (`server.ts:744`).
- Today: cheap. 10×: hundreds of full-history reads a minute, each larger every month. 100×: the dominant database load.

**N7. The fill sweep has no supporting index.** `listOpenOrders` filters on `kind`, `timestamp` and two jsonb expressions across all accounts (`db.ts:561-578`). Every index on `trades` leads with `account_id` (`supabase/migrations/20261111200000_accounts_expand.sql:225-230`). It runs every 5 s with an order open and every 30 s idle (`fills.ts:34`, `:39`). The comment at `fills.ts:36` calls it "one cheap indexed query"; it is a scan of the table.

**N4. One pool of 10 for everything.** `postgres()` is created with no `max` (`db.ts:438-444`), so the library default of 10 applies. The trade path, the sweeps, stream ticks and HTTP share it. A Callout costs 4 to 6 queries per account, all accounts at once.
- 10×: trade-path queries queue behind sweeps. 100×: thousands of queries per Callout through 10 connections.

**Documented.** The Caller-entry lookup filters jsonb with no index, "fine at a few thousand rows" (`db.ts:797-798`).

**Stale documents.** `docs/adr/0001-database-as-integration-boundary.md` still says exactly one poller may run because there is no row locking; row claims exist now. `context.md` still describes Supabase service-role access and Supabase Auth. Neither is a scale risk, but both mislead a reader of this section.

## 5. Client

**Route surface.** Four routes, all `ssr: false`, under one root layout:

| File | Lines | Holds |
|---|---|---|
| `client/src/routes/index.tsx` | 534 | Book, positions, trades and the Callout feed |
| `client/src/routes/settings.tsx` | 858 | Every settings section |
| `client/src/routes/performance.tsx` | 128 | Caller leaderboard and charts |
| `client/src/routes/recaps.tsx` | 104 | Recap sessions |
| `client/src/routes/__root.tsx` | 247 | Side nav, header, account gate |

The largest components are `TradesTable.tsx` (732 lines) and `ConnectDialog.tsx` (582).

**Component granularity for a desk UI.** The book already lives in its own folder (`client/src/components/book/`). Positions, trades, the feed and each settings section do not: they are defined in or beside the two large route files. A desk layout should not add panels to `routes/index.tsx`. Each panel should be a feature folder that owns its query and its slice of the stream, with the route only composing them. That split has no server cost and is what later lets one panel choose its own data cadence.

**Data flow.** One stream per tab, read with `fetch` so it can carry the bearer token (`client/src/lib/stream.ts`). Fallback polls: feed and book every 60 s (`routes/index.tsx:35-37`), header every 60 s (`:426`), broker status every 30 s.

### New risk

**N8. Dashboard herds.**
- **Reconnect.** A dropped stream reconnects after a fixed 3,000 ms with no backoff or jitter (`stream.ts:25`, `:47-71`). Each connect costs an auth query, two decision reads (50 and 500 rows), `listOpenOptionLots` and a live broker read. A deploy reconnects every tab at once.
- **Book.** The `book` event goes to every connection, and each tab refetches `/api/book` (`stream.ts:131-135`), up to every 15 s in market hours. The route runs two queries per request and has no version check like the feed's (`server.ts:574-600`); `period=all` returns all closed history (`db.ts:981-991`).
- **Defaults.** `new QueryClient()` has no defaults (`client/src/integrations/tanstack-query/root-provider.tsx:4`), so data is stale at once and refetches on window focus. Hidden tabs keep their stream and their 10 s broker read.

**Documented.** An account switch resets every query, shared ones included (`client/src/lib/accounts.ts:173-176`). Client types are copied by hand from the server (`client/src/lib/api.ts:8-10`). Lists are one fixed page (`routes/index.tsx:94-96`).

**Not a scale risk, but unguarded (N11).** There is no rate limiter, `limit` on `/api/decisions` has no maximum (`server.ts:430-435`), and nothing caps streams per user. This is exposure to abuse or a buggy client, not to growth.

## 6. Prioritized change backlog

- **P0**: do before the invite list grows, and before any RelayDesk pattern that adds live data. Each is either a way to lose trades for everyone or the measurement the rest depends on.
- **P1**: needed towards 100×, or cheap enough to take with nearby work.
- **P2**: hygiene that stops slow growth or removes a trap.

Effort is scope, not time. **S** is one or two modules and no schema change. **M** is several modules or a migration. **L** is a new process, a new external dependency, or a contract that crosses the server.

### P0

| Id | Change | First step | Touches | Effort | Lifts |
|---|---|---|---|---|---|
| P0-1 | The poller stops waiting on the slowest account | Give each account's execution a deadline, so `process` returns on time and a straggler finishes on its own chain. Re-check staleness when the account's turn comes. Pass an explicit timeout to `callTool` | `poller.ts`, `pipeline/index.ts`, `robinhood/mcpClient.ts` | M | N1, N2 |
| P0-2 | Nothing but trading runs on the poller loop | Start the recap insight refresh without awaiting it and give the LLM call a timeout. Cap attempts on a row that keeps throwing, then record it `failed` and move on | `poller.ts`, `recaps/insights.ts`, `shared/llm.ts` | S | N9, N10 |
| P0-3 | Stop re-reading full trade history | Add `order_payload is not null` to the lots query, then keep one lots answer per account and drop it on that account's decision event, as the stream already does (`server.ts:708-714`) | `db.ts`, `maxLoss.ts`, `ladderMonitor.ts` | S | N3 |
| P0-4 | Measure broker traffic | Count tool calls per account per minute in `RobinhoodTools` and log them, with 429s. Then set a budget | `robinhood/tools.ts` | S | N6; turns the request model into data |
| P0-5 | One broker read per account per tick for the dashboard | Let `createSpacedRead` keep the answer for every account, not only metered ones, with an interval just under the tick. All tabs of an account then share one read and slow reads stop stacking | `broker/requestBudget.ts`, `server.ts` | S | C3, the missing overlap guard |

The disposition is written before the fan-out starts (`pipeline/index.ts:236`), and a row with a disposition is never fanned out again after a crash (`poller.ts:124-134`). So P0-1 does not change what a crash mid-fan-out does.

### P1

| Id | Change | Touches | Effort | Lifts | Needs |
|---|---|---|---|---|---|
| P1-1 | Partial index for the fill sweep on `trades (timestamp)` for placed, non-terminal orders | One migration | S | N7 | |
| P1-2 | Set the pool `max` on purpose and cap fan-out and sweep concurrency; read settings from the account row already loaded | `db.ts`, `pipeline/index.ts`, `maxLoss.ts`, `ladderMonitor.ts`, `fills.ts`, `broker/registry.ts` | M | N4, N5, N6 | P0-4 for the numbers |
| P1-3 | Make a second instance fail safe: a Postgres advisory lock at boot, and only the holder runs the monitors and the Listener | `trader/index.ts`, `server/src/index.ts` | S | N12 | |
| P1-4 | Registry eviction: add `close` to `BrokerSession`, evict idle sessions, share the tool schemas between sessions | `broker/types.ts`, `broker/registry.ts`, both adapters | M | C1, N14 | |
| P1-5 | Split by role: Listener, trader (poller and monitors), API and stream. Events cross processes over Postgres NOTIFY | `server/src/index.ts`, `trader/index.ts`, `events.ts`, `server.ts`, deploy config | L | C4, C2, C8 | P1-3 |
| P1-6 | Fan-out as jobs: one claimable row per Message and account, taken with `SKIP LOCKED`, with workers partitioned by account so one worker owns a session's refresh token | `pipeline/`, `poller.ts`, `db.ts`, a migration | L | N1 at 100×, the single-trader ceiling | P1-4, P1-5 |
| P1-7 | A market-data feed behind `createQuoteSource`, and batched quotes until then (both quote tools take a list and are called with one item) | `broker/quotes.ts`, `book/monitor.ts`, `robinhood/tools.ts` | L for the feed, S for batching | C7, the book monitor's 30-contract ceiling | |
| P1-8 | Per-account existence query in place of the three `listConnectedAccounts` scans | `db.ts`, `server.ts` | S | The documented connection-check ceiling | |
| P1-9 | Book and reconnect herds: a version etag on `/api/book`, a bound on `period=all`, reconnect backoff with jitter, pause the stream in a hidden tab | `server.ts`, `db.ts`, `client/src/lib/stream.ts` | M | N8 | |
| P1-10 | SnapTrade only: one request counter per account shared by orders, fills and the dashboard; skip per-position marks on metered accounts | `broker/requestBudget.ts`, `server.ts` | S | The summed-budget gap below | Skip if the adapter is removed, as on `main` |

### P2

| Id | Change | Effort | Lifts |
|---|---|---|---|
| P2-1 | Retention: archive or partition `trades` and `messages`; cursor pagination on decisions and Callouts | M | N13, fixed-page lists |
| P2-2 | HTTP guard rails: a rate limit, a maximum on `limit`, a cap on streams per user, request timeouts | S | N11 |
| P2-3 | Client structure: feature folders for positions, trades, feed and settings sections; a per-account query key prefix; `QueryClient` defaults; shared or generated API types | M | Section 5 |
| P2-4 | Drop per-account map entries on disconnect; prune the mark cache; persist Max Loss in-flight keys | S | C5, C6, C7 |
| P2-5 | Expression index for the Caller-entry lookup; write a tracked Callout's mark only when it changed | S | `db.ts:797` |
| P2-6 | Correct ADR 0001 and `context.md`; add account, position, mark and lot to `CONTEXT.md` | S | Stale documents |

### Not scale work, but they block opening beyond invites

- Sign-in is the email address alone (`server/src/trader/auth.ts:10-13`).
- A Robinhood connection borrows another app's OAuth client id and takes the account's one agent slot (`server/src/shared/config.ts:129-132`).
- The Listener reads Discord through a user token.

No amount of scale work matters past the invite list until these are settled.

## 7. RelayDesk cross-check

**Status: provisional.** The repo has no RelayDesk reference yet (`docs/reference/relaydesk/TRADING-FLOWS.md` and `APP-ARCHITECTURE.md` are not written), so this section records nothing about what RelayDesk does. It rates pattern classes a trading desk UI typically has by what each would cost here. Re-check every row when the reference docs land. RelayDesk informs layout and behaviour only; none of its endpoints or payloads are reproduced.

**Rule.** A pattern is ready to adopt only when it states what it adds per account, per open tab and per broker request, and which backlog item it waits on.

### Safe before the P0s

These add no broker requests and no server state.

| Pattern | Why it is safe |
|---|---|
| Desk layout, navigation shell, panel arrangement | Static layout |
| Feature-folder split of the dashboard and settings routes | Client structure only; it is P2-3 |
| Shared UI kit: tables, drawers, toasts, empty and error states | No runtime cost |
| Fill and rejection notifications | Derived from `decisions` frames already sent |
| Per-row order progress | Derived from `stage` events already sent |
| Order preview on a pending row; buying power beside approvals | Read from the cached decision and the header poll that already runs |
| Filter and search over loaded rows | Reads the query cache |
| Live P/L columns on the existing positions table | Computed in the browser from the `performance` frame |

### Amplifies scale debt: wait

| Pattern | What it multiplies | Waits on |
|---|---|---|
| Positions grid across all of a user's accounts | Today's per-tab cost × accounts shown. Small in practice: a user has one direct Robinhood account, and only the owner can add more | P0-5; P1-10 for SnapTrade accounts |
| Marks faster than 10 s, or more live columns | Tabs × (4 + P) broker calls per tick on the account's own trading session | P0-5, P0-4 |
| Live quote grid or watchlist | Symbols × users. Priced through the shared quote source, every call lands on one donor account's session, which already prices the whole book at about 30 contracts per sweep | P1-7 |
| Symbol pages with charts, option chain grids | As above, plus history the broker path does not serve | P1-7; also a product decision |
| A WebSocket or second stream per tab or per panel | Doubles held connections, timers and listeners on the one process | P1-5. Until then, new live data is a new event on the existing stream |
| A polled route per widget | Requests × open tabs, and every refocus refetches | P2-3 for the defaults; prefer a stream event |
| Broker-backed symbol search per keystroke | One broker call per keystroke per user | P0-4 |
| Manual order ticket, cancel and replace | Broker writes outside the Callout fan-out. They must go through the per-account chain. A live re-quote per preview is one broker read per click | Product decision first; P0-1 so a manual order cannot stall the poller |
| Anything that assumes several trader instances | See section 1 | P1-3, P1-5, P1-6 |

The positions-grid dry run reached the same split: the grid is ready once the shared read (P0-5) and the SnapTrade budget (P1-10) are in, and faster marks are not ready at all.

## Where the audits differ

| Topic | Cavecrew audit | Positions-grid dry run | This review |
|---|---|---|---|
| Shared quote source | False alarm: load follows tracked contracts, not users | P1 if the grid's marks are priced through it: one donor session takes every tab's quote calls | Both hold. It is bounded today because the dashboard prices positions on each account's own session, and it becomes a risk the moment a grid or watchlist uses the shared source. Listed under section 7, not as a current risk |
| Broker calls per positions read | "3 to 4 plus 1 to 2 per position" | 4 + P | 4 + P: equity positions, option positions, one batched instrument lookup, orders, and one mark per position (`server/src/trader/robinhood/tools.ts:122-146`, `server/src/trader/robinhood/broker.ts:59-75`) |
| Severity scale | Ranked by when it bites | P0 means "blocks shipping the grid"; it found none | P0 here means "before the invite list grows". The dry run's P1-2 and P1-3 are this document's P0-5 and P0-3 |
| SnapTrade budget | Listed as unverified | New risk: the 10 requests a minute are spaced per kind of read and never summed, so a worst minute is already 10 + E requests (E = equity positions) | Kept as P1-10 and not ranked higher: SnapTrade is owner-only and is removed on `main` |
| Tiers | 100 and 1,000 accounts | 10× and 100× | 10× and 100× of the 8 connections in the README |

## False alarms

| Looked risky | Why it is bounded |
|---|---|
| LLM or parse cost growing with accounts | One parse per Message (`pipeline/jev.ts:158`) |
| Two traders double-trading a Message | Atomic claim plus the unique `(account_id, message_id)` (`db.ts:713-729`) |
| Memory from process-lifetime maps | One small entry per account or instrument |
| `setMaxListeners(0)` hiding a leak | Three listeners per stream, all removed on close (`server.ts:801-808`) |
| The stream leaking another account's trades | Subscriptions are keyed by account id (`events.ts`) |
| An auth query on every request | One primary-key lookup, no remote call (`db.ts:1173-1193`) |
| Feed polling | A version check answers 304 before any rows are read (`server.ts:443-449`, `db.ts:595-616`) |
| The 1 s poll | NOTIFY wakes the poller and the poll backs off to 5 s; the query uses a partial index (`poller.ts:220-234`) |
| RLS cost | No policies, and the trader connects as owner |
| Stage events to every account per Message | Synchronous emit, no I/O (`pipeline/index.ts:107-112`) |
| One client opening many streams | One stream per tab, aborted on unmount or account switch (`client/src/lib/stream.ts`) |
| SnapTrade's shared API key | Owner-only by design; it does not grow with users |

## Not verified

- Robinhood MCP rate limits per token or per address. This decides how severe N6 and the request model are.
- Postgres `max_connections` on the Railway service, and the size of a `trades` row. At 1 KB a row, 100× would write about 4 GB a year into a 5 GB volume.
- Heap per broker session, and whether an idle MCP transport holds a socket.
- Whether the dashboard proxy closes the upstream stream when a browser disconnects. `req.signal` is not passed (`client/server.ts:60-69`). If it does not, dead tabs keep their 10 s broker read.
- TanStack Query's defaults, since the package is pinned to `latest`.
- Everything here is read from code. No load test, query plan or production metric backs a tier statement.

## Drift from main

This review reads `2f3fd86`. On `main` (`407a3bd`):

- **Removed:** the SnapTrade adapter and `broker/requestBudget.ts`. P1-10 no longer applies there, and P0-5 needs its shared read written fresh.
- **Added:** a direct Alpaca adapter on one deployment key pair with a shared rate limit; a futures expansion module; `dailyLoss.ts`, which keeps day-start buying power in memory; schema changes applied at boot.
- **Changed:** the supervisor keeps the trader up when only the Listener dies and restarts the Listener with backoff; the ladder runs in market hours only; the registry can mark a session as needing reconnect.
- **Still present, checked:** the unbounded registry, the per-account chains and entry verdicts, per-connection stream timers, the `listConnectedAccounts` scans, the in-process event bus, the serial poller that awaits the fan-out and the recap refresh, the book monitor's ceiling, and the pool with no `max`.

Line numbers in this document are for `2f3fd86` and will not match `main`.

## Keeping this current

- When a ceiling is fixed, remove its row and its backlog item, and update section 7's "Waits on".
- When the RelayDesk reference docs land, replace section 7's pattern classes with the observed patterns and re-check each verdict.
- When P0-4 produces numbers, replace the request model with them.
- A new `ponytail:` comment that limits scale gets a row in section 3 or the section it belongs to.
