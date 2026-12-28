# RelayDesk adoption map

Which RelayDesk patterns this project takes, where each one lands in `client/` and `server/`, and what each one costs as accounts grow.

RelayDesk is a reference for user experience and app structure. It is not a source of endpoints: nothing in this repo calls, proxies or mirrors the RelayDesk API.

## Evidence status

Last checked 2026-12-28 against commit `2f3fd86`.

| Upstream doc | State | What it fills in here |
|---|---|---|
| `docs/reference/relaydesk/TRADING-FLOWS.md` | Not in the repo yet | The RelayDesk side of patterns T1–T8 and R4–R5 |
| `docs/reference/relaydesk/APP-ARCHITECTURE.md` | Not in the repo yet | The RelayDesk side of patterns S1–S4, D1–D3, R1–R3 and X1 |
| `docs/reference/relaydesk/API-SURFACE.md` | Not in the repo yet | The RelayDesk side of pattern X2 |
| `docs/architecture/SCALING-REVIEW.md` | Not in the repo yet | Priority ids (P0/P1/P2) for the limits L1–L10 below |

Until those land, this file records no RelayDesk behaviour. Each pattern's "To capture" line is a question for the capture session, not a finding. Everything under "Here today" is read from the code at the commit above.

## Ground rules

1. **The broker path stays.** Orders and quotes go through the project's own `Broker` interface ([`server/src/trader/broker/types.ts`](../../../server/src/trader/broker/types.ts)) and its Robinhood MCP and SnapTrade adapters. RelayDesk endpoints, payload shapes and tokens are not reproduced in `client/` or `server/`.
2. **Adopt behaviour, not wire shapes.** A pattern is taken as states, layout and update cadence. A new route follows the conventions in [`server/src/trader/server.ts`](../../../server/src/trader/server.ts): the bearer session names the user, and the selected account is the only scope.
3. **Every pattern has a scale-impact line.** A pattern that makes one of the limits below worse waits for that limit's fix.
4. **The copy-trading domain wins.** Trades here start from a Caller's Action ([`CONTEXT.md`](../../../CONTEXT.md)). A pattern that assumes the user starts the order is a product decision, not a port.
5. **Captures stay out of git.** HAR files, tokens and screenshots that show account data are local only.

## Limits the scale-impact lines refer to

Each is already stated in the code. Line numbers are as of `2f3fd86`. When `SCALING-REVIEW.md` lands, its priority id goes in the last column.

| Id | Limit | Where | Grows with | Scaling review id |
|---|---|---|---|---|
| L1 | Every open dashboard stream runs its own 10 s loop that reads the broker: positions, order history and one mark per held position | `server/src/trader/server.ts:776` | Open tabs × held positions | pending |
| L2 | Dashboard events travel over an in-process `EventEmitter`, so they reach only the tabs attached to the process that emitted them | `server/src/trader/events.ts:33` | Trader processes | pending |
| L3 | The broker registry keeps one open session per account for the life of the process and never evicts | `server/src/trader/broker/registry.ts:33` | Accounts | pending |
| L4 | One trader per database. A second one is kept from double trades by row claims, but the two fight over Robinhood's rotating refresh token | `server/src/trader/poller.ts` (`warnRivalInstance`) | Trader processes | pending |
| L5 | Shared quotes borrow one connected user's session. The book sweep prices one contract at a time, about 30 contracts per 15 s sweep, and the mark cache is never pruned | `server/src/trader/broker/quotes.ts:80`, `server/src/trader/book/monitor.ts:13` | Instruments priced | pending |
| L6 | A SnapTrade account has 10 requests a minute, reads and writes together | `server/src/trader/broker/requestBudget.ts` | Requests per account | pending |
| L7 | A connection check lists every connected account to test one | `server/src/trader/server.ts:787`, `:983`, `:1053` | Accounts × open tabs | pending |
| L8 | Lists are one fixed page with no cursor: 50 decisions, 100 callouts | `server/src/trader/server.ts:57`, `client/src/routes/index.tsx:94` | Trades per account | pending |
| L9 | Per-account maps live for the process and are never dropped: order chains, Max Loss entry history, spaced reads | `server/src/trader/pipeline/index.ts:87`, `server/src/trader/maxLoss.ts:378`, `server/src/trader/broker/requestBudget.ts:52` | Accounts | pending |
| L10 | Sign-in is the email alone, and a Robinhood connection borrows another app's client id and takes the account's one agent slot | `server/src/trader/auth.ts:10`, `server/src/shared/config.ts:129` | Opening beyond invites | pending |

