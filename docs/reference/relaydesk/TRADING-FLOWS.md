# RelayDesk trading flows (behavioural reference)

Prepared Dec 28, 2026. Reference for rh-discord-trader product design; not a spec to copy.

**Status: public-docs draft. No signed-in session was observed.** Every "Observed network" row is open.

**Evidence base.**
- RelayDesk's own public documentation: the 75 pages under `https://www.relaydesk.io/docs`, read Dec 28, 2026. Page keys used below are listed in [Sources](#sources).
- Public marketing and legal pages: `llms.txt`, `llms-full.txt`, `/features`, `/security`, `/communities`, `/integrations/robinhood`, `/changelog`, `/roadmap`, `/terms`.
- Our side: this repo at `cursor/relaydesk-trading-flows-ee05` (`server/src/trader/`, `server/src/shared/types.ts`, `client/src/`).

**Not in evidence.** No HAR, no screenshots, no request or response from `app.relaydesk.io` behind sign-in. The authenticated session exists only on the auth worker's VM.

**Labels.** **[doc]** RelayDesk states it in a public page. **[inferred]** a reading of the docs, not a statement in them. **[open]** needs a signed-in session to answer.

**Path shorthand.** `trader/` means `server/src/trader/`. All times ET.

---

## 1. Bottom line

