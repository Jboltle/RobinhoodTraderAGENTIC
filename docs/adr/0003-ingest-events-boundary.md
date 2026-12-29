# `ingest_events` as the ingest boundary for RelayDesk

Status: proposed. On Dec 29, 2026 the owner decided that the RelayDesk version
is built in a new private repo, and this ADR applies there. The trader in this
repo is not changing: [ADR-0001](0001-database-as-integration-boundary.md) and
[ADR-0002](0002-jev-decides-the-action.md) still govern it. "Today" below means
this repo's trader, which the new one is ported from.

The Discord user token behind the Listener was invalidated, so nothing writes
`messages` any more. The same room's callouts still reach us through
RelayDesk, already structured. RelayDesk becomes the only source.

We keep ADR-0001's rule, that the database is the entire interface between
capture and trading, and replace the table it runs through. A RelayDesk worker
stores what it reads in `ingest_events` and never judges or trades. The trader
judges each event once, in `ingest_verdicts`, then works through it one account
at a time. The new repo starts from an empty database with no `messages` table,
no Listener and no history copied over.

The full behavior is in the ingest spec,
[#18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18). The schema is
in [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23), the worker
in [#31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31), and the
payload's fields in
[#26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26).

| Table | Written by | Holds |
| --- | --- | --- |
| `ingest_events` | Worker, insert only | `external_id` (unique), `occurred_at`, `caller_id`, a caller label, `raw` |
| `callers` | Worker | One row per Caller under our own id, with RelayDesk's `signalId` beside it |
| `ingest_verdicts` | A trigger opens it with the event; then the trader | The claim, `disposition`, `code`, `reason`, `parse` (a Callout), `processed_at` |
| Account work (new, not in #23 yet) | Trader | One row per account per event: state, attempts, last error |
| `trades`, `exit_lots` | Trader | One decision per account per event, and the purchases each sell closes |

## Capture

- **The activity feed is the only source of rows.** The worker reads
  `GET /api/activity` every 30 seconds. A WebSocket frame only makes it read
  sooner and is never stored, so there is one id per event: the activity
  item's `id`, inserted with `ON CONFLICT (external_id) DO NOTHING`.
- **Every event type is stored**, readable or not. Whether it is tradeable is
  the trader's decision. An item without an id is logged and not stored.
- **`occurred_at` is RelayDesk's time, never ours.** If it is unreadable it
  stays null and the event is judged `failed`, because its age is unknown.

## Judging

- **The mapper is structured and fails closed.** A validated alert becomes a
  Callout with no Jev or LLM call. Anything else is `not_callout`, or `failed`
  with a code. Neither trades, and an unrecognized payload is never assumed to
  be an entry.
- **Age is checked after mapping, and matters differently for each side.** An
  event is late once it is more than two minutes old.
  - A late buy is `missed` and never bought.
  - A late trim or sell stays a `callout`. For each account that copies exits
    and still holds something bought from that Caller, it becomes a sale
    waiting for the user's approval, whatever their execution mode. It cannot
    be `missed`, because a `missed` verdict stores no `parse`, so the contract
    to sell would be lost.
- **Judging makes no broker calls.** Today's price check runs before fan-out
  and can hold up every later callout while a broker session stalls. It moves
  into each account's work.
- **The verdict and the work it creates are one transaction.** It writes the
  disposition, one work row for every account in scope, and `processed_at`. A
  crash before the commit leaves nothing behind, so judging again is safe. A
  crash after it loses no account. If the write fails, nothing trades.
- **Following decides who buys, holding decides who sells.** A buy is in scope
  for accounts that follow the Caller. A trim or sell is also in scope for
  accounts that still hold something bought from them.

## Trading, per account

- **Accounts do not wait for each other.** The trader judges the next event
  without waiting for any account to finish. Accounts run at the same time, up
  to a limit per broker, and every broker call has a timeout. One account's
  own work runs one at a time, in event order.
- **Retries belong to the account.** A failure before the order is recorded,
  such as a broker that is down, retries that account's row only. Age is
  checked again just before sending, so work that turns late while retrying
  follows the late rules above. An exit that arrives while its entry is still
  waiting cancels the entry.
- **The row is saved before the order is sent.** The trader:
  1. commits the `trades` row, with its `exit_lots` for a sell and an order id
     we generate;
  2. sends the order only if its own insert created that row, passing our
     order id to the broker;
  3. updates the row with the broker's answer.

  An approval does the same: it cuts the quantity to what is still open and
  held, changes the row from waiting to sent, and only the request that made
  the change sends the order. A late sale also gets a new price, never the old
  exit's limit.
- **An order with an unknown outcome is never sent again.** After a crash or a
  timeout between steps 1 and 3, the row says sent but has no broker answer.
  It counts as a working order while the trader looks it up at the broker by
  our order id. If that does not settle it, the user is told to check.
- **Own-target and Max Loss sells follow the same rules**, keyed by
  `system_key` instead of an event.

Saving first is what prevents a double order. The unique index on account and
event does not do it alone: today the order goes out first, so a second run
sends a second order and the index only drops its record.

## Considered options

- **Write RelayDesk events into `messages`.** Least code, but its key is a
  Discord snowflake, its columns describe a Discord post, and its rows exist
  to be parsed as text.
- **Verdict on the event row, as `messages` has now.** One table fewer. Split,
  the captured event is never updated and can be judged again from `raw`.
- **Mark late exits `missed`, like late buys.** This is what the poller does
  now. The user keeps a position its Caller has left, and we keep no contract
  to offer for sale.
- **Migrate this repo in place**, as
  [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) drafted.
  The owner chose a new repo instead.
- **One processed mark per event, finished after a crash without fanning out
  again.** Also what the poller does now. It avoids double orders by
  dropping every account not yet reached, so an exit can leave them holding.
- **Store WebSocket frames too.** Faster by one request, but no frame has been
  captured, and a different id on it would queue one callout twice.

## Consequences

- A crash between saving and sending loses that one order instead of risking
  two. The row shows it, and a lost exit comes back as a sale waiting for
  approval.
- Code that treats a trade without a broker order id as never sent, such as
  the lot and open-order reads, has to change.
- #23 needs three changes: the account work table; `processed_at` meaning
  "work recorded" rather than "fan-out finished", which replaces step 3 of its
  README; and saving before sending for buys as well as sells.
- With polling alone a callout can be 30 seconds old before we see it.
- After downtime, late buys land as `missed` and late exits wait for approval.
  Nothing late trades on its own, so an exit can sit until the user acts.
- #31 reads back 24 hours at most. An exit from a longer outage would never
  reach us, so #18 asks for a read back to the last stored event, or a recorded
  gap that holders are told about.
- RelayDesk is a single point of failure. Alerts on stale ingest and on worker
  health are part of this design.
- The worker only reads from RelayDesk, and the dashboard never calls it.
- `raw` holds the Caller's own words. List queries leave it out.

## Before live trading

Capture has shown usable entries, and no exit. These need an answer first:

1. **Exits.** The one message seen about an open position has no symbol or
   contract. Either exits turn out to be readable, or the owner accepts own
   exits only, meaning the trim ladder plus Max Loss.
2. **Averages.** Nothing seen separates one from a new entry, and an Average
   must never be copied.
3. **Ids.** Does an exit get its own `id`? If it reuses the entry's, it is
   dropped as a duplicate and `external_id` must become a compound key.
4. **Edits.** The first write wins. Does an entry's contract or price ever
   change under the same `id`?
5. **Callers.** Is one `signalId` always one person? No Discord author id has
   been seen.
6. **Delay.** Do callouts arrive well inside two minutes, and is
   `occurredAt` the time of the post?

The owner also decides how long events are kept. Proposed: after 90 days,
delete events that no trade or open notice refers to. #23 already refuses to
delete an event that has a trade.
