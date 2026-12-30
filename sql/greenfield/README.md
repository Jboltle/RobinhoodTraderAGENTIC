# Greenfield schema (RelayDesk ingest)

The starting schema for RelayDesk ingest, for an empty database. Nothing in this repo applies it: load the files by hand. The trader signs people in, keeps accounts and settings, and saves trades here. It does not read `ingest_events` or the other RelayDesk tables yet.

**Do not move these files into `supabase/migrations/`.** `supabase start` and `supabase db push` run everything in that directory, and these files create tables that already exist there. There is no data migration from `messages`.

| File | Tables |
| --- | --- |
| `20261229200000_accounts.sql` | `users`, `accounts` |
| `20261229200100_callers.sql` | `callers`, `caller_signals` |
| `20261229200200_ingest.sql` | `ingest_events`, `ingest_verdicts`, `ingest_status`, `ingest_gaps` |
| `20261229200300_trades.sql` | `trades`, `exit_lots`, `caller_positions`, `caller_trims` |
| `20261229200400_account_work.sql` | `account_work`, `missed_exit_notices`, `missing_prices` |
| `20261229200500_settings.sql` | `caller_settings`, `settings_copies` |
| `20261229200600_broker_connect.sql` | `broker_connect_attempts` |
| `20261229200700_sign_in.sql` | `allowed_emails`, `user_passwords`, `sessions` |
| `20261229200800_caller_results.sql` | `callouts`, `callout_steps`, `viewer_closing_prices` |
| `20261229200900_access.sql` | none; takes table rights from Supabase's API roles. Keep it last |

Requires PostgreSQL 15 or later and no extensions. It works on plain Postgres and on Supabase.

An **account** is one connected brokerage account, never a login. One login can have several, at the same broker or different ones, and every rule belongs to the account. A second account at a broker needs its `external_account_id`, or the database cannot tell it from the first.

Users connect their own Robinhood or Alpaca login, stored encrypted in `credentials`. Set `is_paper` from what the broker answers, never from what the user says. A new account starts with `trading_enabled` off, which stops buys only. Turning it on needs `entry_pct`, `close_or_trim_pct` if a Caller's exits are copied, and on a live account a Max Loss.

## Max Loss comes first

Nothing in the schema refuses or holds up a Max Loss sale. The trader has to keep its side:

1. Save the row as `sending` with a `max-loss:` key and its links, using a short `lock_timeout`.
2. If that fails, save the row without links. It counts against the purchase in its key until the next Max Loss check links it, to that purchase and no other. Link it before changing its quantity.
3. If the database cannot answer at all, **sell anyway**, log an error, and save the record later. A refusal because the `system_key` or `client_order_id` exists is an answer: another trader is making this sale, so read its row and follow that order.

A bad link on a Max Loss sale is dropped with a warning. A Max Loss sale is counted like any other, so later sales see it, but it is never checked itself. `open_quantity` can be too high for a moment if its purchase was locked; saving the broker's answer corrects it.

When Max Loss takes over another exit's unanswered sale, it **updates that row** and reuses its order id. A second row for the same order is refused, and would count the contracts twice. The takeover clears `not_found_at` and sets `resent_at`, whether or not the user was asked about that sale or declined. Use a short `lock_timeout` here too, and leave `kind` and `exit_reason` alone until the broker has answered: changing `kind` waits for locked purchases, and a misspelled reason is refused.

**Max Loss also sets `resent_at` before it sends a sale of its own again.** Without it, another trader can't see that an order may exist, and could save the sale as [never sent](#a-max-loss-sale-that-was-never-sent).

**On contracts with no recorded purchase**, Max Loss sells the broker's position, less what our purchases still hold, less what working sales can still sell, less our own sales without an answer that belong to a purchase:

```sql
select client_order_id,
       greatest(order_number(order_payload, 'quantity'),
                (select sum(quantity) from exit_lots where exit_trade_id = s.id)) as quantity
  from trades s
 where account_id = $account and action = 'sell' and kind = 'sending'
   and order_payload ->> 'symbol' = $symbol
   and nullif(order_payload -> 'option', 'null') is not distinct from $option
   and (max_loss_purchase(system_key) is not null
        or exists (select from exit_lots where exit_trade_id = s.id));
```

`open_quantity` already counts those contracts as sold, while the broker still holds them. Without this, they look like nobody's, and Max Loss sells another Caller's contracts. Subtract each sale once: if the broker lists it as working, by its `client_order_id`, leave it out here. An unanswered sale of the unrecorded contracts themselves is sent again under its own id. If such a sale did fill, this sells too few until its answer is saved. If the broker cannot settle it, alert the user.

**Read the position before our buys' fills**, and save `countedPurchaseIds`, [as a Close button does](#contracts-without-a-recorded-purchase). That section also says how Max Loss does it without waiting.

Never let Max Loss wait for `peak_price` either. Save the peak in a statement of its own with a short `lock_timeout`, and judge Max Loss even if that fails.

Never lock a `trades` or `accounts` row with `for update`. Every new trade checks that its account and purchases exist, and waits for that lock. `for no key update` does not have this effect. **An `update` can take that same strong lock:** never put `id`, `account_id`, `ingest_event_id`, `system_key` or `client_order_id` in the `set` list of an update to `trades`, even with the same value.

**When a transaction locks an account and purchases, the account comes first**, with `for no key update`. Otherwise two transactions can deadlock. Try a transaction that ends in a deadlock once more. Max Loss never takes the account lock, and saving its sale doesn't wait for it. Any `update` of `accounts` does wait, so save a login that was renewed on the way to a Max Loss sale after that sale.

**When Max Loss gets no price for a contract in market hours**, the user is told once, after 2 minutes. `missing_prices` holds one row per account and contract, also for contracts with no recorded purchase:

1. On each check without a price, insert the row with `on conflict do nothing`. A restart then keeps the first `since`.
2. If `told_at` is empty and `since` is before today's open, set `since` to now. The hours when the market was closed don't count.
3. Tell the user if this returns a row, so that only one trader does:

```sql
update missing_prices set told_at = now()
 where id = $missing and told_at is null and since <= now() - interval '2 minutes'
returning 1;
```

4. Delete the row when a price comes back, nothing is held, or Max Loss no longer watches the contract.

Save all of this apart from any sale, with a short `lock_timeout`. Max Loss never waits for it.

## Flow

