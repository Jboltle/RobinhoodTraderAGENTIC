# Spec: RelayDesk Ingest

Status: draft; build is blocked on the feasibility go/no-go below
Produced by: grilling session, 2026-12-29 (see `CONTEXT.md` for glossary — Callout, Caller, Disposition, Following)

> **Payload shapes are unverified.** No RelayDesk response or WebSocket frame has been committed to this repo. Endpoint names, field names and the claim that alerts carry complete trade fields are assumptions until a capture from a signed-in account confirms them. The decisions below are locked; anything that depends on a payload is marked as such.

## Problem Statement

The Discord user token behind the Listener has been invalidated, so no new Messages arrive and nothing trades. The paid room's callouts still show up in RelayDesk, whose own Discord bot reads the room and turns posts into structured alerts. Users need those callouts to reach their brokers quickly enough to trade, without the time and misreads that come from interpreting free text, and they still want to choose *people* to copy, not configure bots.

## Solution

Make RelayDesk the only source of callouts, in a **new greenfield repo**. A small worker signs in with a refreshed Firebase token, listens to RelayDesk's WebSocket, and polls its activity API as a backup. Each alert is stored raw, once, as an **Ingest event**. A structured mapper validates the alert and turns it into a **Callout** with no Jev or LLM call. From there the existing risk checks and per-account broker fan-out apply, gated by **Following** exactly as today. An alert that can't be mapped is recorded with a reason and never traded.

### Domain alignment

| RelayDesk / transport | Our language |
| --- | --- |
| Activity item or `signalEvents` frame | **Ingest event**: a raw row in `ingest_events`. Not a Message. |
| Structured trade fields in the payload | Input to the **structured mapper**. Not a Callout until validated. |
| Mapped alert with Disposition `callout` | **Callout**: same meaning as today, an options trade instruction |
| Author in the payload | **Caller**: Discord author ID when present, else a stable RelayDesk caller ID plus display name |
| A user's copy-trade selection | **Following**: semantics unchanged |

_Avoid_ in the new repo's ingest path: Listener, Message, Jester/Jev, LLM parse.

## User Stories

1. As a trader, I want callouts to reach my broker within seconds of RelayDesk publishing them, so that I get a price close to the Caller's.
2. As a trader, I want callouts read from structured fields instead of interpreted from text, so that the ticker, strike, expiration and side are the ones that were called.
3. As a trader, I want to follow Callers (people), so that I never have to configure a bot.
4. As a trader, I want trades never placed from a Caller I don't follow, enforced on the server, so that it holds while my dashboard is closed.
5. As a trader, I want my activity feed to show what RelayDesk surfaced, filtered by Following, so that my feed reflects my selection.
6. As a trader, I want an alert that can't be read completely to be skipped with a visible reason, so that my money never follows a guess.
7. As a trader, I want each alert acted on at most once, even when it arrives over both the WebSocket and the backup poll, so that I never get a double order.
8. As a trader, I want alerts that arrive too late recorded as missed, so that catching up after downtime never buys at an old price.
9. As a user, I want a new Caller to appear in my picker after their first ingested alert, so that the roster needs no manual upkeep.
10. As the operator, I want ingest to run 24/5 on Railway and refresh its own Firebase token, so that it needs neither a headless browser nor an hourly login.
11. As the operator, I want an alert when ingest goes stale during market hours, so that a silent failure doesn't cost a session.
12. As the operator, I want the raw JSON kept for every Ingest event, so that I can diagnose and replay when RelayDesk changes its shape.

## Implementation Decisions

- **RelayDesk is the only source of truth.** No dual ingest and no dedupe against Discord. The new system depends on the subscription, RelayDesk's API stability and its terms.
- **Greenfield repo, not a retrofit of `messages`.** Copy the `Callout`, `Decision` and settings types, the risk checks, broker adapters and dashboard patterns. Never port `server/listener/`, the `messages` migrations, or the LLM/Jev dependencies of the default processor. This repo stays as a frozen reference; there is no data migration.
- **The database stays the integration boundary**, as in ADR 0001, with `ingest_events` replacing `messages` as the work queue. The worker only captures; it never maps or trades. The boundary gets its own ADR.
- **Core tables:**
  - `ingest_events`: `external_id` (unique), `occurred_at`, `raw` jsonb, and a denormalized Caller label for the UI.
  - `ingest_verdicts`: Disposition, `parse` (the Callout, present exactly when the Disposition is `callout`), `processed_at`.
  - `callers`, `users`, `accounts`, `trades` and sessions carry over in concept, with Following still in the settings jsonb.