## Verdicts

- **Adopt now**: safe at today's scale and adds no load.
- **Adopt after Lx**: worth taking, but it makes limit Lx worse, so that fix goes first.
- **Keep ours**: the current design already covers it; only look and wording may change.
- **Product decision**: changes what the product is, so the owner decides before any design work.
- **Defer**: nothing here can serve it yet.

## Pattern map

### App shell and shared UI

**S1 · Navigation shell**
- To capture: sidebar and top bar contents, breadcrumbs, responsive breakpoints.
- Here today: `SideNav` (four links and an account summary card) and `TopHeader` in [`client/src/routes/__root.tsx`](../../../client/src/routes/__root.tsx). Below the `md` breakpoint the sidebar is hidden and the links move to the header, where at phone width they scroll sideways.
- Candidate: `client/` only. A phone-sized nav of its own, which the code already names as its upgrade path. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none. Static layout, no new requests.

**S2 · Global search**
- To capture: what the search box searches (symbols, orders, pages) and whether it calls the server per keystroke.
- Here today: the `Search` input in `TopHeader` has no handler. The book has a local ticker filter in [`client/src/routes/index.tsx`](../../../client/src/routes/index.tsx).
- Candidate: `client/`: filter the queries already in the cache (`book`, `callouts`, `decisions`). `server/`: none for that. A broker-backed symbol lookup would need a new route over `Broker.confirmInstrument`.
- Verdict: Adopt now for the cache filter. Defer the broker-backed lookup.
- Scale impact: the cache filter adds none. A broker-backed lookup is one broker call per search per user, and on a SnapTrade account it spends the budget callouts need (L6).

**S3 · Shared UI kit**
- To capture: table, tab, drawer, toast and empty/loading/error conventions.
- Here today: TanStack Table in `PositionsTable`, `TradesTable` and `LeaderboardTable`; chips in `components/book/chips.tsx` and `chipClass`; `EmptyState` and `SectionTitle` defined inside `routes/index.tsx`; one dialog (`ConnectDialog`); no toast component.
- Candidate: `client/`: move the repeated primitives into `client/src/components/ui/`. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none at runtime.

**S4 · Feature module boundaries**
- To capture: how the app separates quote surface, order ticket and portfolio, and which screens load which data.
- Here today: four routes, all `ssr: false`. `routes/index.tsx` (534 lines) holds the book, positions, trades and feed; `routes/settings.tsx` (858 lines) holds every settings section.
- Candidate: `client/`: one folder per feature (`book/` exists; add positions, trades, feed, settings sections), with routes that only compose. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none on the server. It is the step that lets a section choose its own data cadence later (R1).

### Data layer

**D1 · List loading**
- To capture: infinite scroll or pages, page size, and what a new row does to a list already on screen.
- Here today: one fixed page per list (L8). `GET /api/decisions?limit=` takes a limit and no cursor. `GET /api/callouts` answers `304` from a version etag when nothing changed. The stream re-sends the whole 50-row `decisions` snapshot on each new decision.
- Candidate: `server/`: a cursor on `/api/decisions` and `/api/callouts`. `client/`: `useInfiniteQuery` for the older pages, with the stream still owning the first page.
- Verdict: Adopt now.
- Scale impact: lowers rows per request. The stream's snapshot cost is unchanged. The "older open entry reads not traded" gap noted under L8 has its own named fix, a decisions lookup by message ids on `/api/book`.

**D2 · Cache update after a trade action**
- To capture: optimistic update or wait for the server, and what is refetched after an order.
- Here today: Approve and Reject wait for the server. The resolved decision arrives on the stream and replaces the `decisions` cache; the mutation only invalidates `callouts` (`ApprovalControls` in `TradesTable.tsx`).
- Candidate: none.
- Verdict: Keep ours. An optimistic "filled" on a money action would show an order that may have been refused.
- Scale impact: none.

