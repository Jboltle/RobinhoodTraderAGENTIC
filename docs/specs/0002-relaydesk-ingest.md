# Spec: RelayDesk Ingest

Status: draft; to be built in this repo on the branch `relaydesk` (owner's decision, 2026-12-29); live orders are blocked on the [go-live gate](#go-live-gate)
Produced by: grilling session, 2026-12-29, revised the same day after review (see `CONTEXT.md` for glossary — Callout, Caller, Disposition, Following)

> **What is proven.** A signed-in capture on 2026-12-29 showed option **entries** arriving with contract, side and price in fixed fields. In all 7,790 captured items there is **no structured exit**: the 3,870 messages about open positions have text, but no symbol, contract or alert id. Most trims and exits do name the contract in that text. No field marks an Average. A 40-minute live run the same day read 15 new items, and its WebSocket frames carried no trade data. **That run is a small sample, so what rests on it alone, delay and WebSocket, is marked provisional.** Field names and evidence are in the signal shape reference ([#26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26)); what is still unanswered is in the feasibility checklist ([#25](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25)).

## Problem Statement

The Discord user token behind the Listener has been invalidated, so no new Messages arrive and nothing trades. The paid room's callouts still show up in RelayDesk, whose own Discord bot reads the room and turns posts into structured alerts. Users need those callouts to reach their brokers quickly enough to trade, without the time and misreads that come from interpreting free text, and they still want to choose *people* to copy, not configure bots.

## Solution

Make RelayDesk the only source of callouts. A small worker signs in with a refreshed Firebase token, listens on RelayDesk's socket and reads its activity feed. Each alert is stored raw, once, as an **Ingest event**. A structured mapper turns it into a **Callout**, with no Jev or LLM call. Entries come from fixed fields only; trims and exits are read from the message text by fixed rules. What it can't read, it records with the reason. The trader then writes one work item per connected broker account and runs the accounts independently, so a crash or a slow broker affects only the account it happens to.

**"Account" always means one connected broker account, never a login.** One login can connect several, and each has its own Following, per-Caller settings, sizing, exits, limits, no-price setting and slippage. One callout can be bought on one of a user's brokers and skipped on another.

Following decides who **buys**. Who **sells** depends on who still holds something bought from that Caller. An exit is never dropped silently, however late it arrives.

All of this is built on the branch `relaydesk` and runs in the Railway environment `callout-trader`. "Today" below means the live trader's code on `main`; see [Where this is built](#where-this-is-built).

### Domain alignment

| RelayDesk / transport | Our language |
| --- | --- |
| Activity item | **Ingest event**: a raw row in `ingest_events`. Not a Message. |
| WebSocket signal frame | Tells the worker to read the activity feed now. Never stored, never a trade. |
| Structured trade fields in the item | Input to the **structured mapper**. Not a Callout until validated. |
| Mapped alert with Disposition `callout` | **Callout**: same meaning as today, an options trade instruction |
| `signalId`, `signalName` | One **feed**, and its name. A **Caller** can have several: see [Callers and their feeds](#callers-and-their-feeds). RelayDesk's list of items is always "the activity feed" here. |
| A user's copy-trade selection | **Following**: whose entries this account buys |

_Avoid_ in the ingest path: Listener, Message, Jester/Jev, LLM parse.

## User Stories

1. As a trader, I want callouts sent to my broker within seconds of reaching our database, so that I get a price close to the Caller's.
2. As a trader, I want buys read from structured fields instead of interpreted from text, so that the ticker, strike, expiration and side are the ones that were called.
3. As a trader, I want to follow Callers (people), so that I never have to configure a bot.
4. As a trader, I want buys never placed from a Caller I don't follow, enforced on the server, so that it holds while my dashboard is closed.
5. As a trader who copies exits, I want a Caller I unfollowed to still close what I bought from them, so that I am not left holding it.
6. As a trader, I want an alert that can't be read completely to be skipped with a visible reason, so that my money never follows a guess.
7. As a trader, I want entries with no stated price skipped unless I turn them on, and then bought only up to my own slippage limit, so that I never pay whatever the market asks.
8. As a trader, I want every entry sized by my own settings, so that a Caller's share or contract count never decides how much I spend.
9. As a trader with two brokers, I want each to follow its own rules, so that one callout can be bought on one and skipped on the other.
10. As a trader, I want each alert acted on at most once for my account, even after a crash, so that I never get a double order.
11. As a trader, I want several exits set on one position, with the first one that fires selling it once, so that a target, a stop and the Caller's exit never sell it twice.
12. As a trader, I want entries that arrive too late recorded as missed, so that catching up after downtime never buys at an old price.
13. As a trader, I want to be told about an exit that arrived too late to copy, with a button to sell, so that I never hold a position its Caller has left without knowing.
14. As a trader, I want a slow or broken broker, mine or another user's, to have no effect on any other broker account, so that each account's fills depend only on itself.
15. As a trader, I want my activity feed to show what RelayDesk surfaced, filtered by Following, so that my feed reflects my selection.
16. As a user, I want a new Caller to appear in my picker after their first ingested alert, so that the roster needs no manual upkeep.
17. As the operator, I want ingest to run 24/5 on Railway and refresh its own Firebase token, so that it needs neither a headless browser nor an hourly login.
18. As the operator, I want an alert when ingest stops, so that a silent failure doesn't cost a session.
19. As the operator, I want the raw JSON kept long enough to diagnose and replay when RelayDesk changes its shape.
20. As a trader who copies exits, I want to set how much each trim sells, so that a Caller's trims and updates take profit at my pace.
21. As a trader, I want following a Caller to cover every risk feed they post on, so that I miss neither their trades nor their exits.

## Implementation Decisions

### Source and capture

- **RelayDesk is the only source of truth.** No dual ingest and no dedupe against Discord.
- **The database stays the integration boundary**, as in ADR 0001, with `ingest_events` as the work queue instead of `messages`. The boundary has its own ADR ([#17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)). The worker captures and upserts Callers; it never maps, judges or trades.
- **Only the activity feed stores events.** The worker ([#31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31)) reads them from `GET /api/activity`. A socket frame carries no contract, price, Caller or alert id (provisional), so it only says that there is something to read.
- **The worker listens, and also checks** (owner's decision, 2026-12-29). Four things trigger a read:
  1. **A signal frame on RelayDesk's socket**: at once, then up to two quick retries, about 1 and 3 seconds later, while no new entry for that symbol has appeared. The frame can arrive before the entry can be read. Frames that arrive together share one read.
  2. **Each reconnect of the socket**: one read, for whatever was announced while it was down.
  3. **A check every 5 seconds in market hours**, 9:30 to 16:00 New York time on trading days.
  4. **A slow check every 4 minutes at all other times.**
- **The check is needed because the socket stays silent about most items** (provisional). It seems to announce only callouts that a RelayDesk bot follows: in the capture, 598 of 1,733 entries had no bot. No exit was found on it. A silent socket also looks just like a quiet market.
- **Outside market hours** nothing is traded, so four minutes is soon enough. It also keeps [worker contact](#health) alive, which alerts after 5 minutes without a read. The first 5-second check at the open reads whatever is left.
- **The trigger is separate from fetching and saving.** A trigger only asks for a read. One piece of code fetches and saves, one read at a time, whatever asked for it; a trigger during a read causes one more read after it. No trigger shortens the wait after a failed read or a `429`. RelayDesk can't push every item to us today. When it can, its push replaces the checks, and fetching and saving stay as they are.
- **Idempotency is the activity item's `id`**, stored as `external_id` and inserted with `ON CONFLICT DO NOTHING`. If RelayDesk reuses an id for a different event, such as an exit under its entry's id, #31 stores it as a second event under a compound id. A changed entry is only logged, or it would be bought twice.
- **After an outage the newest events are stored first**, so an entry posted now is not held up. The missed period is then read back a page at a time, to the last event stored before it. The very first run reads back 24 hours. #31 does this as of `eea6ddc`. It saves the start of that period first, in `ingest_status.catch_up_from`, and clears it only when the period is filled or saved as a gap. So a crash can't hide it. Events of the missed period therefore reach the trader after newer ones, and mostly late.
- **A gap the worker cannot close is stored and alerted.** That happens at 300 pages, or when RelayDesk's history ends too soon. #31 saves a gap row with the start, the end and the reason (`limit_reached` or `history_ended`), in the same statement that clears `catch_up_from`. The row alerts the operator until it is acknowledged, and opens a notice on every account with an open purchase that copies exits: calls in that period were not seen.
- **The worker wakes the trader** with `pg_notify` on `ingest_events_captured`, in the same transaction as the rows. The notification carries nothing. The rows are the queue, and the trader also polls, so a lost notification only costs time.
- **Auth is a token refresh loop** ([#20](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/20)). `RELAYDESK_FIREBASE_REFRESH_TOKEN` lives in Railway secrets; no email or password is stored anywhere. If the login is refused for good, the worker stays up, stops reading and reports unhealthy until it gets a new token.
- **RelayDesk's URLs, sign-in and field names stay inside the worker and the mapper**, so a change to its API touches one place. The UI never talks to RelayDesk; it reads our Postgres through our API and SSE. Layout and components belong to spec 0003 ([#22](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/22)).

### Callers and their feeds

**Following covers the whole Caller**: every risk feed they have, and no test feeds (owner's decision, 2026-12-29). RelayDesk gives one Caller up to three feeds, such as "Riley Alerts" and "Riley Alerts — High Risk", but posts all their messages under one of them. For 47% of the exits that name a contract we know, the entry exists only under another feed.

- **Exits are matched by Caller, never by `signalId`.** An exit reaches what was bought from any of that Caller's feeds.
- **A new feed of a followed Caller is followed at once.** Whether its risky callouts are bought is up to the [risky settings](#risky-callouts).
- **The feed still counts for two things**: the risk label, and [another entry in a contract still held](#the-same-contract-again).

The alerts don't say which feeds belong together, so **we group them by name**. RelayDesk's own feed list supports that. It links 39 of its 47 feeds to each other, and on the saved list of 2026-12-29 those links and the names give the same 14 groups. The risk labels agree on all 39. The other 8 feeds have no link, so for them there is only the name, and each has a name of its own.

- **Feeds with the same name apart from the risk label are one Caller**, ignoring case, spaces and dashes. Every other feed starts as a Caller of its own.
- **The operator is told about each new feed**, and can move it to another Caller or mark it as a test feed. Moving it changes the Caller on its events, trades, notices, follows and per-Caller settings in one transaction. If both Callers have settings on an account, the ones of the Caller it moves to stay. **Moving a feed from one Caller to another opens no notices for exits already judged.** Only a feed's first Caller does. After a move the operator checks by hand whether the right Caller's holders missed an exit.
- **A feed with "test" or "testing" as a word in its name when we first see it is a test feed.** It has **no Caller**, so nobody can follow it. Its items are stored and judged `not_callout`: they buy nothing, sell nothing, open no notice and are not shown.
- **A feed that already has a Caller keeps that Caller if it is renamed to a test name** (default; the owner was told on 2026-12-29 and hasn't objected)**.** Users may still hold trades that its exits close, also trades from the Caller's other feeds:
  - **Its exits go on as before.**
  - **Its buys are blocked** while it has that name (`is_test`). An entry is `failed` with code `renamed_to_test`. The name is checked again just before any buy from the feed is sent, approvals included. A waiting or planned buy that this stops also gets the code `renamed_to_test`. A buy already at the broker stays.
  - **The operator is alerted** that this Caller's feed has a test name and no longer buys. A blocked entry is also an [entry to check](#entries-the-operator-has-to-check), because the Caller may be in a trade that we didn't copy.
  - **Renaming it back restores buys**, for new entries only. If it really is a test feed now, the operator takes its Caller away. What was bought from it keeps the Caller, whose exits still close it.

**An entry that doesn't name its feed belongs to no Caller.** We can't tell who called it or how risky it is. It is saved, `failed` with code `missing_caller`, traded for no one, and the operator is alerted. That holds even if we know its `signalId` from other entries. It is not traded later either, if the feed gets a name. This matches #22 and #23.

**An exit from a feed we don't know yet has no Caller either.** A feed gets its Caller from its first entry, and a message can come before that, also in a catch-up, which stores the newest events first. We can't tell whose trade the exit closes:

- **It sells nothing, and the operator is alerted.** It is always `failed` with code `exit_unmatched`, even if its date is also wrong. With another code it would get no notice later. The alert ends when the feed gets a Caller, or when the operator acknowledges it (`acknowledged_at`).
- **When the feed gets its Caller, the holders are told.** In the same transaction, each account gets the [missed-exit notice](#which-trade-it-means) if it holds a purchase from that Caller that copies exits and was called before the exit. If the exit names a ticker we can read, only holders of that ticker get it. If the exit is being judged at that moment, whichever of the two commits second opens the notices.
- **It is not judged again, so it never sells late by itself.** An exit that had no verdict yet is judged like any other: if it is over two minutes old, its sale [waits for approval](#when-it-is-more-than-two-minutes-old).

### Data

The schema is [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23), merged into `relaydesk` at `2e33d8d`.

- **`ingest_events`**: `external_id`, `occurred_at`, `captured_at`, the Caller, the feed (`signal_id`), `raw` jsonb. Never updated by the trader.
- **`ingest_verdicts`**: one per event, opened by a trigger on insert. Holds the claim, the Disposition, `parse` (present exactly when it is `callout`), `reason`, and a stable `code` when it is `failed`. Three columns keep what is needed after `raw` is cleared: `ticker`, for an [entry the operator has to check](#entries-the-operator-has-to-check); `exit_contract`, the contract a [flagged exit](#which-trade-it-means) names, as far as it could be read; and `acknowledged_at`, when the operator acknowledged either an entry to check or an [exit from an unknown feed](#callers-and-their-feeds).
- **`callers`**: keyed by our own uuid, with the Discord id beside it as a separate unique column. Its feeds are in **`caller_signals`**: `signal_id`, `signal_name`, `risk_label`, `is_test`, `caller_id` and `last_seen_at`. `caller_id` can be empty only when `is_test` is on; both are set for a feed that was [renamed to a test name](#callers-and-their-feeds). A Caller who gains a Discord id later keeps their followers. No Discord id has been seen in a payload.
- **`accounts`**: one per connected broker account, holding all of its own rules. `users.selected_account_id` only says which one the dashboard shows. The trader never reads it.
- **`trades`** and **`exit_lots`**: one decision per account per event, and which purchases each sell closes.

For the rules in this spec it also has:

- **Account work**: one row per account per event, described [below](#one-work-item-per-account).
- **Per-Caller settings** (`caller_settings`): one row per broker account and Caller, holding only what differs from that account. Spec 0003 defines the fields.
- **Ingest status**: one row with the time of the worker's last successful read, for the dashboard's "callouts may be delayed" banner, and the start of an unfinished catch-up (`catch_up_from`).
- **Ingest gaps**: start, end, reason, and when the operator acknowledged it.
- **Notices** (`missed_exit_notices`): at most one open per account and Caller, as in spec 0003.
- **A state for "saved, broker's answer unknown"** on `trades`, called `sending` here. Today such a row reads as submitted.
- **Our own order id** on `trades` (`client_order_id`), unique per account, and the time of the first send (`sent_at`).
- **Saved exit rules** (`trades.exit_rules`), **`settings_copies`** and `settings_version` on `accounts`, all defined in spec 0003. See [Which exit rules apply](#which-exit-rules-apply).
- **`buy_unpriced_callouts` and `slippage_pct`** on `accounts`, and the checks that keep an unbounded buy out of the database. See [Entries with no price](#entries-with-no-price).
- **The feed on each event** (`signal_id`) and the X and Y of a ["Sold X of Y" card](#sold-x-of-y-is-a-running-total) (`sold_count`, `position_count`), because `raw` can be cleared while a purchase is still held.
- **`close_or_trim_pct`** on `accounts` and `caller_settings`, and `entry_pct` in place of the small, medium and full columns, all with no default.
- **Trims**: `caller_positions`, with the fraction each position carries, and `caller_trims`, one [record](#how-much-a-trim-sells) per message and position.
- **Marks on `trades`** for a sale that [seems never to have arrived](#a-sale-that-seems-never-to-have-arrived) and a buy that is [not found yet](#a-buy-that-arrives-late), with the orders the user said are not ours. The broker's order id is unique per account.
- **`missed_sell_event_id`** on a late buy: the [Sell still to be made up for](#a-buy-that-arrives-late).
- **Missing prices** (`missing_prices`): one row per account and contract that [Max Loss has no price for](#when-max-loss-has-no-price).

**Retention** (default; the owner was told on 2026-12-29 and hasn't objected)**.** `raw` holds Callers' own words. It is kept for 90 days, and longer if a trade uses the event or an open notice refers to it. Other events are then deleted. A "Sold X of Y" event stays while the Caller's trade is open, and an [entry the operator has to check](#entries-the-operator-has-to-check) until it is acknowledged. An [exit from an unknown feed](#callers-and-their-feeds) stays until it is acknowledged or the feed is known. Events behind a trade stay, but their `raw` can be cleared, as when permission ends. List queries never select `raw`.

### Judging an event

The mapper is [#21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21), read at `b4d05ad`. It fails closed, and its first matching rule wins.

| Event | Disposition | Code |
| --- | --- | --- |
| No usable id, or wrong types | `failed` | `invalid_alert` |
| Anything from a [test feed](#callers-and-their-feeds) that has no Caller | `not_callout` | |
| Entry from a feed that has a Caller but was [renamed to a test name](#callers-and-their-feeds) | `failed` | `renamed_to_test` |
| Possible exit from a [feed we don't know yet](#callers-and-their-feeds), whatever else is wrong with it | `failed` | `exit_unmatched` |
| Anything [dated in the future or without a readable time](#dates-we-cant-trust) | `failed` | `invalid_time`; a possible exit is `exit_unmatched` |
| Anything marked `state: "needs_correction"` | `failed` | `needs_correction`; a possible exit is `exit_unmatched` |
| Message that announces a full exit or a trim, [matched with certainty](#exits-from-messages) | `callout`, a Sell or a Trim | |
| Message that may announce one, but is unclear or not matched | `failed` | `exit_unmatched` |
| A "Sold X of Y" card that [repeats a total already counted](#sold-x-of-y-is-a-running-total) | `not_callout` | |
| A `management` message in which the mapper finds no action | `failed` | `management_message` |
| Any other message: an Average, commentary | `not_callout` | |
| Any other non-entry | `failed` | `unsupported_event` |
| Entry that doesn't name [its feed](#callers-and-their-feeds) | `failed` | `missing_caller` |
| Entry not labelled the way observed entries are | `failed` | `unrecognized_entry` |
| Entry that names no option contract, such as stock | `failed` | `missing_contract` |
| Entry with any other missing, malformed or contradictory field, or an expired contract | `failed` | `invalid_alert` |
| **Entry that states no price** | `callout`, marked [`unpriced`](#entries-with-no-price) | |
| Any other entry | `callout`, a limit buy at the stated price | |

- **"No price" means the field is null or absent.** A price that is there but unreadable, zero or negative stays `invalid_alert`, and nobody trades it. An exit needs no price.
- **The mapper runs before the age check.** Today a late message is marked `missed` unread, which hides whether it was an exit.
- **Age is the current time minus RelayDesk's `occurredAt`**, never capture time or "this row is new to us". The feed can return old alerts, so a row stored a second ago may be hours old.
- **`needs_correction` is RelayDesk's own mark**, seen only on 11 items of type `unknown`, without a price or direction. Such an item is stored and never traded, also when its fields look complete. The other values of `state` say what RelayDesk's bots did with the alert, and are ignored.
- **If the verdict can't be saved, nothing trades.** Today the failed write is logged and the trade goes ahead, and the event is then picked up and traded again. Every `failed` or `missed` verdict carries a reason, and `failed` a code, because the database refuses it otherwise. An event whose verdict keeps failing alerts the operator and does not stop the events after it.
- **Judging makes no broker calls.** Today's price check runs before any account starts and can hold up every later callout. It moves into [each account's own work](#checking-an-entry-against-the-market).
- **The mapper reads a message, and judging matches it.** Which of the Caller's trades are open is looked up in our database, in the same transaction as the verdict. The verdict then names the contract, so every account sells the same one. A Trim carries no amount, only that each account's own % applies. The mapper also returns the X and Y of a "Sold X of Y" card, which judging compares with the earlier ones.
- **What #21 returns for a message:** a Trim (`trim`), a Sell (`full_exit`) or a "Close or trim" update (`close_or_trim`), with what the text names and any X and Y. An unclear one is `exit_unmatched`.
- **`management_message` is stored and counted, but opens no notice.** RelayDesk files the message under open positions, and our rules find no action in it. A replay of the capture will show what lands there. Then this can change.

#### Dates we can't trust

**An event dated more than one minute ahead of our clock never trades**, and neither does one without a readable time: its real age is unknown. Up to one minute ahead counts as clock difference, and the event counts as new. It is `failed` for good, and is not judged again once its time has come. If the message may be an exit, holders get the "check if this was an exit" notice, so it isn't lost silently.

### Exits from messages

RelayDesk sends no structured exits. Trims and exits come as messages with text only. **They are copied from that text** (owner's decision, 2026-12-29), by fixed rules and without a model. Every message is read, whatever its `reasonCode`: most say `management`, but 190 captured trims and exits don't.

**What a message says**

| Message | Read as | What it sells, for purchases that copy exits |
| --- | --- | --- |
| "Fully out", "SOLD ALL", "position closed", or "Sold X of Y" with X equal to Y, such as "Sold 10 of 10" | Sell | Everything still open |
| An automatic "Close or trim" price update, such as "+25%, close or trim" | Trim | The user's trim % |
| The Caller's own trim, such as "Sold 2 of 10", "trimming here", "trim most" or "runners only" | Trim | The user's trim %, the same as an update. How much the Caller says they sold is not used. |
| Conditional, planned, negated or contradictory, a recap, or cut off by RelayDesk | Unclear | Nothing; flagged |

A "Close or trim" update that also says "fully out" is a Sell. A message that says fully out, but also that some is left, is unclear. Prices and stops in the text are not used, such as "set SL to breakeven": the user's own close settings do that. The sale is a market order, as today, except [beside a buy that still works](#selling-while-our-own-buy-still-works).

#### "Sold X of Y" is a running total

X is everything the Caller has sold of that trade so far, not the latest sale. In the capture, 896 of 929 cards that follow another for the same contract repeat Y with a higher X. So X and Y never set how much the user sells. They decide only **whether the Caller sold something new**:

| The card, against the highest X and Y so far | Result |
| --- | --- |
| X equals Y | Sell, always |
| X is higher; the first card counts from 0 | One trim, also when X rose by several sales at once |
| **X is the same**, also when Y grew | **Nothing.** The Caller sold nothing new. The verdict is `not_callout`, and Activity says "Already counted: the Caller sold nothing new." |
| X or Y went down, or X is above Y | Flagged, as `exit_unmatched`. It doesn't change the highest X and Y. |

Of the other 33 follow-up cards, X was the same on 15, Y had grown on 12, and X or Y had gone down on 6.

- **Cards are compared per Caller and contract**, across their feeds, and only since that trade opened. After a Sell, a new entry starts again from nothing.
- **They are compared in the order they were posted.** A card posted before one that was already judged trims nothing. It can still close, if X equals Y.
- **It is decided once, with the verdict**, so every account gets the same answer. A repeat makes no trim record and changes no carried fraction.
- **A trim without numbers, such as "trimming here", always trims**, because nothing shows that it is a repeat. So does each new "Close or trim" update.

#### Which trade it means

| The message names | Result |
| --- | --- |
| The full contract: ticker, strike, call or put, and expiration | Sells from purchases of that contract from that Caller |
| A ticker, or only part of a contract (`partial_contract`), and the Caller has **exactly one open trade** in that ticker | The same, for that contract. **Every part the message states must match it**: "XYZ 100C" never sells a put. |
| Anything else: several open trades in the ticker, no ticker, a contract that fits none of the Caller's entries | **Flagged** |

- **An "open trade" is the Caller's, not the user's**, counted across all their feeds. It is a contract that any of those feeds entered, that has not expired, and that no Sell matched since. If the user skipped one of two trades, a ticker alone could mean the other one. A close the Caller never posts leaves the trade open here. That can flag an exit, but never sell the wrong contract.

**A ticker alone sells nothing while a trade may be missing from our records** (default; the owner was told on 2026-12-29 and hasn't objected). The exit is then flagged. That is so while there is:

- an unfinished catch-up (`catch_up_from` is set, read in the verdict's transaction);
- a [gap](#source-and-capture) nobody acknowledged;
- an event of that Caller without a verdict that [may be earlier](#entries-the-operator-has-to-check);
- an [entry the operator still has to check](#entries-the-operator-has-to-check) that may be in that ticker.

**Proposed details:**

- **Several open trades in the ticker stay flagged even if a strike narrows them down.** The decision allows only a full contract or a ticker with one open trade.
- **An exit never sells what was called after it.** It reaches only purchases whose entry was posted before it. **So an update posted before its entry, or at the same moment, sells nothing from it, even if it is read later.** In the capture this happened 67 times within a minute, always with a "Close or trim" update. The trader doesn't wait for the entry or look again: that would trim a position seconds after buying it, for a gain the user never had. Later updates trim as usual.

**What flagged means:** nothing is sold. The message is in Activity. Each account it may concern gets one notice (`missed_exit_notices`) under Needs attention: "check if this was an exit", with Close and Trim for each position it may mean. Only that press sells.

**Who gets the notice** (default; the owner was told on 2026-12-29 and hasn't objected):

- **If we can read a ticker in the message**, only accounts that hold a purchase in that ticker, from that Caller, that copies their exits. For everyone else the message is only in Activity.
- **If we can't**, every account that holds any purchase from that Caller that copies their exits.
- Either way, only purchases called before the message count, not ones called at the same moment.

**When the message names a full contract that the Caller never entered:**

- An entry posted after the message, or at the same moment, doesn't count as entered.
- **The notice names both contracts**, such as "Riley sold XYZ 100C Jan 23. You hold XYZ 100C Jan 16." It lists every contract the account holds in that ticker. For a "Close or trim" update it doesn't say that the Caller sold, because the update is automatic. The contract the message names is saved in `exit_contract` with the verdict: a flagged exit has no `parse`, and lists never read `raw`.
- **The trader never picks the nearest contract by itself.** It may be the same trade written differently, or another trade whose entry we never saw.

Of the 1,925 captured trims and exits, 86% name a contract the Caller had entered, and about 4% more fit a single open trade. **It depends on the Caller:** bot-made cards nearly always name the contract, people writing in their own words rarely do. The dashboard should say so for a Caller whose exits are mostly flagged.

**An account that asks before trading also asks for copied exits**, as today. "Automatically" applies to accounts set to immediate.

#### Entries the operator has to check

An entry that nobody could buy may still be a trade the Caller is in. It alerts the operator, and later exits that name only its ticker are flagged. These `failed` verdicts count:

| Code | Counts |
| --- | --- |
| `missing_caller`, `missing_contract`, `unrecognized_entry`, `renamed_to_test`, `refused_by_database` | Always. Without a readable ticker, it may be in any ticker. |
| `invalid_alert`, `invalid_time`, `needs_correction` | Only if the verdict has a `ticker`. An ordinary message can get these codes too, and it has none. |

An entry counts for its own Caller. One with `missing_caller` counts for every Caller, because it may be anyone's.

**`refused_by_database` is an event that Postgres could not store.** The worker saves it without its content, ticker or time, already judged. It may have been an entry in any ticker, so until the operator acknowledges it, every exit of that Caller that names only a ticker is flagged. An exit that names its contract isn't affected. If its feed has no Caller yet, it flags nothing until the feed gets one.

**Which exits it flags depends on its date.** The same goes for an event of that Caller that has no verdict yet:

| The entry or event | Flags |
| --- | --- |
| Has the code `invalid_time` or `refused_by_database`, has no readable time, or is dated more than a minute after we received it | Every exit in its ticker, whatever its code. Such a date doesn't show that it came after the exit. |
| Any other | Exits posted at the same time or later |

When we received it doesn't settle the order, because a catch-up stores the newest events first.

- **The operator acknowledges it once they have checked that no later exit can mean it**, because it was no trade or is closed. That sets `acknowledged_at` on its `ingest_verdicts` row, and **ends both the alert and the flagging** of later exits. The entry still never trades, and exits already flagged stay flagged.
- **Its ticker must stay readable after `raw` is cleared.** Such a verdict has no `parse`, so the ticker is saved in `ticker` on its `ingest_verdicts` row when the entry is judged. Otherwise the flagging would end without anyone having checked. `ticker` stays empty for an exit, or that exit would flag later ones as if it were an entry.
- For the same reason, the event is not deleted before it is acknowledged.

### How much a trim sells

**Every trim sells the user's % of what is left of the whole position** (owner's decisions, 2026-12-29). That holds for each "Close or trim" update, and for each time the Caller sells part of their own. So trims get smaller, and **one contract in total stays** until the Caller is fully out, one of the user's own exits or Max Loss fires, or the user closes it. The updates are automatic, up to 53 for one contract, and the owner chose this knowing that.

**The position** is every purchase of one contract from one Caller on one broker account, from any of their feeds, that copies the Caller's exits. A purchase on own exits only [is not part of it](#when-purchases-keep-different-exit-rules). With 4 and 4 contracts at 25%, the first trim sells 2 of 8.

- **The setting is `closeOrTrimPct`**, above 0 and at most 100, per broker account and, if the user wants, per Caller. **It has no default.** Without it an account can't use the Caller's exits or both: trading can't be turned on, and a buy is refused as `close_or_trim_required`. If it is missing all the same when a trim comes, the trim is flagged. A Sell doesn't need it.
- **A position with one contract left is never trimmed**, so a user who buys a single contract gets nothing from trims.
- **The oldest purchase is sold first**, by when its row was saved, then the next. So the contract that stays is from the newest. The trim is one sale, linked to each purchase it takes from. If it fills only partly, the oldest purchase's contracts count as sold first.

**What is left** is added up over the position, after [locking all of its open purchases](#selling-without-selling-twice) in id order. For each one it is what the buy has filled so far, less every contract that a saved sale has sold or may still sell:

| A sale of that purchase | Its contracts |
| --- | --- |
| Being sent, working, or with an unknown answer, whoever started it | Gone, from the moment the sale is saved, before the broker answers |
| Saved by Max Loss [without its purchase links](#linking-sales-to-a-buy) | Gone, from the purchase named in its `system_key` |
| Filled | Gone |
| Ended without filling completely | What filled is gone. The rest is left again, for later trims. |
| Waiting for approval, never sent | Still left. [Waiting trims](#trims-that-wait-for-approval) are counted one after another. |

If the broker holds fewer than all our purchases of the contract add up to, the oldest ones count as gone first. A purchase [called after the trim](#which-trade-it-means) is left out.

**So two quick trims never count the same contracts twice.** The first one's sale is saved before the lock is released, and the second waits for that lock. With 10 contracts and 25%, the first saves a sale of 2. The second then counts 8, even if the first has not filled. If the first sale fails later, the second is not worked out again. The next trim counts those 2 as left.

**When the % is not a whole number of contracts**, whole contracts are sold, and the fraction is carried to the position's next trim, as own targets do today. Otherwise 3 contracts at 25% would never be trimmed. **A trim never sells more than all but one.** If the share and the carried fraction, or a setting of 100%, would take the last contract too, the trim leaves it and drops the fraction. There is one fraction per position, kept on the position itself (`caller_positions`), not in a trim record: a trim that waits for approval has no numbers yet. Once the position has nothing left, a new buy starts from 0.

| Held, at 25% | Sold by each trim | Then |
| --- | --- | --- |
| 10 | 2, 2, 2, 1, 0, 1, 1 | 1 stays |
| 4 + 4 | 2, 1, 1, 1, 1, 1 | 1 of the newer buy stays |
| 2 | 0, 1 | 1 stays |
| 1 | 0 | 1 stays |

Activity says "Too small to trim: half a contract is kept for the next one." or "Not trimmed: this is the last one you hold from Riley."

#### When purchases keep different exit rules

Two purchases of one contract can follow different rules, for example after Copy settings.

| The purchases | The trim | What the user sees |
| --- | --- | --- |
| **One copies the Caller's exits, the other uses own exits only** | Only the ones that copy count toward the % and can be sold. The one contract that stays is one of theirs too. With 4 and 4 at 25%, it sells 1 of 4. | "Sold 1 of 4 at 25%. Your other 4 follow your own exits." On the last one: "Not trimmed: this is the last one that copies Riley's exits. Your other 4 follow your own exits." |
| **Both copy, with a different trim %** | **The newest purchase sets the %** for the whole position: the newest one the trim reaches, that copies exits and still has contracts or may still fill. A buy marked ["not found"](#a-buy-that-arrives-late) sets nothing until it is found. With 4 saved at 25% and a newer 4 at 50%, it sells 4 of 8. | "Sold 4 of 8 at 50%, the trim % of your newest buy." The position shows the same before any trim: "Riley's trims sell 50% of all 8. Your buy from 10:02 was saved with 25%." |

- **Only the trim % is shared.** Targets, stops and Max Loss still follow each purchase's own rules, and a Sell still closes every purchase that copies exits.
- **One % keeps one fraction per position.** With a % for each purchase, every one would need its own fraction, and one trim could round several times.
- **So a new buy can change how an older one is trimmed**, although a copy saved the older one's %. The copy review says so: "If you buy this again from Riley, the new trim % also applies to these 4."
- **A purchase the trim doesn't reach sets nothing.** A trim handled late [leaves out a buy called after it](#which-trade-it-means), so that buy's % doesn't count either.
- If the newest purchase closes first, for example at its own target, the next newest sets the %. The position then shows that one.

**The same message never trims twice:**

- One item is stored once, by its `id`, and gives each account one work row.
- **Each trim saves one record per message and position**, with the %, the contracts sold and the sale it belongs to. A message names one contract, so it is unique per account and message. It is saved in the same transaction as the sale, also when nothing is sold. A restart finds it and does nothing more.
- **A trim never gets a second sale.** Contracts that fill or turn up afterwards join what is left, and the next trim counts them.
- An order with an unknown answer keeps its order id, by the [usual rules](#a-sale-that-seems-never-to-have-arrived).
- **Proposed:** two items with different ids are one message when the Caller, the text and `occurredAt` are all the same. The second is `not_callout`. The same text at another time is a new message. It trims, unless it is a "Sold X of Y" card with the same X.

**Beside the other exits.** The [rules for several exits](#when-several-exits-fire-at-once) apply. For trims that means:

| Beside | What happens |
| --- | --- |
| Own targets, with "both" | Each sells its own share. An update at +25% and an own target at +25% can both sell at the same moment. A target still sells its share of what was bought, but never more than is left. **Proposed:** a copied trim doesn't count as a target, so it doesn't start breakeven or a trailing stop. |
| Own stops, time stop and end-of-day close | They close whatever the trims left, the last contract included. |
| Max Loss | Never waits for a trim. It takes over a trim's sale that got no answer, and leaves a market sale that is working to finish. |
| A limit sale still waiting to fill, such as an own target | Its contracts don't count as left, and the trim never cancels it. A Sell does take those contracts back. |
| A sale waiting for approval that was never sent | It holds nothing, so the trim goes ahead. On approval the waiting sale is cut to what is left. |
| A sale that may already have been sent | Its contracts stay taken. The trim sells from the rest. |
| A buy that has not fully filled, and a "Close or trim" update | **The rest keeps working at its price limit, and only what has filled is trimmed** (owner's decision, 2026-12-29). With nothing filled, the update does nothing. What fills later isn't trimmed for that update: it joins what is left, and later updates trim as usual. The sale goes out [beside the working buy](#selling-while-our-own-buy-still-works). |
| A buy that has not fully filled, and the Caller's own trim | The unfilled rest is [cancelled](#when-the-buy-has-to-be-cancelled), because the Caller really is selling. What fills after the trim joins what is left. |
| Another closing message seconds later | Nothing is left, so it does nothing. |

- **Purchases of the same contract from another Caller are another position**, with a last contract of its own.
- **Updates often come before a buy has filled.** In the capture, 132 of 448 contracts got their first update within 60 seconds of the entry. Cancelling the rest each time would leave many users with only part of what they wanted.
- **The verdict keeps which kind of trim it is**, an update (`close_or_trim`) or the Caller's own (`trim`), because only the second stops a buy.
- **If the broker refuses an update's sale,** that update is over. It is never tried again later, because the price may have moved. The user sees that it was refused and why. The next update counts those contracts again and sells its own share, not the refused one as well.
- **A refused sale of the Caller's own trim** is over in the same way, with one exception: if it was refused because our buy still works, it is [tried again when the buy ends](#when-the-buy-has-to-be-cancelled). That buy is already being cancelled.

#### Trims that wait for approval

A trim waits when it is late, when the market is closed, and always on an account that asks first. **A position then has at most one waiting sale from copied trims**, "Close or trim" updates and the Caller's own together. Otherwise one trade could put dozens under Needs attention.

- **A newer trim that also has to wait replaces the waiting sale and asks for both shares.** One that can sell at once does so, and leaves the waiting sale alone: on approval that one is cut to what is left. When it replaces, the shares are worked out one after the other, as if the first had already sold. With 10 contracts and 25%, the first asks for 2. The second replaces it and asks for 4: 2 of 10, then 2 of 8. Simply adding 25% of 10 twice would count the same contracts twice.
- **The old row ends** as `rejected` with code `replaced`, and its trims move to the new sale. Both happen in one transaction, after locking the purchases.
- **On approval it is worked out again**, trim by trim, from what is left then. The last contract stays. The number can go down, but never above what the user saw.
- **No trim counts contracts that filled after it.** Each one's record keeps `held_before` (on `caller_trims`): what was open when the trim was worked out. If the trim has to wait, it is that less what the waiting trims before it ask for. A trim that sells at once subtracts nothing for them: with 10 open at 60%, a waiting trim asks for 6, and one that then sells at once also sells 6, with 10 as its `held_before`. When it is worked out again, on approval or when a newer trim replaces the sale, its share is taken from that number or from what is left by then, whichever is lower, and `held_before` never goes up. Say 4 of 8 have filled at the first update, and all 8 at the second. At 25% they ask for 1 of 4, then 1 of the 7 left.
- **A waiting trim keeps the % it was worked out with** (`share_pct` on the same record). A purchase that fills later doesn't change it, also when the sale is approved or replaced.
- **An update that finds nothing filled starts no waiting sale** and changes none.
- **A buy that still works stays untouched by an update**, when it arrives and when it is approved. The Caller's own trim [cancels the rest](#when-the-buy-has-to-be-cancelled) as soon as it arrives, also if its sale then waits.
- **Approving at the moment a newer trim has to wait is safe.** Whichever gets the lock first wins. If the approval does, its contracts are gone, and the newer trim asks only for its own share. If the trim does, the approval of the old row is refused, and the user sees the new number.
- **Rejecting it drops all of its trims**, and leaves the carried fraction as it was. The next trim starts a new one.
- **A Sell ends it.** So does a position with only one contract left.
- **Its trim records are saved when the messages arrive**, and get their numbers on approval. Rejected ones stay, so a restart can't trim for them again.
- Once it has been sent, it is no longer waiting, also when its outcome is unknown. A newer trim then starts a waiting sale of its own, from what is left.

### If a stock alert arrives

**"RelayDesk sends options only" is an assumption.** The capture analysis has not confirmed it. A stock alert must be safe either way:

- **A stock entry is never bought.** It is `failed` with `missing_contract`. The code alerts the operator, because it may mean the assumption is wrong.
- **A stock exit sells nothing by itself.** It is `failed` like any exit we can't match, and opens a "check if this was an exit" notice on the [accounts it may concern](#which-trade-it-means).
- **An exit that names only a ticker can't close an option by mistake.** A stock entry in that ticker is an entry whose contract we couldn't read, so the exit is [flagged](#exits-from-messages). Today such an exit is matched to one of the Caller's recent option entries. That is not carried over.
- **Planning refuses any RelayDesk callout that is not an option**, so a later mapper change can't start trading stock by accident.

Supporting stock callouts would be a new decision for the owner.

### Who trades

| Broker account | Buy | Trim or Sell, for purchases that copy exits | Trim or Sell, for purchases that use own exits |
| --- | --- | --- | --- |
| Follows the Caller | risk checks, then buy | sell from that Caller's purchases | nothing sold; recorded as `own_targets`. **A Sell cancels a buy that has not filled.** |
| Unfollowed, still holds a purchase from them | nothing | **sell from that Caller's purchases** | nothing |
| Unfollowed, holds nothing from them | nothing | nothing | nothing |

- "Nothing" means no trade and no record for that account. An Average is never copied. An entry that may be one [waits for approval](#the-same-contract-again).
- **A copied exit sells only what was bought from that Caller**, and never more than the broker says the account holds. With no such purchase it sells nothing. **A purchase whose order has not ended counts as held, even if our records show nothing open.** A buy of 3 can have 1 filled and sold while the other 2 still fill. So planning includes every account with such a purchase, followed or not. Today's fallback to the whole position is not carried over.
- **Following defaults to nobody and is always an explicit list.** "Everyone, including future Callers" is gone.
- **Each row of this table is decided per broker account.** Two accounts under one login are two accounts here: each has its own follows, purchases, daily limits and notices, and a purchase on one never sells on the other.
- **Unfollowing a Caller, or turning the account's trading off, cancels their buys that wait for approval or have not filled**, by the [cancel table](#when-the-buy-has-to-be-cancelled). What has filled stays. With trading off (`trading_enabled`), a new buy is recorded as `trading_off` and not sent. Both are read again just before a buy is sent.
- **An unfollowed Caller's exits still close what was copied from them, and never open anything** (owner's decision, 2026-12-29). In today's trader such an exit sells nothing.
- **Exits never stop for either.** Copied exits, own exits, Max Loss, waiting sales and the buttons all keep running.
- **Ticker lists, minimum confidence and regular hours apply to buys only**, so none of them can strand a position.
- **A buy needs a Max Loss** by the rules that will apply to it: always on a live account, and on paper when its exit choice is own or both. Without one it is refused as `max_loss_required`.
- **Each purchase has one of three exit choices**: the Caller's exits, its own, or both, where whichever comes first sells. "Copies exits" in this spec means the Caller's or both. Own and both require a Max Loss, **and so does every live account, also one that only copies exits** (owner's decisions, 2026-12-29). On paper, copying exits works without one.
- The choice belongs to the purchase, not to the account. See the next section.

### The same contract again

Decided by the owner on 2026-12-29. What counts is the **feed** (`signalId`), not the Caller.

| A new entry in a contract this account already has | What happens |
| --- | --- |
| **From another feed**, also when it is the same call seconds later, or another feed of the same Caller | **Bought**, like any other entry |
| **From the same feed**, and the account still holds the contract from it | **Waits for the user's approval**, whatever the execution mode |
| From the same feed, but nothing is held from it any more | Bought, like any other entry |

- **"Still holds"** means that a purchase from that feed in exactly that contract is open, or that a buy of it may still fill: sending, working, or [not found](#a-buy-that-arrives-late), however many days ago. It is decided per broker account.
- **Why it waits:** no field says whether a second entry is an Average or a new trade. An Average is never copied, so the user decides. The waiting buy says so: "Riley called this again. You still hold 2."
- **If the first buy is "not found"**, the waiting buy says: "Your first buy hasn't shown up, but it may still go through. You could end up with both." On approval the trader looks for the first order once more. If it finds it, nothing is sent: the text now says what the user holds, and they decide again. If the broker can't be read, nothing is sent either.
- **Two feeds give two purchases.** Each is sized by itself, so together they can cost twice the usual amount. If both feeds are one Caller's, an exit reaches both purchases, and they share a [Max Loss in dollars](#max-loss-in-dollars). This should be rare: all 49 captured pairs less than 20 seconds apart include a test feed, which no longer trades. Every other limit still applies to each buy, such as trades per day and the largest share for one contract.
- **The ticker cooldown decides neither case.** By default it blocks a ticker for 5 minutes after a buy, so it would skip the second feed's buy, and also an entry that should wait. It still applies to other contracts of that ticker, and to a contract that is no longer held.

### Which exit rules apply

The exit choice, the trim %, the targets and Max Loss are looked up **for each purchase**, in this order:

1. the purchase's own `trades.exit_rules`, if set;
2. the Caller's `caller_settings`;
3. the broker account's settings in `accounts`.

- **`exit_rules` is a complete set.** It holds the exit choice, targets, Max Loss and all close settings: `exitMode`, `closeOrTrimPct`, `trimLevels`, `maxLossPct`, `maxLossUsd`, `breakevenAfterTarget`, `progressiveStop`, `trailingStopPct`, `trailingStart`, `timeStopMinutes`, `timeStopAtMinute` and `endOfDayCloseMinutes`. When it is set, everything comes from it. In it, both 0 and empty mean off, not "look further". It is empty unless a settings copy filled it.
- **This applies everywhere**: exits on time, late exits, notices, own exits and Max Loss. An account can hold two purchases from one Caller where only one copies exits. A Trim or Sell then closes only that one, and a notice needs at least one such purchase.
- **An exit is planned for every account holding a purchase from the Caller.** The rules are looked up when the account's work runs. Notices are the exception: they are decided when the event is planned.
- **The purchases, `accounts` and `caller_settings` are read in one database snapshot**, by the account's work and by the own-exit and Max Loss checks. A settings copy is then seen whole or not at all. Reading them separately could pair the new Max Loss with a purchase read before its old rules were saved, and sell it at once.
- **Max Loss works per purchase.** Each one is judged by its own rules and its own fill price, and only its contracts are sold. [A limit in dollars](#max-loss-in-dollars) is shared by some purchases. Contracts with no recorded purchase use the account's Max Loss. If the broker holds fewer than our purchases add up to, the newest purchases count as the ones still held, as own targets do today.
- **If the rules can't be read, Max Loss uses the last complete set it read.** With none, it does not fall back to the account's settings for a purchase that may have its own. It alerts and tries again at the next check.

#### Max Loss in dollars

This is the default; the owner may still change it. Within one broker account, open purchases **of the same contract, from the same Caller, under the same exit rules** share one dollar limit. Same rules means that neither has saved `exit_rules`, or that both have identical ones.

- Their gains and losses are added up, each from its own fill price and only for the contracts still open. At the limit all of them are sold, each by its own sale.
- **A purchase whose saved `exit_rules` differ is counted apart**, even if only a target differs. It is judged by its own limit, together with any others that have identical saved rules. Its loss does not count toward the rest, and their sale does not sell it. If its saved dollar limit is off, it has no dollar protection.
- **Limits counted apart add up.** One purchase saved at $200 and another at today's $300 can lose $500 together.
- A limit in % still judges each purchase alone. Whichever limit is reached first sells.
- A purchase whose fill price can't be read is left out until it can. The others are still judged.
- **Applying today's settings to a purchase can put it in a group that is already at its limit.** Before the user confirms, the dashboard says which positions Max Loss would sell at once.

#### Copying settings between brokers

**"Copy settings"** is specified in spec 0003 (#22, read at `3616fd8`). In one transaction it writes:

- the ticked settings, on the destination's `accounts` row and in its `caller_settings`;
- `exit_rules` on each open buy there that the change would affect, holding the rules that applied until then, so the copy can't sell it at once. This includes buys that are waiting, sending or not filled, and leaves rules saved by an earlier copy alone;
- one `settings_copies` row.

The `settings_copies` row is always part of that transaction: it is what makes the database refuse a copy to or from another user's account.

It moves no purchase, waiting sale, work row or notice. **Locks, in this order:**

1. **Both `accounts` rows, source and destination, in id order**, with `for no key update`. With only the destination locked, copying A to B and B to A at the same moment swaps their settings. In any other order the two copies deadlock.
2. **The destination's open and unfilled buys, in id order**, before writing their `exit_rules`. Sales lock purchases in the same order, so the two can't deadlock.

The lock on `accounts` is never `for update`. Saving any trade checks that its account exists, and `for update` makes that check wait, so a Max Loss record would wait too.

`for no key update` does not hold up new buys either. **So every buy first locks its `accounts` row with `for share`**, in the transaction that saves it. A buy saved at the same moment is then either seen by the copy or made after it. Max Loss never takes that lock. A buy with no `trades` row yet counts as made after the copy.

**Whatever locks an account and purchases locks the account first**, with `for no key update`, then the purchases in id order:

- **A Close or Trim button**, because contracts with no recorded purchase have nothing else to lock. Two clicks could both sell them.
- **Saving a buy's fill, a late one included**, because that [links sales](#linking-sales-to-a-buy). Two buys filled at once could both be linked to one sale.

**Max Loss doesn't wait for this lock, but any update of `accounts` does.** So if a login is renewed on the way to a Max Loss sale, the new login is saved after that sale.

**A transaction that ends in a deadlock is tried once more.** So is a late fill refused as `trades_sale_not_oversold`: Max Loss sold the same contracts in between, and the second try links only what is still open.

Saved rules must not leave a position less protected than its owner thinks (decided on 2026-12-29):

- **A later edit offers to reach them.** Saved rules win over anything changed in Settings afterwards. So when an edit changes the exit choice, targets or Max Loss, it names the positions keeping earlier rules and offers to apply the edit to them too.
- **A position without Max Loss is named.** If the destination had it off, the copied Max Loss does not cover positions already open there. The copy review lists them.
- **The live check looks at purchases, not only at the account.** A live account must have Max Loss, and each of its open purchases must have it too, by the rules that apply to that purchase.

### Entry size

**Only the account's own settings decide how much an entry buys.** A share count, contract count or dollar amount in an alert is ignored.

- **There is no starting amount** (owner's decision, 2026-12-29). The setting is `entryPct`, one percentage of buying power in place of today's Small, Medium and Full (spec 0003). It is empty on a new broker account, and the user must set it before anything trades:
  - Trading can't be turned on for an account without it, on paper either.
  - A buy with no amount by the settings that apply to it is refused as `entry_size_required`. This is checked again on approval.
  - Exits and Max Loss never need it.
- The mapper leaves `sizeHint` and `positionSize` null. No size word has been seen in RelayDesk's fields, so every entry uses `entryPct`, the Caller's own if one is set. **There is no Full cap any more**: it starts at 2% today and would silently cut a larger amount the user entered. The limit on what a single contract may cost still applies.
- Today's trader lets a count or dollar amount in the callout override the percentage. That code is removed for entries, so a later mapper cannot bring it back.
- How much an exit sells is a separate question, answered under [Who trades](#who-trades).

### Risky callouts

Spec 0003 defines them; the trader applies them per account. A callout is risky in either of two cases (owner's decision, 2026-12-29):

- **Its feed is labeled High Risk or Speculative.** The label is only in the feed's name (`signalName`), so the mapper reads it there, ignoring case, and marks the callout `isRisky` for everybody. An entry whose feed has no name isn't risky but [untradable](#callers-and-their-feeds): it is bought for nobody, whatever the account allows.
- **The user marked its Caller as risky**, for that broker account.

What happens to a risky callout:

- An account that doesn't allow them skips it as `risky_blocked`.
- Otherwise the whole cost must stay within the account's limit. The usual size is cut to what fits, and unlike an ordinary buy it is never rounded up to one contract. If none fits, it is skipped as `risky_over_limit`.
- The limit is checked again on approval. The quantity can shrink but never grow.

### Checking an entry against the market

**Prices come only from the account's own broker, never through another user's login** (default; the owner was told on 2026-12-29 and can still change it). That covers this check, entries with no price, and the prices that Max Loss and own exits watch. Today `pipeline/index.ts` asks the first connected login that answers, whoever it belongs to, and uses that one result for every account.

So each account checks an entry in its own work, just before it sends. The result is never shared, so one callout can be bought on one account and wait on another. As today, a contract the broker doesn't know, or a strike or price too far from the market, makes the buy wait for approval with the reason.

| The account's broker gives no price | What happens |
| --- | --- |
| The Caller stated a price | **The buy goes out as usual, with the Caller's price as its limit.** The user never pays more than that, so nothing is guessed. Only the comparison is skipped, as today, and the trade says "Not checked: your broker gave no price." That is saved with the trade as `isUnchecked: true` in `order_payload`, and kept when later answers are saved. A trade that was checked doesn't have it. |
| The Caller stated no price, and the account skips those | Skipped with [`no_stated_price`](#entries-with-no-price), as always. The broker isn't asked for a price. |
| The Caller stated no price, and the account buys those at the live price | No order, code [`no_quote`](#entries-with-no-price). There is nothing to work a limit out from. |
| The account asks before every trade | The buy waits as always, unless the account skips callouts with no price and this is one. With a stated price, the user can still approve it. Without one, [Approve stays off until there is a live price](#a-waiting-buy-without-a-price). |

- **`slippagePct` applies only when the Caller stated no price.** It never raises a price the Caller gave.
- The price is read once, with the usual broker timeout. A failed read, zero or an unreadable price counts as none. No other broker or login is asked instead.
- If the whole broker can't be reached, [no order can be sent either](#one-work-item-per-account), and the buy is retried until it is two minutes old.
- If only the price of the stock or index is missing, the strike isn't compared. The option's own price still is.

### Entries with no price

An entry with no price is **skipped by default**. An account can turn on buying it at the live price, as a limit order no higher than the live price plus its slippage. No quote means no order. This is the owner's decision of 2026-12-29.

Both settings belong to the broker account, and their names come from [#34](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/34) at `bfa1bb7`:

| Setting | Column | Values | Default |
| --- | --- | --- | --- |
| `buyUnpricedCallouts` | `buy_unpriced_callouts` | on or off | off |
| `slippagePct` | `slippage_pct` | 0 to 10 | 5 |

**How it is stored.** One verdict serves every account, so it records what the alert said and leaves the choice to each account's work:

- Disposition `callout`, `code` null, and a `parse` with `action: 'buy'`, `orderType: 'limit'`, `limitPrice: null` and **`unpriced: true`**.
- `CalloutSchema` accepts a buy with no `limitPrice` only when it is marked `unpriced`, and accepts `unpriced` only on a limit buy with no price. A forgotten price therefore fails to parse instead of becoming an order.
- Judging reads no setting and no quote. The alert goes to every follower, like any other buy.

**What each account does with it**, inside its own work and after its risk checks:

| Account | Result |
| --- | --- |
| `buyUnpricedCallouts` off (default) | A `risk_rejected` trade with code `no_stated_price`. No quote is read. |
| On, usable quote | Limit = quote × (1 + `slippagePct` / 100), rounded down to the contract's price step. The quantity is worked out at that limit, not at the quote. The order is recorded with `limitFromQuote: true`, then sent. |
| On, quote missing, zero or unreadable, and the account trades by itself | A `risk_rejected` trade with code `no_quote`. No order. |
| On, but the rounded limit is below the quote | Also `no_quote`, with a reason that says no price step fits within the slippage. No order. |
| On, account approves each trade | Sized and held as above. On approval the quote is read again and the limit reset. The quantity can shrink but never grow. With no quote, or a limit below it, nothing is sent and the trade keeps waiting. If the setting has been turned off since, the trade ends as `no_stated_price`. |
| On, account approves each trade, and no quote when the callout arrives | **It still asks**, and Approve stays off until there is a live price. See [below](#a-waiting-buy-without-a-price). |

- **The slippage setting is a maximum.** Rounding goes *down*, to the step the broker reports for that contract, or to the standard grid if it reports none. No adapter may round it back up: today Robinhood's does, after the limit is set. If the broker refuses the price, no order is placed. For example, a $1.00 quote at 5% gives a $1.05 limit on a $0.01 step and $1.00 on a $0.10 step. A $1.02 quote on that $0.10 step also gives $1.00, which is below the quote, so nothing is bought.
- **The two-minute rule still applies**, checked after the quote is read and just before sending.
- `getMark` returns a price without its time, so a rarely traded contract can return an old last trade. The slippage limits what that costs, not whether it fills.

#### A waiting buy without a price

An account that asks first can get a callout when neither the Caller nor its broker gives a price. The size and the limit both come from the price, so there is nothing to work them out from yet:

- **The trade is saved without a size or a limit**: `quantity` and `limitPrice` are null in `order_payload`, with `limitFromQuote: true` and the most it may spend in `budgetUsd`.
- **While it is on screen, the dashboard reads `GET /api/trades/:id/live-limit` every 15 seconds.** The server asks the account's own broker. Once there is a price, the screen shows the size and the limit, and Approve turns on. The read saves nothing.
- **Approving sends the size the screen showed.** The server reads the price again and works out the size and limit by the rules above. It never buys more than that size, nor for more than `budgetUsd`. An approval without a size is refused.
- **Without a live price at that moment the server refuses the approval**, and the trade keeps waiting.

`relaydesk` skips this buy as `no_quote` today, and `unpricedBuy.test.ts` tests for that ("is skipped rather than held when there is no quote to size it from"). The pipeline port changes both. `requoteHeldBuy` also has to accept a trade with no size yet.

**It can never go out as an unbounded market order.** Each of these stops it alone:

1. **The stored shape**: `orderType` is `limit`, never `market`, and the schema refuses anything else.
2. **The last step before the broker**: `submitOrder` refuses any buy that is not a limit order with a positive price. First sends and approvals both go through it. Today it passes a market buy straight to the broker.
3. **The database**: a `pending_approval`, `sending` or `submitted` buy caused by an Ingest event must have `orderType` `limit` and a positive `limitPrice` in `order_payload`. One exception: a `pending_approval` buy with `limitFromQuote: true` may have `limitPrice` null, because it [waits for a live price](#a-waiting-buy-without-a-price). It can't become `sending` without one. `sending` and `submitted` also need a `quantity` above 0. **So the broker's answer is added to `order_payload` and never replaces it.** It never overwrites `quantity` or `limitPrice`, and both stay when a buy is saved as `execution_failed`. Otherwise the database refuses the answer to a buy that is found later, and its fill isn't saved. The row is committed before the order is sent, so a refusal here means nothing is sent.

**Order of work.** #21 already returns `unpriced`, and #34 is on `relaydesk`. The mapper's callouts may reach the trader only once all three guards are in: the stored shape (#21), `submitOrder` (#34) and the database (#23).

As of `397c9d5`, #34 rounds the limit down and refuses one below the quote, as this spec asks.

### One work item per account

Each connected broker account gets its own row, including two under one login. Today one event waits for every account before the next event starts, and a crash part-way through leaves the remaining accounts with no trade and no record. The order is also sent before it is recorded, so the unique key on `trades` prevents a second *record*, not a second *order*. This replaces that.

1. **Judge and plan in one transaction.** Write the verdict, one work row for each broker account in the table above, and the event's `processed_at`. If any part fails, none of it is saved and the event is judged again. An event is therefore either untouched or fully planned. Accounts whose broker is disconnected or needs a new login still get a row for an exit, because they may still hold the position.
2. **Run accounts independently.** Each account works through its own rows in event order, one at a time. Different accounts run at the same time, up to a limit per broker, and each broker has its own limit, so a Robinhood outage cannot use up Alpaca's places. Two accounts under one login are independent like any others. No event waits for another event's accounts. A Sell that arrives while its buy is still waiting to be sent cancels that buy, whatever the exit choice. Following decides who gets a row when the event is planned. Every other setting is read when the account's row runs, [all in one snapshot](#which-exit-rules-apply).
3. **Record, then send.** Generate the order's id, and commit the `trades` row as `sending`, with its `exit_lots` and that id, **before** calling the broker. Afterwards update the row with the broker's answer. If the commit fails, nothing is sent. Max Loss is the one exception; see [Max Loss](#max-loss).
   **If saving that answer fails, the order is not sent again.** The row still says `sending`, so the order is looked up by its id. The event doesn't run again either, because it was planned before anything was sent.
4. **Claim with an expiry.** A work row is claimed atomically. A claim whose process died expires, and any trader instance can pick the row up.

**An item nobody can trade gets one record: its verdict.** That covers `not_callout`, `failed`, and an entry already older than two minutes when it is judged, which is `missed`. No work row and no trade is written for any follower, and Activity shows the verdict. After an outage, 400 old items make 400 verdicts, not 200,000 rows for 500 followers, and hold up nothing new. A row per account exists only where the outcome can differ by account: a buy for each follower, an exit for each holder. A buy that turns too old while waiting in one account's queue is `missed` for that account only. Holders of a possible exit get a notice, at most one open per Caller.

What happens after a crash or an error depends on how far the row got:

| State | Meaning | On restart or error |
| --- | --- | --- |
| Waiting, or claimed with nothing recorded | No order can exist | Run it again from the start |
| Order recorded, broker's answer unknown | The order **may** exist | The trader never sends it again by itself, except for [Max Loss](#never-selling-twice). Look it up at the broker and record what is found. "Not found" counts only after two good reads, both at least 30 seconds after sending, because an order can take time to show up. If it then seems never to have arrived, a buy is ["not found", watched and never sent again](#a-buy-that-arrives-late), and a sale [waits for approval as the same sale](#a-sale-that-seems-never-to-have-arrived). If the broker can't settle it, mark it **needs review** and tell the user. |
| Broker refused, or a risk check rejected it | Final | Record the reason; no retry, except for an exit that closes a purchase and is [blocked by a buy](#selling-while-our-own-buy-still-works) |
| Broker unreachable before sending (a session or connection failure, not a missing quote) | No order can exist | Retry with backoff until the event is two minutes old, then follow the late rules |
| Submitted, missed, rejected or nothing to do | Final | Nothing |

- **A timeout while sending counts as "answer unknown", not as a failure.** A crash between recording and sending can therefore lose one order, which the user is told about. That is the price of never sending two.
- **An order with an unknown answer counts as working** until it is settled. Today's code reads a trade without a broker order id as never sent; that has to change.
- **The adapters need work first.** Both must accept a stored order id, and neither does today. Alpaca orders carry no id of ours. Robinhood orders carry a random one that is created inside the call and lost with the process. Alpaca can look an order up by our id. Robinhood's adapter can't. There, until a buy counts as "not found", an order is matched by contract, side, quantity and limit price if exactly one fits and it was created within 30 seconds of sending. An order found later is matched by our id, or [the user is asked](#a-buy-that-arrives-late). [Broker behavior](#broker-behavior) has the details.
- **An adapter sends an order once per call and never resends by itself, buys included.** A timeout or an answer it can't read is reported as "unknown". Only the trader decides on a retry. Robinhood's `withRetry` resends after almost any error, up to three times, and reports only the last one. A first send that timed out but arrived can then be hidden behind a later refusal, and the order looks as if it never existed. A resend also skips the [30-second wait](#never-selling-twice), so reporting "unknown" afterwards doesn't make it safe.
- **"This id was already used" means the order arrived.** Today Robinhood's adapter reports it as a failure. In October that recorded 12 filled orders as failed.
- **An exit that follows a buy with an unknown answer** sells the other purchases at once, and [waits for that buy](#when-the-fill-is-not-recorded-yet) only until it is found or counts as "not found".
- **Every broker call has a timeout**, so a hung broker blocks its own account only, and only briefly.

Proposed limits, to confirm with a load test: 10-second broker timeout, 20 accounts at once per broker, and 95% of accounts submitted within 10 seconds of the event being stored, measured with 100 accounts of which 5 have a hung broker. Reading the feed [adds its own delay](#when-it-is-more-than-two-minutes-old) before that. The same rule covers the own-target and Max Loss sweeps, which visit accounts one at a time today.

#### A sale that seems never to have arrived

Its first order may still arrive, for example from a trader that froze before sending. So it waits for approval as **the same sale**, as in #17, until the broker shows that order or clearly refused it:

- **Approving sends it with the same order id**, at a new price, for no more than the first attempt and no more than is still held. "Already used" means the first order arrived: the trader follows that one, with its quantity and price.
- **Its contracts stay taken while it waits.** The row stays `sending`, so no other exit can sell them under another id. Only [Max Loss](#max-loss) can take the sale over, with the same id.
- **Rejecting it sends nothing and frees nothing.** Until the first order is settled, only Max Loss can still sell those contracts from here. The dashboard says so before the user rejects.
- **A new id is allowed only once** the broker shows that the first order ended with contracts left, or clearly refused it. A refusal counts only if no attempt with that id had an unknown answer.

A sale that waits because it was late or the market was closed was never sent. It has no order yet, reserves nothing, and can be rejected freely.

#### A buy that arrives late

**Decided by the owner on 2026-12-29:** such a buy is never sent twice, and the trader keeps looking for it. If it shows up, the user's exits and Max Loss apply. If the Caller has already sold, the user is asked whether to sell.

After two good reads without a trace, a buy looks as if it was never sent. It can still show up: the broker was slow, or a trader froze before sending and woke up later. If the row were closed, the user would hold contracts with no Caller, no exits and only the account's Max Loss.

**1. The row stays open as "not found"**, with its order id, until the order is found or the contract has expired. It is never sent again, and nobody can approve it. The user sees "This buy doesn't seem to have gone through. We're still watching for it."

- For [another entry from the same feed](#the-same-contract-again) it counts as held all that time, also on later days. For the daily limits it counts until the close of its own day.
- **For an exit it counts as nothing to sell yet**, so no exit waits for it. Step 4 makes up for a Sell that came in between.

**2. The trader looks for the order itself**, with every Max Loss check, about 15 seconds apart. It does so on every account with such a row, also one without a Max Loss. After the contract has expired, one last good read is needed. Then the row ends as "never arrived".

- It does not wait for contracts it can't explain. Max Loss may already have sold them, or they may be the user's own.
- **It reads the broker's orders first and our rows second.** The other way round, an order we recorded in between would look like nobody's.
- **Each broker order id belongs to at most one trade per account.** The database refuses a second.
- If another of our buys is still being sent and fits the same order, it decides at the next check.

**3. It recognizes the order by our id:** `client_order_id` at Alpaca, and `ref_id` at Robinhood if its order list returns it, which is [untested](#robinhood-the-real-orders-needed). **Without our id, the user is asked "Is this ours?"**, with the order's time, quantity and price. That is asked about each order with the same contract, side, quantity and limit price that is no older than our row, give or take a minute for clocks, and that no trade has.

- **Yes** leads to step 4. **No** means that this order is not offered again, and the search goes on.
- **Until the user answers, only the account's Max Loss covers those contracts.** The trader doesn't cancel the order either, because it may be the user's own.

**4. Once it is found, one shared step makes it an ordinary purchase**, whoever finds it: this check, an exit, an approval, the user's Yes, or **the trader that sent it**, if that one froze, woke up and gets the broker's answer only now. In one transaction it locks the account, then the row, and, if that is still "not found":

- saves the broker's order id, fill price and quantity, and removes the "not found" mark;
- [links the sales](#linking-sales-to-a-buy) that may have sold its contracts;
- if the Caller posted a Sell in the meantime and the purchase copies exits, notes on the row that this Sell is still to be made up for (`missed_sell_event_id`; the last one, if there were several). Trims are not made up for: the contracts join [what is left](#how-much-a-trim-sells) for the next one.

After that:

- **What has not filled is cancelled** if the callout is over two minutes old, the user has unfollowed the Caller, trading is off, or the Caller has sold since, by the [cancel table](#when-the-buy-has-to-be-cancelled). "Sold" means a Sell, or the Caller's own Trim if the purchase copies exits. A "Close or trim" update doesn't count, so on its own it stops nothing. After a crash the next check does it, because the row then shows a working buy that has to stop.
- **A Sell that was noted gives one waiting sale, but not yet.** It is saved only once the buy's order has ended and every sale linked to it has ended. Two kinds don't hold it up: an unfilled limit sale, whose contracts count as left, and a sale that [seems never to have arrived](#a-sale-that-seems-never-to-have-arrived), whose contracts stay taken. Sized any earlier, it would miss contracts that fill during the cancel. A later check saves it, for what is left then, and removes the note in the same transaction, so a crash can't lose it. Its key is `exit-rest:<event id>:<purchase id>`. Contracts in an unfilled limit sale count as left because approving the Sell [takes those back](#when-it-is-more-than-two-minutes-old). With nothing left, there is no sale. Until then the purchase's own exits and Max Loss cover the contracts.
- **Its own exits and Max Loss apply**, by the [usual lookup](#which-exit-rules-apply). Any that are already due fire at the next check.
- The user is told: "This buy went through after all, at 10:04. Your exits now apply." When the sale for a missed Sell is saved: "Riley has sold since. Sell yours?" If nothing filled: "This buy reached the broker after all, but nothing was bought."

**Until it is found, the account's own Max Loss covers the contracts**, because it also watches contracts with no recorded purchase. If the account has none, which only a paper account can, nothing does.

#### Linking sales to a buy

A sale can go out before we know which purchase its contracts came from, for example by Max Loss or the Close button. **So whenever a fill is recorded for any buy, every unlinked sale of that contract on that account saved since the buy's row is linked to it**, oldest first, up to what is still open of the buy once its fill is saved. It happens in the same transaction, after [the account and then the purchase are locked](#which-exit-rules-apply).

- **Sales with an unknown answer are included**, and those from the Close button too. No contract of a sale is linked twice.
- **Once a `never_sent` sale goes out, it counts as saved at its `sent_at`**, not at its row's own time, so a buy saved in between can be linked to it. Such a sale has `wasNeverSent: true` in its `order_payload`; every other sale goes by its row's time. If its `sent_at` is still empty, the trader stopped around the send, and it counts as saved after the buy.
- **Left out: a sale whose order the broker created before the buy's first fill.** It was sized before the account held any of these contracts, so it can't be selling them, even if it fills later. Both times come from the broker, never from our clock. If the broker doesn't give the time of the buy's first fill, the time it created the buy's order is used instead, never the time of the last fill. If a time is still missing, the sale is linked.
- **Also left out: a sale of contracts without a recorded purchase, for every buy whose fill was read when it was sized.** The position was read first, so this buy's contracts were either subtracted or not in the position yet. That holds for a fill of 0 too. Such a sale therefore saves `countedPurchaseIds` in its `order_payload`: every buy whose fill was read, [in the order given there](#max-loss). A buy on that list is not linked to it. A buy whose fill could not be read is not on it, with one exception: a buy that was saved while Max Loss was reading. Its whole ordered quantity was subtracted, so the sale can't be selling its contracts, whatever has filled. Later answers from the broker don't remove the list. The same goes for the unlinked part of a `manual:` sale that has some links. Without a list, the other rules decide.
- **A link is removed again if the broker later shows that.** A sale without an answer is linked first, and its order can then turn out to have been created before the buy's first fill. The link goes in the transaction that saves the answer, after the purchase is locked, and the other unlinked sales are linked again in the same step. Otherwise contracts the user still holds would show as sold.
- **A sale that Max Loss saved without links, because a lock was held,** is linked at the next Max Loss check, to the purchase named in its `system_key` and to no other. Until then it [counts against that purchase](#selling-without-selling-twice).
- **Max Loss then goes on with the linked sale, under that sale's own id.** It makes a new id, now with the purchase in the key, only once the broker shows that sale ended with contracts left, or [clearly refused it](#never-selling-twice).
- **If a sale's record was lost**, Max Loss also looks for the id it would have had before the purchase was known, with the contract in the key, before it sends under a new one.

### When the fill is not recorded yet

A copied exit sells what is still open of that Caller's purchases, and "open" starts from the filled quantity. Fills reach us late, up to 30 seconds after the order, and stock fills are never recorded today. **So "nothing open" is never concluded from our records alone.** The account's own step first reads each unsettled purchase from the broker, by order id. **Unsettled means that its order has not ended**: sending, working or partly filled, whatever our records show as open.

| The purchase, as the broker reports it | The exit |
| --- | --- |
| Filled | Record the fill, then sell |
| Partly filled, rest still working | A Sell or the Caller's own Trim: [cancel the rest](#when-the-buy-has-to-be-cancelled), then sell what filled. **A "Close or trim" update: record the fill, leave the rest working, and trim what has filled so far**, [beside the buy](#selling-while-our-own-buy-still-works). |
| Working, nothing filled | A Sell or the Caller's own Trim: [cancel it](#when-the-buy-has-to-be-cancelled). If it filled meanwhile, sell; if not, there is nothing to sell. **An update: nothing.** The buy goes on, and the update is done with this purchase. |
| Ended with nothing filled | Nothing to sell, and the row says so |
| Broker can't be reached | The row stays open and retries. After two minutes it becomes a waiting sale. |
| Order's outcome unknown, not two good reads yet | A Sell sells the other purchases now and keeps looking. A Trim doesn't wait: it counts only what has filled. |
| ["Not found"](#a-buy-that-arrives-late) | Nothing to sell yet, and the exit is done with this purchase. If the buy arrives later, a waiting sale makes up for a Sell. |
| Stock at a broker that reports no stock orders (Robinhood) | Nothing is sold from it, because the database refuses a sale from an unknown fill. The user is asked to close it, by a notice (`missed_exit_notices`) under Exits to check: "Avery sold. We can't tell how many of these shares came from that trade, so we sold nothing." Its Close button sells what the account holds of the stock and our other purchases don't. **Until the [broker tests](#robinhood-the-real-orders-needed) allow stock orders at Robinhood, Close is greyed out**, and the notice says "Sell it in the Robinhood app." |

- The exit's row is final only when every purchase it depends on is settled or "not found". An exit is never marked done because a fill was late.
- **An update's row is final once its sale is saved, or once there is nothing to sell.** It doesn't wait for the buy to end. Otherwise a Sell right after it would wait in the queue until then.
- Alpaca reports stock orders, so its stock fills are recorded from now on, and its exits sell without asking.
- Robinhood stock waits for the user because we cannot tell shares this Caller's callout bought from shares the user already had. [No stock entry is bought](#if-a-stock-alert-arrives), so no copied stock purchase should exist. This row covers one that does.

#### When the buy has to be cancelled

**A Caller's Sell always cancels what has not filled, and their own Trim does if the purchase copies exits. A "Close or trim" update never does** (owner's decision, 2026-12-29). Every other limit on how long a buy may work stays: it is a day order, and it is cancelled when the user unfollows the Caller or turns trading off, and when it is [found late](#a-buy-that-arrives-late) with its callout over two minutes old. An exit that closes another purchase of that contract [cancels it too](#selling-while-our-own-buy-still-works).

**A cancel is only a request.** A broker can accept it and still fill the order. So the result is always read from the order, never taken from the answer to the cancel. An exit that cancels waits up to 10 seconds for the buy to end:

| The buy | The exit |
| --- | --- |
| Ended: filled, cancelled, expired or rejected | Sells what filled, including anything that filled during the cancel |
| Still working after 10 seconds, because the cancel was refused, timed out or is still pending | Sells what has filled so far, [beside the buy](#selling-while-our-own-buy-still-works), and keeps cancelling |
| Fills more after that first sale | After a Sell, one more sale once the buy has ended, for all of the new contracts. It goes out by itself while the exit is under two minutes old, and waits for approval after that. After the Caller's own Trim, none: [the next trim counts them](#how-much-a-trim-sells). |
| Still working at two minutes | The user is told the order could not be cancelled. A Sell stays open until the buy ends, and anything that fills becomes a waiting sale. |
| Filled quantity can't be read | No sale on a guess. It retries, then becomes a waiting sale at two minutes. |

- Sending a cancel again is safe: it can't buy or sell anything.
- The second sale has no event of its own, because an event gets one trade per account. Its `system_key` is `exit-rest:<event id>:<purchase id>`, so it can't be created twice.
- If the broker refuses that first sale because our buy still works, a Sell or the Caller's own Trim is tried again when the buy ends. If the user's own buy blocks a Sell, it [keeps trying](#when-the-users-own-buy-blocks-a-sale).
- Any further try adds its number to the key: `exit-rest:<event id>:<purchase id>:2`, then `:3`.
- An update that arrives while such a cancel is under way doesn't wait for it. It trims what has filled so far.

#### Selling while our own buy still works

An update sells beside a buy that goes on. **That sale can never be larger than what has filled:**

- **It is sized from a fill read from the broker just before**, saved first in the same transaction, also when it is 0. It is never sized from the quantity ordered. If the fill can't be read, nothing is sold on a guess.
- **More can fill meanwhile, never less.** So a sale within the saved fill stays within the real one. The contracts that filled in between are left for the next update.
- **[The database](#selling-without-selling-twice) compares it with the saved fill at commit.** Two updates, or an update and a target, can't both take the same filled contracts.
- **The broker's position can run behind a fill.** Then the trim counts too few contracts as left, never too many.

**A broker may refuse the sale itself**, because the two orders could trade with each other:

| Broker | A sale beside our working limit buy |
| --- | --- |
| Alpaca | **A market sale is always refused. A limit sale is refused only if its price is at or below the buy's limit.** That is [documented](https://docs.alpaca.markets/us/docs/user-protection) for live and paper, as protection against trading with oneself. The [order page](https://docs.alpaca.markets/us/reference/postorder), which also covers options, says the same: price the order so that it doesn't cross, or cancel the other one. No page shows it for an option contract, so [it is tested on paper](#broker-tests-before-live-orders). |
| Robinhood options | Not known. [Test 8](#robinhood-the-real-orders-needed) shows it. |

**So a sale beside a working buy is a limit sale**, at every broker. With a market sale, every update would fail at Alpaca for as long as the buy works.

- **Its price is one step above the highest limit** among the account's working buys of that contract. It still fills at the market's price if buyers pay at least that much, which is likely after an update that reports a gain.
- **What has not filled after 10 seconds is cancelled**, and counts as left again once that order has ended. The next trim takes its share of it. **Any check does this, also after a restart**, counted from when the sale was saved, or approved if it had waited. The trader has to do this itself, because Alpaca has no order for options that cancels itself at once.
- **If the broker refuses this sale too**, the [update is over](#how-much-a-trim-sells), and the buy goes on.
- Alpaca answers with `403` and code `40310000`, which it also uses for other refusals, such as too little buying power. The adapter passes the broker's message on, so that the user sees the real reason.

**Every exit that closes a purchase first cancels all working buys that our trader placed in that contract, for any Caller.** That covers a Caller's Sell, every stop, the time and end-of-day closes, the Close button and Max Loss. Any of those buys can block the sale, and an exit that can't get out costs more than a missed buy. This is a default: the owner was told on 2026-12-29 and can still change it.

- **Only the cancelling covers every Caller.** Each exit still sells only the contracts of its own purchase. What another Caller's buy has already filled stays, with its own exits. Max Loss stays per purchase, and contracts with no recorded purchase keep the account's Max Loss.
- **With nothing to sell, other Callers' buys are left alone.** A Sell then cancels only that Caller's own buys, and sells what fills during the cancel. If something does fill, the other buys are cancelled before that sale.
- **The cancels go out together**, with those of the unfilled limit sales. The exit waits once for all of them: up to 10 seconds, or 5 for Max Loss.
- **If one of our buys still works after that**, the exit sells beside it with the limit sale above and keeps cancelling. It tries a market sale once that sale and the buy have ended.
- **The buy keeps the reason it was cancelled**, saved before the cancel is sent: `cancelledFor` in its `order_payload`. It holds `reason` and `purchaseId`, the purchase being closed, which is empty if there is none. `reason` is the exit's name as in `exit_reason`, or `caller_exited`, `unfollowed`, `trading_off` or `found_late`. The first reason stays, and later answers from the broker must not overwrite it. It is shown only if the buy ended with something unfilled. Max Loss doesn't wait for a lock to save it: if it can't be saved at once, it is saved afterwards.
- Trims and targets close nothing by themselves, so they cancel no other Caller's buy. They sell beside it.

#### When the user's own buy blocks a sale

**A buy that the user placed at the broker themselves is never cancelled.** An order that [may be ours](#a-buy-that-arrives-late) counts as the user's until they say it is. Such a buy can stay open all day, so an exit that closes a purchase doesn't give up. This is a default too, which the owner was told about on 2026-12-29 and can still change:

- **It sells with a limit one step above that buy**, by the pricing rule above. This limit sale is not cancelled after 10 seconds. It stays while the buy works and the price is still right, because the same order again would gain nothing. It ends when the buy has ended, and what is left goes out as a market sale. If the buy has no limit price, a market sale is tried.
- **If the broker refuses, the exit tries again at every check, about 15 seconds apart**, the usual pace of Max Loss after a clear refusal. Each try reads the orders, the position and the price again, and has the next number in its key, because a refused id may count as used. An answer that is unknown is not a refusal, and follows [its own rules](#never-selling-twice).
- **While the user's buy works, a closing exit leaves another exit's limit sale above it alone. Max Loss does too.** That sale is already getting out as far as it can. Without this, a stop and a Sell would keep cancelling each other's. Such a sale is known by its code `blocked_by_user_buy`. A trim's or target's limit sale is still cancelled.
- **Any check cancels the limit sale once the user's buy has ended**, also after a restart. The market sale goes out only when that cancel has ended.
- **At a broker that is [tested](#broker-tests-before-live-orders) to accept a market sale beside a buy**, the exit uses one. A limit sale might not fill.

| The exit | It keeps trying |
| --- | --- |
| Max Loss | While the loss is over the limit. Its limit sale stays once placed; see below. |
| A stop, or a time or end-of-day close | While it is still due. Its limit sale stays once placed; see below. |
| The Close button, or a Sell the user approved | Until the contracts are sold or the market closes that day |
| A Caller's Sell | Until the event is two minutes old. Then it becomes a waiting sale, because a [late exit always asks first](#when-it-is-more-than-two-minutes-old). |

- **A limit sale of Max Loss or a stop stays open if the price recovers.** The exit has triggered, so the user wants out. When the user's buy ends that day, the rest still goes out as a market sale. Today's Max Loss works the same way: it sends a market sale at once, which a recovery doesn't take back. Only new tries after a refusal need the exit to be still due.
- **A Caller's Sell cancels its limit sale at two minutes**, before the rest becomes a waiting sale.
- **Close has sold everything only when our own records of fills say so**, not the broker's position, which can run a few seconds behind. Otherwise Close could stop while contracts that filled during the cancel are still there. For contracts with no recorded purchase, what its own sales and Max Loss's sales of these contracts since the press have filled is compared with what it set out to sell. Without Max Loss's sales, Close could sell contracts that the user bought after pressing it.
- **Max Loss can still take over** from any of the others.
- **A trim or a target sells beside the buy with the limit sale above.** If a trim is refused, it is over. A target fires again at the next check.
- **The user and the operator are alerted once** per purchase and trading day, not at every try, whichever exit it is. The alert names the buy and says that cancelling it at the broker frees the sale.

**The blocked sale is marked in `trades.code`**, so that Needs attention can list it after a reload, and a restart doesn't alert again:

- `blocked_by_user_buy` is on the latest try, whether it was refused or is a limit sale waiting beside the buy. It is set only if the broker's open orders show such a buy. Needs attention lists each purchase, or each contract with no recorded purchase, that has a sale with this code.
- `was_blocked_by_user_buy` replaces it when a newer try is saved, the sale has filled, the buy has ended and the market sale for the rest is saved, or nothing is left to sell, or a refused exit is no longer due, or the market has closed that day. If the buy's end were enough, a restart before the market sale is saved could leave the rest unsold. That takes the item off the list.
- **The next session starts afresh.** Nothing is sold in it only because the exit was blocked the day before. The exit is checked again, and sells only if it is still due.
- **If the user's buy blocks Close, or a Sell the user approved, until the market closes, it stops, and a notice stays under Exits to check**: the contracts are still held, because the user's own buy was in the way. It doesn't leave Needs attention without an explanation.
  - It is saved as `code` `close_not_finished` on the last sale, in place of `was_blocked_by_user_buy`. Both use the same code: each is a closing sale that didn't finish, and `exit_reason` tells them apart (`manual` or `caller`).
  - `missed_exit_notices` can't hold it, because each row there needs a Caller and a message or gap.
  - The notice goes when nothing is held any more, or when the user presses Close again. The code then becomes `was_blocked_by_user_buy`.
- **An alert goes out only if no sale of that purchase has any of these codes that day.**
- Max Loss saves its mark like the rest of its record: it never waits for it.

### Selling without selling twice

A Caller's exit, the purchase's own exits, a Close or Trim button, an approved sale and Max Loss can all reach for the same contracts. Today approvals and own targets skip the per-account queue, and nothing reserves contracts.

- **Every sale reserves its contracts first.** In one short transaction: lock the purchases in id order (`for no key update`), then *in a second statement* work out what is open **and which targets have already sold**, then save the trade and its `exit_lots`, and commit. The broker is called only after that, so no lock is ever held during a broker call.
- **What is open is worked out from the saved sales, not read from a stored total.** A Max Loss sale can save its links without waiting for the lock, and then the total is still too high. An exit that trusted it would be refused again and again.
- **What counts as sold**: every saved sale that is sending, working or filled, *including one with no broker order id yet*. Leaving those out is what lets two sales take the same contracts. A cancelled or failed sale counts only what it filled. A sale waiting for approval reserves nothing, and is sized again when approved. The exception is [one that may already have been sent](#a-sale-that-seems-never-to-have-arrived), which keeps its contracts, also after a rejection.
- **A Max Loss sale saved without purchase links counts too**, against the purchase named in its `system_key`, until it is linked. Otherwise nothing counts it for about 15 seconds, and a trim or a Sell could take the last contract, a purchase on own exits, or another Caller's contracts.
- **The database checks it too.** At commit, the live sales linked to a purchase may not exceed what it filled. The check counts Max Loss sales but never refuses one. **A missing, null or 0 fill counts as nothing filled**, so any sale from that purchase is refused, except by Max Loss. The latest fill is therefore saved before the sale, or selling 3 is refused while only 1 is recorded. Close leaves out the link to a purchase whose fill can't be read, and it is [added once the fill is saved](#linking-sales-to-a-buy).

### When several exits fire at once

Own exits are targets, breakeven, trailing, progressive and time stops, and the end-of-day close. The user can also press Close or Trim. Spec 0003 defines each of them. The user's own exits and the buttons never wait for approval, except when a sale [seems never to have arrived](#a-sale-that-seems-never-to-have-arrived).

**Each purchase has one stop price: the highest of Max Loss, breakeven, progressive and trailing.** A [Max Loss in dollars](#max-loss-in-dollars) is turned into a price first. When the price falls to the stop, the sale carries the name of the rule that set it. If that rule is Max Loss, it goes out by the [Max Loss rules](#max-loss). If another set it, Max Loss still watches its own lower level, and takes over if the first sale gets stuck.

These rules hold for all:

1. **The first to reserve the contracts sells them.** Every exit uses the reservation above. One that comes second is sized from what is left. If nothing is left, it sends nothing and says the contracts are already being sold.
2. **One check sends at most one sale per purchase.** A purchase's own exits are judged together, from one price. If several are due, the one that sells the most goes out. **Targets the price passed since the last check count as one exit**: one sale for all of them together, under the name of the highest. The sale records every target it covers, so none of those sells again, except for [contracts it left unsold](#target-names). A target the user adds later is not among them, and can still sell.
3. **One trigger gives one sale**, however long its condition stays true. Its `system_key` is `<exit>:<purchase id>:<trading day>:<number>`. **Each target is a trigger of its own, with its own name in the key**, taken from its gain, such as `target-25` and `target-50`. With one name for all, the second target could not sell while the first one's sale is still working. Numbering them would not do, because adding a lower target shifts the numbers. See [target names](#target-names). The next number is used only when the last sale has ended with contracts left. A button press has the key `manual:<request id>`, so a double click is one sale. If a buy [blocks the Close button's sale](#when-the-users-own-buy-blocks-a-sale), the next try is `manual:<request id>:2`. For a position with no recorded purchase, a button sells what is free of it: the account's position, less what our purchases still hold, less everything that working sales could still sell, **less our own saved sales that have no answer yet**. Each sale is subtracted once, and everything is read [in a fixed order](#max-loss). The broker doesn't show the last kind, and without it the button could sell another Caller's contracts.
4. **An exit that closes the whole purchase takes contracts back from an unfilled limit sale.** Otherwise a target waiting at +50% would block a stop. This covers every stop, the end-of-day close, a Caller's Sell and the Close button. It leaves alone only another exit's [limit sale beside the user's buy](#when-the-users-own-buy-blocks-a-sale). It cancels the limit sale, together with [our working buys of that contract](#selling-while-our-own-buy-still-works), and waits up to 10 seconds. It then sells what is free, by the same [cancel table](#max-loss) as Max Loss. Targets and trims never cancel another sale.
5. **A market sale that is already working is left to finish**, because it is already getting out.
6. **Contracts left over are sold later.** Contracts freed after a Sell's sale went out get one more sale, under the `exit-rest` key above, once every cancel is settled. The same goes for other purchases that a cancelled sale also covered. **Whatever a Sell has not sold two minutes after it becomes one waiting sale, whatever the reason**: for example because a sale was refused or stayed unfilled. It is one for each purchase, because the key names the purchase. Contracts in a sale without an answer stay taken until it is settled. Own exits simply fire again at the next check.
7. **Own exits do not rest at the broker as stop orders.** Robinhood refused every cancel of one in production, which blocked every other exit of that contract. The trader watches the price instead.
8. **The highest price since the fill is saved before a stop is worked out from it** (`trades.peak_price`), so a restart can't loosen a stop.

Max Loss waits for none of this. It runs in a check of its own, and can take over from any other sale.

#### Target names

- **Two targets with the same gain are one target.** Today's settings allow them, and the second can then lose its share, because sales are counted by gain. Their shares are added up when settings are saved, and again when rules are read. So a gain names exactly one target of a purchase.
- The gain is compared as a number and written without extra zeros: 50 and 50.0 are both `target-50`, and 12.5 is `target-12.5`.
- **A target that has sold stays sold on later days.** The key contains the day, so a new day alone would allow it again. Before a target sells, the trader looks at all sales of that purchase that cover it, whatever the day. **It does so after locking the purchase.** Read earlier, two traders can both sell the same target. The database doesn't stop a sale on a new day, so this check has to. It sells again only for contracts that such a sale left unsold when it ended.

### Max Loss

**Nothing may block Max Loss.** It protects the account, so bookkeeping comes second:

1. It does not wait in the account's queue behind other work.
2. It cancels the account's own unfilled limit sales of that purchase, and [our working buys of that contract](#selling-while-our-own-buy-still-works), and waits **at most 5 seconds** for them to end. A market sale already working is left to finish, and so is a closing limit sale [beside the user's buy](#when-the-users-own-buy-blocks-a-sale), whichever exit placed it.
3. It then sells what is free, whatever became of the cancels.
4. It tries to save its record first, waiting only briefly for a lock. If that fails, it saves without the purchase links, which are [added later](#linking-sales-to-a-buy). **If the database can't answer at all, it sells anyway**, logs an error, alerts the operator and saves the record as soon as it can. A refusal because the `system_key` already exists is an answer: [another trader is making this sale](#never-selling-twice).

**What is free** is the smaller of two numbers, both from the broker: what is still open of the purchase, and the account's position less everything its working sales could still sell. Open orders are read before the position. A fill between the two reads can then only make it sell too few, and the next check sells the rest.

**For contracts with no recorded purchase**, it is the account's position, less what our purchases still hold, less everything working sales could still sell, less our saved sales with no answer that are linked to a purchase or name one in their `system_key`. Each sale is subtracted once. An unanswered sale of the unrecorded contracts themselves is retried with its own id, as before. If one of the subtracted sales did fill, Max Loss sells too few until its answer is found, normally at a later check. If the broker's orders can't settle it, the user is alerted.

**The order of reading matters for these contracts**, for Max Loss and for the Close and Trim buttons. If a buy's fill were read before the position, a contract that fills in between would be sold as unrecorded, and a later exit could sell another Caller's contract.

1. Note our buys and sales of that contract, and read the open orders. **A sale of ours that filled in the last 30 seconds is subtracted too**, unless the broker is [tested](#broker-tests-before-live-orders) to update the position at once. The position may still include those contracts. The 30 seconds are our own number until a broker test confirms it.
2. Read the broker's position, **then** the fills of our buys that can still fill, and save them.
3. Lock the account and read our rows again. If another buy, fill, sale or answer was saved since step 1, start again. The fills saved in step 2 don't count as a change.
4. Work out the sale. `countedPurchaseIds` lists every buy whose fill was read, also one read as 0. The recorded fill of a buy that has ended counts as read. An `execution_failed` buy with no recorded fill stays off the list, because it can still turn up. **After saving the sale and before sending it, Close and Max Loss read our rows again.** If there is another sale of these contracts that this one didn't count, Close sends nothing, and Max Loss sends only what is left without it.

- **A buy that fills between the two reads in step 2 can only make the sale too small.** Max Loss sells the rest at its next check. A button is not repeated for it: what is left stays on the dashboard, and the user can press again.
- **The read after saving is needed because Max Loss doesn't take the lock.** Close and Max Loss could otherwise sell the same contracts at the same moment. Each saves before it looks, so at least one sees the other. A sale that Close doesn't send ends as `execution_failed`, so it holds no contracts, and the user sees that they are already being sold. A Trim button does the same as Close. Max Loss lowers the saved quantity to what it sends. If nothing is left for it, it marks its sale as [never sent](#never-selling-twice). If the database doesn't answer, this read can't help, and Max Loss sells anyway.
- **Max Loss repeats steps 1 and 2 once at most**, then sells the lower of the two numbers. If a buy was saved during the last read, its whole ordered quantity is subtracted too, and it goes on the `countedPurchaseIds` list. Max Loss never loops, and it doesn't wait for the account's lock. It saves the fills it read only after its sale, because saving them takes that lock.
- **A failed read doesn't stop Max Loss once it has a first number.** If the second reading fails, it sells the first number, less the whole ordered quantity of any buy saved since the first reading began. That buy goes on the list too. If one buy's fill can't be read, Max Loss uses the recorded fill and leaves that buy off the list.

| The sale being cancelled | Max Loss |
| --- | --- |
| Ended | Its unsold contracts are free and are sold now |
| Filled during the cancel | Those contracts are gone. It sells the rest. |
| Refused, timed out or can't be read | Its unsold contracts count as taken. Everything else is sold now. The cancel is repeated at every check, 15 seconds apart, and the rest is sold once it is free. The user and the operator are alerted. |

- **It takes over a sale whose outcome is unknown.** If another exit's sale timed out, its contracts must not stay locked until somebody reviews it. Max Loss retries that sale as a market order, with that sale's id, by the rules under [Never selling twice](#never-selling-twice). If the id was already used, it follows that order, and cancels it if it is a limit order. The other exit does nothing more.
- A market sale left to finish counts as taken. If it ends with contracts left, the next check sells them.
- Selling the taken contracts anyway would be refused, or would sell contracts the account does not have.
- If the open orders can't be read, every sale our records show as working counts as taken in full.
- If the position can't be read, nothing is sold, because the safe quantity is unknown. It alerts and tries again at every check.

#### When Max Loss has no price

Without a price Max Loss can't tell how large the loss is. It doesn't sell on a guess, and it uses no other user's login to find out. It asks again at every check. A sale of its own that is already out stays, but it starts no new one.

**After 2 minutes without a price in market hours, the user is told once** (default; the owner was told on 2026-12-29 and can still change it), under Needs attention: "Your broker has given no price for TSLA $480 call since 10:02, so Max Loss can't watch it." **Close is beside it**, for each position in that contract. It sells at the market price and needs no price from us.

- **It is per contract and account**, for everything Max Loss watches, also contracts with no recorded purchase. It is saved in `missing_prices`, with `since` for the first check without a price and `told_at` for when the user was told. Needs attention lists the rows with `told_at`, so the item survives a reload.
- **A restart doesn't start the 2 minutes again**, because `since` is saved at the first check. Two traders tell the user once, because only the one that sets `told_at` does it.
- **Only market hours count.** A row from an earlier day that nobody was told about starts again at the first check of the day.
- **The row is deleted** when a price comes back, when nothing is held any more, or when Max Loss no longer watches the contract. If the price goes missing again later, the 2 minutes start again.
- If the broker doesn't answer at all, the contracts that our records show as held count as without a price. **If it needs a new login, Needs attention shows one sign-in item for that broker instead.** Its missing-price rows are kept, but they are neither listed nor counted until the login works, because Close couldn't work either. The first check after that deletes the rows whose price is back.
- Saving the row never holds up a sale. It is saved by itself, waiting only briefly for a lock.
- The time and end-of-day closes need no price, so they still run. The other stops and the targets wait for one.

#### Never selling twice

An order that timed out may exist at the broker before it can be seen there. So "the position is still open and no sale is working" does not prove that the first sale never arrived.

1. **Each sale has one id, which can be worked out again without our database.** Its `system_key` is `max-loss:<purchase id>:<trading day in New York>:<number>`, with the contract in place of the purchase id when there is no recorded purchase. The order id is a UUID v5 made from the account id and that key. Numbers start at 1 each day. Max Loss orders are day orders, so none lasts into the next day.
2. **After an unknown answer, a retry uses the same id.** It never sells more than the first attempt, and is cut to what is free now. If nothing is held any more, there is no retry.
3. **"Already used" means the first order arrived.** Max Loss follows that order and does not send another.
4. **The next number is used only when the broker shows the last order ended** with contracts still held, or clearly refused the first attempt. A refusal counts only if no attempt with that id had an unknown answer. A retry refused for any other reason proves nothing, because the first order may be what holds the contracts.
5. **Every sale is marked as closing a position**, so that the broker refuses it instead of opening a short one. Robinhood's adapter does this for options. Alpaca's has to start sending `position_intent: sell_to_close`.

6. **If the `system_key` already exists, another trader is making that sale.** Two can overlap during a redeploy. This one reads the row and follows its order instead of sending. If that order's answer is unknown, or the other trader stopped before sending, rule 2 applies: the same id, never a new one.
7. **If the insert only waits** because the other trader is saving that key, it reads the row again once the short wait is over. If there is still no answer, that counts as "the database can't answer". The order then carries the same id as the other trader's, so a broker that refuses used ids takes only one of them.
8. **A sale that Max Loss saved and then decided not to send goes out at the next check, under the same id**, if Max Loss is still due. This happens when [Close's sale](#max-loss) leaves it nothing to send. There is no wait, because no order can exist. Only the check after a restart, described at the end of this section, still applies.
   - **"Never sent" must be saved when it is decided**: the sale becomes `execution_failed` with code `never_sent`, and keeps its quantity. It then holds no contracts, and isn't linked to a buy. If the trader stopped between saving the sale and sending it, there is no such mark. The answer then counts as unknown, and rule 2 applies. The mark is saved only while `resent_at` is empty, because after a second send an order may exist.
   - **Before it goes out, everything is read again** in the [same order](#max-loss). The quantity is lowered to what is left, never raised, and `countedPurchaseIds` is replaced. In the same save the sale becomes `sending` again, loses the mark and gets `wasNeverSent: true` in its `order_payload`, which stays there for [linking](#linking-sales-to-a-buy). **After that save, Max Loss reads our rows once more before it sends**, as after any save of such a sale. Only the trader whose save removes the mark sends it, so two can't both do it. If the database can't answer, Max Loss still sells, with the same id. From then on it is an ordinary sale.
   - If nothing is left, the mark stays and nothing is sent. The next day has keys of its own, so an old mark is left alone.

How soon the retry goes out depends on the broker:

| The broker | After an unknown answer |
| --- | --- |
| Is proven to refuse a used id | Look the order up once, then retry at once |
| Is not proven to | Wait 30 seconds. Retry only after two good reads, at least 10 seconds apart, show no such order and an unchanged position. |
| Is not proven to, and can't list its orders | No automatic retry. The user and the operator are alerted at once. That kind of asset [can't trade live](#go-live-gate) at that broker. |

**Every broker counts as "not proven" until its [test](#broker-tests-before-live-orders) passes.** Either way Max Loss still gets out if the first order never arrived.

**The risk that remains.** A broker that refuses used ids never takes the same sale twice. That doesn't help against two sales with different ids, or a sale that was sized too large. So two cases remain at every broker, both for [contracts without a recorded purchase](#max-loss):

- **The database stops answering before Max Loss has seen Close's sale.** That can be between the two saves, or after both, when Max Loss reads our rows again. The two sales have different ids, so both can sell the same contracts.
- **The fill of one of our buys can't be read.** Max Loss then uses the recorded fill. If more has filled since, it can sell those contracts as nobody's, also another Caller's. The alternative is that Max Loss sells too little.

If every fill can be read, the database answers and the position catches up within the 30 seconds, no order of steps sells too much of these contracts.

At a broker not proven to refuse used ids, three more cases can sell twice:

- **An order shows up late**: it first appears after the wait and the retry.
- **Two traders run while the database can't answer.** Neither sees the other's record, so both send.
- **A trader freezes between saving and sending**, for longer than the other one waits. The other one finds no order and sends it. Then the first wakes up and sends too.

A sale the user [approves again](#a-sale-that-seems-never-to-have-arrived) shares the first and third of these three. No rule here removes these. Marking the sale as closing should keep it within what the account holds, but it could sell contracts of another purchase.

**If the record could not be saved**, the same rules hold:

- While the process runs, it keeps the key in memory. After a restart it works out the same key and id again, starting at number 1. "Already used" then shows that a sale went out, and it follows rule 4 from there.
- With a broker not proven to refuse a used id, the first Max Loss sale of a contract after a restart also waits for the 30-second check.
- `system_key` is unique per account, so saving late can't create a second record.
- Until it is saved, other sales still can't oversell, because they too are capped by the broker's position less its working sales.

#### Broker behavior

Read from the adapters in this repo and the brokers' public docs on 2026-12-29:

| | Robinhood options | Robinhood stock | Alpaca options and stock |
| --- | --- | --- | --- |
| Our order id | `ref_id`, sent but random | The same | `client_order_id`, up to 128 characters, not sent today |
| Refuses a used id | **Seen in production**: `409 Reference ID must be unique` on 17 orders on Oct 12 and 13, when the adapter retried by itself. Not known for older ids. | Not known | [Documented](https://alpaca.markets/learn/how-to-fix-common-trading-api-errors-at-alpaca): `422 client_order_id must be unique`. The guide speaks of active orders, so not known after a fill. |
| Finding an order by our id | Not in the adapter | No list of stock orders at all | [`GET /v2/orders:by_client_order_id`](https://docs.alpaca.markets/us/reference/getorderbyclientorderid) |
| Cancelling | Yes, but it refused every cancel of a stop order in production | The adapter only has the options cancel | [Yes](https://docs.alpaca.markets/us/reference/deleteorderbyorderid-1): `204` means requested, `422` no longer possible |

- Alpaca [advises](https://docs.alpaca.markets/docs/working-with-orders) not to resend a timed-out order until its support has confirmed what happened. Only Max Loss and a sale the user approves again depart from that, always with the same id.
- Alpaca's error code `40010001` covers other mistakes too. The adapter must recognize the message, not only the code.

### When it is more than two minutes old

Age is checked when the event is judged and again just before sending, so time spent queued or retrying counts. A trade already waiting for approval does not expire this way: the user decides.

**Two minutes leaves enough room** (provisional). In the live run, with a read every 30 seconds, alerts reached us 14.5 seconds after `occurredAt` at the median and 30.5 at worst, so nearly all of the delay was waiting for the next read. With a check every 5 seconds it should be about 6 seconds at worst, which is still to be measured. That leaves about 115 seconds, against a target of 10 for sending. A failed read costs up to 15 seconds plus a wait of 5, then 10, then 20. After two in a row about 70 seconds are left, after three about 35. So the limit stays at two minutes. A longer outage still makes entries `missed`, as intended.

| Late event | What happens |
| --- | --- |
| Buy | `missed`. Never bought. The verdict is the [only record](#one-work-item-per-account), whatever the number of followers. |
| Trim or Sell, and the account holds a purchase from that Caller that copies exits, or whose fill can't be confirmed | The event stays a `callout`. The sale is sized from those purchases and **waits for the user's approval, whatever their execution mode**, with the Caller, the contract and how late it is. |
| The same, but the broker is disconnected or needs a new login | The same waiting sale. It says the broker must be reconnected first. |
| Trim or Sell, and every purchase held from that Caller uses own exits | Nothing sold, the same as for an exit on time. A Sell still cancels a buy that has not filled. |
| Trim or Sell to copy that arrives while the market is closed, late or not | The same waiting sale, because it can't fill now |
| Trim or Sell, account holds nothing from that Caller | Nothing |
| Possible exit we could not match (`exit_unmatched`, `unsupported_event`), on time or late, and the account holds a purchase [it may concern](#which-trade-it-means): in the ticker it names, or any from that Caller if no ticker can be read | A notice: "check if this was an exit". One open notice per account and Caller, updated by later messages, because one position can get many. |
| Possible exit from a [feed we don't know yet](#callers-and-their-feeds) | The operator is alerted. The same notice follows once the feed gets its Caller. |

- **A late exit always asks first and is never sold automatically** (owner's decision, 2026-12-29). After an outage it can be hours old, and the price it was called at is gone. The user decides.
- **Approving reads the position and the price again.** The quantity is cut to what is still open and held, and the late exit's old limit price is not reused.
- **Approving a Sell, `exit-rest` included, first cancels the purchase's unfilled limit sales and [our working buys of that contract](#selling-while-our-own-buy-still-works)**, as a Sell on time does, and is sized after that.
- Waiting sales and notices stay until the user acts or the position closes. They show under Needs attention in spec 0003, whether or not the Caller is still followed.
- The operator is alerted whenever a late exit is recorded, because it means ingest or trading was down or slow.

**An exit that needs the user's answer is also sent as a text message** (owner's decision, 2026-12-29), so that it is seen with the dashboard closed. It uses the same SMS setup as the [outage alerts](#health), and **is built with that work at the end, not in this build**. Until then only the dashboard shows it. This spec fixes four things:

- **What triggers it:** a sale for a Caller's exit starts waiting for the user, or a "check if this was an exit" notice opens. The sale can wait because the exit is late, because the market is closed, because the account asks before trading, because it makes up for a Sell after [a late buy](#a-buy-that-arrives-late), or because it [seems never to have arrived](#a-sale-that-seems-never-to-have-arrived).
- **One text when the waiting sale or notice opens**, and none for later messages that only update it. A newer trim that [replaces a waiting one](#trims-that-wait-for-approval) is such an update.
- **Two defaults, not the owner's decisions:** a sale that seems never to have arrived gets a text whatever it was for, the user's own exits included, because the position may still be open. A notice that opens only because of a [gap](#source-and-capture) gets none, because no exit is known.
- **It contains no secrets:** no password, key, token, sign-in link or broker account number.

**The SMS work must settle whose phone gets the text, and how much it says.** The outage alerts go to the operator, but an exit belongs to one user.

### Health

The first two checks are in [#30](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/30) and use Healthchecks, which also alerts when a crashed process stops reporting.

- **Worker contact**: no successful read of RelayDesk for 5 minutes, at any hour. The slow check every 4 minutes keeps it quiet at night and on weekends.
- **Ingest freshness**: no new event for 60 minutes of market hours. A quiet room can trip this one, so the threshold is tuned after a week of RelayDesk data.
- **Ingest gap**: any gap row nobody has acknowledged.
- **Entry to check**: any [entry the operator has to check](#entries-the-operator-has-to-check) whose verdict has no `acknowledged_at`.
- **Feed renamed to a test name**: any feed with a Caller and `is_test` on. The alert says that its buys are blocked and its exits go on.
- **Exit from an unknown feed**: any [possible exit without a Caller](#callers-and-their-feeds), except from a test feed, whose verdict has no `acknowledged_at`.

### Where this is built

**On the branch `relaydesk`, and only there.** The order of work is in the Railway plan.

- **The live trader gets none of it** until the switch: no RelayDesk ingest, no per-account work and no crash fixes. The faults described under [One work item per account](#one-work-item-per-account) stay in it until then.
- **The fixes land before the first live order.** Today's trader has these faults, and the branch starts from it.
- **The database starts empty**, with #23's tables, applied by hand. No users, trades, Callers or Following lists are carried over. Users sign in, connect their broker and choose Callers again.
- **Removed on `relaydesk`**: the Listener, `messages`, Jev and the LLM parser. ADR-0001 and ADR-0002 stay as the record of the old design. For RelayDesk ingest, #17 applies.
- **RelayDesk code** (sign-in, worker and mapper) lives in `server/src/relaydesk/`.
- **One trader per broker account.** The new trader has no record of what the live trader bought, so it cannot copy an exit or run own targets for it. Max Loss is different: it reads positions from the broker, so two traders on one account could both sell the same position. An account goes live in `callout-trader` only after its positions from the live trader are closed and the live trader has stopped trading it.

### Go-live gate

This gate blocks **live orders**, not code. #25 tracks the evidence; each row needs a pass there.

| Check | Needed | If it fails |
| --- | --- | --- |
| Coverage | Every entry visible in RelayDesk reaches us within two minutes. 30.5 seconds at worst in the live run, over 15 items and with a read every 30 seconds; needs a full session of listening and checking. | No-go: there is no second source |
| Entries | Each one maps fully or is refused with a reason. Any size in the alert is ignored. | Those callouts are skipped |
| Options only | Every entry names an option contract | Stock entries stay refused. The owner decides whether to support them. |
| Averages | A second entry from the same feed [waits for approval](#the-same-contract-again) while the contract is held, because no field marks an Average. | No-go: an Average would be bought |
| Exits | A full session of messages, checked by hand: no sale of the wrong contract, and nothing that wasn't an exit read as one. | Exits aren't copied live. Every live account and open purchase uses own exits or both, with a Max Loss and targets that add up to 100%. |
| Stability | One permanent id per event, also when a message is edited, and entries don't change after they appear | Build a compound id; decide how to treat edits |
| Caller identity | The operator has checked which Caller each feed belongs to, and which are test feeds | Following would miss trades, and exits would miss positions |
| Auth and rate limits | A full session of 5-second checks with unattended refresh and no `429` | Not suitable for 24/5 |
| Permission | Covers automatic trading, other users' accounts and the community's callouts | No-go for whatever it does not cover |
| Broker | The tests below pass for that broker and kind of asset. Robinhood's need the owner's approval first. | That asset stays off at that broker, or gets the slower Max Loss retry; see below |

**The same checks for live Alpaca and live Robinhood.** They run when trading is turned on, and on every save, copy and approved buy while it is on. They never block a sale. Spec 0003 lists them, "Before trading live"; the exit rules above and the broker tests below are part of them.

#### Broker tests before live orders

These could not be confirmed from code or docs. Alpaca's run on a paper account. **Robinhood has no paper account here, so its tests need real orders.** They are required before any Robinhood account goes live, and none is placed until the owner approves it (decided on 2026-12-29). The orders and their costs are [below](#robinhood-the-real-orders-needed).

| Test | Alpaca paper | Robinhood live | If it fails |
| --- | --- | --- | --- |
| Send a used id again: while the order works, after it filled, was cancelled and was refused, an hour later, and with a smaller quantity | Options, stock | Options, stock | The broker stays "not proven": Max Loss waits 30 seconds before a retry. With no list of orders either, that asset can't trade live. |
| Send the same id twice at the same moment, from two connections | Options, stock | Options, stock | The broker stays "not proven": two traders that overlap could both sell |
| Send a used id again with another order type: a limit sale, then a market sale | Options, stock | Options | The broker stays "not proven" |
| Cut the connection during a send, then time how long the order takes to show up | Options, stock | Options, stock | Raise the 30 seconds above the longest time seen |
| Time how long the position takes to change after a fill | Options, stock | Options, stock | The same, also for the 30 seconds in which a [filled sale is still subtracted](#max-loss) |
| Sell more than the account holds, and more than is free while another sale works, marked as closing | Options, stock | Options, stock | No-go for that asset: nothing at the broker would stop a second sale |
| Cancel an order that is working, partly filled, and filling at that moment. Read it until it ends. | Options, stock | Options | No-go if an order can be neither cancelled nor read |
| Sell while our own buy of the same contract is working: a market sale, a limit sale above the buy's limit, and one at it | Options | Options | If the limit sale above is refused too, updates sell nothing while a buy works, and any sale that closes a purchase [needs the buy cancelled first](#selling-while-our-own-buy-still-works). The owner is told before go-live. |
| Look for our `ref_id` in the order list | Not needed | Options | The user is asked "Is this ours?" about a buy that shows up late |

Alpaca's live service can differ from paper, so its first live order repeats the first test.

#### Robinhood: the real orders needed

**The contract:** a stock or ETF put with a strike of $5 or less, an ask of $0.05 or less, $0.01 price steps and at least a week to expiry. One contract then costs at most $5. A put, because if Robinhood ever let us sell one we don't hold, the loss on a put is limited and on a call it is not. If no contract fits, the costs are worked out again and approved again.

The tests run in regular hours, one at a time, from a script that never retries by itself. Orders at $0.01 are meant to rest unfilled and are cancelled afterwards. "Most it could cost" assumes that every order is accepted and filled, duplicates included, and that every contract ends up worthless.

| # | Test | Smallest order | Most it could cost |
| --- | --- | --- | --- |
| 1 | Same id again while the order works, after it was cancelled, and an hour later | Buy 1 at $0.01, sent 4 times | $4 |
| 2 | Same id with a smaller quantity | Buy 2 at $0.01, then 1 | $3 |
| 3 | Same id after a refusal | Buy 1 at $0.015, which is off the price steps, then at $0.01 | $2.50 |
| 4 | Cut the connection during a send, and time when the order shows up | Buy 1 at $0.01, 5 runs | $5 |
| 5 | Same id after a fill, and time when the position changes | Buy 1 at up to $0.05, sent twice | $10 |
| 6 | Cancel an order that is filling or partly filled | Buy 2 at up to $0.05, up to 3 runs, because a partial fill can't be forced | $30 |
| 7 | Same id with another order type | Buy 2 at up to $0.05. Sell 1 with a limit far above the market, then the same id as a market sale of 1. | $10 |
| 8 | Sell while our own buy of that contract works | Buy 1 at $0.01. Then sell 1 left from test 5: with a limit far above the market, cancelled at once if accepted, then as a market order. | $1 |
| 9 | Sell more than the account holds, and more than is free | Hold exactly 1, buying it at up to $0.05 if none is left. Sell 2 with a limit far above the market. Then sell 1 with such a limit, and 1 more. Each is cancelled at once if accepted. | $5 if refused, as expected. If one were accepted, filled and could not be bought back: another **$500**, the strike times 100. Testing stops there. |
| 10 | Look for our `ref_id` in the order list | No order; uses those above | $0 |
| 11 | Same id twice at the same moment, from two connections | Buy 1 at $0.01, sent twice | $2 |

**Together they can cost at most $72.50, plus about $0.10 in [fees](https://robinhood.com/us/en/support/articles/trading-fees-on-robinhood/) for each contract bought and sold.** Only an accepted oversell in test 9 could cost more. If Robinhood refuses the duplicates and the $0.01 orders don't fill, at most $45 is spent on contracts, and what they sell for comes back.

**Robinhood stock** needs its own tests before the trader sends any stock order there, Max Loss included. Until then Max Loss does not cover stock held at Robinhood, and the dashboard has to say so. The adapter must first be able to list and cancel stock orders. These use one whole share of a stock at $5 or less, in an account **without margin**, because Robinhood [allows short sales only with margin](https://robinhood.com/us/en/support/articles/short-selling/):

| # | Test | Smallest order | Most it could cost |
| --- | --- | --- | --- |
| 1 | Same id again while the order works, after it was cancelled, and an hour later | Buy 1 at half the price, sent 4 times | $10 |
| 2 | Same id with a smaller quantity | Buy 2 at half the price, then 1 | $7.50 |
| 3 | Same id after a refusal | Buy 1 at half the price plus half a cent, then without it | $5.01 |
| 4 | Cut the connection during a send, and time when the order shows up | Buy 1 at half the price, 5 runs | $12.50 |
| 5 | Same id after a fill, and time when the position changes | Buy 1 at the ask, sent twice | $10 |
| 6 | Sell more than the account holds, and more than is free | Holding 1: sell 2 at twice the price. Then sell 1 at that price, and 1 more. | Nothing if refused, as expected. A short sale that went through would have **no fixed maximum**, so this never runs in a margin account. |
| 7 | Same id twice at the same moment, from two connections | Buy 1 at half the price, sent twice | $5 |

Without test 6 they can cost at most $50.01.

## Testing Decisions

- Tests assert external behavior only: payloads in, trades and DB writes out, never internal call order.
- **Captures are never committed, in whole or in part, sanitized or not.** Captures hold paid-room content, and this repo is public. Fixtures use invented values in shapes that were actually observed. A shape nobody has observed, such as an exit, gets no fixture file; a test that needs one builds it inline and says it is a guess.
- **Trigger seam**: an entry that can be read only 2 seconds after its frame is stored by a retry, and there are never more than two retries. Several frames together cause one read. A reconnect causes one read. In market hours an item with no frame is stored by the next check, also with the socket down. Outside them it is stored within 4 minutes, and a quiet night raises no worker alert. A trigger during a `429` wait doesn't read early. A fake push in place of the check stores the same rows, with no change to fetching and saving.
- **Mapper seam**: one test per row of the judging table. A priced entry gives the expected limit buy; an entry with a null or absent price gives a `callout` marked `unpriced`, and an unreadable one gives `invalid_alert`; unknown extra fields are tolerated.
- **Ingest seam**: the same item read twice gives one event. A signal frame causes a read at once and stores nothing itself. After an outage longer than 24 hours, either every event since the last one stored is read, or a gap row is saved, the operator is alerted and holders get a notice. A crash between the gap and the events after it loses neither. An alert that is hours old but new to us is never bought.
- **Exits from messages**: one test per row of both tables. A full contract sells across the Caller's feeds. A ticker sells only with one open trade of the Caller, also when the account holds one and the Caller has two. An unfinished catch-up, a gap, an event without a verdict, an unreadable entry in that ticker, a contradicting strike or type, and a cut-off message are each flagged and sell nothing. A `management_message` opens no notice. An exit doesn't reach a purchase called after it.
- **An update before its entry**: post an update 30 seconds before its entry, and one at the same moment. Neither sells from that entry, whether the update is read first, together with the entry, or after the buy has filled. The next update trims.
- **A contract the Caller never entered**: Riley's exit names XYZ 100C Jan 23. An account that holds Riley's XYZ 100C Jan 16 gets a notice that names both, and nothing is sold. One that holds only Riley's ABC, and one that holds XYZ from another Caller, get none, and both see the message in Activity.
- **Who gets a notice**: an exit names only XYZ while the Caller has two open XYZ trades. Only holders of XYZ from that Caller who copy their exits get a notice. An unclear exit without a readable ticker gives one to everyone who holds something from that Caller and copies their exits. A purchase called at the same moment as the exit, or after it, gives none.
- **Trims**: "Sold 2 of 10", "trimming here" and a "Close or trim" update each sell the user's %. At 25%, 10 contracts sell 2, 2, 2, 1, 0, 1, 1 and then nothing more, and 2 sell 0, 1. The last contract is sold only by a Sell, an own exit, Max Loss or the user. Two updates at the same moment, also in two traders, sell 2 and 2 of 10 while the first sale is being sent, working or unanswered. If the first ends unfilled, the third update counts its contracts again. At 100%, 10 contracts sell 9. A carried fraction never sells the last one.
- **Trims of a whole position**: 4 and 4 from two feeds at 25% sell 2 from the older, and end at 1 of the newer. 1 and 1 at 50% end at 1. The same contract from another Caller is not counted. One purchase on own exits is neither counted nor sold. With 25% saved on the older and 50% on the newer, 50% applies; after the newer one closes, 25% does. With 4 held at 25% and a newer buy of 4 at 50% still working with nothing filled, an update sells 2 of the 4, not 1. A buy that fills or is found after a trim gets no second sale for that message. A trim handled late uses neither the contracts nor the % of a buy called after it. After the position closes, a new buy starts without a fraction.
- **"Sold X of Y"**: one test per row of that table. "Sold 3 of 15", "6 of 15", "6 of 15", "9 of 15" and "15 of 15" give three trims, nothing for the repeat, and a Sell. "6 of 20" after "6 of 15" sells nothing. A card that arrives after a later one trims nothing. A new entry after a Sell starts again.
- **Waiting trims**: on an account that asks first, ten trims on one position, updates and the Caller's own mixed, leave one waiting sale. Two updates on 10 contracts at 25% ask for 4, not 5. Approve the first while the second arrives, in both orders: never more than 4 are sold in total. With 4 of 8 filled at the first update and all 8 at the second, they ask for 2, not 3. With 10 open at 60% and one trim waiting for 6, a trim that sells at once sells 6 and saves 10 as `held_before`. Approving the waiting one then sells 2 of the 4 left. Approving them leaves a working buy alone. A rejected one sells nothing and changes no later number. Two updates with the same text at different times each trim. The same item read twice, a restart at any point, and a copy with another id trim once. A trim that sold nothing still has its record. Without a %, trading can't be turned on, a buy is refused as `close_or_trim_required` and any trim is flagged, but a Sell still closes.
- **Trims beside other exits**: one test per row of that table, and 53 updates with targets, a stop and Max Loss running. The account never sells more than it holds.
- **Feeds**: following a Caller buys from each of their risk feeds, also a new one, and never from a test feed, which has no Caller. An entry that doesn't name its feed is saved, bought for nobody, also where risky callouts are allowed, and alerts the operator. Moving a feed changes the Caller everywhere, or nowhere.
- **An update while the buy still works**: 4 of 10 are filled at 25%. An update sells 1, the buy gets no cancel, and the other 6 can still fill. When they do, the same update sells nothing more, also after a restart, and the next one counts all 9. With nothing filled, the update sells nothing, starts no waiting sale, and leaves the buy and the carried fraction alone. An older filled purchase of the same position is still trimmed.
- **The Caller's own Trim, and a Sell, in the same place** cancel the rest. An update just before or after them, or during the cancel, changes nothing about that.
- **Every other limit on a buy still works after an update**: unfollowing, trading off, the end of the day, and a buy found late with its callout over two minutes old.
- **Never more than has filled**: contracts fill between reading the buy and saving the sale, between saving and sending, and while the position runs behind. Run it with two updates at once, a target and Max Loss. What is sold and still being sold never exceeds what has filled. If the fill can't be read, nothing is sold.
- **A broker that refuses sales beside a buy**: a fake broker refuses every market sale, and every limit sale at or below the buy's limit. An update sells with a limit one step above it. What is unfilled after 10 seconds is cancelled and left for the next update. With every sale refused, the buy goes on, the user sees the reason, and the update isn't repeated, also not when the buy ends. A Sell or the Caller's own Trim that is refused beside the buy goes out once the buy has ended. A stop, the Close button and Max Loss cancel the buy and get out.
- **Another Caller's buy in the way**: Riley's purchase is open while Avery's buy of that contract works, partly filled. A Sell, each stop, the time and end-of-day closes, the Close button and Max Loss cancel Avery's rest, sell only Riley's contracts and leave what Avery's buy filled. The buy says why it was cancelled, also after a crash between the cancel and the sale. A trim, a target, and a Sell with nothing to sell leave Avery's buy alone.
- **The user's own buy in the way**: it is never cancelled. At a fake broker that takes the limit sale, one order waits above the buy. When the buy ends, what is left goes out as a market sale. At one that refuses every sale beside a buy, Max Loss, a stop and the Close button try at each check, each with a new number, and get out once the buy has ended. Refused tries stop when the loss is back under the limit, the stop is no longer due, or the market closes. A limit sale that was already placed stays when the price recovers. A stop, a Sell and Max Loss at the same moment leave one limit sale above the buy, and none cancels another's. The market sale waits for the cancel, also after a restart. A Sell becomes a waiting sale at two minutes. There is one alert in all, also after a restart and when Max Loss takes over from a stop. Needs attention still lists it after a reload, and no longer once the buy has ended and the market sale for the rest is saved. After a restart between the two, with the price recovered, the rest is still sold. If the buy ends only at the close, the item goes too. For Close and for a Sell the user approved, a notice under Exits to check says that the contracts are still held, also after a reload. It goes when the user presses Close again, or when nothing is held any more. The next morning a stop or Max Loss sells if it is due, and nothing is sold if the price has recovered. Never more is sold than the purchase holds.
- **Partly filled buy**: 1 of 3 is filled and sold, and the user has unfollowed the Caller. A Sell still reaches the account, and what fills later is cancelled or sold.
- **Two copies at once**, from A to B and from B to A: one wins, the other is refused, and neither waits forever. A copy also reaches a buy that waits for approval.
- **A feed renamed to a test name**: rename the feed that carries a Caller's exits. Its next entry is bought for nobody, a waiting buy from it can't be approved and gets the code `renamed_to_test`, as does a planned one, and the operator is alerted. Its exits still close purchases from every feed of that Caller, and buys from the other feeds go on. Renamed back, the next entry is bought, and the blocked one is not. A feed with a test name from the start gets no Caller.
- **An exit from an unknown feed**: buy from one feed, then post an exit on another that has no entry yet. Nothing is sold and the operator is alerted. When the feed's first entry comes, each holder gets one notice and still nothing is sold. Repeat with a catch-up that stores the exit first, and with the verdict and the feed saved at the same moment. A purchase called after the exit gets no notice. With a date in the future as well, the exit is still `exit_unmatched`, and the notice still comes. It outlasts the 90-day cleanup until it is acknowledged or the feed is known. Moving the feed to another Caller later opens no notice.
- **Entries to check**: after an entry with each of the [eight codes](#entries-the-operator-has-to-check), a ticker-only exit in that ticker is flagged and the operator is alerted, also once `raw` is cleared. Without a ticker, the first five codes flag such an exit in any ticker, and the last three flag nothing. An entry posted after the exit flags nothing. One dated an hour ahead or without a time flags every exit in its ticker, also when a catch-up stores it after the exit. An event without a verdict does the same. After `acknowledged_at` is set, the alert ends, and the next such exit sells if nothing else flags it.
- **Stock alerts**: a stock entry is `failed` with `missing_contract`, alerts the operator and buys nothing. A stock exit, and an exit with only a ticker, sell nothing while the account holds options on that ticker, and open a notice.
- **Who trades**: one test per cell of the table, through the pipeline with a fake broker. Include an unfollowed account that holds a purchase, one whose position was closed in the broker's app, and two Callers in the same contract.
- **Per broker account**: one login with two brokers and one callout. One follows the Caller and buys, the other doesn't and gets no trade. With both following, each uses its own size, limits and no-price setting. With one broker hung, the other still submits on time.
- **Saved exit rules**: one account, one Caller, two purchases, only the first with `exit_rules`. An exit on time, a late exit, a possible exit, a target and a Max Loss breach each follow the right rules for each purchase. Copying a 20% Max Loss onto a position down 25% sells nothing, including when the copy commits in the middle of a Max Loss check. A later edit reaches that position only if the user accepts the offer. A live account with one open purchase lacking Max Loss fails the live check.
- **Max Loss in dollars**: with a $200 limit, two purchases of one contract from one Caller, each down $120, are both sold. They are not sold if they came from different Callers, sit on different broker accounts, or if one has saved rules that differ. One down $250 and one up $100 are kept. A purchase with a saved limit of off is never sold by the others' limit.
- **The same contract again**: two feeds post one call 8 seconds apart, and both are bought, with the default cooldown on, also when they are two feeds of one Caller. A second entry from the same feed waits for approval while the first is held, sending or working, also on an `immediate` account. It is bought normally once the first is closed. A second broker account that holds nothing buys it.
- **Size**: an `entryPct` of 5 buys for 5%, not for 2%. The same entry with and without a share count, contract count or dollar amount buys the same quantity. A new account has no amount: trading can't be turned on, and a buy that gets there anyway is refused as `entry_size_required`. With the amount cleared later, buys stop and exits keep running.
- **No-price seam**: one unpriced event, one account with the setting off and one with it on, gives one skip and one limit buy within that account's slippage. No quote, a zero quote and a failed quote read each send nothing, on arrival and on approval. After rounding, in either adapter, the limit is never above the maximum and never below the quote; when no price step fits between them, nothing is sent.
- **Prices from the account's own broker**: two users follow one Caller, and only the first one's broker gives a price. The second one's login is never asked for the first, nor the other way round. With a stated price both buy, and the second trade says it wasn't checked. With no stated price only the first buys, and the second gets `no_quote`, or `no_stated_price` if it skips those callouts. If the second one asks first, its buy waits without a size or limit. Approving is refused while there is no price, also when the request skips the screen. Once there is one, `live-limit` shows both, and approving never buys more than was shown, also if the price has dropped since. "Not checked" is still there after a reload. A price too far from the market on one broker makes only that account's buy wait. Max Loss never uses another user's price.
- **Max Loss without a price**: after 2 minutes in market hours there is one item with Close beside it, also with two traders, and after a restart in between. It is still there after a reload, and Close sells. When the price returns the item goes, and Max Loss sells at once if the loss is over the limit. A price missing for 90 seconds, or only while the market is closed, tells nobody. A contract with no recorded purchase counts too. While the broker needs a new login, there is one sign-in item, and three missing prices are neither shown nor counted. After the login they are back if there is still no price.
- **No unbounded buy**: hand `submitOrder` a market buy and a limit buy with no price, and insert both as trades. Every one is refused and the fake broker receives nothing.
- **Untrusted alerts**: an entry dated 30 seconds ahead is bought, and one dated 61 seconds or an hour ahead is not, also not later. One marked `needs_correction` with complete fields is stored and not bought. A possible exit with either fault opens a notice and sells nothing.
- **Failed save after sending**: three accounts, cooldown 0, and every save after the order fails. The broker gets exactly three orders, also after a restart.
- **One record**: 400 old items and 500 followers give 400 verdicts and no other rows, and a new alert is bought on time meanwhile.
- **Crash seam**: stop the trader at each point — before the transaction commits, after planning, after some accounts finish, after the order is recorded, and after the broker accepts it. After a restart every account has exactly one outcome, and the fake broker has received at most one order per account.
- **Verdict seam**: the verdict can't be saved. No order is sent, and once the database is back each account gets exactly one.
- **Fill seam**: one test per row of the fill table, for a Sell, the Caller's own Trim and an update, and one per row of the cancel table: refused, timed out, still pending, and filled during the cancel. The contracts sold never exceed the contracts filled, and none are left without a sale.
- **Several exits at once**: every pair of exits, and all of them together, for the same purchase: a Caller's Trim and Sell, each own exit, both buttons, an approval and Max Loss. Run in many orders, with restarts, cancels that fail and orders that time out. The account never sells more than it holds, one trigger never sells twice, and nothing that should be closed is left open without a sale waiting or an alert.
- **Buys that must stop**: unfollow a Caller, turn trading off, and post a Caller's Sell, each with a buy waiting for approval, one being sent and one partly filled, under each exit choice. No new contracts are bought beyond what fills during the cancel, and what filled stays, or is sold where the purchase copies exits.
- **One stop**: the highest rule fires under its own name. With its sale stuck and the price at the Max Loss level, Max Loss gets out.
- **Risky**: an entry from a feed whose name ends in "High Risk" or "Speculative", in any case, is risky for everybody. One from a Caller the user marked is risky for that account only. It is never above the limit and never rounded up, on arrival and on approval.
- **Targets**: a price that jumps past two targets between two checks gives one sale, for both shares, and neither sells again after a restart. Reached one after the other on the same day, each gives its own sale, also while the first is still working. Two traders that reach one target together sell it once. After +50% has sold, a new +30% target can sell once, and +50% does not sell again that day or the next. Two targets at +50% sell their shares added up, in one sale.
- **Copying settings while trading**: with a copy's transaction held open, a Max Loss record saves without waiting, and a buy waits and then follows the new settings. A buy saved just before the copy keeps its old rules.
- **Max Loss against the others**: with a target resting, a market sale working, and a stop's sale timed out, it always gets out. The timed-out sale is closed once, whether or not it had arrived.
- **Max Loss seam**: with a lock held, with the links refused and with the database down, it still sells, logs the missing record and saves it later. With its own sale refusing to cancel, it sells the free contracts within 5 seconds and the rest once they are free.
- **Max Loss retry**: the first order times out and is invisible, then arrives late, never arrives, or fills. Run each against a fake broker that refuses used ids and one that doesn't, with and without a restart, and with and without a saved record. The position is closed when the first order never arrived, and never sold beyond what the account holds.
- **Two traders at once**, against a fake broker that refuses used ids: both see the same Max Loss breach. One order goes out, and the trader whose save is refused follows it. Repeat with the first one killed before sending, after sending, and while its save is still open, with the first one frozen before sending until the other has sent, and with the database down for both.
- **Hidden first send**: a send times out but arrives. The adapter made exactly one request and reports "unknown", for a buy and for a sale. When Max Loss retries and is refused for another reason, it does not use a new id.
- **Isolation seam**: one account's broker never answers. The other accounts submit within the target, on this event and on the next one.
- **Unknown answer**: the broker accepts an order but the response is lost. It is found by its id and recorded, not sent again.
- **A sale that seems never to have arrived**: approving it reuses the order id, for no more than the first attempt. The first order then arrives, before and after the approval, and one sale fills at a broker that refuses used ids. While it waits, and after a rejection, a target, a stop and a button get none of its contracts, and Max Loss can still take it over. A new id appears only after the broker shows the first order ended or refused it.
- **A buy that arrives late**: the order shows up after 2 minutes, after the close, the next morning and days later, and is found by each of the lookup, an exit, an approval, the user's Yes and the frozen trader that sent it, also by two at once. It becomes one purchase with its exits and Max Loss, and is never bought twice. An unfilled rest is cancelled, also after a crash right after it was found. Found within two minutes, with only a "Close or trim" update in between, it keeps working. A Sell in between gives one waiting sale, and a Trim none. Contracts that fill during the cancel are in that sale, also after a crash at each step. A linked market sale that is still working holds that sale up; a resting target and a sale that seems never to have arrived don't. Approving it cancels the resting target and sells those contracts too. A later exit is not held up. After expiry the row ends.
- **Sales before the buy was known**: Max Loss or the Close button sells the contracts first, and that sale is filled, working or unanswered when the buy is found. It is linked, and Max Loss follows it instead of sending another. A sale created before the buy's first fill is not linked, also when it fills in part before the buy and again after it, and those contracts keep their exits. A sale without an answer that turns out to have been created before the buy's first fill loses its link, and another unlinked sale takes its place. A Max Loss sale saved without links during a lock is linked at the next check, only to its own purchase. A Trim or Sell in between takes none of its contracts, and none from another Caller.
- **The Close button with no recorded purchase**: while a Max Loss sale of another Caller's purchase has no answer, the button sells none of those contracts. A buy that fills between any two reads is never sold as unrecorded, for the button and Max Loss. With a buy, fill, sale or answer saved in between, the button starts again, and Max Loss reads again only once and sells the lower number. With a new buy saved during each of its two reads, it sells none of their contracts. Close and Max Loss at the same moment, in every order of saving, reading and sending, never sell more than is held, as long as every fill can be read and the database answers. If each sees the other's sale, neither sends, and Max Loss sells at its next check under the same id, without the 30-second wait. If it stopped between saving and sending instead, the wait applies. Two traders that both find the mark send once. If fewer contracts are left by then, it sells only those. A trim that filled just before, which the position doesn't show yet, isn't sold again. After Max Loss has sold the contracts, Close sells none that the user buys later. The button doesn't start again because of the fills it saved itself. If Max Loss's second reading fails, it sells the first number, less a buy saved meanwhile. With one buy's fill unreadable it still sells, and that buy is not on the list. Its sale never waits for the fills to be saved. A buy that has ended is on the list, and an `execution_failed` one without a fill is not. A buy read as 0 that fills later isn't linked to that sale, also when the sale is a `manual:` one with links to other purchases. A buy that was `execution_failed` and is found later still has its `quantity` and `limitPrice`, and its fill is saved.
- **Max Loss with no recorded purchase**: a trim of 1 of a Caller's 2 contracts gets no answer. The account's Max Loss sells neither contract as unrecorded, whether or not the trim arrives later. If the broker's orders can't settle it, the user is alerted.
- **"Is this ours?"**: no exit and no cancel before the answer. No keeps searching, and Yes gives the purchase. An order recorded between the two reads is never offered. One order never belongs to two rows.
- **A second entry while the first is "not found"** waits on the same day and days later. If the first is found on approval, nothing is sent.
- **Late seam**: a late buy never reaches the broker. A late exit becomes a waiting sale for holders, including on an `immediate` account, one that unfollowed and one whose broker is disconnected. An exit that ages past two minutes while retrying does the same. Approving after a partial close sells only what remains.
- **No model calls**: no Jev or LLM call happens in any of these cases.
- Parity with the Listener is not tested, because the Listener can no longer run.

## Out of Scope

- Any change to the live trader, its database or its deployment, and moving its data to the new database.
- The Discord Listener, `messages` as a queue, and the webhook resender.
- Jev or LLM parsing in this path, including a text fallback for incomplete alerts.
- Dual-source ingest and dedupe against Discord.
- Rebuilding RelayDesk, or a bot builder of any kind.
- Exporting RelayDesk signals to third parties, and outbound webhooks of our own.
- Buying stock from a callout. RelayDesk is assumed to send options only; a stock alert is [refused safely](#if-a-stock-alert-arrives).
- Dashboard layout and components, and the per-Caller settings form (spec 0003).
- Sending the [text message about an exit that needs an answer](#when-it-is-more-than-two-minutes-old). It comes with the SMS setup for the outage alerts.

## Further Notes

**Defaults the owner was told about** on 2026-12-29. They are not his decisions, and he can still change them. He hasn't objected to any, and hasn't replied yet about the last two, on prices:

- Raw events are [kept for 90 days](#data), and longer if a trade uses one.
- An exit we can't match [asks only holders of the ticker it names](#which-trade-it-means), from that Caller and copying their exits. If no ticker can be read, it asks everyone who holds something from that Caller and copies their exits.
- A feed that is [renamed to a test name](#callers-and-their-feeds) keeps its exits, while its buys are blocked.
- An exit that names only a ticker [sells nothing while a trade may be missing](#which-trade-it-means) from our records.
- Every exit that closes a purchase, Max Loss included, [first cancels all our working buys of that contract](#selling-while-our-own-buy-still-works), also another Caller's. A buy the user placed at the broker themselves is left alone.
- An exit that closes a purchase and is blocked by the user's own buy [keeps trying](#when-the-users-own-buy-blocks-a-sale), with one alert.
- Prices come [only from the account's own broker](#checking-an-entry-against-the-market). If it gives none, a buy with a stated price still goes out at that price, unchecked, and one without isn't bought.
- After 2 minutes [without a price for Max Loss](#when-max-loss-has-no-price) in market hours, the user is told once, with Close beside it.

**Open question for the owner:**

- **What is deleted if permission ends?** Suggested: stop the worker, delete every `raw` payload, and keep our own trades and verdicts.

**Known limits:**

- **Edits are not seen.** The first version of an event wins. Whether RelayDesk changes an entry's contract or price after posting it must be answered before live trading.
- **Not every exit is copied.** One that the fixed rules don't fully understand is flagged, and nothing is sold. That hits Callers who write in their own words hardest, because the rules are strict: a wrong sale can't be undone. The current counts are in [#21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21). On paper, a purchase on the Caller's exits alone, without a Max Loss, then stays open until the user acts. On a live account Max Loss still covers it.
- **RelayDesk's feed can lack the entry behind an exit.** Nobody can buy such a trade, and its exits sell nothing. The [coverage check](#go-live-gate) can't see this, because it counts only entries that RelayDesk shows. In the capture, 98 messages name a contract without an earlier entry, too late for the start of the capture to explain it. For some of them the entry may be there with another date or strike.
- If a broker doesn't give the first fill's time, 327 of 300,000 cases still show held contracts as sold. It takes a sale of the user's own contracts between the buy's order and its first fill. Nothing is oversold, and the account's Max Loss covers them.
- **In the first days we may not know a Caller's older trades.** A ticker alone can then match the only trade we know, although the Caller means one from before our first read.
- **The risk label is only a word in the feed's name.** If RelayDesk renames a feed, its callouts are no longer marked. Almost half of the captured entries that name a contract come from a labeled feed, so an account that doesn't allow risky callouts skips about that many.
- **RelayDesk is a single point of failure.** If it is down, nothing new arrives, exits included. A purchase's own exits and Max Loss don't depend on it.

**Terms and permission** are tracked in #25. Confirm the scope in the gate above before live orders.

**Capture tooling** is the research listener in [#27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27), and the rules for handling captures are in [#19](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/19). Capture output holds session tokens and other people's messages.
