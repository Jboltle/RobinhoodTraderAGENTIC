# `server/src/relaydesk/`

The only new server module. It reads RelayDesk and writes `ingest_events`. It
never places a trade and never imports from `trader/broker/`.

| File | Job |
|------|-----|
| `auth.ts` | Exchange the Firebase refresh token for an ID token before the old one expires (about an hour). |
| `worker.ts` | Entry point run by `src/index.ts`. Read alerts, insert each one once by `external_id`, then notify the poller. |
| `alert.ts` | `RelayDeskAlert` Zod schema. |
| `mapToCallout.ts` | Pure function: a valid alert becomes a `Callout`; anything else becomes `failed` with a reason. Called by the pipeline, not the worker. |
| `__fixtures__/` | Sanitized captures used by the mapper tests. |

Rules:

- Read only. Beyond the Firebase refresh, send only `GET` requests or read the
  live socket. The full allowlist is in
  [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16), section 2.
- Store the full `raw` payload even when the schema rejects it.
- Do not write `alert.ts` from guesses. Its field names come from a real capture.