**D3 · Per-account cache scope**
- To capture: how an account switch clears or keeps cached data.
- Here today: a switch resets every query except the account list, shared ones included, and reopens the stream ([`client/src/lib/accounts.ts`](../../../client/src/lib/accounts.ts), `useResetOnAccountSwitch`).
- Candidate: `client/`: a common key prefix for per-account queries, so shared queries survive a switch. `server/`: none.
- Verdict: Adopt now.
- Scale impact: lowers requests per switch by the shared queries (book, callers, recaps).

### Real-time

**R1 · Live positions and P&L grid**
- To capture: update cadence, which columns are live, and whether each tab holds its own subscription.
- Here today: the `performance` stream frame, every 10 s per open tab, skipped when identical to the last one; metered accounts are read at most every 120 s. `PositionsTable` renders it.
- Candidate: `server/`: one shared loop per account that every tab of that account reads from. `client/`: layout and columns only.
- Verdict: Adopt after L1 for anything faster or wider than today's grid. Layout changes: Adopt now.
- Scale impact: cost today is open tabs × (positions read + orders read + one mark per position) every 10 s. A shorter interval or a column that needs another broker call multiplies that figure.

**R2 · Live quotes and watchlist**
- To capture: how many symbols stream at once, the transport, and what a symbol page subscribes to.
- Here today: no watchlist. Prices exist only for held positions and for the tracked-callout book, which borrows one user's session through the shared quote source (L5).
- Candidate: none until a market-data feed sits behind `createQuoteSource` ([`server/src/trader/broker/quotes.ts`](../../../server/src/trader/broker/quotes.ts) is the named swap point).
- Verdict: Defer.
- Scale impact: a watchlist priced through a borrowed broker session costs symbols × users on one session. It would overrun the 30-contract sweep limit in L5 first.

**R3 · Transport**
- To capture: WebSocket, SSE or polling per screen, and how a dropped connection recovers.
- Here today: one SSE stream per tab, read with `fetch` so it carries the `Authorization` header ([`client/src/lib/stream.ts`](../../../client/src/lib/stream.ts)). It reconnects after 3 s and the server re-sends a full snapshot. Fallback polls: callouts and book at 60 s, broker status at 30 s, portfolio at 60 s.
- Candidate: new live data goes out as a new event type on the same stream. For shared data, send a change notice and let the tab refetch, as the `book` event does.
- Verdict: Keep ours.
- Scale impact: a second socket per tab doubles connections on the one trader process. Any move to more than one process needs real pub/sub first (L2, L4).

**R4 · Order lifecycle status**
- To capture: the states an order shows between submit and fill, and where they appear.
- Here today: `stage` events (`received`, `parsing`, `risk_check`, `executing`, `done`) drive `LiveStageBanner`. Only the latest in-flight trade is tracked. The fill monitor later flips a row from working to filled through a normal decision event.
- Candidate: `client/`: keep stages in a map by `messageId` so each row shows its own progress. `server/`: none; `StageEvent` already carries `messageId`.
- Verdict: Adopt now.
- Scale impact: none. Same events, kept differently in the tab.

**R5 · Fill and error notifications**
- To capture: toasts, badges or sounds on fills and rejections.
- Here today: none. Outcomes appear only as row chips.
- Candidate: `client/`: a toast when a `decisions` frame differs from the cached one. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none. Derived from frames already sent.

### Trading flows

**T1 · Market discovery**
- To capture: watchlist, symbol search, symbol page, quote header and charts.
- Here today: none of these. What a user browses is the Callout feed and the book of tracked Caller entries.
- Candidate: none as broker browsing. Discovery ideas map onto Callers and the book (filters, sort, per-Caller pages).
- Verdict: Product decision for symbol pages. Adopt now for feed and book browsing ideas.
- Scale impact: symbol pages inherit R2's cost. Feed and book browsing read data already loaded.

