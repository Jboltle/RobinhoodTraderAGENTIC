# Spec: RelayDesk Ingest

Status: draft; to be built in a new private repo, `callout-trader` (owner's decision, 2026-12-29); live orders are blocked on the [go-live gate](#go-live-gate)
Produced by: grilling session, 2026-12-29, revised the same day after review (see `CONTEXT.md` for glossary — Callout, Caller, Disposition, Following)

> **What is proven.** A signed-in capture on 2026-12-29 showed option **entries** arriving with contract, side and price in fixed fields. It showed **no exit or trim**, and no WebSocket message has ever been captured. Field names and evidence are in the signal shape reference ([#26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26)); what is still unanswered is in the feasibility checklist ([#25](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25)).

## Problem Statement

The Discord user token behind the Listener has been invalidated, so no new Messages arrive and nothing trades. The paid room's callouts still show up in RelayDesk, whose own Discord bot reads the room and turns posts into structured alerts. Users need those callouts to reach their brokers quickly enough to trade, without the time and misreads that come from interpreting free text, and they still want to choose *people* to copy, not configure bots.

## Solution

Make RelayDesk the only source of callouts. A small worker signs in with a refreshed Firebase token and reads RelayDesk's activity feed. Each alert is stored raw, once, as an **Ingest event**. A structured mapper turns it into a **Callout**, with no Jev or LLM call, or records why it can't. The trader then writes one work item per connected broker account and runs the accounts independently, so a crash or a slow broker affects only the account it happens to.

**"Account" always means one connected broker account, never a login.** One login can connect several, and each has its own Following, per-Caller settings, sizing, exits, limits, no-price setting and slippage. One callout can be bought on one of a user's brokers and skipped on another.

Following decides who **buys**. Who **sells** depends on who still holds something bought from that Caller. An exit is never dropped silently, however late it arrives.

All of this is built in a new private repo, `callout-trader`, which starts from a copy of the trader and dashboard in this one, `RobinhoodTraderAGENTIC`. "Today" below means that code as it behaves here; see [Where this is built](#where-this-is-built).

### Domain alignment

| RelayDesk / transport | Our language |
| --- | --- |
| Activity item | **Ingest event**: a raw row in `ingest_events`. Not a Message. |
| WebSocket signal frame | A prompt to read the activity feed now. Never stored, never a trade. |
| Structured trade fields in the item | Input to the **structured mapper**. Not a Callout until validated. |
| Mapped alert with Disposition `callout` | **Callout**: same meaning as today, an options trade instruction |
| `signalId`, `signalName` | The nearest thing to a **Caller**. We give each Caller our own id. |
| A user's copy-trade selection | **Following**: whose entries this account buys |

_Avoid_ in the ingest path: Listener, Message, Jester/Jev, LLM parse.

## User Stories

1. As a trader, I want callouts sent to my broker within seconds of reaching our database, so that I get a price close to the Caller's.
2. As a trader, I want callouts read from structured fields instead of interpreted from text, so that the ticker, strike, expiration and side are the ones that were called.
3. As a trader, I want to follow Callers (people), so that I never have to configure a bot.
4. As a trader, I want buys never placed from a Caller I don't follow, enforced on the server, so that it holds while my dashboard is closed.
5. As a trader who copies exits, I want a Caller I unfollowed to still close what I bought from them, so that I am not left holding it.
6. As a trader, I want an alert that can't be read completely to be skipped with a visible reason, so that my money never follows a guess.
7. As a trader, I want entries with no stated price skipped unless I turn them on, and then bought only up to my own slippage limit, so that I never pay whatever the market asks.
8. As a trader, I want every entry sized by my own settings, so that a Caller's share or contract count never decides how much I spend.
9. As a trader with two brokers, I want each to follow its own rules, so that one callout can be bought on one and skipped on the other.
10. As a trader, I want each alert acted on at most once for my account, even after a crash, so that I never get a double order.
11. As a trader, I want entries that arrive too late recorded as missed, so that catching up after downtime never buys at an old price.
12. As a trader, I want to be told about an exit that arrived too late to copy, with a button to sell, so that I never hold a position its Caller has left without knowing.
13. As a trader, I want a slow or broken broker, mine or another user's, to have no effect on any other broker account, so that each account's fills depend only on itself.
14. As a trader, I want my activity feed to show what RelayDesk surfaced, filtered by Following, so that my feed reflects my selection.
15. As a user, I want a new Caller to appear in my picker after their first ingested alert, so that the roster needs no manual upkeep.
16. As the operator, I want ingest to run 24/5 on Railway and refresh its own Firebase token, so that it needs neither a headless browser nor an hourly login.
17. As the operator, I want an alert when ingest stops, so that a silent failure doesn't cost a session.
18. As the operator, I want the raw JSON kept long enough to diagnose and replay when RelayDesk changes its shape.

## Implementation Decisions

### Source and capture

- **RelayDesk is the only source of truth.** No dual ingest and no dedupe against Discord.
- **The database stays the integration boundary**, as in ADR 0001, with `ingest_events` as the work queue instead of `messages`. The boundary has its own ADR ([#17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)). The worker captures and upserts Callers; it never maps, judges or trades.
- **Only the activity feed stores events.** The worker ([#31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31)) reads `GET /api/activity` every 30 seconds. A WebSocket signal makes it read at once, never more than once per 5 seconds. Because a frame is never stored, its id does not need to match the feed's. RelayDesk does not push to our URL: its webhooks are inbound to RelayDesk only.
- **Idempotency is the activity item's `id`**, stored as `external_id` and inserted with `ON CONFLICT DO NOTHING`. If RelayDesk turns out to reuse an id for an entry and its exits, the worker must build a compound id, or the exits are lost as duplicates.
- **After an outage the worker reads back to the last event it stored.** The very first run reads back 24 hours. Events are stored oldest first, once the whole stretch has been read. #31 does this as of `9b50c27`. New events wait until the catch-up is done, which can take ten minutes after a long outage, so entries posted meanwhile can be `missed` and exits can end up waiting for approval.
- **A gap the worker cannot close is stored and alerted.** That happens at 300 pages, at 20,000 events, or when RelayDesk's history ends too soon. #31 only logs `INGEST GAP` today. The worker must save a gap row with the start, the end and the reason (`limit_reached` or `history_ended`), and save it *before* the events that came after the gap. Otherwise a crash in between would hide the gap from the next start. The row alerts the operator until it is acknowledged, and opens a notice on every account that copies exits and holds a copied position: calls in that period were not seen.
- **The worker wakes the trader** with `pg_notify` on `ingest_events_captured`, in the same transaction as the rows. The notification carries nothing. The rows are the queue, and the trader also polls, so a lost notification only costs time.
- **Auth is a token refresh loop** ([#20](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/20)). `RELAYDESK_FIREBASE_REFRESH_TOKEN` lives in Railway secrets; no email or password is stored anywhere. If the login is refused for good, the worker stays up, stops reading and reports unhealthy until it gets a new token.
- **RelayDesk's URLs, sign-in and field names stay inside the worker and the mapper**, so a change to its API touches one place. The UI never talks to RelayDesk; it reads our Postgres through our API and SSE. Layout and components belong to spec 0003 ([#22](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/22)).

### Data

The schema is [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23), read at `b1dff6c`.

- **`ingest_events`**: `external_id`, `occurred_at`, `captured_at`, the Caller, `raw` jsonb. Never updated by the trader.
- **`ingest_verdicts`**: one per event, opened by a trigger on insert. Holds the claim, the Disposition, `parse` (present exactly when it is `callout`), `reason`, and a stable `code` when it is `failed`.
- **`callers`**: keyed by our own uuid, with the RelayDesk id and the Discord id beside it as separate unique columns. A Caller who gains a Discord id later keeps their followers. No Discord id has been seen in a payload.
- **`accounts`**: one per connected broker account, holding all of its own rules. `users.selected_account_id` only says which one the dashboard shows. The trader never reads it.
- **`trades`** and **`exit_lots`**: one decision per account per event, and which purchases each sell closes.

These are not in #23 yet:

- **Account work**: one row per account per event, described [below](#one-work-item-per-account).
- **Per-Caller settings** (`caller_settings`): one row per broker account and Caller, holding only what differs from that account. Spec 0003 defines the fields.
- **Ingest status**: one row with the time of the worker's last successful read, for the dashboard's "callouts may be delayed" banner.
- **Ingest gaps**: start, end, reason, and when the operator acknowledged it.
- **Notices**: at most one open per account and Caller, as in spec 0003.
- **A state for "saved, broker's answer unknown"** on `trades`, called `sending` here. Today such a row reads as submitted.
- **`buy_unpriced_callouts` and `slippage_pct`** on `accounts`, and the checks that keep an unbounded buy out of the database. See [Entries with no price](#entries-with-no-price).

**Retention (proposed).** `raw` holds Callers' own words. Keep it 90 days for events that no trade or open notice refers to, then delete those events. Events behind a trade stay, but clearing their `raw`, as when permission ends, needs that column to accept null. List queries never select `raw`.

### Judging an event

The mapper is [#21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21), read at `4e3825c`. It fails closed, and its first matching rule wins.

| Event | Disposition | Code |
| --- | --- | --- |
| No usable id, or wrong types | `failed` | `invalid_alert` |
| Labelled `management`: about a position the Caller already holds | `failed` | `management_message` |
| Commentary that names no symbol or contract | `not_callout` | |
| Any other non-entry, including anything that looks like an exit | `failed` | `unsupported_event` |
| Entry not labelled the way observed entries are | `failed` | `unrecognized_entry` |
| Entry with a missing, malformed or contradictory field, or an expired contract | `failed` | `invalid_alert` |
| **Entry that states no price** | `callout`, marked `unpriced`; [`failed` until the trader supports it](#entries-with-no-price) | none; `missing_price` while `failed` |
| Any other entry | `callout`, a limit buy at the stated price | |

- **"No price" means the field is null or absent.** A price that is there but unreadable, zero or negative stays `invalid_alert`, and nobody trades it. An exit needs no price.
- **The mapper runs before the age check.** Today a late message is marked `missed` unread, which hides whether it was an exit.
- **Age is the current time minus RelayDesk's `occurredAt`**, never capture time or "this row is new to us". The feed can return old alerts, so a row stored a second ago may be hours old. An event whose time can't be read, or lies more than a minute in the future, is `failed`: its age is unknown, so it never trades.
- **If the verdict can't be saved, nothing trades.** Today the failed write is logged and the trade goes ahead, and the event is then picked up and traded again. Every `failed` or `missed` verdict carries a reason, and `failed` a code, because the database refuses it otherwise. An event whose verdict keeps failing alerts the operator and does not stop the events after it.
- **Judging makes no broker calls.** Today's price check runs before any account starts and can hold up every later callout. It moves into each account's own work.
- **Exits are not mapped yet**, because none has been observed. The rules below apply to exits as soon as they are, and to possible exits already.

### Who trades

| Broker account | Buy | Trim or Sell, account copies exits | Trim or Sell, account uses own exits |
| --- | --- | --- | --- |
| Follows the Caller | risk checks, then buy | sell from that Caller's purchases | nothing sold; recorded as `own_targets` |
| Unfollowed, still holds a purchase from them | nothing | **sell from that Caller's purchases** | nothing |
| Unfollowed, holds nothing from them | nothing | nothing | nothing |

- "Nothing" means no trade and no record. An Average is never copied.
- **A copied exit sells only what was bought from that Caller**, and never more than the broker says the account holds. With no such purchase it sells nothing. A purchase whose fill is not known yet counts as held until the broker says otherwise. Today's fallback to the whole position is not carried over.
- **Following defaults to nobody and is always an explicit list.** "Everyone, including future Callers" is gone.
- **Each row of this table is decided per broker account.** Two accounts under one login are two accounts here: each has its own follows, purchases, daily limits and notices, and a purchase on one never sells on the other.
- Max Loss and own targets keep running after an unfollow.
- **Copying settings between brokers** is a button in spec 0003. It changes the target account's settings and nothing else: no purchase, waiting sale or work row moves.

### Entry size

**Only the account's own settings decide how much an entry buys.** A share count, contract count or dollar amount in an alert is ignored.

- The mapper leaves `sizeHint` and `positionSize` null. No size word has been seen in RelayDesk's fields, so every option entry uses the account's Small percentage of buying power (`optionsSmallPct`). The Full percentage and the single-contract cap still limit it.
- The copied trader lets a count or dollar amount in the callout override the percentage. That code is removed for entries, so a later mapper cannot bring it back.
- How much an exit sells is a separate question, answered under [Who trades](#who-trades).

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
| On, quote missing, zero or unreadable | A `risk_rejected` trade with code `no_quote`. No order. |
| On, but the rounded limit is below the quote | Also `no_quote`, with a reason that says no price step fits within the slippage. No order. |
| On, account approves each trade | Sized and held as above. On approval the quote is read again and the limit reset. The quantity can shrink but never grow. With no quote, or a limit below it, nothing is sent and the trade keeps waiting. If the setting has been turned off since, the trade ends as `no_stated_price`. |

- **The slippage setting is a maximum.** Rounding goes *down*, to the step the broker reports for that contract, or to the standard grid if it reports none. No adapter may round it back up: today Robinhood's does, after the limit is set. If the broker refuses the price, no order is placed. For example, a $1.00 quote at 5% gives a $1.05 limit on a $0.01 step and $1.00 on a $0.10 step. A $1.02 quote on that $0.10 step also gives $1.00, which is below the quote, so nothing is bought.
- **The two-minute rule still applies**, checked after the quote is read and just before sending.
- `getMark` returns a price without its time, so a rarely traded contract can return an old last trade. The slippage limits what that costs, not whether it fills.

**It can never go out as an unbounded market order.** Each of these stops it alone:

1. **The stored shape**: `orderType` is `limit`, never `market`, and the schema refuses anything else.
2. **The last step before the broker**: `submitOrder` refuses any buy that is not a limit order with a positive price. First sends and approvals both go through it. Today it passes a market buy straight to the broker.
3. **The database**: a `pending_approval`, `sending` or `submitted` buy caused by an Ingest event must have `orderType` `limit` and a positive `limitPrice` in `order_payload`. The row is committed before the order is sent, so a refusal here means nothing is sent.

**Order of work.** Until the trader has all of this, the mapper keeps returning `failed` with `missing_price`, as #21 does now. First #34's settings and quote-based limit, rounded down, and the three guards; then the mapper change. Alerts already judged `failed` are not judged again.

#34 builds this for this repo's trader, and `callout-trader` takes its code and names, `limitFromQuote` included. **One thing must change in the copy: #34 rounds the limit up**, on the standard grid, which can go past the slippage. It has to round down on the contract's own step and refuse a limit below the quote.

### One work item per account

Each connected broker account gets its own row, including two under one login. Today one event waits for every account before the next event starts, and a crash part-way through leaves the remaining accounts with no trade and no record. The order is also sent before it is recorded, so the unique key on `trades` prevents a second *record*, not a second *order*. This replaces that.

1. **Judge and plan in one transaction.** Write the verdict, one work row for each broker account in the table above, and the event's `processed_at`. If any part fails, none of it is saved and the event is judged again. An event is therefore either untouched or fully planned. Accounts whose broker is disconnected or needs a new login still get a row for an exit, because they may still hold the position.
2. **Run accounts independently.** Each account works through its own rows in event order, one at a time. Different accounts run at the same time, up to a limit per broker, and each broker has its own limit, so a Robinhood outage cannot use up Alpaca's places. Two accounts under one login are independent like any others. No event waits for another event's accounts. An exit that arrives while its buy is still waiting to be sent cancels that buy. Following is read when the event is planned; every other setting is read when the account's row runs.
3. **Record, then send.** Generate the order's id, and commit the `trades` row as `sending`, with its `exit_lots` and that id, **before** calling the broker. Afterwards update the row with the broker's answer. If the commit fails, nothing is sent. Max Loss is the one exception; see [Selling without selling twice](#selling-without-selling-twice).
4. **Claim with an expiry.** A work row is claimed atomically. A claim whose process died expires, and any trader instance can pick the row up.

What happens after a crash or an error depends on how far the row got:

| State | Meaning | On restart or error |
| --- | --- | --- |
| Waiting, or claimed with nothing recorded | No order can exist | Run it again from the start |
| Order recorded, broker's answer unknown | The order **may** exist | Never send it again. Look it up at the broker by our order id and record what is found. If the broker shows it never arrived, a buy is recorded as not sent and an exit becomes a waiting sale, as if it were [late](#when-it-is-more-than-two-minutes-old). If the broker can't settle it, mark it **needs review** and tell the user. |
| Broker refused, or a risk check rejected it | Final | Record the reason; no retry |
| Broker unreachable before sending (a session or connection failure, not a missing quote) | No order can exist | Retry with backoff until the event is two minutes old, then follow the late rules |
| Submitted, missed, rejected or nothing to do | Final | Nothing |

- **A timeout while sending counts as "answer unknown", not as a failure.** A crash between recording and sending can therefore lose one order, which the user is told about. That is the price of never sending two.
- **An order with an unknown answer counts as working** until it is settled. Today's code reads a trade without a broker order id as never sent; that has to change.
- **The adapters need work first.** Alpaca orders carry no id of ours, and Alpaca requests have no timeout. Robinhood orders carry a random id that is created inside the call and lost with the process. Both must accept a stored id, and each needs a tested way to look an order up by it.
- **An exit that follows a buy with an unknown answer goes to review with it**, because we cannot say what there is to sell.
- **Every broker call has a timeout**, so a hung broker blocks its own account only, and only briefly.

Proposed limits, to confirm with a load test: 10-second broker timeout, 20 accounts at once per broker, and 95% of accounts submitted within 10 seconds of the event being stored, measured with 100 accounts of which 5 have a hung broker. The feed adds up to 30 seconds before that when the WebSocket is down. The same rule covers the own-target and Max Loss sweeps, which visit accounts one at a time today.

### When the fill is not recorded yet

A copied exit sells what is still open of that Caller's purchases, and "open" starts from the filled quantity. Fills reach us late, up to 30 seconds after the order, and stock fills are never recorded today. **So "nothing open" is never concluded from our records alone.** The account's own step first reads each unsettled purchase from the broker, by order id:

| The purchase, as the broker reports it | The exit |
| --- | --- |
| Filled | Record the fill, then sell |
| Partly filled, rest still working | Cancel the rest, read it again, then sell what filled |
| Working, nothing filled | Cancel it, then read it again: it may have filled meanwhile. If so, sell; if not, there is nothing to sell. |
| Ended with nothing filled | Nothing to sell, and the row says so |
| Broker can't be reached | The row stays open and retries. After two minutes it becomes a waiting sale. |
| Order's outcome unknown | Needs review, together with the exit |
| Stock at a broker that reports no stock orders (Robinhood) | A sale waiting for approval, sized at the ordered quantity less what we already sold, and never more than the account holds |

- The exit's row is final only when every purchase it depends on is settled. An exit is never marked done because a fill was late.
- Alpaca reports stock orders, so its stock fills are recorded from now on, and its exits sell without asking.
- Robinhood stock waits for the user because we cannot tell shares this Caller's callout bought from shares the user already had. RelayDesk callouts are options only, so no copied stock purchase exists yet; this row makes sure one can't be missed.

### Selling without selling twice

A copied exit, an own target, an approved sale and Max Loss can all reach for the same contracts. Today approvals and own targets skip the per-account queue, and nothing reserves contracts.

- **Every sale reserves its contracts first.** In one short transaction: lock the purchases in id order (`for no key update`), then *in a second statement* work out what is open, then save the trade and its `exit_lots`, and commit. The broker is called only after that, so no lock is ever held during a broker call.
- **What counts as sold**: every saved sale that is sending, working or filled, *including one with no broker order id yet*. Leaving those out is what lets two sales take the same contracts. A cancelled or failed sale counts only what it filled. A sale waiting for approval reserves nothing, and is sized again when approved.
- **The database checks it too.** At commit, the live sales linked to a purchase may not exceed what it filled. The check counts Max Loss sales but never refuses one. A purchase whose fill can't be read is checked against its ordered quantity.

**Nothing may block Max Loss.** It protects the account, so bookkeeping comes second:

1. It does not wait in the account's queue behind other work.
2. It cancels the account's own unfilled sales of that contract, reads the position again, and sells what the broker says is left. If the cancel or our own records fail, it goes on with the broker's position.
3. It tries to save its record first, waiting only briefly for a lock. If that fails, it saves without the purchase links. **If that fails too, it sells anyway**, logs an error, alerts the operator and saves the record as soon as it can.
4. Before each sale, including after a restart, it reads the position and open orders from the broker, so a sale we failed to record is not sent again. A Max Loss sale with an unknown answer is looked up the same way. If the position is still there and no sale is working, it sells again.

### When it is more than two minutes old

Age is checked when the event is judged and again just before sending, so time spent queued or retrying counts. A trade already waiting for approval does not expire this way: the user decides.

| Late event | What happens |
| --- | --- |
| Buy | `missed`. Never bought. |
| Trim or Sell, account copies exits and holds a purchase from that Caller, or its fill can't be confirmed | The event stays a `callout`. The sale is sized from that Caller's purchases and **waits for the user's approval, whatever their execution mode**, with the Caller, the contract and how late it is. |
| The same, but the broker is disconnected or needs a new login | The same waiting sale. It says the broker must be reconnected first. |
| The same, account uses own exits | Nothing sold, the same as for an exit on time |
| Trim or Sell, account holds nothing from that Caller | Nothing |
| Possible exit we could not map (`management_message`, `unsupported_event`), on time or late, account copies exits and holds a purchase from that Caller | A notice: "check if this was an exit". One open notice per account and Caller, updated by later messages, because most of these will be ordinary updates. |

- **A late exit is never sold automatically.** After an outage it can be hours old, and the price it was called at is gone. The user decides.
- **Approving reads the position and the price again.** The quantity is cut to what is still open and held, and the late exit's old limit price is not reused.
- Waiting sales and notices stay until the user acts or the position closes. They show under Needs attention in spec 0003, whether or not the Caller is still followed.
- The operator is alerted whenever a late exit is recorded, because it means ingest or trading was down or slow.

### Health

The first two checks are in [#30](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/30) and use Healthchecks, which also alerts when a crashed process stops reporting.

- **Worker contact**: no successful read of RelayDesk for 5 minutes, at any hour. This is also when the dashboard calls the feed stale.
- **Ingest freshness**: no new event for 60 minutes of market hours. A quiet room can trip this one, so the threshold is tuned after a week of RelayDesk data.
- **Ingest gap**: any gap row nobody has acknowledged. #30 has no alert for a one-off event yet.

### Where this is built

**In a new private repo named `callout-trader`, and only there.** The owner decided this on 2026-12-29. The file list and the order of work are in the bootstrap plan ([#24](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/24)).

- **This repo gets none of it**: no RelayDesk ingest, no per-account work and no crash fixes. The faults described under [One work item per account](#one-work-item-per-account) stay in its trader.
- **The fixes land before the first live order.** The copied trader brings the same faults with it.
- **The database starts empty**, with #23's files as its first migrations. No users, trades, Callers or Following lists are carried over. Users sign in, connect their broker and choose Callers again.
- **Not copied**: the Listener, `messages`, this repo's migrations, and ADR 0001 and 0002. Jev and the LLM parser come with the first copy, because the trader imports them, and are deleted before the worker is added.
- **RelayDesk code** (sign-in, worker and mapper) lives in `server/src/relaydesk/`.
- **One trader per broker account.** The new trader has no record of what this repo bought, so it cannot copy an exit or run own targets for it. Max Loss is different: it reads positions from the broker, so two traders on one account could both sell the same position. An account goes live in `callout-trader` only after its positions from this repo are closed and this repo has stopped trading it.

### Go-live gate

This gate blocks **live orders**, not code. #25 tracks the evidence; each row needs a pass there.

| Check | Needed | If it fails |
| --- | --- | --- |
| Coverage | Every entry visible in RelayDesk reaches us within two minutes | No-go: there is no second source |
| Entries | Each one maps fully or is refused with a reason. Any size in the alert is ignored. | Those callouts are skipped |
| Averages | An Average can be told apart from a new entry | Owner decides; see Open questions |
| Exits | Trims and Sells arrive in a form we can map | Own exits only: `exitMode: 'ladder'` **and** Max Loss on every account. The ladder alone never closes a loser. This changes the product, so the owner decides. |
| Stability | One permanent id per event, and entries don't change after they appear | Build a compound id; decide how to treat edits |
| Caller identity | One RelayDesk signal is one Caller | Map signals to Callers by hand |
| Auth and rate limits | A full session with unattended refresh and no `429` | Not suitable for 24/5 |
| Permission | Covers automatic trading, other users' accounts and the community's callouts | No-go for whatever it does not cover |

## Testing Decisions

- Tests assert external behavior only: payloads in, trades and DB writes out, never internal call order.
- **Captures are never committed, in whole or in part, sanitized or not.** Captures hold paid-room content, and the rule applies in the new repo even though it is private. Fixtures use invented values in shapes that were actually observed. A shape nobody has observed, such as an exit, gets no fixture file; a test that needs one builds it inline and says it is a guess.
- **Mapper seam**: one test per row of the judging table. A priced entry gives the expected limit buy; an entry with a null or absent price gives a `callout` marked `unpriced` (`missing_price` until the switch), and an unreadable one gives `invalid_alert`; unknown extra fields are tolerated.
- **Ingest seam**: the same item read twice gives one event. A WebSocket signal causes a read and stores nothing itself. After an outage longer than 24 hours, either every event since the last one stored is read, or a gap row is saved, the operator is alerted and holders get a notice. A crash between the gap and the events after it loses neither. An alert that is hours old but new to us is never bought.
- **Who trades**: one test per cell of the table, through the pipeline with a fake broker. Include an unfollowed account that holds a purchase, one whose position was closed in the broker's app, and two Callers in the same contract.
- **Per broker account**: one login with two brokers and one callout. One follows the Caller and buys, the other doesn't and gets no trade. With both following, each uses its own size, limits and no-price setting. With one broker hung, the other still submits on time.
- **Size**: the same entry with and without a share count, contract count or dollar amount buys the same quantity.
- **No-price seam**: one unpriced event, one account with the setting off and one with it on, gives one skip and one limit buy within that account's slippage. No quote, a zero quote and a failed quote read each send nothing, on arrival and on approval. After rounding, in either adapter, the limit is never above the maximum and never below the quote; when no price step fits between them, nothing is sent.
- **No unbounded buy**: hand `submitOrder` a market buy and a limit buy with no price, and insert both as trades. Every one is refused and the fake broker receives nothing.
- **Crash seam**: stop the trader at each point — before the transaction commits, after planning, after some accounts finish, after the order is recorded, and after the broker accepts it. After a restart every account has exactly one outcome, and the fake broker has received at most one order per account.
- **Verdict seam**: the verdict can't be saved. No order is sent, and once the database is back each account gets exactly one.
- **Fill seam**: one test per row of the fill table, including a buy that fills while it is being cancelled.
- **Two sales at once**: a copied exit, an own target and an approval for the same contracts, run together many times, never send more than the account holds.
- **Max Loss seam**: with a lock held, with the links refused and with the database down, it still sells once, logs the missing record and saves it later. A restart in between does not sell twice.
- **Isolation seam**: one account's broker never answers. The other accounts submit within the target, on this event and on the next one.
- **Unknown answer**: the broker accepts an order but the response is lost. It is found by its id and recorded, not sent again.
- **Late seam**: a late buy never reaches the broker. A late exit becomes a waiting sale for holders, including on an `immediate` account, one that unfollowed and one whose broker is disconnected. An exit that ages past two minutes while retrying does the same. Approving after a partial close sells only what remains.
- **No model calls**: no Jev or LLM call happens in any of these cases.
- Parity with the Listener is not tested, because the Listener can no longer run.

## Out of Scope

- Any change to this repo's trader, database or deployment, and moving its data to the new repo.
- The Discord Listener, `messages` as a queue, and the webhook resender.
- Jev or LLM parsing in this path, including a text fallback for incomplete alerts.
- Dual-source ingest and dedupe against Discord.
- Rebuilding RelayDesk, or a bot builder of any kind.
- Exporting RelayDesk signals to third parties, and outbound webhooks of our own.
- Stock callouts. RelayDesk's are options only; the stock rules above exist so that a stock exit could not be missed if one ever came.
- Dashboard layout and components, and the per-Caller settings form (spec 0003).

## Further Notes

**Open questions for the owner:**

- **Should a slightly late exit sell by itself?** This spec always asks. The alternative is to sell automatically up to a set age, such as 15 minutes: fewer stranded positions while the user is away, at a price further from the Caller's.
- **How does a user hear about a late exit with the dashboard closed?** Notifications outside the browser are out of scope in spec 0003, so as specified they would not. Max Loss, if set, is the only protection until one exists.
- **What if an Average looks like an entry?** No known field marks one. Suggested until a capture settles it: a repeat entry from the same Caller in a contract the account still holds from them waits for approval.
- **Is 90 days right for raw events, and what is deleted if permission ends?** Suggested: stop the worker, delete every `raw` payload, and keep our own trades and verdicts.

**Known limits:**

- **Edits are not seen.** The first version of an event wins. Whether RelayDesk changes an entry's contract or price after posting it must be answered before live trading.
- **Lottos are not marked**, so `allowLottoTrades` cannot be enforced on this path.
- **RelayDesk is a single point of failure.** If it is down, nothing new arrives, exits included. Own targets and Max Loss don't depend on it.

**Terms and permission** are tracked in #25. Confirm the scope in the gate above before live orders.

**Capture tooling** is the research listener in [#27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27), and the rules for handling captures are in [#19](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/19). Capture output holds session tokens and other people's messages.
