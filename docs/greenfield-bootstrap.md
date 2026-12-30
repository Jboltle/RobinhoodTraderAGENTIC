# Moving RelayDesk to a new repo

Status: **decided on Dec 29, 2026.** The RelayDesk version goes in a new private
repo named `callout-trader`, and the scaling and crash fixes are built there only.
The current trader stays in this repo. [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16),
which migrates this repo in place, is no longer the plan.

The new repo trades RelayDesk alerts instead of Discord messages. It keeps the
trader, brokers and dashboard, and ends up without the Listener, the `messages`
table and the text parsers. The plan calls the parser "Jester"; in this codebase
it is **Jev** (`pipeline/jev.ts`, `pipeline/decide.ts`).

Written against commit `407a3bd`.

## What the decision means

- The new repo's database starts empty: users sign in, connect brokers and choose
  Callers again. It gets its own hosting, database and domain.
- This repo keeps running untouched while the new one is built.

**Still open: how do positions close?** No RelayDesk exit has been captured, and the
mapper in [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) trades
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
folder, which is not copied. A `pr:` line in the list takes the finished file from an
open PR, without that PR's earlier commits.

**The first commit still contains the parsers, recaps and futures expansion.** The
trader imports them, so a copy without them does not compile. Copying them and
removing them one step at a time keeps every commit passing.

It is not ready to run or deploy: `src/index.ts` and `Dockerfile.server` still
expect the Listener, and `.railway/railway.ts` still describes this repo's
Railway project. Do not run a `railway config` command in the copy before step 2.

