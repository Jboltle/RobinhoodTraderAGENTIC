# Greenfield repo bootstrap

Status: draft. No target repo exists yet, so this is a layout and a copy list,
plus a small scaffold under [`greenfield/`](greenfield/).

The new repo trades RelayDesk alerts instead of Discord messages. It keeps this
repo's trader, brokers and dashboard, and leaves behind the Listener, the
`messages` table and the text parsers. The plan calls the parser "Jester"; in
this codebase it is **Jev** (`pipeline/jev.ts`, `pipeline/decide.ts`).

Source commit for everything below: `407a3bd`.

## Decisions needed

1. **New repo or in-place?** This document follows the plan's locked decision, a
   separate repo. [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16)
   describes migrating this repo in place. Only one should go ahead.
2. **How do positions close?** PR #16's v1 mapper accepts only RelayDesk `entry`
   events. With default settings (`exitMode: 'caller'`, Max Loss off) nothing
   would then sell a position automatically. Before live trading, either map
   RelayDesk exits or require `exitMode: 'ladder'` or Max Loss on every account.
3. **Repo name and URL.** The scaffold uses the placeholder `greenfield-trader`.

## Layout

`=` copy unchanged, `~` copy then edit, `+` new.

```text
greenfield-trader/
├── .env.example                      ~ scaffold: greenfield/.env.example
├── .github/workflows/test.yml        =
├── .railway/railway.ts               ~ RelayDesk secrets replace Discord ones
├── CONTEXT.md                        ~ Message -> Ingest event; drop Listener
├── Dockerfile.client                 =
├── client/                           = except the files listed below
├── docs/
│   ├── adr/0001-ingest-events-boundary.md      +
│   ├── reports/2026-10-20-bun-tls-upgrade-leak.md  = (why the server runs on Node)
│   └── specs/0001-caller-following.md          =
├── server/
│   ├── Dockerfile.server             ~ drop uv, Python and git
│   ├── docker-compose.yml            ~ drop ollama
│   ├── package.json                  ~ scaffold: greenfield/server/package.json
│   └── src/
│       ├── index.ts                  ~ supervise the RelayDesk worker
│       ├── relaydesk/                + auth, worker, alert schema, mapper
│       ├── shared/                   ~ config, types
│       └── trader/
│           ├── alpaca/ robinhood/ broker/   =
│           ├── book/                 = except track.ts
│           ├── pipeline/             ~ execute, riskFilter, summarize unchanged
│           ├── db/ db.ts             ~ ingest_events, ingest_verdicts
│           ├── poller.ts             ~ drains ingest_events
│           └── fills, lots, stops, maxLoss, dailyLoss, ladderMonitor, auth   =
├── supabase/migrations/              + one baseline, no history
└── tools/relaydesk-capture/          = from PR #16
```

## Copy unchanged

| Area | Files |
|------|-------|
| Brokers | [`robinhood/`](../server/src/trader/robinhood/), [`alpaca/`](../server/src/trader/alpaca/), [`broker/`](../server/src/trader/broker/), [`adapters.ts`](../server/src/trader/adapters.ts), [`credentials.ts`](../server/src/trader/credentials.ts) |
| Execution and risk | [`execute.ts`](../server/src/trader/pipeline/execute.ts), [`riskFilter.ts`](../server/src/trader/pipeline/riskFilter.ts), [`summarize.ts`](../server/src/trader/pipeline/summarize.ts), [`dailyLoss.ts`](../server/src/trader/dailyLoss.ts) |
| Positions and exits | [`lots.ts`](../server/src/trader/lots.ts), [`fills.ts`](../server/src/trader/fills.ts), [`stops.ts`](../server/src/trader/stops.ts), [`brokerStops.ts`](../server/src/trader/brokerStops.ts), [`maxLoss.ts`](../server/src/trader/maxLoss.ts), [`ladderMonitor.ts`](../server/src/trader/ladderMonitor.ts), [`book/ladder.ts`](../server/src/trader/book/ladder.ts), [`book/monitor.ts`](../server/src/trader/book/monitor.ts) |
| Sessions and events | [`auth.ts`](../server/src/trader/auth.ts), [`events.ts`](../server/src/trader/events.ts), [`logger.ts`](../server/src/shared/logger.ts), [`expansion.ts`](../server/src/shared/expansion.ts) |
| Dashboard | [`client/`](../client/), including `bun.lock`, minus the files under "Leave behind" |

Keep `bun.lock`. Most TanStack packages are pinned to `latest`, and a fresh
install without the lockfile broke vitest in the rehearsal.

## Copy, then edit

