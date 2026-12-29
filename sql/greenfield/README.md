# Greenfield schema (RelayDesk ingest)

The starting schema for the new RelayDesk-only repo. Nothing in this repo applies or reads it.

**Do not move these files into this repo's `supabase/migrations/`.** `supabase start` and `supabase db push` run everything in that directory, and these files create tables that already exist there. The new repo starts from an empty database, so copy them into its own `supabase/migrations/`. The file names already follow that convention. There is no data migration from `messages`.

| File | Tables |
| --- | --- |
| `20261229200000_accounts.sql` | `users`, `accounts` |
| `20261229200100_callers.sql` | `callers` |
| `20261229200200_ingest.sql` | `ingest_events`, `ingest_verdicts` |
| `20261229200300_trades.sql` | `trades`, `exit_lots` |

Requires PostgreSQL 15 or later and no extensions. It works on plain Postgres and on Supabase.

## Flow

1. The RelayDesk worker upserts the Caller, then inserts into `ingest_events` with `on conflict (external_id) do nothing`. A trigger opens the pending `ingest_verdicts` row in the same transaction. Any `pg_notify` to wake the trader is the worker's job, as it is the Listener's today.
2. The trader takes pending verdicts, oldest `occurred_at` first, and claims each one:

```sql
update ingest_verdicts
   set claimed_at = now(), claimed_by = $instance
 where ingest_event_id = $id
   and processed_at is null
   and (claimed_at is null or claimed_by = $instance or claimed_at < $stale_before)
returning disposition;
```

3. If the returned `disposition` is already set, an earlier run stopped partway through fan-out. Set `processed_at` and do not fan out again.
4. Otherwise it maps `raw` to a Callout, records `disposition` (with `parse`, or `reason` and, when `failed`, the mapper's `code`), fans it out as below, then sets `processed_at`.

## Who trades

Following decides who **buys**. Who **sells** depends on who holds something bought from that Caller, followed or not.

| Account | Caller posts a buy | Caller posts a trim or sell, `exit_mode = 'caller'` | The same, `exit_mode = 'ladder'` |
| --- | --- | --- | --- |
| Follows the Caller | risk checks, then buy | sell from that Caller's purchases | nothing sold; recorded as `own_targets` |
| Unfollowed, still holds a purchase from them | nothing | **sell from that Caller's purchases** | nothing |
| Unfollowed, holds nothing from them | nothing | nothing | nothing |

"Nothing" means no `trades` row. An average is never copied. Own targets and Max Loss keep running after an unfollow.

For a buy, load the accounts that follow the Caller. For a trim or sell, also load the accounts that bought from them:

```sql
select a.* from accounts a
 where $caller = any (a.followed_caller_ids)
    or exists (select from trades t
                where t.account_id = a.id and t.caller_id = $caller and t.action = 'buy');
```

This finds everyone who *ever* bought from the Caller. The trader then drops the unfollowed accounts with nothing left open, using these rules:

- **Open** means the filled quantity minus the `exit_lots` of sells that are working or filled, and never more than the broker says the account holds. A position closed in the broker's own app must not keep the Caller half-followed.
- **Size a copied sell from those purchases only.** With no open purchase from that Caller, sell nothing. The current code falls back to the whole position in that case; do not port that. This holds for stocks as well as options, and for followed Callers too.
- **Lock the purchases** (`select … for update` on their `trades` rows) while choosing quantities, so a copied sell and an own target cannot both sell the same contracts.
- **Record, then send.** Commit the sell's `trades` row and its `exit_lots` in one transaction, and only then send the order; afterwards update the row with the broker's answer. An approval does the same after cutting the quantity to what is still open. The database refuses a copied sell whose quantity differs from its links, and a refusal after the order was sent would leave a real sale unrecorded. The current code records after sending.

The database enforces the links. It cannot enforce that entries are for followers only, because Following changes over time; that check belongs to the fan-out.

## What changes when porting the trader

| This repo | Greenfield |
| --- | --- |
| `messages.id` | `ingest_events.external_id` (RelayDesk's id) and `ingest_events.id` (ours) |
| `messages.disposition`, `parse`, claim columns | the same columns on `ingest_verdicts`, plus `code` and `reason`; no `recap` |
| `trades.message_id` | `trades.ingest_event_id`, or `trades.system_key` for `max-loss:…`, `max-loss-failed:…`, `ladder:…` and `stop:…` ids |
| the Caller of a trade, joined from `messages.author_id` | `trades.caller_id` |
| `order_payload.lots` (`lotId`, `quantity`, `gainPct`) | `exit_lots` rows; `lots` leaves the payload |
| `callers.author_id` (Discord id) | `callers.id` (ours), with `discord_author_id` and `relaydesk_caller_id` beside it |
| `accounts.followed_caller_ids text[]`, null = everyone | `uuid[]` of `callers.id`, never null; empty = nobody |
| adapter `snaptrade` | removed |

`followedCallerIds` in `TradeSettingsSchema` must stop accepting null.

## To confirm with a real RelayDesk capture

- **Event id.** `external_id` must be unique per event. If RelayDesk reuses one alert id for the entry and its later trims or exits, the worker has to build a compound id. Otherwise the exits are dropped as duplicates.
- **Caller id.** Which payload field is stable enough for `relaydesk_caller_id`.
- **Exits.** No capture shows one yet, or whether it says how much to trim.
- **Other fields.** Event type, symbol, contract and price stay in `raw` until their names are known.

Not included: sign-in (`sessions`, `allowed_emails`), recaps, the tracked-callout book, and settings per Caller, which are still being decided.

## Test

Use a throwaway database. From the repo root:

```bash
createdb greenfield_test
for f in sql/greenfield/*.sql; do psql greenfield_test -X -1 -v ON_ERROR_STOP=1 -f "$f" || break; done
psql greenfield_test -X -q -v ON_ERROR_STOP=1 -f sql/greenfield/tests/schema.test.sql
dropdb greenfield_test
```