1. The RelayDesk worker saves [new signals](#callers-and-their-signals), then inserts into `ingest_events` with `on conflict (external_id) do nothing`. It sends `signal_id`; a trigger fills in `caller_id`. A trigger opens the pending `ingest_verdicts` row in the same transaction, and the worker wakes the trader there too, with `pg_notify` on `ingest_events_captured`. After every successful read it updates `ingest_status.last_checked_at`. It saves an `ingest_gaps` row *before* the events that follow the gap. A gap can be saved twice, by a restart or by two workers during a deploy, so this is an upsert. If the gap grew, the operator is alerted again:

```sql
insert into ingest_gaps (started_at, ended_at, reason) values ($from, $to, $reason)
on conflict (started_at) do update
   set ended_at = greatest(ingest_gaps.ended_at, excluded.ended_at),
       acknowledged_at = case when excluded.ended_at <= ingest_gaps.ended_at then ingest_gaps.acknowledged_at end;
```

2. The trader takes pending verdicts, oldest `occurred_at` first, and claims each one:

```sql
update ingest_verdicts
   set claimed_at = now(), claimed_by = $instance
 where ingest_event_id = $id
   and processed_at is null
   and (claimed_at is null or claimed_by = $instance or claimed_at < $stale_before)
returning 1;
```

3. It looks up the signal's `is_test`. On a [test signal](#callers-and-their-signals), an entry is `failed` with code `renamed_to_test` if the event has a Caller, and everything is `not_callout` if it has none. It maps the rest from `raw` to a Callout, then checks its age: the current time minus `occurred_at`, never `captured_at`, because the feed can return old alerts. A late buy is `missed`. A late trim or sell stays a `callout`.
4. **In one transaction** it saves the verdict, one `account_work` row per account in scope, any notices, and `processed_at`. Put `claimed_by = $instance` in the `where`, so a trader that lost its claim changes nothing. If this transaction fails, **nothing trades**, and the event is judged again. It **starts** with this statement, for every event, with nulls when there are no counts:

```sql
update ingest_events set sold_count = $sold, position_count = $of where id = $event returning caller_id;
```

It waits for a signal that is just getting its Caller, or being moved, and makes that wait for the verdict. Later in the transaction, the same update can deadlock with it. If it returns another Caller than the one the event was judged for, roll back and judge again. The exception is a possible exit judged without a Caller: it stays `exit_unmatched`, sells nothing, and its notices are opened below.

Last in this transaction, and in a savepoint, it saves the [Caller's result](#caller-results). A failure there never undoes the rest.

`processed_at` therefore means "planned", not "traded": an event is untouched or fully planned. `missed` needs a `reason`, and `failed` needs a `reason` and a `code`; the database refuses the verdict otherwise. An event that keeps failing must not stop the ones after it.

A buy with no stated price is a `callout` with no code, marked `unpriced` in `parse`. Each account then decides, by `buy_unpriced_callouts` and `slippage_pct`. If the broker gives no price either, an account that asks first saves it as `pending_approval` with `limitFromQuote` true, and `limitPrice` and `quantity` null. Approving at a live price sets both in the update that sets `sending`. The database refuses `sending` and `submitted` without either, so add the broker's answer to `order_payload` instead of replacing it. An account with `trading_enabled` off still gets a work row, and records the buy as `trading_off`.

**An exit we cannot match to one trade sells nothing and is never dropped.** Its verdict is `failed` with code `exit_unmatched` and a `reason`. In the same transaction, after saving the verdict, open the notices:

```sql
select open_missed_exit_notices($event);
```

It gives one notice to each account that holds a purchase in the ticker the exit names, from that Caller, that copies their exits and was called before the exit, or updates the open one. Everyone else sees the message only in Activity. If no ticker could be read, any of the Caller's purchases counts. Call it once per event, for every `failed` verdict on a possible exit, whatever its code: `exit_unmatched`, `unsupported_event` or `invalid_time`.

Save the contract the exit names in `exit_contract` with the verdict, before that call: `{"symbol": "SPY", "option": {"optionType": "call", "strike": 500, "expiration": "2027-01-15"}}`, with what could not be read left out. The notice shows it beside the contract the account holds, through `latest_event_id`, also once `raw` is cleared. Leave `ticker` empty on an exit, or it would flag later exits like an entry.

**A possible exit on a signal that has no Caller** has no holders to tell yet. It is `exit_unmatched`, whatever else is wrong with it, and is never judged again. Alert the operator until `acknowledged_at` is set, or the signal gets its row. When that row has a Caller, the database opens the notices in the same transaction. If the trader is saving the verdict at that moment, whichever commits second opens them, so call the function here too.

**An entry we could not read or did not buy for anyone may be the trade that a later exit means.** When its verdict is `failed`, the trader saves the item's `symbol` in `ticker`, trimmed and in capitals, or null if it is missing or blank. An exit that names only a ticker is flagged when this finds a row:

```sql
select 1 from ingest_verdicts v
  join ingest_events e on e.id = v.ingest_event_id
 where v.disposition = 'failed' and v.acknowledged_at is null
   and (v.code in ('missing_caller', 'missing_contract', 'unrecognized_entry', 'renamed_to_test',
                      'refused_by_database')
          and (v.ticker = $ticker or v.ticker is null)
        or v.code in ('invalid_alert', 'invalid_time', 'needs_correction') and v.ticker = $ticker)
   and (e.caller_id = $caller or (e.caller_id is null and v.code = 'missing_caller'))
   and (e.listed_at <= $exit_listed_at
        -- A date we can't trust doesn't show that the entry came later.
        or v.code = 'invalid_time' or e.occurred_at is null
        or e.occurred_at > e.captured_at + interval '1 minute')
 limit 1;
```

An entry dated more than a minute ahead, or without a readable time, flags every exit in its ticker, whatever its code: it may have been posted before the exit. When we received it doesn't settle that, because a catch-up stores the newest events first. Treat an event of that Caller that has no verdict yet the same way.

An entry without a ticker could be in any, and an unnamed one without a Caller could be anyone's, so both count. The last three codes can also be on an ordinary message, which has no ticker, so those count only with one. **The operator is alerted about every entry that can flag an exit this way**, so also about one whose contract we could not read, not only about `missing_caller` and `renamed_to_test`. They clear it by setting `acknowledged_at`, which ends both the alert and the flagging. Nothing else ends them.

`refused_by_database` is the ingest worker's code for an event Postgres could not store. It saves the event without its content, ticker or time, already judged. It may have been an entry in any ticker, posted at any time, so until the operator clears it, it flags every exit of that Caller that names only a ticker. An exit that names its contract isn't affected. If its signal has no Caller, it flags nothing until the signal gets one.

**"Sold X of Y"** goes into `sold_count` and `position_count` on the event, in the verdict's transaction. X is the Caller's running total, so a later card is compared with the highest ones since their trade opened.

### Each account's work

An account's rows run one at a time, in event order. Accounts never wait for each other, including two of one login. Take the account's oldest `waiting` row and claim it:

```sql
update account_work
   set claimed_by = $instance, claim_expires_at = now() + $claim_length, attempts = attempts + 1
 where ingest_event_id = $event and account_id = $account
   and state = 'waiting' and next_attempt_at <= now()
   and (claimed_by is null or claim_expires_at < now())
returning 1;
```

`account_work_one_claim_uidx` refuses a second claim in the same account with an error. Treat it as "not mine". That includes a claim that expired, so take an account's claimed row over before its oldest one. Look for an existing `trades` row before doing anything: if there is one, an earlier run already saved this decision.

- **No `trades` row:** no order can exist. Run it from the start.
- **`sending`:** the order may exist. Look it up at the broker by `client_order_id`, and never send it again by itself. Only Max Loss may, or [the user](#a-sale-that-seems-never-to-have-arrived), with the same order id and never for more than the first attempt. If the broker cannot settle it, set `needs_review_at` and tell the user. It keeps counting as a working order.
- **Anything else:** finished.

To retry, clear the claim and set `next_attempt_at`. The Caller's own Trim or Sell sets the row of a buy it overtook to `cancelled`. A "Close or trim" update does not. Never retry a sale by changing `execution_failed` back to `sending`: its contracts may be sold by now, and the database does not check that change. The one exception is [a Max Loss sale that was never sent](#a-max-loss-sale-that-was-never-sent).

A broker order belongs to one row. If saving an answer fails on `trades_account_broker_order_uidx`, another row has that order: leave this one `sending`, and set `needs_review_at`.

### A sale that seems never to have arrived

When two good lookups, both at least 30 seconds after sending, find no trace of a sale, set `not_found_at` and ask the user. The order may still arrive, so the row stays `sending` and its contracts stay taken. Approving sends **the same order** again, at a new price. Only the request that gets a row back sends it, so a double click sends once:

```sql
update trades
   set not_found_at = null, needs_review_at = null, approved_at = now(), resent_at = now(),
       order_payload = order_payload || $new_price_and_quantity
 where id = $sale and account_id = $account and action = 'sell' and kind = 'sending'
   and not_found_at is not null and resend_declined_at is null
   and $quantity <= greatest((order_payload ->> 'quantity')::numeric,
                             (select sum(quantity) from exit_lots where exit_trade_id = $sale))
returning client_order_id;
```

- **The links stay as they are**, also when less is sent, because the first order may be the one that fills. Once the broker says what filled, the rest is open again.
- **Declining** sets `resend_declined_at` under the same conditions. It sends nothing and frees nothing. Only Max Loss can still sell those contracts.
- **After a second send, a refusal proves nothing about the first.** While `resent_at` is set, do not save `execution_failed` for it. The wait before "not found" counts from the last send.
- **A new order id is allowed only once** the broker shows that the first order ended, or clearly refused it and no attempt went unanswered.

### A buy that seems never to have arrived

It gets `not_found_at` too, but nobody can send it again. The trader keeps looking until the order turns up or the contract has expired. Until then it stays `sending`, and an exit treats it as nothing to sell.

**Read the broker's orders first, and our rows second.** The other way round, an order that is recorded in between looks like nobody's. Match by our order id. Without one, ask the user "Is this ours?"; a No goes into `orders_not_ours`, and that order is not offered again.

Once the order is found, one transaction makes the row an ordinary purchase. That includes the trader that sent it and gets its answer only now. Lock the `accounts` row and then this one, and stop if `not_found_at` is already null. Then:

1. Save the broker's order id, fill, price and [times](#the-times-of-an-order), and clear `not_found_at`. Also save the current time in `order_payload` as `foundLateAt`, and keep it when later answers are saved. With the mark gone, only this still shows that the buy went through after all.
2. Link the sales that may have sold its contracts, as below.
3. If the Caller posted a sell in the meantime, and the purchase copies exits, save the last one's event in `missed_sell_event_id`. A trim is not made up for.

**A later check makes up for that sell**, because contracts can still fill while the rest of the buy is cancelled. It takes the buys that this finds:

```sql
select b.id, b.missed_sell_event_id from trades b
 where b.missed_sell_event_id is not null
   and not purchase_may_still_fill(b)
   and not exists (select from trades s
                    where s.account_id = b.account_id and s.action = 'sell'
                      and (s.kind = 'sending' and s.not_found_at is null
                           or s.kind in ('submitted', 'max_loss_exit') and not order_is_dead(s)
                              and lower(s.order_payload ->> 'status') is distinct from 'filled'
                              and s.order_payload ->> 'orderType' is distinct from 'limit')
                      and (max_loss_purchase(s.system_key) = b.id
                           or exists (select from exit_lots l where l.exit_trade_id = s.id and l.entry_trade_id = b.id)));
```

In one transaction it locks the purchase, runs the query again for it, saves one sale for what is left as `pending_approval` with its link and the key `exit-rest:<event id>:<purchase id>`, and clears `missed_sell_event_id`. With nothing left, it only clears the note.

So it waits until every sale linked to the buy has ended, a working market sale included, because that can still end with contracts unsold. Two kinds don't hold it up:

- **A limit sale that is still working.** Its unfilled contracts count as left, so add them to `open_quantity`. Approving the sale [cancels it first](#selling), with one exception.
- **A sale that seems never to have arrived** (`not_found_at`). It may never get an answer. Its contracts stay taken.

### Linking sales to a buy

Max Loss or a Close button can sell contracts before we know whose they are. This is why a `manual:` sale may have links for only part of its quantity. Link every purchase that is known when saving one.

- **Whenever a fill is saved for any buy**, link every sale of that contract saved since the buy's row that has contracts without a link: oldest first, up to the buy's `open_quantity`, in the same transaction. Read that after saving the fill: another sale may have sold part of the buy already. **The transaction locks the `accounts` row with `for no key update` first**, then the purchase, or two buys filled at once are both linked to the same sale. If the commit is refused as `trades_sale_not_oversold`, Max Loss sold the same contracts in between: run it again, and it links only what is still open. A sale without an answer is linked too.
- **Leave out a sale whose order the broker created before the buy's first fill.** It was sized before the account held any of these contracts, so it can't be selling them, even if it fills later. Compare the sale's `createdAt` with the buy's [`firstFilledAt`](#the-times-of-an-order). Without `firstFilledAt`, use the buy's own `createdAt`, never `filledAt`. If a time is still missing, link the sale. Also leave out a Max Loss sale whose key names another purchase.
- **If the broker later shows that a linked sale is one of those, remove its link.** A sale without an answer is linked first, and its order can then turn out to be older than the buy's first fill. Do it in the transaction that saves the answer, after locking the account and then the purchase, and link the other sales without a link again in the same step. Otherwise contracts the user still holds show as sold. The database checks the links only at commit, so delete and insert them in any order.
- **Also leave out a sale that already counted this buy.** Every sale [of contracts without a recorded purchase](#contracts-without-a-recorded-purchase), Max Loss and `manual:` alike, saves `countedPurchaseIds` in its `order_payload`: the buys whose fill had been read when it was sized, and those that Max Loss subtracted whole. It sold other contracts than theirs. This also goes for the part without a link of a `manual:` sale that has some. The condition is `not coalesce(order_payload -> 'countedPurchaseIds' ? $purchase::text, false)`; without the `coalesce` it also leaves out every sale without the key, and those are linked by the rules above. Keep the key when a broker answer is saved, when the sale is sent again, and when Max Loss takes it over.
- **Leave out a sale with the code `never_sent`** as well. No order exists for it, so it has sold nothing. **Once a `never_sent` sale goes out, it counts as saved at its `sent_at`**, not at its row's own time, so a buy saved in between can be linked to it. Such a sale has `wasNeverSent: true` in its `order_payload`; every other sale goes by its row's time. If its `sent_at` is still empty, the trader stopped around the send, and it counts as saved after the buy. The condition is `case when order_payload ? 'wasNeverSent' then coalesce(sent_at, 'infinity') else "timestamp" end > $purchase_timestamp`. Keep this key too whenever the row is saved again.

### The times of an order

Save three times in `order_payload`, on sales as well as buys. The columns of `trades` have only our own time, `"timestamp"`.

| Field | What it is | If the broker gives no time |
| --- | --- | --- |
| `createdAt` | When the broker created the order. It never changes | Leave it empty |
| `firstFilledAt` | The first fill. It never changes | Leave it empty |
| `filledAt` | The last fill so far, also when the order filled only in part. It moves on when more fills | When we first saw that fill. On a sale only if that is on the New York day it was sent, else leave it empty |

**The first two are never from our clock,** because they decide which sale took which contracts. `filledAt` dates a sale's profit or loss and starts a buy's time stop.

Two things in today's code are wrong for this. The Robinhood reader falls back to `updated_at` for a missing `created_at`, and the fill monitor sets `filledAt` only once an order has filled completely, to the time it noticed.

### Contracts that expire

Once it is known how a purchase's contracts ended, save one sale with its link and the key `expired:<purchase id>`, `kind` `submitted` and status `filled`:

- **Expired worthless:** `exit_reason` `'expired'` and `averageFillPrice` 0.
- **Exercised, or expired with a value:** `exit_reason` `'exercised'` and no `averageFillPrice`.

`quantity` and `filledQuantity` are what is still open, and `filledAt` is 16:00 in New York on the day of expiration. No order is sent, so it has no `orderId`. Save it only when every other sale of the purchase has ended: the key allows one row, and contracts that came free later would stay open.

## Who trades

Following decides who **buys**. Who **sells** depends on who holds something bought from that Caller, followed or not.

| Account | Caller posts a buy | Caller posts a trim or sell, `exit_mode` is `'caller'` or `'both'` | The same, `exit_mode = 'ladder'` |
| --- | --- | --- | --- |
| Follows the Caller | risk checks, then buy | sell from that Caller's purchases | nothing sold; recorded as `own_targets` |
| Unfollowed, still holds a purchase from them | nothing | **sell from that Caller's purchases** | nothing sold |
| Unfollowed, holds nothing from them | nothing | nothing | nothing |

"Nothing" means no `trades` row. An average is never copied. Own exits and Max Loss keep running after an unfollow, and with trading off.

The Caller's own Trim or Sell also cancels a buy of theirs that is waiting or not filled, whatever the exit choice. **An automatic "Close or trim" update cancels no buy:** it trims only what has filled, and the rest of the buy keeps working. If it says "fully out", it is a Sell. A buy is also cancelled by an unfollow and by turning trading off. A waiting buy ended that way becomes `rejected`, with `unfollowed`, `caller_exited` or `trading_off` as its `code`; `rejected` without one means the user declined it.

**Before a cancel of a buy is sent, save why** as `cancelledFor` in the buy's `order_payload`:

| Field | What it is |
| --- | --- |
| `reason` | An `exit_reason`, such as `max_loss` or `manual`, or `caller_exited`, `unfollowed`, `trading_off` or `found_late` |
| `purchaseId` | The purchase that is being closed. Empty if there is none |

Keep the first reason, also when the cancel is tried again for another one, and keep it when later broker answers are saved, like [`foundLateAt`](#a-buy-that-seems-never-to-have-arrived). **Max Loss never waits to save it.** If the buy's row is locked or the database doesn't answer, it sends the cancel and saves the reason afterwards.

For a buy, plan work for the accounts that follow the Caller. For a trim or sell, also for the accounts that hold or may hold something from them:

```sql
select a.id from accounts a
 where $caller = any (a.followed_caller_ids)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller and t.open_quantity > 0)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller
                  and t.action = 'buy' and t.open_quantity is null)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller
                  and t.action = 'buy' and t.kind in ('sending', 'submitted')
                  and lower(t.order_payload ->> 'status') is distinct from 'filled'
                  and not order_is_dead(t));
```

The last part finds a buy that filled in part, had that part sold, and may still fill. Its `open_quantity` is 0, and without this the exit would skip the account.

The database cannot enforce that entries are for followers only, because Following changes over time. That check belongs to this query.

### What is still open

`trades.open_quantity` is kept by triggers, in the same transaction as the fill or the sale. Writing to it has no effect.

- **Null means the fill is not known yet, never zero.** A number can also be too low while the order has not ended. Before sizing a sale, or deciding there is nothing to sell, read every purchase from the broker that is null or matches the last part of the query above. If the broker cannot say, the row stays `waiting`. Stock fills must be recorded too; today's fill monitor skips them.
- An expired contract still shows its quantity. Leave out purchases whose `expiration` has passed in New York.
- When the broker holds less than our records say, because the user sold in the broker's app, record that sale as a `submitted`, filled sell with its own `system_key` and links. Otherwise the purchase stays open here.

## Callers and their signals

RelayDesk splits one Caller into up to three signals, one per risk label, and posts all their messages under one of them. So Following, exits and settings go by **Caller**, and "the same contract again" goes by **signal**.

- **`name_key` groups them:** the signal's name without its risk label, in lower case, without spaces and dashes. "Example Alerts — High Risk" gives `examplealerts`.
- **Only an entry names a signal**, because messages can carry other names. From the first one, the worker saves `callers`, then `caller_signals`, then the events. Until then, and always for a signal without a name, there is no `caller_signals` row. Its events have no Caller, so nobody can follow or trade them.
- **An entry that doesn't name its signal trades for no one**, now or later, and the operator is alerted. Its verdict is `failed` with code `missing_caller`. Judge that by the entry's own name, not by `caller_id`: if the signal has a row, the trigger still fills in the Caller.
- **Nothing is bought from a signal with `is_test`.** The database refuses the buy (`trades_no_buy_from_test_signal`), also when it was planned or waiting for approval before the signal was marked. Record the first as `risk_rejected` and the second as `rejected`, both with code `renamed_to_test`.
- **A signal that was a test signal from the start has no Caller**, so nothing on it counts. **One that is renamed to a test name keeps its Caller.** Only its buys stop, with the verdict `renamed_to_test`. Their exits on it are judged like any other, because a Caller can post all of them there. Alert the operator. If the name was wrong, clearing `is_test` is enough.
- **The worker never changes the Caller of a signal that has a row**, or it would undo a correction.

### Correcting the grouping

Names can mislead, so the grouping is data. One update moves a signal, and its stored events, trades, notices and [callouts](#caller-results) follow:

```sql
update caller_signals set caller_id = $right_caller where signal_id = $signal;
```

The same happens to the earlier events of a signal that gets its row late. **Neither starts a trade.** An event that was judged is not judged or planned again, so an exit it held is not replayed either. If it had no Caller until now, its holders [get a notice](#flow). If it is moved from one Caller to another, only the notices that exist move along: check by hand whether the right Caller's holders missed an exit. One still waiting for its verdict is judged by its age, like any other.

A Caller's settings do not move by themselves. In the same transaction, before that update:

1. Lock the accounts that hold something from the signal, in `id` order, with `for no key update`.
2. If the two Callers have different settings on an account, save the rules that apply now as `exit_rules` on its open and unfilled purchases from the signal. Otherwise the move can sell them at once.
3. If the old Caller has no other signal, replace them in `followed_caller_ids` and move their `caller_settings`. Where the account already has settings for the right Caller, those stay.
4. Where an account has an open notice for both Callers, close one. The move is refused otherwise.

What a trim carried over does not move. At most, one later trim is a contract smaller.

## Which rules apply

Every rule belongs to an account. The exit choice, targets, Max Loss and close settings are looked up for each purchase: its own `trades.exit_rules`, then the account's `caller_settings` for that Caller, then `accounts`. `exit_rules` is complete, so when it is set nothing else is read. In `caller_settings` null means "use the account's", and off is `0`. In `exit_rules` off is written as `0`, always the same way, because purchases share a dollar limit only when their saved rules are identical. Read all three in one statement, so that a copy made meanwhile is seen whole or not at all.

**Max Loss in dollars** adds up the open purchases of one contract, from one Caller, under the same rules, in one account:

```sql
select caller_id, order_payload ->> 'symbol' as symbol, order_payload -> 'option' as contract, exit_rules,
       array_agg(id order by id) as purchases, sum(open_quantity) as open
  from trades
 where account_id = $account and open_quantity > 0
 group by 1, 2, 3, 4;
```

**Own exits, `both` and live accounts need a Max Loss, and risky callouts need a limit.** The database checks that on `accounts` alone. The same goes for a live account's Max Loss, and for `close_or_trim_pct` where exits are copied. On every save and copy, the server checks a Caller's settings merged with the account's, and each `exit_rules` it writes, in the same transaction and after locking the account row with `for no key update`. Otherwise one save can turn off the account's Max Loss while another gives a Caller own exits.

**There is one stop per purchase:** the highest of Max Loss, breakeven, progressive and trailing, worked out from the entry price, the rules and `trades.peak_price`. No level is stored. Save the peak first, and only ever upward:

```sql
update trades set peak_price = $price
 where id = $purchase and (peak_price is null or peak_price < $price);
```

Record the peak for every open purchase, whatever is turned on, so a stop turned on later knows the past. [`order_payload.filledAt`](#the-times-of-an-order) starts the time stop, also for a buy that filled in part and then ended.

`accounts.settings_version` goes up with every change to a rule, `caller_settings` included, and not when a broker login is refreshed or trading is switched on or off.

**"Copy settings"** is one transaction:

1. Lock both accounts with `for no key update`, **in `id` order**. With only the destination locked, copying A to B and B to A at once swaps their settings.
2. Compare both versions with the ones the user saw. If one moved, stop.
3. Lock the destination's purchases that are open, waiting for approval or not filled yet, in `id` order. A waiting buy has an `open_quantity` of 0, so do not filter on that alone.
4. Write the current rules to `exit_rules` on each of them that the copy would affect and that has none yet.
5. Apply the ticked changes, and **always** add the `settings_copies` row. That row is what refuses a copy to or from another user's account.

## Selling

**A Caller's exit reaches only purchases called before it:** the entry's `listed_at` is earlier than the exit's. One posted later or at the same moment is left out, also when the exit is handled late. The trader doesn't wait for an entry or look again.

A copied exit, an own exit, an approved sale, a button and Max Loss can all want the same contracts. For every one but Max Loss:

1. Begin. **A Close or Trim button first locks the `accounts` row** with `for no key update`: contracts without a recorded purchase have nothing else to lock, and two clicks would both sell them. Then lock the purchases: `select id from trades where id = any ($purchases) order by id for no key update`. Always in `id` order, or two sales can deadlock.
2. **In a second statement**, run `update trades set open_quantity = open_quantity where id = any ($purchases)`, then read it. Locking and reading in one statement misses a sale that committed while it waited. The update counts a Max Loss sale that was saved while the purchase was locked, with or without a link; without it, this sale is refused until Max Loss has its answer.
3. For a target, **now** read which gains `exit_lots.gain_pcts` lists for the purchase, over all its sales and all days. Read before the lock, two traders both sell the target. A listed gain has sold, except for contracts its sale left unsold when it ended: those may be sold again. The database refuses a repeat only on the same day.
4. Size the sale from those purchases only, and never above what the broker says is held. With nothing open, send nothing. A Close button also sells [contracts without a recorded purchase](#contracts-without-a-recorded-purchase), which are sized differently.
5. Save the `trades` row as `sending`, with `exit_lots`, and commit. No lock is ever held during a broker call.
6. Send only if your own insert created the row, passing `client_order_id`. Set `sent_at`.
7. Add the broker's answer to `order_payload`. A timeout is not a failure: the row stays `sending`. **Never overwrite `quantity` or `limitPrice` with the broker's values**, and keep both when a buy is saved as `execution_failed`: it can turn out to have gone through. A copied buy's answer with `limitPrice` null or `quantity` 0 is refused, and its fill isn't saved.

A buy follows steps 5 to 7 as well, and first locks its `accounts` row with `for share`, so that a settings copy at the same moment either sees the buy or finishes first. The buy's fill is saved in a later transaction, which takes the stronger lock from the start. Max Loss takes neither. An approval saves by changing `pending_approval` to `sending`, and only the request that made that change sends the order.

**Approving a Sell, `exit-rest` included, first cancels what could block it:** the purchases' own limit sales that have not filled, and every working buy of ours in that contract, whichever Caller it copies. It leaves another exit's sale with the code `blocked_by_user_buy` alone while the user's buy still works, or the two exits would keep cancelling each other's. It waits up to 10 seconds for the cancelled orders to end, like a Sell that is not late. Save their answers, then follow the steps above, so that the size is worked out after that. Otherwise the contracts in those limit sales count as taken, and the approval sells nothing. Approving a trim cancels nothing.

**A closing sale that the user's own buy blocks has the code `blocked_by_user_buy`**, on its latest try only. What it becomes:

| When | `code` |
| --- | --- |
| A newer try is saved, the sale has filled, the market sale for the rest is saved, nothing is left to sell, or a refused exit is no longer due | `was_blocked_by_user_buy` |
| The market closes | `was_blocked_by_user_buy`. The next session sells only if the exit is still due |
| The market closes on a Close button, or on a Sell the user approved, with contracts still held | `close_not_finished`, on its last sale. Exits to check shows a notice from it. Once nothing is held any more, or the user presses Close again, it becomes `was_blocked_by_user_buy` |

The end of the user's buy alone changes nothing. A restart before the market sale is saved could otherwise leave the rest unsold.

At commit the database refuses a sale whose quantity differs from its links (a `manual:` sale may be larger), or that takes more than a purchase has left. **An unknown fill counts as nothing filled**, never as the quantity ordered. So read a working buy's fill from the broker first and save it in `filledQuantity`, also when it is 0. A Close button leaves out the link to a purchase whose fill the broker can't say; it is [linked once the fill is saved](#linking-sales-to-a-buy). Max Loss is not checked. Nothing has been sent at that point. It judges new sales only: what the broker did afterwards can always be saved. A cancelled or refused sale counts only what it filled. A sale waiting for approval reserves nothing, and may have no order at all.

These rules need the default `read committed` isolation.

### Contracts without a recorded purchase

This is how a Close button sizes a sale of them, and the part without a link of a sale that has some:

1. Note our buys and sales of that contract, and read the broker's open orders. Note which of our sales filled in the last 30 seconds: the position may still include their contracts. The 30 seconds are our own number until a broker test shows how fast the position changes.
2. Read the broker's position, **then** the fills of our buys that can still fill, and save them. A contract that fills in between then only makes the sale too small. The other way round it is sold as nobody's, and a later exit can sell another Caller's.
3. Lock the `accounts` row and read our rows again. If another buy, fill, sale or answer was saved since step 1, roll back and start again. The fills you saved in step 2 don't count as a change.
4. Sell the position, less what our purchases still hold, less what working sales can still sell, less all our saved sales without an answer, less what those recent sales filled. Subtract each sale once. The current code falls back to the whole position; do not port that.
5. Save in `countedPurchaseIds` every buy whose fill was read, also one read as 0 or with nothing open any more. A 0 read after the position shows that the position didn't include that buy. The recorded fill of a buy that has ended counts as read. Leave out a buy whose fill the broker can't say: the sale may be [linked to it later](#linking-sales-to-a-buy). Leave out an `execution_failed` buy without a recorded fill too, because it can still turn up.
6. **After the commit and before sending, read our rows once more.** Max Loss doesn't take the lock, so both can save a sale of the same contracts. If there is one that this sale didn't count, send nothing and set this sale to `execution_failed`. It then holds nothing.

**Max Loss does the same without waiting:**

- **It never locks the account.** It saves the fills from step 2 only after its sale, because saving a fill takes that lock.
- **It reads again once at most.** If our rows changed, it does steps 1 and 2 once more, then sells the lower of the two numbers, with the `countedPurchaseIds` of that reading.
- **A buy saved during its last reading is subtracted whole**, at the quantity ordered, and goes on `countedPurchaseIds` although its fill was not read. None of its contracts are in the sale, whatever fills.
- **After saving, it lowers `quantity` to what it sends** if step 6 finds a sale it didn't count. If nothing is left, the sale is [never sent](#a-max-loss-sale-that-was-never-sent). If the database doesn't answer, it sells anyway.
- **A failed read never stops it.** If the second reading fails, it sells the first number, less the whole quantity of every buy saved since the first reading began. Those go on the list too. If a buy's fill can't be read, it uses the recorded one and leaves that buy out of the list.
- It subtracts only [the sales without an answer that belong to a purchase](#max-loss-comes-first), and those that filled in the last 30 seconds.

### A Max Loss sale that was never sent

This happens only to a sale of contracts without a recorded purchase, when step 6 above leaves Max Loss nothing to send. **It is the only sale that may go from `execution_failed` back to `sending`.** Save the mark when that is decided, and delete any link the sale got in the meantime in the same transaction:

```sql
update trades set kind = 'execution_failed', code = 'never_sent'
 where id = $sale and account_id = $account and kind = 'sending' and resent_at is null
returning 1;
```

No row back means that another trader has sent it, or saved an answer: read the row and follow that order. The sale keeps its `quantity` and holds no contracts. If the trader stopped before saving the mark, the row is still `sending` and an order may exist, so the usual wait applies.

At the next check, if Max Loss is still due, do steps 1 and 2 again. If something is left to sell, save it under the same order id:

```sql
update trades
   set kind = 'sending', code = null,
       order_payload = order_payload || $quantity_and_counted_purchase_ids
                    || '{"wasNeverSent": true}'
 where id = $sale and account_id = $account
   and kind = 'execution_failed' and code = 'never_sent'
   and $quantity <= order_number(order_payload, 'quantity')
   and not exists (select from exit_lots where exit_trade_id = $sale)
returning client_order_id;
```

- **`wasNeverSent` stays on the row**, because the code is cleared here. [Linking](#linking-sales-to-a-buy) looks for it.
- **Only the trader that gets a row back sends it.** The quantity can go down, never up. Nothing else in the database checks this, so keep the whole `where`.
- **Then do step 6 again before sending**, as for any sale just saved. It can end as `never_sent` once more.
- **Set `sent_at` when it goes out, not `resent_at`.** This is its first send. With `resent_at` set, a clear refusal could never be saved, and Max Loss could not go on to its next number.
- If nothing is left to sell, leave the mark. The next trading day has keys of its own.

### Trims

[PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18) has the full rules. A **position** is every purchase of one contract from one Caller in one account that copies that Caller's exits. Each trim, their own or a "Close or trim" update, sells the same percentage of what is left of it. One contract stays.

1. Lock and refresh the purchases as above. Then get the position's row, which also locks it:

```sql
insert into caller_positions (account_id, caller_id, symbol, option)
values ($account, $caller, $symbol, $option)
on conflict (account_id, caller_id, symbol, option) do update set trim_fraction = caller_positions.trim_fraction
returning id, trim_fraction;
```

2. Leave out purchases that were [not called before the trim](#selling). Take the percentage from the newest of the others that is still open or may still fill, by its own rules. A buy with `not_found_at` set may still fill, but sets no percentage until it is found. The share is that percentage of what is open in all of them, plus `trim_fraction`. Only what has filled is open, and a null `open_quantity` counts as 0 here. Contracts that fill later count for the next trim.
3. Sell the whole contracts in it, but never the last one. Take them from the oldest purchase first, with a link to each.
4. Save what is left of the share as `trim_fraction`, or 0 when only one contract is left. With nothing open, leave it as it is. A new position in the same contract starts at 0 by trigger.
5. Save one `caller_trims` row, also when nothing was sold. Its key refuses a second trim by the same message. `held_before` is what was open in step 2, such as 4 for "25% of the 4 filled so far". If the trim has to wait, it is that less what the waiting trims before it ask for. It also tells why a trim sold nothing: 0 means nothing was held, 1 that only the last contract was left, and more that the share was below one contract.

10 contracts at 25% sell 2, 2, 2, 1, 0, 1 and 1.

**When the sale has to wait for approval**, the `caller_trims` row has `held_before`, but no `quantity` or `fraction_kept` yet, and `trim_fraction` stays as it is. A position has at most one such sale. A newer trim that can sell at once leaves it alone. One that also has to wait replaces it, in one transaction: the old row becomes `rejected` with code `replaced`, and its `caller_trims` rows get the new `sale_id`. Approving works every one of them out again, in order, and never sells more than the user saw. **Each keeps its saved `share_pct`**, also when a newer trim replaces the sale: a purchase that fills later doesn't change it. Each takes its share from its `held_before` or from what is left by then, whichever is lower, and saves that number. So `held_before` never goes up, and contracts that filled after a trim are not sold for it. Rejecting changes no number.

## Caller results

What each callout made, from the prices its Caller posted. `callouts` and `callout_steps` are **the same for everyone**. `viewer_closing_prices` is **private to one user**, because both brokers' terms, as we read them, forbid passing prices on.

| `callouts.state` | Meaning |
| --- | --- |
| `open` | Not closed or expired yet |
| `posted` | The Caller closed it: `posted_exit`, `posted_return_pct` |
| `expired_unsold` | It expired with contracts unsold: `posted_exit_part` + `unsold_share` × what a contract was worth at expiration |
| `not_counted` | No result for anyone; `not_counted_reason` says why |

### Saving a step

The trader does this last in the verdict's transaction, for every message that opens, averages, sells or may have closed a callout, also when nothing trades. "Close or trim" updates and expiration recaps are no steps.

1. `savepoint results`, then set a short `lock_timeout`. **If anything below fails, roll back to the savepoint**, set `results_failed_at` on the verdict, and commit the rest. Try again later from `raw`, and clear it. That transaction starts with `update ingest_events set sold_count = sold_count where id = $event returning caller_id`, which holds back a signal that is being moved, as in the verdict's.
2. For an entry, stop if `callout_steps` already has its `external_id` as an `entry`. Otherwise look for an unfinished callout of the same Caller and contract, under any label. If there is none:

```sql
insert into callouts (caller_id, signal_id, risk_label, symbol, option_type, strike, expiration,
                      underlying, underlying_kind, opened_at)
values ($caller, $signal, $label, $symbol, $option_type, $strike, $expiration, $underlying, $kind, $listed_at)
on conflict (signal_id, symbol, option_type, strike, expiration) where finished_at is null
do update set updated_at = now()
returning id;
```

3. Lock the callouts the message is about: `select id from callouts where id = any ($callouts) order by id for no key update`. Always in `id` order.
4. Insert one `callout_steps` row for each, with `on conflict do nothing`. An exit that could mean several callouts is an `unclear_exit` on each of them.
5. **In a new statement**, read all steps of each callout by `stated_at`, work out the result, and update the callout.

`caller_id` is the one the transaction's first statement returned. **Never lock a `caller_signals` row here:** moving a signal holds that row while it waits for this transaction.

A catch-up stores the newest events first, so an exit can be judged before its entry. When an entry opens a callout, go through that Caller's later events in `ingest_events` again, and save the steps they give.

**When a contract expires unsold**, a job after the close sets `finished_at` to 16:00 in New York on that day, with the result. It takes one callout per transaction and locks it as above. A step that is saved later still changes the result.

### Who gets a win rate

Only Callers who usually post their sales. These counts don't depend on the viewer:

```sql
select caller_id, finished, with_sale_posted, counted,
       case when finished < 10 then 'too_few_callouts'
            when with_sale_posted * 2 < finished then 'rarely_posts_sales'
            when counted * 2 < finished then 'not_enough_detail'
            when counted < 10 then 'too_few_callouts'
       end as no_rate_reason
  from (select caller_id, count(*) as finished,
               count(*) filter (where sale_posted) as with_sale_posted,
               count(*) filter (where state in ('posted', 'expired_unsold')) as counted
          from callouts
         where finished_at is not null and not_counted_reason is distinct from 'no_entry_price'
         group by caller_id) totals;
```

### Closing prices

They come from the user's own connected broker, never another user's, and are read after 20:00 in New York. **A saved price stays**, also after a disconnect. Only an official close replaces a last trade:

```sql
insert into viewer_closing_prices (user_id, account_id, symbol, kind, trading_day, price, basis, source_id)
values ($user, $account, $symbol, $kind, $day, $price, $basis, $source)
on conflict (user_id, kind, symbol, trading_day) do update
   set account_id = excluded.account_id, price = excluded.price, basis = excluded.basis,
       source_id = excluded.source_id, read_at = excluded.read_at
 where viewer_closing_prices.basis = 'last_regular_trade' and excluded.basis = 'official_close';
```

**The database does not check who reads this table.** Every query on it names one user, taken from the session and never from the request. A result that uses a price is worked out for that user when the page is opened. Never save, push or log it:

```sql
select c.id, c.entry, p.basis, p.source_id,
       case when c.state = 'posted' then c.posted_exit
            -- greatest() skips nulls: without this, no price would read as worthless.
            when p.price is not null then
              c.posted_exit_part + c.unsold_share * greatest(0,
                case c.option_type when 'call' then p.price - c.strike else c.strike - p.price end)
       end as exit
  from callouts c
  left join viewer_closing_prices p
         on p.user_id = $viewer and c.state = 'expired_unsold'
        and p.kind = c.underlying_kind and p.symbol = c.underlying and p.trading_day = c.expiration
 where c.state in ('posted', 'expired_unsold');
```

An `exit` of null has no closing price for this user. Never fill it in with the current price.

### After moving a signal

Its callouts move to the right Caller, but keep the steps that were matched under the wrong one. Delete their steps that are not an `entry`, and match both Callers' exits again from the events that still have `raw`. Older callouts can't be matched again. If their steps are wrong, mark them `not_counted` with `exit_unclear`.

## Signing in

The tables and names are the ones the trader has now, so its startup step for passwords finds `user_passwords` and changes nothing. Signing in, and setting the password of a user who exists, work on them unchanged. Creating a user and every signed-in route also need the trader to use this schema's `accounts` columns.

- **Store hashes only:** scrypt for a password, SHA-256 for a session token. Never log either value or its hash.
- **A new password is a new `user_passwords` row**, with the old one deleted in the same transaction. That signs the user out everywhere.
- **Nothing a request sends creates a user.** An operator adds the email to `allowed_emails`, and setting the first password makes the user.

## Connecting a broker

A login in progress is a `broker_connect_attempts` row, never an account. The callback claims it once. No row back means expired, used already, or not this session's:

```sql
update broker_connect_attempts
   set status = 'finishing', used_at = now()
 where state_hash = $state_hash and session_hash = $session_hash and user_id = $user
   and status = 'waiting' and expires_at > now()
returning id, account_id, broker, environment, secrets;
```

- **Write `accounts.credentials` only once the login has worked**, together with `credentials_key_version`, and set the attempt to `connected` in the same transaction. A failed reconnect then leaves the working login alone.
- **The account id and paper or live come from the broker.** For a reconnect, refuse an answer that names another account, or another broker than the row has. The database does not check this.
- **Clear `secrets` when the attempt ends**, whatever the outcome.

## What changes when porting the trader

| This repo | Greenfield |
| --- | --- |
| `messages.id` | `ingest_events.external_id` (RelayDesk's id) and `ingest_events.id` (ours) |
| `messages.disposition`, `parse`, claim columns | the same columns on `ingest_verdicts`, plus `code` and `reason`; no `recap` |
| `trades.message_id` | `trades.ingest_event_id`, or `trades.system_key`; key formats are in the migration |
| the Caller of a trade, joined from `messages.author_id` | `trades.caller_id` |
| `order_payload.lots` (`lotId`, `quantity`, `gainPct`) | `exit_lots` rows; `lots` leaves the payload |
| contracts sold at each target, matched by its exact gain (`soldAtGain`) | `exit_lots.gain_pcts` lists every target a sale covers, and those do not sell again, on later days either, except for contracts a sale left unsold; a target added later still can |
| the six `equity_` and `options_` sizes for small, medium and full | `entry_pct`, with no default |
| a trim sells the share the Caller states, or half | `close_or_trim_pct` of what is left of the whole position, with no default |
| `allow_lotto_trades`, `options_lotto_pct` | `allow_risky_trades`, `risky_max_pct`, `risky_max_usd`, and `always_risky` per Caller |
| the deployment's own Alpaca key | each user's own, in `accounts.credentials` |
| order sent, then recorded as `submitted` | recorded as `sending`, then sent |
| `openOptionLots`, which ignores sells with no broker order id | `trades.open_quantity`, which counts them |
| `callers.author_id` (Discord id) | `callers.id` (ours), with `name_key` and `discord_author_id` beside it; RelayDesk's signals are in `caller_signals` |
| `accounts.followed_caller_ids text[]`, null = everyone | `uuid[]` of `callers.id`, never null; empty = nobody |
| one Robinhood account per user, found by `user_id` | any number, unique by `(user_id, adapter, external_account_id)` |
| adapter `snaptrade` | removed |

An id in `followed_caller_ids` that matches no Caller is accepted and does nothing, so validate it when saving.

## To confirm with a real RelayDesk capture

- **Event id.** `external_id` must be unique per event. If RelayDesk reuses one alert id for the entry and its later trims or exits, the worker has to build a compound id. Otherwise the exits are dropped as duplicates.
- **Which signals belong together.** RelayDesk does not say, and names can mislead. Check the grouping by hand, and [correct it](#correcting-the-grouping).

## Deleting old events

After 90 days, delete the events that nothing needs any more. Their verdicts go with them:

```sql
delete from ingest_events e
 using ingest_verdicts v
 where v.ingest_event_id = e.id and v.processed_at is not null
   and e.captured_at < now() - interval '90 days'
   and e.sold_count is null
   and v.results_failed_at is null
   -- These flag later exits, or alert, until the operator clears them.
   and not (v.disposition = 'failed' and v.acknowledged_at is null
            and (v.code in ('missing_caller', 'missing_contract', 'unrecognized_entry', 'renamed_to_test',
                             'refused_by_database')
                 or v.code in ('invalid_alert', 'invalid_time', 'needs_correction') and v.ticker is not null
                 or v.code = 'exit_unmatched' and e.caller_id is null
                    and not exists (select from caller_signals c where c.signal_id = e.signal_id)))
   and not exists (select from trades t where t.ingest_event_id = e.id)
   and not exists (select from trades t where t.missed_sell_event_id = e.id)
   and not exists (select from missed_exit_notices n where n.latest_event_id = e.id)
   and not exists (select from account_work w where w.ingest_event_id = e.id and w.state = 'waiting');
```

An event with a `sold_count` stays while the Caller's trade is open, and is deleted once that has closed. `raw` is always set on insert, and can be cleared after 90 days on every event that stays: what is still needed has its own column. The exception is an event with `results_failed_at`: keep its `raw` until its steps are saved.

Not included: recaps and the tracked-callout book.

## Test

Use a throwaway database. From the repo root:

```bash
createdb greenfield_test
for f in sql/greenfield/*.sql; do psql greenfield_test -X -1 -v ON_ERROR_STOP=1 -f "$f" || break; done
psql greenfield_test -X -q -v ON_ERROR_STOP=1 -f sql/greenfield/tests/schema.test.sql
dropdb greenfield_test
```