- **Idempotency is RelayDesk's `external_id`.** The worker inserts and ignores conflicts, so a reconnect, a redeploy or the same alert on both transports yields one row. This requires the ID to be stable and identical on REST and WebSocket, which the capture must confirm.
- **No Jev or LLM on the hot path.** A Zod-validated `RelayDeskAlert` goes through `mapRelayDeskAlertToCallout(raw)` to a Callout. This is the main latency and accuracy gain. Incomplete or invalid payloads get Disposition `failed` or `missed` with a reason. A text fallback, if ever wanted, is a later spec.
- **WebSocket first, REST as backup.** The worker subscribes to `signalEvents` and reconnects with a fresh token on disconnect. Polling `GET /api/activity`, with a cursor if the API offers one, fills gaps after a drop or deploy. RelayDesk does not push to our URL: its webhooks are inbound to RelayDesk only.
- **Auth is a token refresh loop.** The Firebase ID token lasts about an hour. The worker exchanges a refresh token at `securetoken.googleapis.com` every 45–50 minutes and holds the ID token in memory. `RELAYDESK_FIREBASE_REFRESH_TOKEN` lives in Railway secrets; no email or password is stored anywhere. A headless browser is a last resort if refresh is blocked, not the design.
- **Following is unchanged and server-side.** The gate runs per account before the risk checks, and an unfollowed Caller produces no trade and no per-account record. The default remains `[]` (follow no one). See [0001](0001-caller-following.md).
- **The UI never talks to RelayDesk.** It reads our Postgres through our API and SSE. An authenticated `GET /api/ingest/events?since=` may expose Ingest events to our own apps. Layout and components belong to spec 0003.
- **Stale-ingest alerting** uses Healthchecks or logs and fires when no events arrive for N minutes during market hours.

### Feasibility gate

A research-only listener (`listen-signals.mjs`: WebSocket plus poll, writing JSONL, with no database and no trading) runs for one regular session. Results go in `docs/research/relaydesk-feasibility.md`. If any of the first three checks fails, the build stops until a fallback is documented.

1. **Coverage**: does every callout visible in RelayDesk's UI appear on REST, WebSocket or both, and how quickly?
2. **Structure**: do payloads carry ticker, strike, expiration, side, size and a Caller ID without reading text?
3. **Stability**: is there a stable `external_id` per alert?
4. **Auth**: can token refresh be automated, or only a manual hourly token?
5. **Rate limits**: are there `429`s or backoff headers on either transport?

## Testing Decisions

- Tests assert external behavior only: payloads in, trades and DB writes out, never internal call order.
- **Fixtures come from real captures**, sanitized of tokens, account data and personal details, and stored under `server/src/relaydesk/__fixtures__/`. Hand-written payloads don't count as evidence of RelayDesk's shape.
- **Mapper seam (new)**: unit tests over the fixtures. Complete alert → the expected Callout; missing or malformed contract field → no Callout and a reason; unknown extra fields → tolerated.
- **Processor seam (existing pattern)**: the pipeline driven with a fake DB and fake broker. Cases: followed Caller → trade path proceeds; unfollowed or `[]` → no trade and no per-account record; stale alert → `missed`, no trade; unmappable alert → `failed`, no trade; no LLM or Jev call in any case.
- **Ingest seam**: the same `external_id` delivered twice, including once per transport, yields one row and one fan-out. A dropped WebSocket followed by a poll recovers the missed alert.
- **Auth seam**: refresh runs before expiry, and a rejected token triggers one refresh and a retry, against a fake token endpoint.
- Parity with the Listener is not tested, because the Listener can no longer run. A manual spot check against RelayDesk's UI during capture stands in for it.

## Out of Scope

- The Discord Listener, the `messages` table and the webhook resender.
- Jev or LLM parsing on the production hot path, including a text fallback for incomplete alerts.
- Dual-source ingest and dedupe against Discord.
- Rebuilding RelayDesk, or a bot builder of any kind.
- Exporting RelayDesk signals to third parties, and outbound webhooks of our own.
- Storing login passwords in env.
- Dashboard layout and components (spec 0003).

## Further Notes

**Open questions, not settled in the session:**

- **Exits.** The mapper needs to tell a Buy, Average, Trim and Sell apart, and to know a Trim's size. Whether RelayDesk alerts carry that is unknown. Shipping entries alone would open positions that no Caller exit closes, leaving only Max Loss and the user's own trim ladder, so this needs a decision before live trading.
- **Caller identity.** If payloads carry no Discord author ID, existing Following lists won't match the new Caller IDs, and each user has to pick again or be mapped by hand.
- **Poll cadence.** The session assumed 2–5 seconds. The draft plan in [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) sets a floor of 30 seconds. At 30 seconds, "within seconds" holds only while the WebSocket is up, and the poll alone uses up to a quarter of today's two-minute staleness window.
- **Stale threshold.** N is unset. Callouts can be far apart, so silence alone doesn't prove a fault; tracking the last successful poll or socket heartbeat as well would avoid false alarms.
- **Repo strategy.** #16 describes migrating this repo in place. This spec records the session's greenfield decision, so one of the two documents needs to change.

**Terms of service.** RelayDesk's terms, as quoted in the reference notes in [#12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12), restrict reverse engineering, commercial exploitation without authorization and use beyond "personal trading activities". This system reads a private API and fans out to several users' accounts, so the account holder should settle that before the worker runs in production. The same notes point to RelayDesk's partner program and its MCP connector as sanctioned routes.

**Capture tooling** (`parse-har.mjs`, `intercept.mjs`, `poll-activity.mjs`) is in `discord-test/relaydesk-capture/` on #16's branch, not on `main`. `listen-signals.mjs` is not written yet, though `capture-api-endpoints.mjs --listen` there already covers much of it. HAR files and raw captures hold live session tokens and must never be committed.

**Next documents:** the feasibility report, the `ingest_events` boundary ADR, a payload appendix to this spec once fixtures exist, and spec 0003 for the dashboard (drafted in #16).
