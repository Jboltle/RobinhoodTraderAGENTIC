# `supabase/migrations/`

Start from the files in `sql/greenfield/` on
[PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23). Do not copy
this repo's history: it creates tables such as `callouts`, `settings` and
`broker_connections` that later files drop.

PR #23 defines `users`, `accounts`, `callers`, `ingest_events`, `ingest_verdicts`,
`trades` and `exit_lots`. A Caller's key is our own uuid, with the Discord and
RelayDesk ids stored beside it.

Still to add:

| Table | Notes |
|-------|-------|
| `sessions`, `allowed_emails` | Sign-in. Same columns as `server/src/trader/db/schema.ts`. |
| `tracked_callouts` | Same, but keyed by ingest event and the new Caller id. |
| Settings per account and Caller | Requested by the owner; [PR #22](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/22) describes them. No PR has a table yet. |

Take check constraints and indexes from the old migrations, because `schema.ts`
leaves them out on purpose. Keep row level security on with no policies.
