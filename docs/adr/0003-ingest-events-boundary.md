# `ingest_events` as the ingest boundary for RelayDesk

Status: proposed. The RelayDesk version is built in this repo, on the branch
`relaydesk`, and runs in its own Railway environment, `callout-trader` (owner's
decision, Dec 29, 2026). This ADR applies there. The live trader, on `main`,
does not change until the switch to the new version:
[ADR-0001](0001-database-as-integration-boundary.md) and
[ADR-0002](0002-jev-decides-the-action.md) still govern it. "Today" below means
that trader.

The Discord user token behind the Listener was invalidated, so nothing writes
`messages` any more. The same room's callouts still reach us through
RelayDesk, entries in fixed fields and exits as text. RelayDesk becomes the only
source.

We keep ADR-0001's rule, that the database is the entire interface between
capture and trading, and replace the table it runs through. A RelayDesk worker
stores what it reads in `ingest_events` and never judges or trades. The trader
judges each event once, in `ingest_verdicts`, then works through it one account
at a time. The `callout-trader` environment starts from an empty database with
no `messages` table, no Listener and no history copied over.

**An account here is one connected broker account, not a login.** A login with
two brokers has two accounts. Each has its own Following and its own full set of
rules, and what one bought never sells on the other.

The full behavior is in the ingest spec,
[#18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18). The schema is
in [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23), the worker
in [#31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31), and the
payload's fields in
[#26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26).

| Table | Written by | Holds |
| --- | --- | --- |
| `ingest_events` | Worker, insert only | `external_id` (unique), `occurred_at`, `caller_id`, a caller label, `raw` |
| `callers` | Worker | One row per Caller, under our own id |
| `caller_signals` | Worker | One row per RelayDesk feed (`signalId`): its Caller, risk label, and whether it is a test feed |
| `ingest_gaps` | Worker | Start, end and reason of a stretch it could not read |
| `ingest_verdicts` | A trigger opens it with the event; then the trader | The claim, `disposition`, `code`, `reason`, `parse` (a Callout), `ticker`, `exit_contract`, `processed_at`, `acknowledged_at` |
| `account_work` | Trader | One row per account per event: state, claim, attempts, last error |
| `trades`, `exit_lots` | Trader | One decision per account per event, and the purchases each sell closes |
| `caller_trims` | Trader | What each trim message sold on each account, so that no message trims twice |
| `caller_positions` | Trader | The fraction of a contract carried to a position's next trim |

## Capture

- **The activity feed is the only source of rows.** Every row comes from
  `GET /api/activity`. A WebSocket frame only tells the worker to fetch and is
  never stored, so there is one id per event: the activity item's `id`, inserted
  with `ON CONFLICT (external_id) DO NOTHING`.
- **The worker listens, and checks as well** (owner's decision, Dec 29, 2026).
  It fetches as soon as a signal frame arrives on RelayDesk's socket, after each
  reconnect, and every 5 seconds in market hours.
  - The check is there because the socket seems to announce only callouts that
    one of the account's bots follows, and no Caller's exit was found on it.
    **That pattern is likely, not proven**: it rests on 40 minutes and three
    signal frames. A full-day listening test runs on Dec 30.
  - The check is temporary. A push of every item from RelayDesk replaces it.
- **What triggers a fetch is separate from fetching and saving.** A frame, a
  reconnect, the check and a later push all start the same fetch, which knows
  nothing about its cause. Replacing the check then changes only the trigger.
- **After an outage the worker stores the newest events first**, then reads back
  to the last one stored before it, however long ago that was. Only the very
  first run is limited to 24 hours. The missed period is recorded before any
  newer event is stored, so a crash cannot hide it. A stretch that cannot be
  read is saved as a gap. A gap alerts the operator, and accounts holding a
  purchase that copies exits are told that calls were not seen.
- **The worker wakes the trader with `pg_notify`**, in the same transaction as
  the rows. The rows are the queue and the trader also polls, so a lost
  notification costs only time.
- **Every event type is stored**, readable or not. Whether it is tradeable is
  the trader's decision. An item without an id is logged and not stored.
- **`occurred_at` is RelayDesk's time, never ours.** If it is unreadable it
  stays null and the event is judged `failed`, because its age is unknown. A
  time more than a minute in the future is `failed` too.

## Judging

- **The mapper follows fixed rules and fails closed.** It makes no Jev or LLM
  call. An entry comes only from fixed fields, a trim or exit only from message
  text, because RelayDesk has no fields for one. Anything else is `not_callout`,
  or `failed` with a code. Neither trades, and an unrecognized payload is never
  assumed to be an entry.
- **An entry that states no price is a `callout` marked `unpriced`.** The
  verdict is shared by every account, so it records what the alert said and
  each account decides what to do about it. A price that is present but
  unreadable, zero or negative is `failed`. No mapped callout may reach the
  trader until all three checks against a buy without a price are in: the stored
  Callout, `submitOrder` and the database.
- **An exit is copied from the message text when it is clear which trade it
  means** (owner's decision, Dec 29, 2026). The message has to announce a trim
  or an exit, and name one of these:
  - the full contract: ticker, strike, call or put, and expiration; or
  - a ticker in which that Caller has **exactly one open trade**, with nothing
    in the message that contradicts it.

  It is then a `callout`, a Trim or a Sell, that names the contract, so every
  account sells the same one. No approval is needed, unless the account asks
  before every trade, the exit is late, or the market is closed.
- **An open trade here is the Caller's, not the user's**: a contract that any of
  their feeds entered, that has not expired, and that no Sell has closed since.
  The trader looks it up in the transaction that writes the verdict.
- **A ticker alone sells nothing while a trade may be missing from our
  records.** This is a default: the owner was told on Dec 29, 2026, hasn't
  objected and can still change it. It applies:
  - during a catch-up;
  - while a gap is unacknowledged;
  - while an earlier event of that Caller is unjudged; or
  - while the operator still has to check an entry that nobody could buy and
    that may be in that ticker. #18 lists the eight codes that count, under
    "Entries the operator has to check". One is `refused_by_database`, an event
    that Postgres could not store. The operator is alerted about each one, and
    acknowledging it ends both the alert and the flagging.
  - An entry flags only exits posted at the same time or later, unless its date
    can't be trusted: `invalid_time`, `refused_by_database`, no readable time,
    or more than a minute after we received it. It then flags every exit in its
    ticker. An event of that Caller that has no verdict yet does the same.
- **"Sold X of Y" is a running total, not the size of the latest sale.**
  Compared with the highest total so far in that trade, it only shows whether
  the Caller sold something new:
  - X equal to Y is always a Sell, and a higher X is one trim;
  - the same X sells nothing, even if Y grew, and is `not_callout`;
  - an X or Y that went down, or an X above Y, is `failed` with
    `exit_unmatched`.

  Cards are compared in the order they were posted. One posted before a card
  already judged trims nothing.
- **Any other message that may be an exit sells nothing.** It is `failed` with
  `exit_unmatched`, and accounts get a notice to check it. Only the user's press
  then sells. Who gets the notice is a default. The owner was told about it on
  Dec 29, 2026 and hasn't objected:
  - If the message has a ticker we can read, only accounts holding a purchase in
    that ticker, from that Caller, that copies their exits.
  - If it has none, every account holding any purchase from that Caller that
    copies their exits.
  - Either way, only purchases called before the message count.
- **Age is checked after mapping, and matters differently for each side.** An
  event is late once it is more than two minutes old.
  - A late buy is `missed` and never bought.
  - A late trim or sell always asks first (owner's decision, Dec 29, 2026). It
    stays a `callout`. For each account still holding a purchase from that
    Caller that copies exits, it becomes a sale waiting for the user's approval,
    whatever their execution mode. It cannot be `missed`, because a `missed`
    verdict stores no `parse`, so the contract to sell would be lost.
- **Judging makes no broker calls.** Today's price check runs before fan-out
  and can hold up every later callout while a broker session stalls. It moves
  into each account's work.
- **Prices come only from the account's own broker**, never through another
  user's login. This is a default: the owner was told on Dec 29, 2026, hasn't
  replied yet and can still change it. If that broker gives no price, an entry
  with a stated price is still bought, at that price at most and marked as not
  checked. One without isn't bought.
- **The verdict and the work it creates are one transaction.** It writes the
  disposition, one work row for every account in scope, and `processed_at`. A
  crash before the commit leaves nothing behind, so judging again is safe. A
  crash after it loses no account. If the write fails, nothing trades.
- **An item nobody can trade gets one record, its verdict.** `not_callout`,
  `failed` and an entry that is late when judged create no work rows, however
  many accounts follow the Caller.
- **Following decides who buys, holding decides who sells.** A buy is in scope
  for accounts that follow the Caller. A trim or sell is also in scope for
  accounts that still hold something bought from them. A buy whose order has not
  ended counts as held, even if nothing is recorded as filled.
- **Both go by Caller, not by feed.** One Caller can have several `signalId`s,
  and their messages arrive under only one of them. Following covers all their
  feeds, as the owner decided.
- **We group feeds into Callers by name**, leaving out the risk label. This is
  our choice, because the alerts don't say which feeds belong together.
  RelayDesk's own feed list links 39 of its 47 feeds, and those links give the
  same groups. The other 8 have only a name. The operator is told about each new
  feed and can move it, because a wrong group can miss exits or match them to
  another Caller's trades.
- **What has no Caller never trades**, and the operator is alerted unless it is
  a test feed:
  - A feed with a test name from the start has no Caller. One that is renamed to
    a test name later keeps its Caller: its exits go on, its buys are blocked.
    This is a default too. The owner was told on Dec 29, 2026 and hasn't
    objected.
  - An entry that doesn't name its feed is `failed` with `missing_caller`.
  - An exit from a feed we don't know yet is `failed` with `exit_unmatched`.
    Once the feed gets its Caller, holders get the notice to check it.
- **Whether an exit is copied is decided per purchase**, when the account's work
  runs. A purchase follows the Caller's exits, its own, or both, where whichever
  comes first sells. The choice is looked up in `trades.exit_rules`, then
  `caller_settings`, then `accounts`, all read in one database snapshot, so a
  settings change is seen whole or not at all.

## Trading, per account

- **Accounts do not wait for each other.** The trader judges the next event
  without waiting for any account to finish. Accounts run at the same time.
  Each broker has its own limit on how many, so an outage at one cannot use up
  another's places, and every broker call has a timeout. One account's own work
  runs one at a time, in event order.
- **Only the account's settings decide how much an entry buys.** A share count,
  contract count or dollar amount in the alert is ignored.
- **Every trim sells the user's own % of what is left of the whole position, and
  never its last contract** (owner's decision, Dec 29, 2026). The position is
  every buy of one contract from one Caller on one account, so one contract
  stays in total, not one per purchase. It stays until the Caller is fully out,
  an own exit or Max Loss fires, or the user closes it.
  - The % is `closeOrTrimPct`. It applies to automatic "Close or trim" updates
    and to the Caller's own trims alike. It has no default, and an account that
    copies exits needs it before it can trade.
  - A number in the message, such as "Sold 2 of 10", never sets a trim's size.
  - What is left is worked out while all of the position's purchases are locked,
    less every sale that is sending, working or unanswered. Two quick updates
    therefore never count the same contracts twice.
  - A trim that waits for approval keeps its % and `held_before`: what was open
    when it was worked out, less what the waiting trims before it ask for. A
    trim that sells at once subtracts nothing for the waiting ones. Contracts
    that fill later never raise a waiting trim's share.
  - #18 has the rest, under "How much a trim sells": fractions, waiting trims
    and trims beside other exits.
- **An automatic "Close or trim" update never stops a buy** (owner's decision,
  Dec 29, 2026). It trims only what has filled, and the rest of the buy keeps
  working at its price limit. With nothing filled, it does nothing. What fills
  later isn't trimmed for that update. The Caller's own trim cancels the
  unfilled rest, and a Sell always does.
- **A sale beside a working buy is a limit sale**, one price step above the
  highest limit of the account's working buys of that contract. Alpaca's docs
  say it refuses a market sale there. A paper test has to confirm it for
  options.
  - What a trim's sale has not sold after 10 seconds is cancelled, also after a
    restart. The time counts from saving it, or from its approval.
  - If the broker refuses an update's sale, that update is over and isn't
    repeated. Its work row doesn't wait for the buy to end, so a Sell right
    after it isn't held up.
- **An unpriced entry is skipped unless the account turned it on.**
  - Off, the default: `risk_rejected` with `no_stated_price`.
  - On: a limit buy at the live price plus at most the account's `slippagePct`,
    rounded down to the contract's price step. With no usable quote, or when
    the rounded limit falls below the quote, `risk_rejected` with `no_quote`.
  - On, and the account asks first: with no quote the buy still waits, without a
    size or limit. It can't be approved until there is a live price.
- **No entry is ever a market order.** The Callout schema has no market buys,
  and accepts a missing price only when it is marked `unpriced`. The last step
  before the broker (`submitOrder`) and a database check then each refuse a buy
  without a positive limit price.
- **Retries belong to the account.** A failure before the order is recorded,
  such as a broker that is down, retries that account's row only. Age is
  checked again just before sending, so work that turns late while retrying
  follows the late rules above. A Sell that arrives while its entry is still
  waiting cancels the entry, whatever the exit choice.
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
- **The trader never resends an order with an unknown outcome by itself**,
  except for [Max Loss](#max-loss-is-the-exception). After a crash or a timeout
  between steps 1 and 3, the row says sent but has no broker answer. It counts
  as a working order while the trader looks for it at the broker.
  - Alpaca can look an order up by our id. The Robinhood adapter cannot, so
    there it is matched by contract, side, quantity and limit price, if exactly
    one order fits and it was created within 30 seconds of sending.
  - "Not found" counts only after two good reads, both at least 30 seconds after
    sending, because an order can take time to show up.
  - "This id was already used" means the order arrived, not that it failed.
  - A broker adapter sends an order once per call, buys included, and reports a
    timeout or an answer it can't read as unknown. If it resent by itself, a
    later refusal could hide a first order that arrived.
  - If none of this settles it, the user is told to check.
- **A buy that seems never to have arrived stays open as "not found"** (owner's
  decision, Dec 29, 2026), until the broker shows it or the contract expires. It
  is never sent again. If it turns up, it becomes an ordinary purchase with its
  exits. #18 has the steps, under "A buy that arrives late".
- **A sale that seems never to have arrived waits for approval as the same
  sale.** Its first order may still arrive, for example from a trader that froze
  before sending. So until the broker shows that order, or clearly refused it:
  - Approving sends it with the **same order id**, at a new price and never for
    more than the first attempt. If the id was already used, the first order
    arrived: the trader follows that one, with its quantity and price.
  - Its contracts **stay taken**, unlike those of a sale that was never sent.
    The row stays `sending`, so no other exit can sell them under another id.
    Only Max Loss can take the sale over, with the same id.
  - Rejecting it sends nothing, and does not free the contracts either.
  - A new id is allowed only once the broker shows the first order ended with
    contracts left, or clearly refused it.
- **Every sale but Max Loss reserves its contracts first.** Copied exits, own
  exits, buttons and approved sales can reach for the same contracts. In step 1
  the trader locks the purchases, works out what is still open, then saves the
  sale and commits. A sale that is sending, working or filled counts as sold,
  even with no broker order id yet. No lock is held during a broker call.
- **"Nothing to sell" is never concluded from our records alone.** Fills reach
  us late. An exit first reads each unsettled purchase from the broker, and its
  work row stays open until every one is settled or "not found".
- **A cancel is only a request.** The buy an exit wants to cancel may refuse, or
  fill meanwhile. The result is read from the order itself. The exit sells what
  has filled. After a Trim, what fills later joins what is left, for the next
  trim. After a Sell it is sold too. Whatever a Sell has not sold after two
  minutes becomes a sale waiting for approval, one for each purchase. #18 has
  the table, under "When the buy has to be cancelled".
- **When several exits fire at once, the first to reserve the contracts sells
  them**, and the next is sized from what is left. An exit that closes the whole
  purchase, such as a stop or a Caller's Sell, first cancels an unfilled limit
  sale to take its contracts back. Targets and trims never do. #18 has the
  rules, under "When several exits fire at once".
- **An exit that closes a purchase first cancels all our working buys of that
  contract, for any Caller**, because any of them can block the sale. That
  covers a Caller's Sell, every stop, the time and end-of-day closes, the Close
  button and Max Loss.
  - It still sells only its own purchase. What another Caller's buy has filled
    stays, with its own exits.
  - With nothing to sell, it leaves other Callers' buys alone.
  - It waits once for all the cancels, up to 10 seconds, or 5 for Max Loss.
- **A buy the user placed at the broker is never cancelled.** An exit that
  closes a purchase and is blocked by one keeps trying, with one alert:
  - Its limit sale one step above that buy stays open while the buy works. When
    the buy ends, that sale is cancelled, and what is left goes out as a market
    sale only once the cancel has ended.
  - If the broker refuses, it tries again at every check, each time with a new
    number in its key. Max Loss, stops and timed closes try while they are still
    due, Close until everything is sold or the market closes, and a Caller's
    Sell for two minutes.
  - A limit sale of a stop or Max Loss that is already placed stays if the price
    recovers.
  - Closing exits leave each other's limit sale above that buy alone.
  - All of this ends at the market close. The next session checks the exit
    again and sells only if it is still due. If Close, or a Sell the
    user approved, was blocked until then, a notice stays that the contracts are
    still held.

  Both of these rules are our defaults, not the owner's decisions. He was told
  on Dec 29, 2026 and can still change them.
- **Contracts without a recorded purchase are sized in a fixed read order**, for
  the Close and Trim buttons and Max Loss:
  1. Note our buys and sales of that contract, and read the open orders. A sale
     of ours that filled in the last 30 seconds still counts, because the
     position may not show it yet. The 30 seconds are our own number until a
     broker test confirms it.
  2. Read the broker's position, then our buys' fills. The other way round, a
     contract that fills in between would be sold as nobody's.
  3. Lock the account and read our rows again. If something else was saved since
     step 1, start again.
  4. Save the sale, then read our rows once more before sending. If there is a
     sale this one didn't count, a button sends nothing and its sale ends as
     `execution_failed`. Max Loss sends only what is left.

  The sale lists every buy whose fill was read, also one read as 0, in
  `countedPurchaseIds`. It is never linked to those buys.
- **A purchase's own exits follow the same rules**, keyed by `system_key`
  instead of an event.

### Max Loss is the exception

Max Loss protects the account, so nothing may block it, including our own
database.

- **It waits for nobody.** It skips the account's queue and can take over from
  any other sale. It works per purchase: it cancels that purchase's unfilled
  limit sales and our working buys of the contract, waits at most 5 seconds,
  then sells what is free whatever became of the cancels. It leaves alone a
  closing limit sale beside the user's own buy.
- **It sells only what is free**: never more than is still open of the purchase,
  nor more than the broker's position less what working sales could still sell.
  If the position can't be read it sells nothing, alerts and tries again.
- **For contracts without a recorded purchase it doesn't lock the account.** If
  our rows changed while it was reading, it reads everything once more, then
  sells the lower of the two numbers.
  - A buy saved during its last read is subtracted at its full ordered quantity.
    It goes on `countedPurchaseIds` although its fill was not read.
  - If the second reading fails, it sells the first number, less any buy saved
    since. If one buy's fill can't be read, it uses the recorded fill and leaves
    that buy off the list.
  - If its look after saving leaves nothing to send, the sale is saved as
    `execution_failed` with code `never_sent` and holds no contracts. The next
    check sends it under the same id if Max Loss is still due, after reading
    everything again, and never for more than before. It looks once more after
    that save too. Only the trader whose save removes the mark sends it. Without
    the mark, its outcome counts as unknown. A sale that another trader has
    already sent never gets the mark.
- **Without a price it sells nothing.** After 2 minutes without one in market
  hours, the user is told once, with Close beside it. This is a default: the
  owner was told on Dec 29, 2026, hasn't replied yet and can still change it.
- **A missing record does not stop it.** It tries to save first, waiting only
  briefly for a lock. If that fails it saves without the purchase links. If the
  database can't answer at all, **it sells anyway**, alerts the operator and
  saves the record as soon as it can.
- **A record that already exists is an answer, not a failed save.** Two traders
  can overlap during a redeploy. If the `system_key` is taken, the other one is
  making this sale, so this one reads that row and follows its order. If the
  outcome of that order is unknown, it may retry with the same id, never a new
  one.

What prevents a double sale here is the order id, not our row. "The position is
still there and no sale is working" is not enough, because an order that timed
out can exist before the broker shows it.

- **The id can be worked out again without the record.** It is made from the
  account and the sale's `system_key`: purchase, trading day and a number that
  starts at 1.
- **After an unknown answer, a retry uses the same id** and never a larger
  quantity. "Already used" means the first order arrived, so Max Loss follows
  that one. This also covers another exit's sale whose outcome is unknown: Max
  Loss retries it with that sale's id.
- **The next number is used only when** the broker shows the last order ended
  with contracts still held, or clearly refused the first attempt. A refusal
  counts only if no attempt with that id had an unknown answer.
- **How soon it retries depends on the broker.** One proven to refuse a used id
  is retried at once. Until a test proves it, Max Loss waits 30 seconds and
  needs two good reads that show no such order and an unchanged position. If
  that broker can't list the orders either, there is no automatic retry and the
  user is alerted.

The id stops a repeat of the same sale, not a second sale with another id or one
that is too large. So two cases remain at every broker, both for contracts
without a recorded purchase:

- the database stops answering before Max Loss has seen a sale that the Close
  button saved at the same moment, so both can sell the same contracts;
- one of our buys' fills can't be read. If more has filled than we recorded, Max
  Loss can sell those contracts as nobody's.

The id helps only at a broker that refuses used ids, and none is proven yet.
Until one is, three more cases can sell twice:

- an order first shows up after the wait and the retry;
- two traders overlap while the database can't answer, so neither sees the
  other's record and both send;
- a trader freezes after saving its record and before sending, for longer than
  another one waits. The other retries, then the first wakes up and sends too.

An approved retry shares the first and third of these three.

Every sale is marked as closing a position. That should keep a second sale
within what the account holds, but it could take another purchase's contracts.

### Why saving first matters

For everything except Max Loss, saving first is what prevents a double order.
The unique index on account and event does not do it alone: today the order goes
out first, so a second run sends a second order and the index only drops its
record.

## Considered options

- **Write RelayDesk events into `messages`.** Least code, but its key is a
  Discord snowflake, its columns describe a Discord post, and its rows exist
  to be parsed as text.
- **Verdict on the event row, as `messages` has now.** One table fewer. Split,
  the captured payload is never changed and can be judged again. Only the
  event's Caller is filled in or corrected later, with its feed's.
- **Mark late exits `missed`, like late buys.** This is what the poller does
  now. The user keeps a position its Caller has left, and we keep no contract
  to offer for sale.
- **Judge an unpriced entry `failed` for everyone.** Simpler, but one shared
  verdict would then overrule the accounts that chose to buy.
- **Migrate the live trader's database in place**, as
  [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) drafted. The
  new version gets its own database instead, so the live trader keeps running
  until the switch and can be started again after it.
- **One processed mark per event, finished after a crash without fanning out
  again.** Also what the poller does now. It avoids double orders by
  dropping every account not yet reached, so an exit can leave them holding.
- **Store WebSocket signal frames too.** The 40 minutes captured on Dec 29 held
  three of them. None had a contract, price or Caller, so there was nothing to
  trade on, and none had the alert's id, so they could not be matched to it.
- **Never sell from message text, only show a notice.** Safest against a wrong
  sale, but RelayDesk sends exits in no other form, so none would be copied. The
  owner chose copying. In the capture, 86% of trims and exits name a contract
  the Caller had entered.
- **Let a model read the messages.** It would read more of the free text, but
  could also guess a contract. A message the fixed rules can't read opens a
  notice instead.
- **Rely on the socket alone.** No repeated requests, but a callout no bot
  follows would wait for the next frame or reconnect, and a silent socket looks
  the same as a quiet market.
- **Only check, every 30 seconds.** Simpler. The owner prefers listening, and 30
  seconds is slow for whatever the socket does not announce.
- **Give an approved retry a new order id.** If the first order then arrives,
  the broker sees two different orders and sells twice, even if it refuses used
  ids.
- **Reuse the id, but free the contracts while the sale waits.** Another exit
  could sell them under its own id, and then the first order arrives.

## Consequences

- If Max Loss sells without a record, our history is wrong until the record is
  saved. We accept that over an unprotected position.
- A crash between saving and sending loses that one order instead of risking
  two. The row shows it, and a lost exit comes back as a sale waiting for
  approval, under the same order id.
- Code that treats a trade without a broker order id as never sent, such as
  the lot and open-order reads, has to change.
- Both broker adapters have to accept an order id we saved. Today Robinhood's
  makes a random one inside the call and resends by itself after most errors,
  and Alpaca's sends no id.
- #23 has the tables and checks this needs. It is merged, as of `2e33d8d`. Its
  README still forbids every sale to go from `execution_failed` back to
  `sending`, so it needs the exception for `never_sent`.
- #21 reads trims and exits from messages. It is merged, but nothing calls the
  mapper yet.
- In market hours, a callout the socket doesn't announce waits up to 5 seconds
  for the next check, plus the fetch. Outside them a check runs every 4 minutes,
  which also keeps #30's alert for 5 minutes without a read quiet. #31 does
  both, as of `eea6ddc`.
- #31 stores no Caller yet, as of `eea6ddc`. Until it does, nothing it stores
  can be followed or sold.
- Not every exit is copied. #21 flags what it can't read completely, which is
  most exits written by hand: at `2d45398` it sold on 41 of the 96 captured. Its
  three stricter rules added since have not been run on the capture. A purchase
  on the Caller's exits alone then stays open until the user acts or Max Loss
  fires. So every live account needs a Max Loss, whatever its exit choice
  (owner's decision, Dec 29, 2026).
- One Caller's exit can stop another Caller's buy in the same contract. We
  accept a missed buy over an exit that can't get out.
- After downtime, late buys land as `missed` and late exits wait for approval.
  Nothing late trades on its own, so an exit can sit until the user acts.
- **An exit that needs an answer will also send a text message** (owner's
  decision, Dec 29, 2026): one when any sale for a Caller's exit starts waiting,
  late or not, and one when a "check if this was an exit" notice opens. It is
  built at the end, with the SMS for outage alerts. Until then only the
  dashboard shows it. Two details are our defaults, not the owner's decisions:
  - A sale that seems never to have arrived sends a text whatever it was for,
    the user's own exits included.
  - A notice that opens only because of a gap sends none, because no exit is
    known.
- New events don't wait for a catch-up, so they can be judged before older ones.
  That is why a ticker alone sells nothing until the catch-up is done.
- RelayDesk is a single point of failure. Alerts on stale ingest and on worker
  health are part of this design.
- The worker only reads from RelayDesk, and the dashboard never calls it.
- `raw` holds the Caller's own words. List queries leave it out.

## Before live trading

Capture has shown usable entries, and exits only as text. These need an answer
first:

1. **Exits.** All 3,870 messages about open positions in the capture are text,
   with no contract in a fixed field. A full session of messages, checked by
   hand, must show no sale of the wrong contract, and nothing read as an exit
   that wasn't one. If it fails, exits are not copied live, and every live
   account and open purchase needs own exits, or both.
2. **Averages.** No field separates one from a new entry, and an Average must
   never be copied. So a second entry from the same feed waits for approval
   while the account still holds that contract from it.
3. **Ids.** Does an exit get its own `id`? #31 stores one that reuses an entry's
   id as a second event, so that it isn't dropped as a duplicate.
4. **Edits.** The first write wins. Does an entry's contract or price ever
   change under the same `id`?
5. **Delay.** Do callouts arrive well inside two minutes, and is
   `occurredAt` the time of the post?
6. **Socket.** Does it announce every callout a bot follows, and does it ever
   announce others, or a Caller's exits? The Dec 30 test should show.

The brokers have to be tested too: whether each refuses a used id, also when two
orders with it arrive at the same moment, when the price differs, and on the
next trading day, because an approval can come that late. Also how long a new
order takes to show up, and whether it refuses to sell more than is held.
#18 lists the tests. Robinhood's need real orders, so the owner approves them
first.

## How long events are kept

Raw events are kept for 90 days. This is a default: the owner was told on
Dec 29, 2026 and hasn't objected. After that, an event is deleted unless:

- a trade uses it or an open notice refers to it;
- it is a "Sold X of Y" card and the Caller's trade is still open;
- it is an entry the operator still has to check; or
- it is an exit from an unknown feed, until the operator acknowledges it or the
  feed is known.

#23 already refuses to delete an event that has a trade. The `raw` of an event
that stays can be cleared, because what is still needed has its own column.