The list includes the design docs: the ADR from
[PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17) and the specs from
[PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18) and
[PR #22](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/22). From then on, edit
them in the new repo.

### Changes to the current trader that the copy also needs

The copy is taken at `407a3bd`, before two changes. Neither is ready, and the first
commit does not wait for them:

- [PR #34](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/34): a callout with
  no price is skipped by default. An account setting allows buying it at the live price,
  within that account's slippage setting.
- A follow-up PR: entry size comes only from the user's settings, never from the
  Caller's share count.

If they merge here before the first commit is made, copy from `main` and run the script
again. Otherwise apply each one on top, as one commit, once it merges:

```bash
git diff --binary <parent> <merge> -- . ':(exclude)README.md' ':(exclude)supabase/migrations' |
  git -C ../new-repo apply --index
```

`<merge>` is the PR's squash or merge commit on `main` and `<parent>` is the commit
before it. PR #34 at `bfa1bb7` applies to the copy without conflicts, and all tests
pass. It conflicts with PR #29 in `client/src/lib/api.ts`, where both add rejection
codes: keep both.

Either way, PR #34's migration is left out, so the new schema in step 4 must include
its two settings columns, `buy_unpriced_callouts` and `slippage_pct`.

Until PR #34 is in, the copied trader sends a buy with no price as a market order. The
mapper in PR #21 rejects such entries, and must keep doing so until then.

### Never copied

| Files | Reason |
|-------|--------|
| `server/listener/` | Discord ingest is retired. |
| `supabase/migrations/`, `supabase/rollback/` | Replaced by a new starting schema (step 4). |
| `actionDemo.ts` and its test, `layaFinetune.py`, `parseCalloutPlayground.ts`, `parseEval.ts`, `backfillFills.ts`, `tickers.json`, `server/state-smoke/`, `server/scripts/` | Parser tooling, one-off scripts, or not imported. |
| `README.md`, `context.md`, `docs/business/`, the other reports | About this repo. The new repo needs its own README. `context.md` also collides with `CONTEXT.md` on macOS and Windows. |
| `apisec-scan.yml` | Starter template that still names the sample project `VAmPI`. |

## Steps

1. **Copy.** Run the script, scan the folder for secrets and captured values, then
   `git init` in it and commit. Never push this repo's branches to the new one: some
   hold captured values in old commits. Record `407a3bd`, or the commit you copied from,
   in the message.
2. **Remove the Listener's leftovers.** Edit `src/index.ts` (keep the restart
   backoff for the RelayDesk worker, so a dead worker does not take down exits and
   Max Loss), `Dockerfile.server` (drop uv, Python and git), `docker-compose.yml`
   and `CONTEXT.md`. In `.railway/railway.ts`, change the project, repo and secrets.
3. **Apply the client changes from
   [PR #29](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/29), then remove
   recaps and the futures expansion.** In that order, because PR #29 edits the same
   navigation and generated routes. Delete `trader/recaps/`,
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
6. **Start the worker** from
   [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31)
   ([notes](greenfield/server/src/relaydesk/README.md)). Its files can move earlier,
   because nothing starts it. Run it against RelayDesk once the
   [feasibility checklist](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25)
   is a "go".
7. **Rename** `messageId` to `ingestEventId` and `authorId` to `callerId` in a
   separate commit. The dashboard and `/api/trades/:messageId/approve` use the same names.
8. **Deploy** with `TRADE_EXECUTION_MODE=paper_only` until
   [Before live trading](#before-live-trading) is met.

Take the capture tools from
[PR #33](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/33), then
[PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27), not from PR #16.
Captures are never committed, sanitized or not.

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
- **The wake-up changes channel.** The Listener notifies `messages_captured`; PR #31
  notifies `ingest_events_captured`. The poller must listen on the new one, or it
  falls back to its timer.
- **`LLM_MODEL` is required at import.** Without the `config.ts` edit the server
  will not boot.
- **`minConfidence` no longer filters.** PR #21 gives every callout a confidence
  of 1, so hide the setting.

## Queue rules

Rules 1 and 4 are in today's code. The rest change it.

1. **Claim a row atomically** before handling it.
2. **Judge and plan in one transaction.** It writes the verdict, one work row for
   every account in scope, and `processed_at`. `processed_at` therefore means "the
   work is recorded", not "every account has run".
3. **Never fan out an event that has `processed_at`.** After a crash, continue from
   its work rows. An event without `processed_at` has no verdict and no work rows, so
   judging it again is safe.
4. **Never open a trade** from a callout older than two minutes.

**The unique index on `trades` does not prevent a double order.** Today the order is
sent first and its row is written afterwards, so the index can only drop the second
record. The verdict does not fully prevent it either: `setDisposition` logs a failed
write and trades anyway, and the running trader then retries the callout. With the
real pipeline and poller on a fake database:

| Failure during one buy | Orders sent | Rows stored |
|---|---|---|
| Database down for the verdict, trade and `processed_at` writes, then back | **2** | 1 |
| Only the trade write fails | 1 | **0** |

So:

5. **Stop if the transaction in rule 2 fails.** Nothing was saved, so nothing trades.
6. **Record, then send.** Commit the `trades` row, with an order id we generate,
   before calling the broker. Send only if that insert created the row, then update it
   with the broker's answer. The unique index then does prevent a second order.
7. **Resume per account after a crash.** Run the work rows with no order recorded. If
   an order is recorded but the broker's answer is unknown, never send it again: look
   it up by our order id, and ask a person if that does not settle it. Today every
   account not yet reached is skipped, which for an exit means it keeps the position.
8. **Queue per account, not per event.** Today each callout waits for every account
   to finish the one before it, so one slow broker delays everybody.
9. **A late exit becomes a sale waiting for approval**, whatever the account's
   execution mode. It is sized from what the account still holds from that Caller, and
   approving it reads the position and price again. It is never sold automatically.
   Accounts using their own exits get no such sale. Today an exit older than two
   minutes is recorded as `missed` and never sold.

[PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18) has the full rules
for each account and state.

## Before live trading

Until RelayDesk exits are mapped, every live account needs **both**:

- **Trim targets** (`exitMode: 'ladder'`), which sell only at or above a gain
  target. They never sell a losing position. The targets must add up to 100%, or
  part of a winner is never sold; nothing checks this today.
- **Max Loss**, which sells only at a loss. It never takes a profit.

Both are off by default, and nothing in the code requires them, so the new repo
must refuse live trading on an account that lacks either. Even with both on, a
position that stays between the two levels is held until it expires or someone
closes it.

### One trader per broker account

**A broker account is never connected to both traders.** Each would buy the same
callouts and sell positions the other opened. An account goes live in the new repo only
after:

1. its positions from the current trader are closed;
2. it has no open orders and no trades waiting for approval there;
3. it is disconnected from the current trader.

This includes Alpaca: the new repo needs keys for a different paper account. While
`TRADE_EXECUTION_MODE=paper_only` is set, the trader refuses Robinhood logins, so
only Alpaca paper can trade.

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
