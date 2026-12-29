# Greenfield schema (RelayDesk ingest)

The starting schema for RelayDesk ingest, for an empty database. Nothing in this repo applies or reads it yet.

**Do not move these files into `supabase/migrations/`.** `supabase start` and `supabase db push` run everything in that directory, and these files create tables that already exist there. There is no data migration from `messages`.

| File | Tables |
| --- | --- |
| `20261229200000_accounts.sql` | `users`, `accounts` |
| `20261229200100_callers.sql` | `callers` |
| `20261229200200_ingest.sql` | `ingest_events`, `ingest_verdicts`, `ingest_status`, `ingest_gaps` |
| `20261229200300_trades.sql` | `trades`, `exit_lots` |
| `20261229200400_account_work.sql` | `account_work`, `missed_exit_notices` |
| `20261229200500_settings.sql` | `caller_settings`, `settings_copies` |
| `20261229200900_access.sql` | none; takes table rights from Supabase's API roles. Keep it last |

Requires PostgreSQL 15 or later and no extensions. It works on plain Postgres and on Supabase.

An **account** is one connected brokerage account, never a login. One login can have several, at the same broker or different ones, and every rule belongs to the account. A second account at a broker needs its `external_account_id`, or the database cannot tell it from the first.

Users connect their own Robinhood or Alpaca login, stored encrypted in `credentials`. Set `is_paper` from what the broker answers, never from what the user says. A new account starts with `trading_enabled` off, which stops buys only.

## Max Loss comes first

Nothing in the schema refuses or holds up a Max Loss sale. The trader has to keep its side:

1. Save the row as `sending` with a `max-loss:` key and its links, using a short `lock_timeout`.
2. If that fails, save the row without links.
3. If the database cannot answer at all, **sell anyway**, log an error, and save the record later. A refusal because the `system_key` or `client_order_id` exists is an answer: another trader is making this sale, so read its row and follow that order.

A bad link on a Max Loss sale is dropped with a warning. A Max Loss sale is counted like any other, so later sales see it, but it is never checked itself. `open_quantity` can be too high for a moment if its purchase was locked; saving the broker's answer corrects it.

When Max Loss takes over another exit's unanswered sale, it **updates that row** and reuses its order id. A second row for the same order is refused, and would count the contracts twice.

Never let Max Loss wait for `peak_price` either. Save the peak in a statement of its own with a short `lock_timeout`, and judge Max Loss even if that fails.

Never lock a `trades` or `accounts` row with `for update`. Every new trade checks that its account and purchases exist, and waits for that lock. `for no key update` does not have this effect.

## Flow

1. The RelayDesk worker upserts the Caller, then inserts into `ingest_events` with `on conflict (external_id) do nothing`. A trigger opens the pending `ingest_verdicts` row in the same transaction, and the worker wakes the trader there too, with `pg_notify` on `ingest_events_captured`. After every successful read it updates `ingest_status.last_checked_at`. It saves an `ingest_gaps` row *before* the events that follow the gap.
2. The trader takes pending verdicts, oldest `occurred_at` first, and claims each one:

```sql
update ingest_verdicts
   set claimed_at = now(), claimed_by = $instance
 where ingest_event_id = $id
   and processed_at is null
   and (claimed_at is null or claimed_by = $instance or claimed_at < $stale_before)
returning 1;
```

3. It maps `raw` to a Callout, then checks its age: the current time minus `occurred_at`, never `captured_at`, because the feed can return old alerts. A late buy is `missed`. A late trim or sell stays a `callout`.
4. **In one transaction** it saves the verdict, one `account_work` row per account in scope, any notices, and `processed_at`. Put `claimed_by = $instance` in the `where`, so a trader that lost its claim changes nothing. If this transaction fails, **nothing trades**, and the event is judged again.

`processed_at` therefore means "planned", not "traded": an event is untouched or fully planned. `missed` needs a `reason`, and `failed` needs a `reason` and a `code`; the database refuses the verdict otherwise. An event that keeps failing must not stop the ones after it.

A buy with no stated price is a `callout` with no code, marked `unpriced` in `parse`. Each account then decides, by `buy_unpriced_callouts` and `slippage_pct`. An account with `trading_enabled` off still gets a work row, and records the buy as `trading_off`.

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