**T2 · Order ticket**
- To capture: order types, size entry, limits, validation errors and the ticket's state machine.
- Here today: no user-started order. Orders come from callouts through the pipeline. The only user action is Approve or Reject on a `pending_approval` row, which submits the order exactly as it was sized when the callout arrived (`POST /api/trades/:messageId/approve`). `OrderRequest` supports market, limit and stop with `day` or `gtc`.
- Candidate, if the owner wants manual orders: `server/`: a route that runs the same risk filter, execution-mode guard and per-account queue (`MessageProcessor.enqueue`) as a callout. `client/`: a ticket component.
- Verdict: Product decision.
- Scale impact: adds broker writes outside the callout fan-out. They must go through the per-account queue, which keeps one order in flight per session. On a SnapTrade account each order and its read-backs draw on L6.

**T3 · Order preview and validation**
- To capture: what the confirm step shows (cost, buying power, warnings) and when it re-prices.
- Here today: `SizingPreview` in settings shows how a callout would be sized. A pending row shows the decision's `reason` and `order`.
- Candidate: `client/`: show the sized order's contract, quantity, limit and notional on the pending row, from the `Decision` already in the cache. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none from cached data. A live re-quote on each preview would be one broker read per click, so leave it out.

**T4 · Submission and pending state**
- To capture: confirm step, pending indicator, and what a rejection looks like.
- Here today: Approve disables its buttons and shows "Working…"; a refusal from the deployment's execution mode or a stale session returns `409` with the reason; the row reads `submitted` until the fill monitor updates it.
- Candidate: wording and layout only.
- Verdict: Keep ours.
- Scale impact: none.

**T5 · Cancel and replace**
- To capture: whether a working order can be cancelled or edited, and from where.
- Here today: `Broker.cancelOrder` exists, and the system uses it for its own option stops. There is no user-facing cancel and no replace.
- Candidate: `server/`: a cancel route for a working order, through the per-account queue. `client/`: a Cancel button on working rows. Replace: none.
- Verdict: Adopt now for cancel. Defer replace.
- Scale impact: one broker write per click; on a SnapTrade account it counts against L6.

**T6 · Positions and balance**
- To capture: columns, grouping, totals and how balance is shown.
- Here today: `PositionsTable` from the broker's open positions. `AccountSummaryCard` approximates balance as the market value of positions. `GET /api/portfolio` returns the real total and is polled every 60 s on the dashboard; SnapTrade reports no portfolio value.
- Candidate: `client/`: read the sidebar balance from the `portfolio` query where the broker reports one. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none. It reuses a poll that already runs.

**T7 · Order history and fills**
- To capture: filters, date ranges, export and per-order detail.
- Here today: `TradesTable` over the latest 50 decisions, with expandable rows. Fill read-back covers option orders only.
- Candidate: `client/`: filters over loaded rows. Older history depends on D1.
- Verdict: Adopt now, after D1 for anything beyond the first page.
- Scale impact: same as D1.

**T8 · Risk, limits and buying power**
- To capture: where buying power and limits appear, and which defaults a user can set.
- Here today: `routes/settings.tsx` holds sizing, Max Loss, trim targets, Following and execution mode. Risk rules run on the server when a callout arrives. Buying power is in the `/api/portfolio` answer.
- Candidate: `client/`: show buying power next to pending approvals. `server/`: none.
- Verdict: Adopt now.
- Scale impact: none. It reuses the `portfolio` poll, which metered accounts already serve from memory for 120 s.

### Session and API

**X1 · Session handling**
- To capture: how the session is carried and refreshed. Record the pattern only, never a value.
- Here today: a bearer token from an email-only sign-in, valid 30 days. A `401` signs the browser out. Requests name the viewed account in `x-viewed-account`, and the server refuses a page that is out of date.
- Candidate: none until L10 is settled. Whatever is adopted keeps the token in a header, never in a URL.
- Verdict: Defer.
- Scale impact: none on load. L10 is the limit on opening the product beyond invites.

