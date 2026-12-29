# `ingest_events` as the ingest boundary in the greenfield repo

Status: proposed. Applies to the greenfield RelayDesk repo only. This repo
keeps running on [ADR-0001](0001-database-as-integration-boundary.md) and
[ADR-0002](0002-jev-decides-the-action.md) until it is retired.

The Discord user token behind the Listener was invalidated, so nothing writes
`messages` any more. The same room's callouts still reach us through
RelayDesk, already normalized. The new repo ingests RelayDesk and nothing
else, and starts from an empty database.

We keep the rule from ADR-0001, that the database is the entire interface
between capture and trading, and replace the table it runs through. A
RelayDesk worker writes every event it sees to `ingest_events` and does
nothing else. The trader's poller finds events without a finished verdict,
judges each one once, and records the result in `ingest_verdicts`. There is no
`messages` table, no Listener, and no migration of `messages` history.

| Table | Only writer | Holds |
| --- | --- | --- |
| `ingest_events` | RelayDesk worker | `external_id` (unique), `occurred_at`, `raw` jsonb, a caller label for the feed |
| `ingest_verdicts` | Trader poller | One row per event: the claim, `disposition`, `parse` (a Callout), a failure reason, `processed_at` |

The rules at the boundary:

- **Idempotency is RelayDesk's id.** WebSocket and REST deliver the same
  events through the same insert, `ON CONFLICT (external_id) DO NOTHING`, so
  running both, reconnecting, or re-reading history never queues an event
  twice.
- **The worker stores; it never judges.** It writes every event type with its
  full payload, including those the mapper cannot read yet. Deciding what is
  tradeable belongs to the poller.
- **The mapper is structured and fails closed.** A Zod-validated
  `RelayDeskAlert` becomes a Callout with no Jev, Jester or LLM call. An event
  that is not a trade instruction is `not_callout`, a payload that is
  incomplete or does not validate is `failed` with a reason, and an event past
  the staleness window is `missed`. None of these trade, and an unrecognized
  payload is never assumed to be an entry.
- **A verdict is fanned out at most once.** The poller claims the event before
  judging it and sets `processed_at` after fan-out. A disposition without
  `processed_at` means a crash mid fan-out: the poller finishes the mark and
  does not trade again. `trades` is unique on account and ingest event as the
  second guard.
- **Following is applied at fan-out.** Ingest is global, as it is today.

## Considered options

- **Write RelayDesk events into `messages`.** Least code, but its key is a
  Discord snowflake, its columns describe a Discord post, and its rows exist
  to be parsed as text. A RelayDesk event is none of these.
- **One table with the verdict on the row, as `messages` has now.** One fewer
  join. We split it so that each table has one writer and the captured event
  is never updated, which lets a verdict be recomputed from `raw` when the
  mapper changes.
- **Worker calls the trader directly.** Saves the queue hop, but brings back
  the delivery and retry machinery ADR-0001 removed.

## Consequences

- Catch-up after downtime is still the live query. The first REST read may
  return old activity; it is stored and lands as `missed`, because staleness is
  measured from `occurred_at`, not from capture.
- The queue is a join between two tables instead of a partial index on one.
- RelayDesk is a single point of failure: an outage, an API change, a lost
  subscription or a terms-of-service objection stops ingest, with no second
  source. A stale-ingest alert during market hours is part of this design, not
  an extra.
- The worker only reads from RelayDesk, plus the Firebase token refresh. It
  never changes bots, brokers or trades there, and the dashboard reads our
  database, never RelayDesk.
- First write wins. If RelayDesk edits or withdraws an event under the same
  id, we do not see the change.
- "Message" and "Listener" leave the new repo's glossary; the raw row is an
  **Ingest event**. A Caller is identified by Discord author id when the
  payload has one, otherwise by a stable RelayDesk caller id.

## Before this is accepted

No live payload has been captured yet, so the field names above are ours, not
RelayDesk's. The feasibility session has to show that:

1. Every callout has a stable id, and it is **the same id over WebSocket and
   REST**. If the ids differ, the unique key does not dedupe and one callout
   can trade twice; run a single transport until that is solved.
2. Every callout visible in RelayDesk reaches at least one transport well
   inside the staleness window.
3. Payloads carry the contract, direction and caller without reading free
   text, for exits as well as entries. Entries without readable exits would
   open positions the Caller's exit never closes.

If any of these fails, this decision is revisited before the worker is built.