`account_work_one_claim_uidx` refuses a second claim in the same account. Look for an existing `trades` row before doing anything: if there is one, an earlier run already saved this decision.

- **No `trades` row:** no order can exist. Run it from the start.
- **`sending`:** the order may exist. Look it up at the broker by `client_order_id`, and never send it again. Only Max Loss may, with the same order id and never a larger quantity. If the broker cannot settle it, set `needs_review_at` and tell the user. It keeps counting as a working order.
- **Anything else:** finished.

To retry, clear the claim and set `next_attempt_at`. An exit sets the row of a buy it overtook to `cancelled`.

## Who trades

Following decides who **buys**. Who **sells** depends on who holds something bought from that Caller, followed or not.

| Account | Caller posts a buy | Caller posts a trim or sell, `exit_mode` is `'caller'` or `'both'` | The same, `exit_mode = 'ladder'` |
| --- | --- | --- | --- |
| Follows the Caller | risk checks, then buy | sell from that Caller's purchases | nothing sold; recorded as `own_targets` |
| Unfollowed, still holds a purchase from them | nothing | **sell from that Caller's purchases** | nothing sold |
| Unfollowed, holds nothing from them | nothing | nothing | nothing |

"Nothing" means no `trades` row. An average is never copied. Own exits and Max Loss keep running after an unfollow, and with trading off.

A Caller's sell also cancels a buy of theirs that is waiting or not filled, whatever the exit choice. So does an unfollow, and turning trading off. A waiting buy ended that way becomes `rejected`, with `unfollowed`, `caller_exited` or `trading_off` as its `code`; `rejected` without one means the user declined it.

For a buy, plan work for the accounts that follow the Caller. For a trim or sell, also for the accounts that hold or may hold something from them:

```sql
select a.id from accounts a
 where $caller = any (a.followed_caller_ids)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller and t.open_quantity > 0)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller
                  and t.action = 'buy' and t.open_quantity is null);
```

The database cannot enforce that entries are for followers only, because Following changes over time. That check belongs to this query.

### What is still open

`trades.open_quantity` is kept by triggers, in the same transaction as the fill or the sale. Writing to it has no effect.

- **Null means the fill is not known yet, never zero.** Before deciding there is nothing to sell, read every such purchase from the broker. If the broker cannot say, the row stays `waiting`. Stock fills must be recorded too; today's fill monitor skips them.
- An expired contract still shows its quantity. Leave out purchases whose `expiration` has passed in New York.
- When the broker holds less than our records say, because the user sold in the broker's app, record that sale as a `submitted`, filled sell with its own `system_key` and links. Otherwise the purchase stays open here.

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

**Own exits and `both` need a Max Loss, and risky callouts need a limit.** The database checks that on `accounts` alone. On every save and copy, the server checks a Caller's settings merged with the account's, and each `exit_rules` it writes, in the same transaction and after locking the account row with `for no key update`. Otherwise one save can turn off the account's Max Loss while another gives a Caller own exits.

**There is one stop per purchase:** the highest of Max Loss, breakeven, progressive and trailing, worked out from the entry price, the rules and `trades.peak_price`. No level is stored. Save the peak first, and only ever upward:

```sql
update trades set peak_price = $price
 where id = $purchase and (peak_price is null or peak_price < $price);
```

Record the peak for every open purchase, whatever is turned on, so a stop turned on later knows the past. `order_payload.filledAt` starts the time stop. Today's fill monitor sets it only once a buy has filled completely, so a buy that filled in part and then ended needs it too.

`accounts.settings_version` goes up with every change to a rule, `caller_settings` included, and not when a broker login is refreshed or trading is switched on or off. "Copy settings" compares both accounts' versions with the ones the user saw, applies the ticked changes, fills `exit_rules` on the open purchases they would affect, and adds one `settings_copies` row, all in one transaction.

## Selling

A copied exit, an own exit, an approved sale, a button and Max Loss can all want the same contracts. For every one but Max Loss:

1. Begin, and lock the purchases: `select id from trades where id = any ($purchases) order by id for no key update`. Always in `id` order, or two sales can deadlock.
2. **In a second statement**, read `open_quantity`. Locking and reading in one statement misses a sale that committed while it waited.
3. Size the sale from those purchases only, and never above what the broker says is held. With nothing open, send nothing. The current code falls back to the whole position; do not port that.
4. Save the `trades` row as `sending`, with `exit_lots`, and commit. No lock is ever held during a broker call.
5. Send only if your own insert created the row, passing `client_order_id`. Set `sent_at`.
6. Save the broker's answer. A timeout is not a failure: the row stays `sending`.

A buy follows steps 4 to 6 as well, and first locks its `accounts` row with `for share`, so that a settings copy at the same moment either sees the buy or finishes first. Max Loss never takes that lock. An approval saves by changing `pending_approval` to `sending`, and only the request that made that change sends the order.

At commit the database refuses a sale whose quantity differs from its links, or that takes more than a purchase has left. If the fill is unknown it compares with the quantity ordered. Nothing has been sent at that point. It judges new sales only: what the broker did afterwards can always be saved. A cancelled or refused sale counts only what it filled. A sale waiting for approval reserves nothing, and may have no order at all.

These rules need the default `read committed` isolation.

## What changes when porting the trader

| This repo | Greenfield |
| --- | --- |
| `messages.id` | `ingest_events.external_id` (RelayDesk's id) and `ingest_events.id` (ours) |
| `messages.disposition`, `parse`, claim columns | the same columns on `ingest_verdicts`, plus `code` and `reason`; no `recap` |
| `trades.message_id` | `trades.ingest_event_id`, or `trades.system_key`; key formats are in the migration |
| the Caller of a trade, joined from `messages.author_id` | `trades.caller_id` |
| `order_payload.lots` (`lotId`, `quantity`, `gainPct`) | `exit_lots` rows; `lots` leaves the payload |
| contracts sold at each target, matched by its exact gain (`soldAtGain`) | `exit_lots.gain_pcts` lists every target a sale covers, and those never sell again, on later days either; a target added later still can |
| `allow_lotto_trades`, `options_lotto_pct` | `allow_risky_trades`, `risky_max_pct`, `risky_max_usd`, and `always_risky` per Caller |
| the deployment's own Alpaca key | each user's own, in `accounts.credentials` |
| order sent, then recorded as `submitted` | recorded as `sending`, then sent |
| `openOptionLots`, which ignores sells with no broker order id | `trades.open_quantity`, which counts them |
| `callers.author_id` (Discord id) | `callers.id` (ours), with `discord_author_id` and `relaydesk_caller_id` beside it |
| `accounts.followed_caller_ids text[]`, null = everyone | `uuid[]` of `callers.id`, never null; empty = nobody |
| one Robinhood account per user, found by `user_id` | any number, unique by `(user_id, adapter, external_account_id)` |
| adapter `snaptrade` | removed |

`followedCallerIds` in `TradeSettingsSchema` must stop accepting null. An id in it that matches no Caller is accepted and does nothing, so validate it when saving.

## To confirm with a real RelayDesk capture

- **Event id.** `external_id` must be unique per event. If RelayDesk reuses one alert id for the entry and its later trims or exits, the worker has to build a compound id. Otherwise the exits are dropped as duplicates.
- **Caller id.** Which payload field is stable enough for `relaydesk_caller_id`. **A person with two RelayDesk signals is two Callers here:** each is followed separately, and an exit posted under one does not sell what was bought under the other. If that turns out to happen, merge them with one statement that updates `caller_id` in every table that has it; one table at a time is refused.
- **Exits.** No capture shows one yet, or whether it says how much to trim.
- **Other fields.** Event type, symbol, contract and price stay in `raw` until their names are known.

`raw` is always set on insert. It can be cleared later on events that trades keep from being deleted.

Not included: sign-in (`sessions`, `allowed_emails`), recaps and the tracked-callout book.

## Test

Use a throwaway database. From the repo root:

```bash
createdb greenfield_test
for f in sql/greenfield/*.sql; do psql greenfield_test -X -1 -v ON_ERROR_STOP=1 -f "$f" || break; done
psql greenfield_test -X -q -v ON_ERROR_STOP=1 -f sql/greenfield/tests/schema.test.sql
dropdb greenfield_test
```
