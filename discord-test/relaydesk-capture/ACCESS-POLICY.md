# RelayDesk access policy

RelayDesk has given written permission to build on its API for this project. This policy still applies: everything here reads, and nothing changes RelayDesk-side state.

It covers capture scripts, workers and code review, whichever repository they live in. In this folder, [`access-policy.mjs`](access-policy.mjs) enforces the allowed paths, so change both together.

## What we allow

| Call | Purpose |
|------|---------|
| `POST https://securetoken.googleapis.com/v1/token` | Refresh the Firebase ID token. This goes to Google and is the only `POST`. |
| `GET /api/activity`, with or without `?cursor=…` | Main signal stream, the same as the Activity tab |
| `GET /api/activity/summary` | Aggregates for dashboard KPIs |
| `GET /api/trades?limit=N` | Corroboration and fill display |
| `GET /api/profile`, `GET /api/bots` | Research or UI parity only; not needed for trading ingest |
| `GET /api/signals/{id}/history` | Research only. This path was inferred, and no response has been observed yet. |
| WebSocket at `wss://app.relaydesk.io`, on the default port only | Sign in with `signalEvents: true`, then read signal messages such as `signal_received`, as an open tab does |

**Cadence:** poll `GET /api/activity` no more than once every 30 seconds.

**Storage:** a worker keeps the full raw payload on insert, validates it with a schema and alerts when the shape changes.

## What we forbid

| Call or behavior | Why |
|------------------|-----|
| Any `POST`, `PATCH` or `DELETE` on bots, broker connections, partner access, community-bot installs or trade actions | Changes RelayDesk-side automation or account state |
| Clicking "enable bot", "connect broker" or "install community bot" while capturing | Same |
| Any `GET` not listed above, such as Discord identity, partner access or broker connections | Returns personal or broker data we do not need |
| `/ingest/*` | RelayDesk's own product analytics |
| Re-streaming partner signals to third parties | Licensing risk |

`intercept.mjs` and HAR exports record what the RelayDesk page itself requests, which can include paths that are not listed. They send nothing of their own.

## What we cannot avoid

- RelayDesk can see authenticated reads as your account, the same as leaving Activity open.
- Captures hold account data and paid-room content even after redaction. They stay in `out/`, which is gitignored.

## Checklist for a change that calls RelayDesk

```text
[ ] Only GET, plus the Firebase refresh
[ ] Poll interval of 30s or more, or a read-only WebSocket
[ ] No /ingest/* requests
[ ] Only paths listed under "What we allow"
[ ] Upsert idempotent on the RelayDesk event id
[ ] Credentials come from the environment only, with no defaults in code
[ ] No real captured values in code, tests or docs
```