| File | Edit |
|------|------|
| [`pipeline/index.ts`](../server/src/trader/pipeline/index.ts) | Replace the parser step in `resolveCallout` with the RelayDesk mapper. Remove embed flattening, the Jev branches, the options-text guard and expansion routing. Keep the Following gate, risk, daily loss, entry check, sizing, lot matching and submit. |
| [`poller.ts`](../server/src/trader/poller.ts) | Drain `ingest_events`; remove the recap and deleted-message branches. Keep the rules under "Rules the new queue must keep". |
| [`db.ts`](../server/src/trader/db.ts), [`db/schema.ts`](../server/src/trader/db/schema.ts) | Replace `messages` with `ingest_events` and `ingest_verdicts`; drop the recap tables. |
| [`server.ts`](../server/src/trader/server.ts) | Drop `/api/recaps/performance`; build the feed from ingest events. |
| [`trader/index.ts`](../server/src/trader/index.ts) | Remove parser, recap and expansion wiring. |
| [`src/index.ts`](../server/src/index.ts) | Start the RelayDesk worker instead of the Python Listener. Keep the restart backoff, so a dead worker does not take down exits and Max Loss. |
| [`shared/types.ts`](../server/src/shared/types.ts) | Replace `DiscordEnvelope`; drop `DECISION_ENGINES`, `CalloutParser` and `LlmProvider`. |
| [`shared/config.ts`](../server/src/shared/config.ts) | Remove the Discord, Jev, LLM and futures settings; add the RelayDesk ones. |
| [`book/track.ts`](../server/src/trader/book/track.ts) | Take the ingest event instead of the Discord envelope. |
| [`envAudit.ts`](../server/src/scripts/envAudit.ts) | Remove the `server/listener/src` source. |
| [`fakeDb.ts`](../server/src/trader/__tests__/fakeDb.ts), [`devServer.ts`](../server/src/scripts/devServer.ts) | Mirror the new `TraderDb`; most route and monitor tests depend on `fakeDb.ts`, and the local sandbox runs on it. |
| [`__root.tsx`](../client/src/routes/__root.tsx), [`recaps.tsx`](../client/src/routes/recaps.tsx) | Remove the two `/performance` links; drop the recap query. Recaps still work from tracked positions. |

Rename `messageId` to `ingestEventId` and `authorId` to `callerId` in a separate
commit after the build is green, so the copy stays reviewable. The dashboard and
`/api/trades/:messageId/approve` use the same names.

## Leave behind

| Files | Reason |
|-------|--------|
| [`server/listener/`](../server/listener/) | Discord ingest is retired. |
| [`jev.ts`](../server/src/trader/pipeline/jev.ts), [`decide.ts`](../server/src/trader/pipeline/decide.ts), [`parseCallout.ts`](../server/src/trader/pipeline/parseCallout.ts), [`llm.ts`](../server/src/shared/llm.ts), [`embedText.ts`](../server/src/shared/embedText.ts) | No text parsing or LLM in v1. |
| [`recaps/`](../server/src/trader/recaps/), `client/src/routes/performance.tsx`, `client/src/components/performance/` | Built from Discord recap posts, which have no RelayDesk source yet. **Keep `performance/format.ts`**: four other components import it. |
| [`expansion/`](../server/src/trader/expansion/) | Routes futures callers by Discord id, and futures execution is still a stub. |
| [`supabase/migrations/`](../supabase/migrations/), [`startupSchema.ts`](../server/src/trader/db/startupSchema.ts) | Replaced by one baseline migration. |
| `actionDemo.ts`, `layaFinetune.py`, `parseCalloutPlayground.ts`, `parseEval.ts`, `backfillFills.ts`, `tickers.json`, `state-smoke/` | Parser tooling, a one-off repair of old rows, or not imported anywhere. |
| [`context.md`](../context.md), `docs/business/`, the other reports, ADR 0001 and 0002 | History of this repo. `context.md` also collides with `CONTEXT.md` on macOS and Windows. |
| `apisec-scan.yml` | Starter template that still names the sample project `VAmPI`. |

## Traps the compiler will not catch

- **Lots depend on the `messages` join.** `lotRows` in `db.ts` gets each buy's
  Caller from `messages`, and `openOptionLots` drops any lot without one. If the
  join is not repointed, Max Loss, stops and the ladder see no positions.
- **`feedVersion` is raw SQL** against `messages`, so it fails only at runtime.
- **The Listener sends the wake-up.** Its insert calls
  `pg_notify('messages_captured', …)`. The new worker must notify too, or the
  poller falls back to its timer.
- **`LLM_MODEL` is required at import.** Without the `config.ts` edit the server
  will not boot.
- **`npm run env:audit` crashes** while it still scans `server/listener/src`, and
  CI runs it.
- **`minConfidence` stops filtering** if the mapper gives every callout a
  confidence of 1. Hide the setting or define a real value.

## Rules the new queue must keep

These prevent double orders today and must survive the move to `ingest_events`:

1. Claim a row atomically before handling it.
2. Write the verdict first and `processed_at` only after every account has run.
3. If a row has a verdict but no `processed_at`, finish the mark. Never fan out again.
4. Record anything older than two minutes as `missed`; never trade it.
5. Keep one trade row per account per event, enforced by a unique index.

## Steps

1. Create an empty repo with fresh history. Record `407a3bd` in the first commit.
2. Copy the unchanged and to-edit files, then lay `docs/greenfield/` over them.
3. Fix the compiler errors, then the traps above.
4. Write the baseline migration ([notes](greenfield/supabase/migrations/README.md)).
5. Add `relaydesk/` ([notes](greenfield/server/src/relaydesk/README.md)) once the
   feasibility report is a "go".
6. Do the rename commit.
7. Deploy with `TRADE_EXECUTION_MODE=paper_only` until decision 2 is settled.

Users sign in and connect their brokers again, because no data is migrated.
Following starts empty, because the saved ids are Discord author ids.

## Rehearsal

The copy list was tested on a scratch export of `407a3bd`:

| Check | Result |
|-------|--------|
| Server typecheck after deleting the parser, recap, expansion and poller files | 15 errors in 5 files: `db.ts`, `db/schema.ts`, `trader/index.ts`, `pipeline/index.ts`, `server.ts` |
| Same, with the scaffold's shorter dependency list | Same 15 errors |
| Server tests that pass with no edits | 15 suites, 162 tests: brokers, lots, risk, daily loss, ladder |
| Client without the performance page | 2 type errors, both nav links in `__root.tsx`; all 109 remaining tests pass |

The other server suites need `fakeDb.ts`, `server.ts` or `pipeline/index.ts`
edited before they can load. Nothing was run against RelayDesk, a database or a
broker.
