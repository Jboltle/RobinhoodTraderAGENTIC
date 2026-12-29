# Greenfield schema (RelayDesk ingest)

The starting schema for the new RelayDesk-only repo. Nothing in this repo applies or reads it.

**Do not move these files into this repo's `supabase/migrations/`.** `supabase start` and `supabase db push` run everything in that directory, and these files create tables that already exist there. The new repo starts from an empty database, so copy them into its own `supabase/migrations/`. The file names already follow that convention. There is no data migration from `messages`.

| File | Tables |
| --- | --- |
| `20261229200000_accounts.sql` | `users`, `accounts` |
| `20261229200100_callers.sql` | `callers` |
| `20261229200200_ingest.sql` | `ingest_events`, `ingest_verdicts` |
| `20261229200300_trades.sql` | `trades` |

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
4. Otherwise it maps `raw` to a Callout, records `disposition` (with `parse` or `reason`), writes one `trades` row per following account, then sets `processed_at`.

## What changes when porting the trader

| This repo | Greenfield |
| --- | --- |
| `messages.id` | `ingest_events.external_id` (RelayDesk's id) and `ingest_events.id` (ours) |
| `messages.disposition`, `parse`, claim columns | the same columns on `ingest_verdicts`, plus `reason`; no `recap` |
| `trades.message_id` | `trades.ingest_event_id`, or `trades.system_key` for `max-loss:…`, `max-loss-failed:…` and `stop:…` ids |
| `callers.author_id` (Discord id) | `callers.id` (ours), with `discord_author_id` and `relaydesk_caller_id` beside it |
| `accounts.followed_caller_ids text[]`, null = everyone | `uuid[]` of `callers.id`, never null; empty = nobody |
| adapter `snaptrade` | removed |

`followedCallerIds` in `TradeSettingsSchema` must stop accepting null.

## To confirm with a real RelayDesk capture

- **Event id.** `external_id` must be unique per event. If RelayDesk reuses one alert id for the entry and its later trims or exits, the worker has to build a compound id. Otherwise the exits are dropped as duplicates.
- **Caller id.** Which payload field is stable enough for `relaydesk_caller_id`.
- **Other fields.** Event type, symbol, contract and price stay in `raw` until their names are known.

Not included: sign-in (`sessions`, `allowed_emails`), recaps and the tracked-callout book.

## Test

Use a throwaway database. From the repo root:

```bash
createdb greenfield_test
for f in sql/greenfield/*.sql; do psql greenfield_test -X -1 -v ON_ERROR_STOP=1 -f "$f" || break; done
psql greenfield_test -X -q -v ON_ERROR_STOP=1 -f sql/greenfield/tests/schema.test.sql
dropdb greenfield_test
```
