# RelayDesk access policy

RelayDesk has given written permission to build on its API for this project. This policy still applies: everything here reads, and nothing changes RelayDesk-side state.

It covers capture scripts, workers and code review, whichever repository they live in. In this folder, [`access-policy.mjs`](access-policy.mjs) enforces the allowed paths, so change both together.

## What we allow

| Call | Purpose |
|------|---------|
| `POST https://securetoken.googleapis.com/v1/token` | Refresh the Firebase ID token. This goes to Google and is the only `POST`. |
| `GET /api/activity`, with or without `?cursor=…` | Main signal stream, the same as the Activity tab. It is the ingest worker's only HTTP request to RelayDesk. |
| WebSocket at `wss://app.relaydesk.io`, on the default port only | Sign in with `signalEvents: true`, then read signal messages such as `signal_received`, as an open tab does. The worker uses them as a reason to read `/api/activity`. |

These are the ingest worker's reads (`server/src/relaydesk/`). Any other path needs approval from this repo's owner first.

**Cadence of `GET /api/activity`:**

- **Ingest worker:** its regular check runs every 5 seconds in market hours, the pace of RelayDesk's own Activity screen. This repo's owner approved that pace on 2026-12-29. Outside market hours it runs every 4 minutes. After a rate limit (429) it waits as long as RelayDesk asks, up to 15 minutes, or at least a minute if RelayDesk doesn't say. For the next hour its regular check runs no faster than every 30 seconds.
- **Ingest worker, outside its regular check:** up to three reads in 3 seconds after a socket signal, one after a reconnect, further pages when there is something new, a page about every 2 seconds while filling missed time (300 requests at most), and a retry within 30 seconds after a failure. With the further pages, a normal trading day comes to about 4,900 requests before signals.
- **Everything else,** such as research and capture scripts: no more than one poll every 30 seconds.

**Storage:** a worker keeps the full raw payload on insert, validates it with a schema and alerts when the shape changes.

## One-time reads, done

This repo's owner approved one read of each on 2026-12-29, for research into Caller metrics. All four are done and answered 200. Reading any of them again needs a new approval, so `access-policy.mjs` refuses them.

| Call | What it returned |
|------|------------------|
| `GET /api/strategies` | The list of feeds |
| `GET /api/strategies/{id}/history-summary` | Alert and trade counts for one feed |
| `GET /api/strategies/{id}/story` | One feed's own page, with its recent alerts |
| `GET /api/community-bots/catalog` | The first page of the shared-bot library |

## What we forbid

| Call or behavior | Why |
|------------------|-----|
| Any `POST`, `PATCH` or `DELETE` on bots, broker connections, partner access, community-bot installs or trade actions | Changes RelayDesk-side automation or account state |
| Clicking "enable bot", "connect broker" or "install community bot" while capturing | Same |
| Any `GET` not listed under "What we allow", such as bots, trades, profile, Discord identity, partner access or broker connections | Not approved, and some return personal or broker data we do not need |
| `/ingest/*` | RelayDesk's own product analytics |
| Re-streaming partner signals to third parties | Licensing risk |

`intercept.mjs` and HAR exports record what the RelayDesk page itself requests, which can include paths that are not listed. They send nothing of their own.

## What we cannot avoid

- RelayDesk can see authenticated reads as your account, the same as leaving Activity open.
- Captures hold account data and paid-room content even after redaction. They stay in `out/`, which is gitignored.

## Checklist for a change that calls RelayDesk

```text
[ ] Only GET, plus the Firebase refresh
[ ] Poll interval of 30s or more (ingest worker: 5s or more in market hours), or a read-only WebSocket
[ ] No /ingest/* requests
[ ] Only paths listed under "What we allow"
[ ] Upsert idempotent on the RelayDesk event id
[ ] Credentials come from the environment only, with no defaults in code
[ ] No real captured values in code, tests or docs
```