1. **RelayDesk has no order ticket.** The plan's template (watchlist → symbol → order → confirm → positions) does not describe this product. A trade is the output of a rule set (a *bot*) reacting to an inbound alert (a *signal*). The "order entry form" is the bot builder, filled in once; the "submit" is an HTTP POST from TradingView or a community. **[doc]** `create-bot`, `webhook-payload`
2. **There is no per-trade confirmation anywhere**, including the one manual path (Terminal → Send to chart bot, beta): "There's no separate confirmation after Send". The confirmation moved to two earlier points: activating a bot, and the Go live review sheet. **[doc]** `chart-bots`, `go-live`, `/terms` §1
3. **Exits are the product.** Entry is one market or marketable-limit order; everything documented in depth is what happens after the fill: a take-profit ladder, a stop that moves as targets fill, trailing, time stop, end-of-day sweeps, and four manual overrides on an open trade. **[doc]** `exit-toolkit`, `oco-guide`, `manage-live-trade`
4. **Their community product is our product.** A community's Discord calls are parsed into signals; each member runs their own copy of the community's bot with their own size and caps, in their own broker. Same shape as our parse-once / fan-out-per-account. **[doc]** `/communities`, `llms-full.txt`
5. **Before any signed-in capture, read [section 13](#13-terms-of-service-constraint).** RelayDesk's Terms prohibit reverse engineering the platform and using it to develop competing services. The plan's own rule is to stay inside their ToS, and that rule and the planned HAR capture point in different directions.

### 1.1 The plan's template, mapped onto what RelayDesk documents

| Plan's flow | RelayDesk equivalent | Section |
| --- | --- | --- |
| Market discovery: watchlist, search, symbol page, quote, charts | Research (Discover / Analyze), Insight, Terminal chart | [2](#2-market-discovery) |
| Order entry: buy/sell, order type, size, validation | Signal + bot builder (seven steps, live checks panel) | [3](#3-signal-the-trigger), [4](#4-bot-builder-the-order-ticket-filled-in-once) |
| Submission: confirm, pending, cancel/replace | Automatic on alert; gate chain; order timeout with market retry. Manual: Terminal send | [5](#5-entry-alert-to-order), [6](#6-manual-entry-terminal-and-chart-bots-beta) |
| Post-trade: positions, P/L, history, fills, notifications | Exit engine, trade controls, Live monitor, Trades, Activity, Analytics | [7](#7-exit-engine), [8](#8-managing-an-open-trade), [9](#9-post-trade-monitor-activity-history) |
| Risk / settings | Per-bot risk step, broker health, plan limits, paper → live | [10](#10-paper-to-live), [11](#11-risk-and-settings) |
| (not in template) | Community calls → member bots; AI assistant with approval links | [12](#12-two-flows-outside-the-template) |

---

## 2. Market discovery

**User steps [doc]** (`research-overview`, `research-options-chain`, `research-create-bot`, `insight`)
1. Open Research. Discover finds what is moving; Analyze goes deep on one symbol. Search from the top bar; recent symbols stay one click away.
2. Quote header: bid, ask, day and 52-week range, volume. One chart follows you across ten tabs (overview, chart and chain, GEX, metrics, financials, earnings, analyst, social, shorts and holders, filings and insiders).
3. Options chain: pick an expiration; calls and puts either side of the strike column; filter by open interest; IV smile; choose a contract to draw its payoff at expiration.
4. Two buttons under every quote: **Create Bot** (builder opens with the symbol set) and **Create Signal**.
5. Insight: one page for the session (stress level, overnight moves, implied move, headlines that moved price) plus a written morning brief.

**UI states.** Not documented beyond plan gating (Research is Advanced and above). **[open]** loading, empty and error states.

**Real-time [doc].** Watchlist prices stream live (changelog, Jul 15, 2026). Quotes and Greeks are described as live. Insight "updates through the session".

**Observed network.** **[open]**

**Gap vs rh-discord-trader.** We have no discovery surface and do not need one: our symbol comes from the Caller. The reusable idea is the exit from research into configuration (a "Create Bot" button that carries the symbol), which for us would be "follow this Caller" from a Caller's track record (`client/src/routes/recaps.tsx`, `performance.tsx`).

---

## 3. Signal: the trigger

A signal is a named inbound endpoint. One signal feeds many bots. **[doc]** `create-signal`, `edit-signal`, `tradingview-setup`

**User steps [doc]**
1. Signal Library → **+ New Signal**. Name, ticker (validated; a green confirmation when recognised), optional description.
2. **Default Direction**: Defer to Bot, Calls Only, or Puts Only. A direction set on the signal outranks the bot's.
3. **Create Signal Webhook**. The signal appears with "0 signals received, 0 bots connected". Copy the webhook URL from the Actions menu.
4. Paste the URL into the TradingView alert's Webhook URL field. The message is optional.
5. Later edits (name, ticker, direction) never change the URL or detach bots, and apply to future alerts only. Archiving makes the URL answer 410.

**Library row [doc]** (changelog, Mar 2026): ticker, direction, total signal count, bots attached, last fired; list and card views; archived toggle. The create dialog shows which connected brokers can fill the signal's asset class before saving.

**What an inbound alert means [doc]** (`webhook-payload`). The full contract is in [API-SURFACE.md](./API-SURFACE.md#3-signal-webhook-inbound-documented).
- Every alert is an **entry** for every bot on the signal, whatever the text says.
- The exception: a body that is *exactly* `exit`, `close`, `sell` or `flat`, or JSON `{"action":"exit"|"close"|"<level name>"}`, and only on a bot whose exit mode is Signal-managed or Merged.
- A bot trades its own symbol and ignores an alert naming another.
- A second alert on the same signal inside five seconds is accepted and not run again.

**State machine [doc]**

```mermaid
stateDiagram-v2
  [*] --> Received: POST to signal URL
  Received --> Rejected: 400 bad type or bad JSON, 413 over 64 KB
  Received --> Duplicate: same signal within 5 s
  Received --> Classified
  Classified --> Entry: default
  Classified --> Exit: exact exit word or action JSON
  Entry --> PerBot: fan out to each bot on the signal
  Exit --> PerBot
  PerBot --> Skipped: a bot rule says no, reason recorded
  PerBot --> Ordered: order sent to broker
  Rejected --> [*]: shown in Signal History as Rejected
```

**Failure that matters [doc].** A typo in an exit JSON body is sent by TradingView as `text/plain`, which RelayDesk reads as plain text, which is an entry. A broken exit alert opens a position. Their mitigation is documentation ("send a test alert and check Signal History").

**Real-time.** **[open]** whether Signal History updates live or on refresh.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.**
- Their signal is structured by construction and therefore dumb: no symbol, size or price is trusted from the payload. Ours is free text, so we pay for an LLM parse (`trader/pipeline/parseCallout.ts`, `jev.ts`) and carry a `minConfidence` gate they have no need for.
- Their "exact word or it is an entry" rule is the same class of bug as our Action misreads. Their docs admit it; ours is handled by Disposition and the Action glossary in `CONTEXT.md`.
- We have no equivalent of the five-second duplicate window at ingest. Ours is the `messages` row as idempotency ledger (`trader/poller.ts`), which is stronger for Discord (message ids are unique) and silent on a Caller who posts the same call twice.
- Conceptually worth taking: **Signal History as a first-class list with a per-bot decision under each row.** We already store one `trades` row per callout per account; the feed (`client/src/routes/index.tsx`, `CalloutCard.tsx`) shows it for the viewed account only.

---

## 4. Bot builder: the order ticket, filled in once

**[doc]** `create-bot`, `exit-toolkit`, `scheduler`, `iv-filter`, `stock-etf-bots`, `multi-leg`, `edit-bot`

**Entry.** Bots → **New bot**. First choice is permanent: **Options** or **Stocks & ETFs**. It decides which brokers, signals, sizing, sessions and exits the builder offers.

**Three views of one form**, switchable mid-edit: **Guided** (four questions: name, signal, broker account, dollars per trade; defaults for the rest, $500 suggested), **Step by Step** (seven screens, jump to any, completed steps ticked), **All sections** (one page, for editing a bot you know).

| Step | Fields [doc] |
| --- | --- |
| 1 Basics | Name. Contract type: Single contract or Multi-leg strategy. Mode: Paper or Live (new bots start in Paper). Broker connection (paper: Alpaca or Moomoo only). Signal source (filtered to the asset class). |
| 2 Strategy | Expiry: 0DTE, 1DTE, Weekly. Symbol. Direction: Call or Put (the signal's direction wins). Contract selection: By strike (2 ITM … ATM … 2 OTM; widened to 5 either side on Dec 15, 2026) or By premium. |
| 3 Sizing | Fixed $, Contracts, or % equity. Stock bots: whole shares, fractional shares, or dollars. |
| 4 Exits | Exit mode: Auto-managed, Signal-managed, Merged. Preset (Quick profits, Balanced, Let it run), then per level Profit % and Close %, "Total allocation" must be 100%. Targets as % gain or $ per contract; close amounts as % of position or contracts. Stop loss as % or $ per contract. Optional: breakeven after TP1, progressive stop (Smart progressive, or Lock at breakeven), trailing stop, time stop. |
| 5 Schedule | Active time windows (drag on a timeline, several per day; per-weekday hours since Dec 15, 2026). EOD close time for expiring contracts. Skips: holiday weeks, FOMC days, named economic releases, weekdays. |
| 6 Risk | Daily loss cap (negative dollars) with calculation Net P&L or Losses only. Max spread %. Max entry IV % (beta). Cooldown minutes. Entry order type: Market or Marketable Limit. Order timeout seconds. |
| 7 Review | Every section listed; "check the mode, broker and signal … because those decide where your orders go". |

**Validation [doc].** A persistent right-hand panel, live in every view:
- **Risk profile**: a rating plus Max loss / trade, Max gain / trade, Risk : reward, computed from sizing and exits.
- **Checks**: a red X blocks activation (example: no name). A warning does not (examples: risk:reward under 1.5, no cooldown).
- **Suggestion**: a one-click fix (example: "Set 5 min cooldown").
- The exit step draws the targets and stop on a chart with dollar values for the chosen size.

**State machine [doc]**

```mermaid
stateDiagram-v2
  [*] --> Editing
  Editing --> Blocked: a check shows a red X
  Blocked --> Editing: fixed
  Editing --> Draft: Save as draft
  Draft --> Editing: reopen
  Editing --> Active: Save & activate
  Active --> Paused: pause, or edited by an AI assistant
  Paused --> Active: resume
  Active --> Archived: archive
  Paused --> Archived
  Archived --> Paused: restore
```

Editing does not reset results or history. A paper bot that is a Shared Bot's track record is locked. Mode is never edited: Paper → Live is a copy ([section 10](#10-paper-to-live)). Bulk edit changes one setting across many bots, and each bot keeps a change log (Dec 15, 2026).

**Observed network.** **[open]** draft autosave vs explicit save, server-side validation errors, the shape of a bot.

**Gap vs rh-discord-trader.**
- We have **one rule set per account** (`TradeSettingsSchema` in `server/src/shared/types.ts`, edited in `client/src/routes/settings.tsx`). They have many bots per account, each bound to one signal. Our nearest equivalent of "one bot per signal" would be settings per followed Caller; today `followedCallerIds` is a flat list under one set of limits.
- Sizing: ours is percent of buying power by the Caller's size word, with Full as the ceiling. Theirs is fixed dollars, contracts or percent of equity, and ignores the signal. Neither is a superset.
- We have no draft state and no pre-activation checks panel. `TradeSettingsSchema` validates field ranges; nothing tells a user "with these numbers your worst trade loses $X".
- The **risk profile panel** is the cheapest high-value idea here: it is arithmetic over settings the user is already typing.

---

## 5. Entry: alert to order

No user step. **[doc]** `first-setup`, `alert-no-trade`, `create-bot`, `/terms`, changelog

**Gate chain.** A bot acts only when every rule allows it. Documented skip reasons, each recorded against the signal with the bot's own values:

| Gate | Behaviour [doc] |
| --- | --- |
| Bot status | Paused or inactive bots ignore signals. |
| Symbol | Alert names a symbol not enabled on the bot → skipped, with a link to the bot's symbol settings. |
| Active time window | Entries only inside a window. Exits run outside it. |
| Skip days | Holiday weeks, FOMC, chosen releases, chosen weekdays. |
| Daily loss cap | After the cap, new entries are skipped until the New York day ends. Exits keep running. |
| Cooldown | Minutes between trades. |
| Max spread % | Skipped when the bid-ask spread is wider than the limit. |
| Max entry IV % (beta) | Skipped when IV is above the limit, **or when the broker gives no IV**. |
| Buying power | Checked before the order; insufficient → no order (`/terms`). |
| Broker connection | Disconnected → cannot place orders, closing orders included. |
| Broker-specific cutoffs | Robinhood: no same-day stock or ETF option entries after 3:15 PM (12:15 PM on early closes). |

**Order [doc].** Market, or Marketable Limit (a limit priced to fill at once, capping the price paid). If unfilled after the order timeout during regular hours, it is retried as a market order. When several bots fire on one signal, broker requests are batched ("up to 80% faster").

**State machine [doc + inferred]**

```mermaid
stateDiagram-v2
  [*] --> Gates
  Gates --> Skipped: first failing rule, reason stored
  Gates --> OrderSent
  OrderSent --> PartiallyFilled
  OrderSent --> Filled
  PartiallyFilled --> Filled
  OrderSent --> RetriedAsMarket: order timeout, regular hours
  RetriedAsMarket --> Filled
  OrderSent --> BrokerRejected: broker's reason shown
  Filled --> Managed: exit engine takes over
```

The `PartiallyFilled` state is real: a March 2026 hotfix covers an entry "filled in multiple chunks" where a take-profit fired before all chunks arrived, and they now place supplementary take-profit orders for the uncovered part.

**Real-time [doc].** "Orders sent in under 50 ms" of receiving a signal is a marketing claim; the Terms guarantee no timing.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.**
- Same gate-chain design as `trader/pipeline/riskFilter.ts` (reasons today: `cooldown_active`, `daily_cap_reached`, `invalid_sizing`, `lotto_blocked`, `low_confidence`, `missing_contract`, `not_callout`, `outside_market_hours`, `ticker_blocked`, `ticker_not_allowed`).
- Gates they have and we do not, on this base: a **daily loss cap in dollars** (branch `origin/feat/daily-loss-limit` exists and is not merged here), a **spread check**, an **IV ceiling**, **multiple time windows** (we have `regularHoursOnly`), **skip days**, and an **entry order timeout with a market retry**.
- Gate we have and they do not need: the 2-minute staleness window that records a late message as `missed` instead of trading it.
- Their cooldown is per bot; ours is per ticker per account (`cooldownSeconds`).
- Their default is our `immediate` mode. They have nothing like our `approval` mode for entries. The closest thing is the AI-assistant approval link ([section 12.2](#122-ai-assistant-it-asks-you-approve)).

---

## 6. Manual entry: Terminal and chart bots (beta)

The only flow that resembles an order ticket. **[doc]** `chart-bots`, changelog Dec 3 and Dec 15, 2026

**User steps**
1. Settings → Profile → Beta features → **Try new features early**.
2. Bot builder → **Chart bot**. Everything a bot has except symbol and signal: asset class, broker account, size (fixed dollars or % of account), expiration and strike or target premium, exits, daily loss cap, max concurrent trades (1 to 10, default 4).
3. Terminal → pull up a symbol on the chart.
4. **Send to chart bot**: pick the bot and direction (Calls, Puts, Buy shares).
5. Read the ticket: it shows the exact contract, size, cost, targets, and whether this is Paper or Live.
6. **Send**. No confirmation follows. The bot sizes the order and runs the exits.
7. Afterwards: drag the stop and take-profit lines on the chart, or one-tap actions (sell half, reduce, average in, take next target).

**Error states [doc]**: no chart bots yet; the bot is paused (resume in Quick edit); **Already sent** ("the same send was just made, wait a few seconds"); broker needs reconnecting.

**State machine [doc + inferred]**: `idle → symbol loaded → ticket populated (contract, targets, mode shown) → sending → managed trade` or `→ refused (one of the four reasons)`.

**Real-time [doc].** The order "goes in at the live price". Terminal holds chart, send ticket, positions and activity on one screen; "every fill and every move is logged in the position panel".

**Observed network.** **[open]** This is the flow the authenticated pass should prioritise; it is the only one with a user-initiated order.

**Gap vs rh-discord-trader.** We have no manual entry and the README puts it out of scope. The transferable part is small: the ticket restates **mode, contract and cost** immediately above the only button, because there is no second screen. Our Approve button (`POST /api/trades/:messageId/approve`, rendered in `TradesTable.tsx`) is the same kind of one-click commit.

---

## 7. Exit engine

**[doc]** `exit-toolkit`, `oco-guide`, `signal-exits`, `scheduler`, `connect-robinhood`, `/communities`, changelog

**Three exit modes**

| Mode | Take-profit side | Stop |
| --- | --- | --- |
| Auto-managed | RelayDesk watches price against the ladder | RelayDesk |
| Signal-managed (live needs Advanced) | The signal sends `exit`, `close`, or a named level | RelayDesk, labelled "Safety Net" |
| Merged | One shared ladder, signal or price, first valid exit wins | RelayDesk |

**Controls**
- **Ladder**: up to four levels (two for live bots on Basic). Each level is Profit % and Close %.
- **Stop loss**: percent or dollars per contract; applies in every mode; closes the whole position.
- **Breakeven after TP1.**
- **Progressive stop**: Smart progressive (breakeven after TP1, TP1 after TP2, and so on) or Lock at breakeven after a chosen level.
- **Trailing stop**: from the highest price; either from entry or only after the final TP. Since Dec 15, 2026 up to three tightening steps by gain level.
- **Time stop**: optional; after a duration or at a clock time.
- **EOD close**: expiring contracts close at the bot's time; a platform safety sweep runs regardless.

**Close % means "of what remains" [doc].** Ten contracts, `tp1` at 50% closes five, `tp2` at 100% closes the other five. The same rule is stated for signal levels and for the price ladder.

**Serialisation [doc].** Two exit signals 200 ms apart: the second waits for the first fill before it is evaluated, so it sees the right remaining quantity.

**Target and stop are software, not broker OCO [doc + inferred].** v0.9.0 introduced a "Software OCO Engine … no more broker limitations". Take-profit orders do rest at the broker at least on some brokers: the Robinhood guide says they "last one day" and are placed again next session, and a March 2026 fix cancels "stale take-profit orders … at the broker" before a manual close. Where the stop lives is **[open]**.

**Sweep times disagree across their own pages [doc]**

| Source | Time |
| --- | --- |
| `create-bot`, `scheduler` | Bot's EOD close (example 3:40 PM); "a 3:43 PM safety sweep runs regardless" |
| `/communities` | 0DTE options that settle in shares close at 3:28 PM; SPY, QQQ, IWM, DIA at 3:43 PM; cash-settled index options follow the bot |
| `connect-robinhood` | Same-day stock and ETF options closed at 3:20 PM (12:20 PM early close), whatever the bot says |

**Trade lifecycle [doc + inferred]**

```mermaid
stateDiagram-v2
  [*] --> Open: entry filled
  Open --> Partial: a TP level fills, stop moves per progressive rule
  Partial --> Partial: next level
  Partial --> Trailing: final TP filled, trail on
  Open --> Closed: stop, time stop, EOD sweep, exit signal, manual close
  Partial --> Closed
  Trailing --> Closed
  Closed --> OutcomeUnavailable: result cannot be verified
```

**Position sync [doc].** "If your broker shows a position a bot did not record, RelayDesk finds it and brings it back under management" (orphan recovery, v1.2.0).

**Real-time [doc].** Described three ways over time: "WebSocket-powered live tracking" (v0.9.0), "intelligent polling (500 ms when active, 2 s when idle)" (v1.2.0), "event-driven … exits trigger the moment conditions are met" (current marketing). Which is current is **[open]**.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.**

| RelayDesk | Ours on this base |
| --- | --- |
| Ladder, up to 4 levels, Close % of the **remainder** | `exitMode: 'ladder'` with `trimLevels`, up to 8 rungs, `portionPct` of the **original lot** (`trader/ladderMonitor.ts`, `lots.ts`) |
| Signal-managed exits | `exitMode: 'caller'`: copy the Caller's Trim and Sell |
| Merged (either, first wins) | Not available: `exitMode` is one or the other, though a Caller's full close still closes a ladder lot |
| Stop loss per bot, always on | Max Loss per account (`maxLossPct`, `maxLossUsd`), off by default; software sweep (`trader/maxLoss.ts`) plus a resting broker stop on Robinhood (`trader/stops.ts`, `brokerStops.ts`) |
| Breakeven, progressive stop, trailing, time stop | None |
| EOD sweep for expiring contracts | None |
| Exit serialisation per position | Per-account message serialisation in the pipeline |
| Supplementary TP for chunked fills | Fill read-back (`trader/fills.ts`) records quantity and average price; ladders size from filled quantity |
| Orphan recovery | None. SnapTrade sync (`trader/snaptrade/sync.ts`) syncs accounts, not unknown positions |

The two remainder conventions are both defensible; the point is that a user reading "25%, 25%, 25%, 25%" must be told which one they are getting.

---

## 8. Managing an open trade

**[doc]** `manage-live-trade`, `beta`, changelog

**Where.** Trade controls on any active trade in `/trades` and on Live monitor cards.

| Control | Effect |
| --- | --- |
| Take Next TP | Closes the next level's portion now, at market, without waiting for price |
| Reduce | Trims part of the position |
| Breakeven | Moves this trade's stop to entry |
| Add to a position (beta) | Averages in; then choose: keep the existing stop, or recompute it from the new average. The supported-broker list omits Robinhood. |
| Manual Close (Trade History actions) | Cancels related TP orders at the broker first, then closes |

**Rule [doc].** Manual changes touch the open trade only. The bot's saved settings are untouched and the next trade follows them.

**State machine [inferred].** `managed → user action → order sent → filled → managed (new remaining quantity, possibly new stop)`. Whether the controls are optimistic or wait for the fill is **[open]**; a June 2026 fix ("remaining contract count … 0 of 5 rather than snapping back to 5 of 5") suggests the card has been wrong after a close before.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.** We have none of these. `PositionsTable.tsx` is read-only (its only buttons sort columns), and the only per-row actions in the dashboard are Approve and Reject on a parked entry (`TradesTable.tsx`). A user whose Caller goes quiet has Max Loss or the Robinhood app. "Close this position" and "move stop to breakeven" are the two with an obvious home in `PositionsTable.tsx`; both need the same lot ownership rules `lots.ts` already enforces.

---

## 9. Post-trade: monitor, activity, history

**[doc]** `activity`, `bots-page`, `workspaces`, `analytics`, `notifications`, `helpful-hints`, `share-cards`, `mobile`, `/features`, changelog

**Live monitor.** Tabs: Simple, Monitor, Focus, Payoff, Wall, Exposure. Each open trade is a card with live P&L; an Advanced view draws an options payoff curve with breakeven, targets and stop marked and a live dot at spot. Signal-managed trades show a purple badge and hide the target progress bar. On mobile: cards, or "an event stream of quotes, fills, risk changes and exits". Optional alerts and sound for big wins and large losses, only while Monitor is open.

**Activity.** Four views: Signal History (every alert received), Today's outcomes, Bot Activity (what each bot did), Trade History. Opening an alert shows what each connected bot did and why.
- **An order is not a fill.** An order is what RelayDesk sent; a fill is what the broker executed. A trade can have an order and no fill, or a partial fill.
- **Outcome unavailable.** When RelayDesk cannot verify how a trade ended it says so "instead of guessing" and sends the user to the broker.
- Skipped signals carry the reason and a link to the setting.

**Trades.** A P&L bar (today, week, month, all time, open) with dollar P&L, count and win rate; a 16-column configurable table; execution timeline per trade (Entry → TP1/TP2/TP3, or Entry → Signal Exit → Safety Net); a blue "Signal Exit" badge in the execution type column; breakeven price, realised P&L and open date per trade; export.

**Bot page.** Tabs: Simple, Overview, Performance, Trades, **Decisions** (what the bot did with each alert), Configuration, Setup, Notes.

**Helpful hints.** Up to three cards on Overview explaining skips since the last session, with the bot's own values ("skipped 3 alerts because they arrived outside its entry window"), each linking to the setting, the skipped alerts, and the assistant.

**Paper and Live are two books.** Monitor, stats, share cards and Signal History follow one toggle and never mix. Every share card carries a LIVE or PAPER badge.

**Notifications.** Email: daily (about 5 PM), weekly, monthly, and "major win" when a trade reaches TP3 or higher. Trade alerts to the user's own Discord are documented as not available yet (`notifications`), although `/features` lists them.

**Real-time [doc].** Live monitor P&L updates "no refresh needed"; a March 2026 hotfix fixed fast trades that "weren't showing up in the Live Monitor right away". "Better real-time status updates" in Trade History (Jan 2026). Everything else **[open]**.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.**
- We already separate sent from filled: `trader/fills.ts` exists because Robinhood answers `unconfirmed` on accept. What we lack is the vocabulary in the UI. "Order" and "fill" as two visible states, and an explicit **"Outcome unavailable"**, are direct fits for `TradesTable.tsx`.
- Their per-bot **Decisions** tab is our `GET /api/decisions`. Their Signal History is our `GET /api/callouts`. Same data, and we already stream it (`GET /api/stream`: `StageEvent` stages `received → parsing → risk_check → executing → done`, plus decision and book events in `trader/events.ts`).
- **Helpful hints** is a query over skip reasons we already store on `trades`. No new data is needed to say "you missed 4 callouts this week to `cooldown_active`".
- Paper vs Live as one global toggle maps onto our selected account (`POST /api/accounts/select`), where paper is a property of the account (`trader/broker/paperAccount.ts`), not a mode.

---

## 10. Paper to live

**[doc]** `go-live`, `supported-brokers`, `plans`

**User steps**
1. **Go live** on a paper bot's page or row menu. A lock icon means the plan or the signal does not allow live; selecting it explains why.
2. One review sheet, nothing saved until the last button:
   - **Live account**: choose it, or "Connect a live account" and come back.
   - **Size**: percent-of-equity carries over; fixed dollars, contracts or shares are rescaled to the live account as a suggestion. Tick **"I confirm the live size with real money"**.
   - **Changed for live**: settings forced to change by plan limits (example: number of TP levels).
   - **Checks**: plan includes live, signal allows live, within the live bot limit, broker connection works. A failed check blocks and shows its fix. Warnings (options approval not verified, no daily loss cap) do not block.
   - **Pause the paper bot**: ticked by default, so only one bot trades the signal.
3. **Go live**: a copy named "… (Live)" is created and turned on, the paper bot is paused if ticked, the app switches to Live and opens the new bot. If creation fails, nothing changes and the sheet says why.

**State machine [doc]**: `paper bot → sheet open → checks failing (blocked) ⇄ checks passing → size confirmed → creating → live bot active` or `→ failed, nothing changed`.

Paper is real orders in a broker's paper account (Alpaca or Moomoo only). Six of eight brokers, Robinhood included, are live only.

**Observed network.** **[open]**

**Gap vs rh-discord-trader.** Our graduation step is per account, `executionMode: 'approval' → 'immediate'`, a select in Settings with no review. Their sheet is a pattern for that switch: restate where orders will go, rescale size, run blocking checks (broker connected, followed Callers not empty) and non-blocking warnings (Max Loss off), require one explicit tick. Our paper story is thinner by design: `paper_only` is a deployment mode for staging, and a paper account exists only through SnapTrade.

---

## 11. Risk and settings

**[doc]** `daily-loss`, `alert-no-trade`, `security-permissions`, `connect-robinhood`, `pdt`, `plans`, `workspaces`, `/terms`

| Control | Scope | Behaviour |
| --- | --- | --- |
| Daily loss cap | Per bot | Negative dollars. **Net P&L** (wins offset losses) or **Losses only** (a +$500 then −$300 day stops at a −$300 cap and keeps +$200). Blocks entries only; exits continue; resets next trading day. |
| Max spread %, Max entry IV %, cooldown | Per bot | Entry gates, [section 5](#5-entry-alert-to-order) |
| Position size, max open positions | Per bot | Chart bots: 1 to 10 concurrent, default 4 |
| Buying power | Per account | Pre-order check from broker data. Dashboard shows one total across all connected accounts. |
| Pause all | Account | Dashboard button |
| Broker connection health | Per connection | Settings → Brokers lists problem accounts under "Needs you"; Reconnect; Test connection. A disconnected connection cannot place closing orders either. Bots auto-pause when a broker token expires or is revoked (`/terms`). |
| Plan limits | Account | Live / paper bots: Basic 5/10, Advanced 10/20, Pro 25/50, Enterprise 50/100. Provided and community bots do not count. |
| PDT | Removed | Since Jun 24, 2026 RelayDesk blocks nothing on day-trade counts; broker rejections are shown with the broker's reason. |

**Their docs contradict each other on the cap [doc].** `daily-loss` (Oct 13, 2026) says the bot "automatically pauses". `alert-no-trade` (Dec 6, 2026) says new entries are skipped "and the bot's status doesn't change". The newer page describes the better design: a cap is a gate, not a state change someone must remember to undo.

**Robinhood specifics [doc]** (relevant because it is our broker): login and password entered in RelayDesk, approved in the Robinhood app, an encrypted session kept, no password stored. Sessions expire and need re-approval. Live only. Take-profit orders at Robinhood last one day and are re-placed each session while the connection works; "if the connection stays disconnected into the next session, those positions have no take-profit order at Robinhood".

**Observed network.** **[open]**

**Gap vs rh-discord-trader.**
- Daily loss cap: see [section 5](#5-entry-alert-to-order). The **Losses only** mode is worth specifying alongside whatever `feat/daily-loss-limit` does.
- Our daily control is a count (`maxTradesPerDay`), derived from `trades` so it survives restarts. Theirs is dollars.
- Broker session health is our worst number (Oct 21 report: 1,598 `execution_failed`, one string, "Robinhood authorization required"). Their answer is a "Needs you" list, auto-pause on a dead token, and a plain statement of what a dead connection costs. We show `ConnectBanner.tsx` and `GET /api/broker/status`. The fan-out set is `CONNECTED` in `trader/db.ts`: a SnapTrade account drops out on `needs_reconnect`, but a direct Robinhood account stays in while it has stored credentials, whether or not the session behind them still works.
- Kill switch: theirs is a user's Pause all. Ours is the operator's `TRADE_EXECUTION_MODE` (`trader/broker/writeGuard.ts`). A user-level pause that parks everything without editing `followedCallerIds` does not exist.

---

## 12. Two flows outside the template

### 12.1 Community calls → member bots

**[doc]** `/communities`, `llms-full.txt`, `create-bot`, `shared-track-records`, `discord-integration`

1. RelayDesk connects to a community's Discord, "learns how each creator posts calls", and tests the parse on real calls before going live. Creators can alternatively send signals through a signed webhook.
2. Recognised calls become structured signals. The community's signals and bots appear pre-listed for members (Bots → **Provided**), and do not count toward plan limits.
3. A member joins from a branded partner page, chooses **Activate Partner Access**; RelayDesk checks their Discord role; no card needed. One Discord account links to one RelayDesk account.
4. The member installs the shared bot and chooses their own sizing, entry filters and exits. Before the first trade they set a daily loss cap and max contracts per trade.
5. Each call: every member's bot sizes inside that member's limits and places the order in that member's broker, or skips. Illustrated as "Member A: 2 contracts, Placed. Member B: 3, Placed. Member C: Daily cap hit, Skipped."
6. A creator can attach a paper bot to a Shared Bot as its **track record**: forward-only from the day it starts, one per version, and the paper bot's settings lock while it runs.

Commercial shape: the community sets the member price; RelayDesk invoices the community a wholesale rate per member with access.

**Gap vs rh-discord-trader.** This is our architecture, sold. Differences that matter:
- **Consent.** They onboard the community owner, parse calls under a partner agreement, and verify each member's Discord role. We read channels with a user token (README, "Self-bot risk").
- **Per-creator parse tuning tested on real calls before go-live.** Our Oct 21 report measured 98% recall on one bot's cards and 11% on a Caller's free-form posts from one shared parser.
- **Track record.** Forward-only, versioned, locked settings. Our recaps (`trader/recaps/`) are derived from Callers' own recap posts, which is the thing a forward-only paper record exists to replace.
- **Paper-first onboarding** for members, which we cannot offer on Robinhood.

### 12.2 AI assistant: it asks, you approve

**[doc]** `ai-assistants`, changelog Dec 17, 2026. Connection details are in [API-SURFACE.md](./API-SURFACE.md#4-mcp-connector-documented).

1. An assistant connected over MCP may read, draft bots, edit, pause, archive. It may not place, change or cancel an order, send a signal, remove a stop loss, or start a bot.
2. To start a bot it produces a **RelayDesk link valid for 10 minutes**.
3. The user signs in and sees a summary: paper or live, symbol, broker account, size, stop loss. Approve or deny.
4. If the bot changed after the link was made, the link is void.
5. An assistant's edit to a running bot **pauses it** until the user approves again.

**Gap vs rh-discord-trader.** Our Approve (`POST /api/trades/:messageId/approve`) already has one of this flow's two properties: it submits the parked order exactly as it was sized, and it refuses on a stale broker session or a deployment kill switch. It lacks the other: the approval never **expires**. The handler's comment records the choice not to re-run risk rules at approval ("a trade the user explicitly said yes to could still silently vanish") and its cost ("approving a backlog can outrun maxTradesPerDay or reach past the closing bell"). An expiry bounds that cost without re-running anything: a parked trade older than N minutes stops being approvable and says so.

---

## 13. Terms of Service constraint

Quoted from `https://www.relaydesk.io/terms`, read Dec 28, 2026. This is a flag for the account holder to decide on, not legal advice.

- §7 Acceptable Use: "You agree NOT to: … Attempt to reverse engineer, hack, or compromise our systems. Abuse our API, webhooks, or infrastructure. … Reproduce, copy, sell, resell, or exploit any portion of the platform for commercial purposes without authorization."
- §16 licence: use "solely for your personal trading activities".
- §16.3 Restrictions: "You may not: Reverse engineer, decompile, or disassemble the RelayDesk platform … Use the platform to develop competing services".

Why it bears on this work: rh-discord-trader fans Discord calls out to members' own brokers, which is what RelayDesk sells to communities ([section 12.1](#121-community-calls--member-bots)). The plan's authenticated steps (HAR capture, `reverse-api-engineer`, `derive-client`) record the private API of a signed-in account in order to inform that product. The plan also says to "stay within … their ToS".

What this draft used instead: pages RelayDesk publishes for anyone, on a site whose `llms.txt` says "AI systems may cite and summarize content from relaydesk.io for informational purposes".

Lower-risk ways to close the open rows, for the account holder to choose between:
1. **Use the product as a customer and write down what the screens do** (states, copy, timings), without recording network traffic.
2. **Use the MCP connector RelayDesk ships for exactly this kind of read access** (Settings → AI connections), which exposes bots, trades, signals, positions and analytics through a supported interface with the account holder's consent screen.
3. Ask RelayDesk. They run a partner program.

---

## 14. Open rows for a signed-in pass

Listed so the pass, if it happens, is short. Nothing here has been observed.

| # | Question | Flow |
| --- | --- | --- |
| 1 | Terminal send: what the ticket shows before Send; what changes in the position panel and when; the "Already sent" window | 6 |
| 2 | Trade controls: does the card update before or after the fill | 8 |
| 3 | Live monitor: which values tick live (P&L, mark, stop) and at what cadence; what a disconnected broker looks like | 7, 9 |
| 4 | Activity: does Signal History update live; the exact order and fill state names; where "Outcome unavailable" appears | 9 |
| 5 | Bot builder: draft autosave or explicit; server-side validation messages; the full Checks list | 4 |
| 6 | Go live sheet: every check and warning string | 10 |
| 7 | Daily loss cap reached: what the bot row shows, given the two docs disagree | 11 |
| 8 | Where the stop lives (resting broker order or software) per broker | 7 |
| 9 | Paper / Live toggle: does it refetch everything or filter client-side | 9 |
| 10 | Transport for live updates (WebSocket, SSE or polling) and what each screen subscribes to | all |

Constraint for whoever runs it: read-only navigation in Paper. No Send, no Save & activate, no Go live, no broker connect, no trade control, unless the account holder says so for a named paper bot.

---

## Sources

All under `https://www.relaydesk.io`. "Updated" is the date printed on the page.

| Key | Path | Updated |
| --- | --- | --- |
| `create-bot` | `/docs/configuration/how-to-create-a-bot` | Dec 6, 2026 |
| `edit-bot` | `/docs/configuration/how-to-edit-a-bot` | Dec 6, 2026 |
| `exit-toolkit` | `/docs/risk-management/exit-toolkit-reference` | Dec 6, 2026 |
| `oco-guide` | `/docs/risk-management/oco-exit-engine-guide` | Nov 25, 2026 |
| `signal-exits` | `/docs/configuration/signal-managed-exits` | Apr 15, 2026 |
| `scheduler` | `/docs/configuration/bot-scheduler-and-skip-days` | Dec 6, 2026 |
| `iv-filter` | `/docs/configuration/iv-filter-and-contract-selection` | Dec 6, 2026 |
| `stock-etf-bots` | `/docs/configuration/stock-and-etf-bots` | Dec 6, 2026 |
| `multi-leg` | `/docs/configuration/multi-leg-options-bots` | Dec 6, 2026 |
| `chart-bots` | `/docs/configuration/chart-bots-and-terminal` | Dec 6, 2026 |
| `go-live` | `/docs/configuration/take-a-paper-bot-live` | Dec 6, 2026 |
| `create-signal` | `/docs/configuration/how-to-create-a-signal` | Jan 31, 2026 |
| `edit-signal` | `/docs/configuration/how-to-edit-a-signal` | Jan 31, 2026 |
| `shared-track-records` | `/docs/configuration/shared-bot-track-records` | Dec 6, 2026 |
| `webhook-payload` | `/docs/integrations/tradingview-webhook-payload-reference` | Dec 6, 2026 |
| `tradingview-setup` | `/docs/integrations/tradingview-setup` | Nov 25, 2026 |
| `discord-integration` | `/docs/integrations/discord-integration` | Nov 25, 2026 |
| `quick-start` | `/docs/getting-started/quick-start-guide` | Oct 13, 2026 |
| `first-setup` | `/docs/getting-started/your-first-setup` | Dec 6, 2026 |
| `bots-page` | `/docs/getting-started/bot-management-page-overview` | Oct 13, 2026 |
| `manage-live-trade` | `/docs/getting-started/manage-a-live-trade` | Dec 6, 2026 |
| `activity` | `/docs/getting-started/activity-and-signal-history` | Dec 6, 2026 |
| `alert-no-trade` | `/docs/getting-started/alert-fired-but-no-trade` | Dec 6, 2026 |
| `workspaces` | `/docs/getting-started/dashboards-and-workspaces` | Dec 6, 2026 |
| `helpful-hints` | `/docs/getting-started/helpful-hints` | Dec 6, 2026 |
| `insight` | `/docs/getting-started/insight` | Dec 6, 2026 |
| `mobile` | `/docs/getting-started/mobile-experience` | Dec 16, 2026 |
| `share-cards` | `/docs/getting-started/share-cards` | Dec 6, 2026 |
| `beta` | `/docs/getting-started/beta-features-program` | Dec 6, 2026 |
| `ai-assistants` | `/docs/getting-started/connect-ai-assistants` | Dec 17, 2026 |
| `daily-loss` | `/docs/risk-management/daily-loss-limits` | Oct 13, 2026 |
| `connect-robinhood` | `/docs/brokers/connect-robinhood` | Dec 6, 2026 |
| `supported-brokers` | `/docs/brokers/supported-brokers-at-a-glance` | Dec 6, 2026 |
| `security-permissions` | `/docs/security/security-and-permissions` | Dec 6, 2026 |
| `pdt` | `/docs/account/pdt-rule-and-day-trade-limits` | Dec 6, 2026 |
| `plans` | `/docs/account/plans-trial-and-bot-limits` | Dec 6, 2026 |
| `notifications` | `/docs/notifications/email-reports-and-notifications` | Dec 6, 2026 |
| `analytics` | `/docs/analytics/analytics-module-guide` | Dec 6, 2026 |
| `research-overview` | `/docs/research/research-overview` | Oct 13, 2026 |
| `research-options-chain` | `/docs/research/research-options-chain` | Oct 13, 2026 |
| `research-create-bot` | `/docs/research/research-create-bot` | Oct 13, 2026 |
| changelog | `/changelog` | latest entry v3.8.2, Dec 17, 2026 |
| `llms-full.txt` | `/llms-full.txt` | "Last reviewed: 2026-12-01" |
