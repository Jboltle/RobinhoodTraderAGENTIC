# Option: move to a new repo

Status: **proposed, waiting on the owner.** No repo has been created. This
document shows what a new RelayDesk-only repo would take, so it can be compared
with [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16), which
migrates this repo in place.

The new repo would trade RelayDesk alerts instead of Discord messages. It keeps
the trader, brokers and dashboard, and ends up without the Listener, the
`messages` table and the text parsers. The plan calls the parser "Jester"; in
this codebase it is **Jev** (`pipeline/jev.ts`, `pipeline/decide.ts`).

Written against commit `407a3bd`.

## Decisions for the owner

1. **New repo or this one?** Steps 2 to 7 below are much the same work either way.

   | | New repo | In place |
   |---|---|---|
   | Database | Starts empty: users sign in, reconnect brokers and choose Callers again | Existing users and trades stay, and the tables change under a live database |
   | While building | This repo keeps running untouched | Changes land beside the running trader |
   | Deployment | New Railway project, database and domain | Existing ones |

2. **How do positions close?** No RelayDesk exit has been captured, and the mapper
   in [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) trades
   entries only. Until exits can be mapped, an account needs its own; see
   [Before live trading](#before-live-trading).

## The first commit

[`greenfield/copy-list.txt`](greenfield/copy-list.txt) is the exact list of files
to copy. To build the copy and test it:

```bash
docs/greenfield/check-copy.sh ../new-repo   # must be empty or not exist yet
```

The script copies the list into the empty folder, applies
[`first-commit.patch`](greenfield/first-commit.patch), then runs the same install,
typecheck, tests and `env:audit` as `test.yml`. CI runs it when
`docs/greenfield/` changes. The patch stops `env:audit` from scanning the Listener
folder, which is not copied.

**The first commit still contains the parsers, recaps and futures expansion.** The
trader imports them, so a copy without them does not compile. Copying them and
removing them one step at a time keeps every commit passing.

It is not ready to run or deploy: `src/index.ts` and `Dockerfile.server` still
expect the Listener, and `.railway/railway.ts` still describes this repo's
Railway project. Do not run a `railway config` command in the copy before step 2.

### Never copied

| Files | Reason |
|-------|--------|
| `server/listener/` | Discord ingest is retired. |
| `supabase/migrations/`, `supabase/rollback/` | Replaced by a new starting schema (step 4). |
| `actionDemo.ts` and its test, `layaFinetune.py`, `parseCalloutPlayground.ts`, `parseEval.ts`, `backfillFills.ts`, `tickers.json`, `server/state-smoke/`, `server/scripts/` | Parser tooling, one-off scripts, or not imported. |
| `README.md`, `context.md`, `docs/business/`, the other reports, ADR 0001 and 0002 | About this repo. The new repo needs its own README. `context.md` also collides with `CONTEXT.md` on macOS and Windows. |
| `apisec-scan.yml` | Starter template that still names the sample project `VAmPI`. |

## Steps

1. **Copy.** Run the script, then `git init` in the folder and commit. Record
   `407a3bd`, or the commit you copied from, in the message.
2. **Remove the Listener's leftovers.** Edit `src/index.ts` (keep the restart
   backoff for the RelayDesk worker, so a dead worker does not take down exits and
   Max Loss), `Dockerfile.server` (drop uv, Python and git), `docker-compose.yml`
   and `CONTEXT.md`. In `.railway/railway.ts`, change the project, repo and secrets.
3. **Remove recaps and the futures expansion.** Delete `trader/recaps/`,
   `trader/expansion/`, `client/src/routes/performance.tsx` and
   `client/src/components/performance/`, except `format.ts`, which other
   components import. Run `bun run generate-routes`; the typecheck then points at
   the two dead links in `__root.tsx`. Recaps still work from tracked positions.