**X2 · API style**
- To capture: resource naming, pagination and error shapes, for comparison only.
- Here today: REST under `/api`, with the account taken from the session. Client types are copied by hand from the server ([`client/src/lib/api.ts`](../../../client/src/lib/api.ts)).
- Candidate: `server/` and `client/`: a shared types package, or types generated from the zod schemas, before new routes are added. No RelayDesk route, payload or error shape is copied.
- Verdict: Adopt now for shared types. Keep ours for the API itself.
- Scale impact: none at runtime. Each new polled route costs requests × open tabs, so prefer a stream event (R3).

## Summary

| Id | Pattern | Verdict | `client/` | `server/` | Waits on |
|---|---|---|---|---|---|
| S1 | Navigation shell | Adopt now | `routes/__root.tsx` | none | none |
| S2 | Global search | Adopt now (cache filter) | `routes/__root.tsx` | none | Broker lookup: L6 |
| S3 | Shared UI kit | Adopt now | new `components/ui/` | none | none |
| S4 | Feature modules | Adopt now | `routes/index.tsx`, `routes/settings.tsx` | none | none |
| D1 | List loading | Adopt now | `routes/index.tsx`, `lib/api.ts` | `trader/server.ts`, `trader/db.ts` | none |
| D2 | Cache update after action | Keep ours | none | none | none |
| D3 | Per-account cache scope | Adopt now | `lib/accounts.ts` | none | none |
| R1 | Live positions grid | Adopt after L1 | `components/PositionsTable.tsx` | `trader/server.ts` | L1 |
| R2 | Live quotes, watchlist | Defer | none | `trader/broker/quotes.ts` | L5, market-data feed |
| R3 | Transport | Keep ours | `lib/stream.ts` | `trader/events.ts` | L2, L4 for multi-process |
| R4 | Order lifecycle status | Adopt now | `lib/stream.ts`, `routes/index.tsx` | none | none |
| R5 | Notifications | Adopt now | `lib/stream.ts`, new toast | none | none |
| T1 | Market discovery | Product decision | none | none | R2 |
| T2 | Order ticket | Product decision | new ticket | new route in `trader/server.ts` | L6 |
| T3 | Order preview | Adopt now | `components/TradesTable.tsx` | none | none |
| T4 | Submission state | Keep ours | none | none | none |
| T5 | Cancel, replace | Adopt now (cancel) | `components/TradesTable.tsx` | new route in `trader/server.ts` | L6 on SnapTrade |
| T6 | Positions, balance | Adopt now | `routes/__root.tsx` | none | none |
| T7 | Order history | Adopt now | `components/TradesTable.tsx` | none | D1 |
| T8 | Risk, buying power | Adopt now | `routes/index.tsx` | none | none |
| X1 | Session handling | Defer | `lib/auth.tsx` | `trader/auth.ts` | L10 |
| X2 | API style | Keep ours; shared types now | `lib/api.ts` | `shared/types.ts` | none |

## Follow-ups, by scale risk then user value

Nothing here is started. Each one is scoped after the reference docs and the scaling review are approved.

1. One shared performance loop per account (L1). It unblocks R1, the only adoption that multiplies broker traffic.
2. Cursor pagination on decisions and callouts (D1, L8). It unblocks T7.
3. Shared client and server types (X2), before any new route.
4. Client-only work with no server load: S4 split, S3 primitives, D3 key prefix, R4 per-row stages, R5 toasts, T3 preview, T6 balance, T8 buying power, S1 phone nav, S2 cache filter.
5. User-facing cancel of a working order (T5).
6. Owner decisions: manual order ticket (T2), symbol pages (T1).
7. Left alone until their limit is fixed: watchlist and live quotes (R2, L5), session changes (X1, L10), anything multi-process (L2, L4).

## Keeping this current

- When `TRADING-FLOWS.md`, `APP-ARCHITECTURE.md` or `API-SURFACE.md` lands: replace each affected "To capture" line with "RelayDesk does" and a link to the section that shows it, then re-check the verdict. Update the evidence table and its date.
- When `SCALING-REVIEW.md` lands: fill the last column of the limits table, and reorder the follow-ups if its priorities differ.
- When a limit is fixed in code: remove it from "Waits on" and change "Adopt after Lx" to "Adopt now".
- A new pattern needs all five lines. One without a scale-impact line is not ready to build.
