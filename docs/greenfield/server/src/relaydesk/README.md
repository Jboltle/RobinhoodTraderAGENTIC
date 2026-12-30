# `server/src/relaydesk/`

The only new server module. It reads RelayDesk and writes `ingest_events`. It
never places a trade and never imports from `trader/broker/`.

Two open PRs already contain it. Copy from them instead of writing it again:

| Part | Source |
|------|--------|
| Sign-in, activity reader, socket, worker and store | [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) |
| `alert.ts` (Zod schema) and `mapAlertToCallout.ts`, a pure function the pipeline calls | [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) |

Rules:

- **Read only.** Beyond the Firebase refresh, send only `GET` requests or listen to
  the live socket. The allowed calls and poll rate are in
  `discord-test/relaydesk-capture/ACCESS-POLICY.md`, from
  [PR #33](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/33).
- Store the full `raw` payload even when the schema rejects it.
- **Never commit a capture, sanitized or not,** in whole or in part. Real payloads
  hold paid-room content. In `__fixtures__/`, copy only the shape and RelayDesk's
  own status words, and invent every other value. The full rules are in
  [PR #19](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/19).