4. **Switch to `ingest_events`.** Start from the schema in
   [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23)
   ([what it lacks](greenfield/supabase/migrations/README.md)), then port the files
   under [Files to edit](#files-to-edit) with the mapper from PR #21.
5. **Delete the parser hot path:** `jev.ts`, `decide.ts`, `parseCallout.ts`,
   `llm.ts`, `embedText.ts` and their tests. Replace `server/package.json` and
   `.env.example` with the ones in [`greenfield/`](greenfield/), then run
   `npm install` to update the lockfile. That removes 23 packages and changes no
   other version.
6. **Add the worker** from
   [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31)
   ([notes](greenfield/server/src/relaydesk/README.md)) once the
   [feasibility checklist](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25)
   is a "go".
7. **Rename** `messageId` to `ingestEventId` and `authorId` to `callerId` in a
   separate commit. The dashboard and `/api/trades/:messageId/approve` use the same names.
8. **Deploy** with `TRADE_EXECUTION_MODE=paper_only` until
   [Before live trading](#before-live-trading) is met.

If the capture tools move too, take them from
[PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) once its review
fixes are in, not from PR #16. Captures are never committed, sanitized or not.

## Files to edit

| File | Edit |
|------|------|
| [`pipeline/index.ts`](../server/src/trader/pipeline/index.ts) | Replace the parser step in `resolveCallout` with the mapper. Remove embed flattening, the Jev branches, the options-text guard and expansion routing. Keep risk, daily loss, entry check, sizing, lot matching and submit. Change the Following gate: it decides who **buys**, while a Caller's exit also reaches accounts still holding a position from them ([PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23), "Who trades"). |
| [`poller.ts`](../server/src/trader/poller.ts) | Drain pending `ingest_verdicts`; remove the recap and deleted-message branches. Follow [Queue rules](#queue-rules). |
| [`db.ts`](../server/src/trader/db.ts), [`db/schema.ts`](../server/src/trader/db/schema.ts) | Replace `messages` and the recap tables with the PR #23 tables. Delete `startupSchema.ts`: the new schema already has its columns. |
| [`server.ts`](../server/src/trader/server.ts) | Drop `/api/recaps/performance`; build the feed from ingest events. |
| [`trader/index.ts`](../server/src/trader/index.ts) | Remove parser, recap and expansion wiring. |
| [`shared/types.ts`](../server/src/shared/types.ts), [`shared/config.ts`](../server/src/shared/config.ts), [`vitest.config.ts`](../server/vitest.config.ts) | Remove the Discord, Jev, LLM and futures types and settings; add the RelayDesk ones. |
| [`book/track.ts`](../server/src/trader/book/track.ts) | Take the ingest event instead of the Discord envelope. |
| [`fakeDb.ts`](../server/src/trader/__tests__/fakeDb.ts), [`devServer.ts`](../server/src/scripts/devServer.ts) | Mirror the new `TraderDb`. Most route and monitor tests depend on `fakeDb.ts`. |
| [`ladderMonitor.ts`](../server/src/trader/ladderMonitor.ts), [`maxLoss.ts`](../server/src/trader/maxLoss.ts) | No change to compile. Per-Caller settings will need both changed ([PR #22](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/22)). |

Everything else is used as copied. Keep `client/bun.lock`: most TanStack packages
are pinned to `latest`, and a fresh install without it broke vitest.

### Traps the compiler will not catch

- **Lots depend on the `messages` join.** `lotRows` in `db.ts` gets each buy's
  Caller from `messages`, and `openOptionLots` drops any lot without one. If the
  join is not repointed, stops and the ladder see no positions.
- **`feedVersion` is raw SQL** against `messages`, so it fails only at runtime.
- **The Listener sends the wake-up**, `pg_notify('messages_captured', …)`. The new
  worker must notify too, or the poller falls back to its timer.
- **`LLM_MODEL` is required at import.** Without the `config.ts` edit the server
  will not boot.
- **`minConfidence` no longer filters.** PR #21 gives every callout a confidence
  of 1, so hide the setting.

## Queue rules

Keep these from today's code:

1. Claim a row atomically before handling it.
2. Write the verdict first and `processed_at` only after every account has run.
3. If a row has a verdict but no `processed_at`, never fan the whole event out again.
4. Never open a trade from a callout older than two minutes.

**The unique index on `trades` does not prevent a double order.** The order is sent
first and its row is written afterwards, so the index can only drop the second
record. The verdict does not fully prevent it either: `setDisposition` logs a failed
write and trades anyway, and the running trader then retries the callout. With the
real pipeline and poller on a fake database:

| Failure during one buy | Orders sent | Rows stored |
|---|---|---|
| Database down for the verdict, trade and `processed_at` writes, then back | **2** | 1 |
| Only the trade write fails | 1 | **0** |

The new queue must therefore also:

5. **Stop if the verdict cannot be saved.** No verdict, no fan-out.
6. **Record, then send.** Save one row per account, in the same transaction as the
   verdict. Claim that row before sending its order, then update it with the
   broker's answer. The unique index then does prevent a second order.
7. **Resume per account after a crash.** Run the rows nobody claimed. Flag rows that
   were mid-send for a person to check. Today every account not yet reached is
   skipped, which for an exit means it keeps the position.
8. **Queue per account, not per event.** Today each callout waits for every account
   to finish the one before it, so one slow broker delays everybody.
9. **Give exits their own late rule.** Today an exit older than two minutes is
   recorded as `missed` and never sold. Alert the user, or sell only what came
   from that Caller.

## Before live trading

Until RelayDesk exits are mapped, every live account needs **both**:

- **Trim targets** (`exitMode: 'ladder'`), which sell only at or above a gain
  target. They never sell a losing position. The targets must add up to 100%, or
  part of a winner is never sold; nothing checks this today.
- **Max Loss**, which sells only at a loss. It never takes a profit.

Both are off by default, and nothing in the code requires them, so the new repo
should refuse live trading on an account that lacks either. Even with both on, a
position that stays between the two levels is held until it expires or someone
closes it.

## What was tested

On `407a3bd`, Dec 29, 2026:

| Check | Result |
|-------|--------|
| `check-copy.sh` into an empty folder | Passes. Server: 1,054 tests passed, 7 skipped because they need Postgres. Client: 109 passed. |
| The copy after deleting the parsers, recaps, expansion and their tests, with the scaffold's `package.json` | 21 type errors in 9 files, all listed above except the pipeline and poller tests. 16 suites (163 tests) pass unedited. |
| Client without the performance page | 2 type errors, both links in `__root.tsx`; all 109 tests pass |

Nothing was run against RelayDesk, a database or a broker, and no Docker image was
built.

The check cannot notice a missing file that install, typecheck and tests never use,
such as `.gitignore`, the deploy files or `rhConnect.ts`. The list includes them.
