# `supabase/migrations/`

Start with one baseline migration. Do not copy this repo's history: it creates
tables such as `callouts`, `settings` and `broker_connections` that later files drop.

| Table | Source |
|-------|--------|
| `users`, `sessions`, `allowed_emails`, `accounts` | Same columns as `server/src/trader/db/schema.ts`. Include the two daily-loss columns that `startupSchema.ts` adds at boot. |
| `trades` | Same, with `ingest_event_id` in place of `message_id`. Keep the unique index on account and event. |
| `callers`, `tracked_callouts` | Same, keyed by `caller_id` and `ingest_event_id`. |
| `ingest_events`, `ingest_verdicts` | New. The ingest ADR and schema task own their columns. |

Not carried over: `messages`, `callouts`, `recaps`, `recap_insights`, `settings`,
`broker_connections`.

Take check constraints and indexes from the old migrations, because `schema.ts`
leaves them out on purpose. Keep row level security on with no policies.
