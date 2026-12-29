# RelayDesk callout / signal intercept

Goal: see **what RelayDesk sends to the browser** when community callouts arrive (REST + WebSocket). This is **not** raw Discord; it is RelayDesk’s normalized alerts after their server-side ingest.

## Option A — `capture-api-endpoints.mjs` (REST sweep from terminal)

```bash
cd discord-test/relaydesk-capture
Copy `.env.example` → `.env`. For long RTH capture, add **`RELAYDESK_FIREBASE_REFRESH_TOKEN`** (Apps secrets do not feed this shell script). API key is optional — we default to RelayDesk’s public Firebase client key.

```bash
RELAYDESK_FIREBASE_REFRESH_TOKEN=...
RELAYDESK_BEARER=eyJ...   # optional; refresh mints a new one
```
npm run capture                      # one-shot JSON under out/
npm run capture:listen               # poll /api/activity every 30s for 2 min
npm run capture:listen:rth           # same poll for 4h (sparse ~30m callouts)
```

Optional: `RELAYDESK_WS_URL` from HAR/`intercept.mjs` for a short WebSocket sample.

## Research listener — `listen-signals.mjs` (REST and WebSocket together)

Runs through a market session and records every alert from both transports, to answer the feasibility questions: coverage, payload shape, stable ids, latency, rate limits. Read-only: `GET /api/activity` and the app's own socket, with no database, mapping or trading.

```bash
RELAYDESK_BEARER=eyJ... npm run listen -- --live       # until Ctrl+C
npm run listen -- --live --duration 23400 --pretty     # 6.5h, full JSON on screen
npm test
```

- `--live` is required to contact RelayDesk. Without it only loopback addresses are allowed, so tests and quick checks cannot reach the real service.
- `RELAYDESK_BEARER` lasts about an hour. Each transport stops using a token after two refusals in a row and waits; paste a new one into `.env` and it resumes without a restart. It does not use the Firebase refresh token.
- `RELAYDESK_WS_URL` is optional and defaults to `wss://app.relaydesk.io/ws`. Only that host on the default port is accepted, because the token is sent there.
- `--interval` is the poll interval in seconds, 30 at the least.

Output is `out/relaydesk-signals-research-YYYY-MM-DD.jsonl`, one JSON object per line:

| Field | Meaning |
|-------|---------|
| `record` | `event` (an alert), or `transport` (start, polls, connection, auth, rate limits, gaps, final summary; see `kind`) |
| `runId` | The same for every line of one run |
| `source` | `rest` or `ws` |
| `status` | `new` is the first sight of an alert; `duplicate` is another event for a known alert, usually the other transport's copy; `updated` is a REST item that came back under the same `id` with different content. Exact repeats are only counted. |
| `backlog` | `true` for items that happened before the listener started, or that have no time and were in the first poll |
| `firstSource`, `msAfterFirst` | On duplicates: which transport was first, and by how much |
| `changedFields` | On updates: the fields that differ from the last version seen, such as `counts.filled` |
| `eventTime`, `eventTimeField` | The payload's own time and the field it came from. `occurredAt` is preferred over a frame's `ts` |
| `lagMs` | Receive time minus `eventTime`. Null for backlog and updates. Only compare lags that have the same field name in `eventTimeField` |
| `raw` | The payload, unchanged except that webhook URLs, tokens and ids become `<webhook>` and login tokens become `<token>` |

The summary's `liveCoverage` counts live alerts:

| Count | Meaning |
|-------|---------|
| `both` | Seen on both transports |
| `restOnly`, `wsOnly` | Missing from the other transport, which was connected and had a minute to deliver it |
| `unknown` | Seen on one, but the other was down or not asked in time, or no id was ever shared between the two, or the other sent alerts without an id |
| `noId` | No id to match on |

- **Updates** are only seen while the item is on the newest Activity page. Key order, list order and null fields do not count as changes. A field that changes in most items 20 polls in a row is reported once as `volatile_field`, then ignored; `state`, `eventType` and `contract` never are. At most 20 updates per item and 5,000 per run are saved; `updatesByField` in the summary counts them all.
- **Gaps:** a poll that cannot reach known items writes `possible_gap`. Later polls continue from there and write `gap_filled` once they get through. `openGaps` in the summary should be 0.
- **Socket frames that are not alerts** (positions, bots, quotes, fills) are counted by type. The first three of each type are described by field name, and their values are never saved. Names that look like tickers or ids become `<key>`.
- **Rate limits:** each `poll` record has the rate-limit headers of its first page in `rateLimit`.
- `failedWrites` in the summary should be 0. A failed write is reported on screen once and does not end the run.
- **The file holds Caller message text**, so only its owner can read it. Do not commit or share it publicly. It can also contain email addresses, which are not removed: scrub any excerpt before sharing it.

## Option B — `intercept.mjs` (browser + WebSocket while you click)

```bash
cd discord-test/relaydesk-capture
npm init -y
npm install playwright
node intercept.mjs
```

Sign in in the opened Chrome window, visit **Bots**, **Signals**, and **Activity**. When a callout hits (or you load history), press **Ctrl+C**. Inspect `relaydesk-capture-*.json`:

- `websocket_in` — real-time `signalEvents` pushes (likely the fastest path)
- `response` with `/api/activity`, `/api/bots`, `/api/trades`, `/api/signals/...`

## Option B — Chrome DevTools (no install)

1. Log in at [app.relaydesk.io](https://app.relaydesk.io).
2. **DevTools → Network** → filter `api` or `WS`.
3. Open **Bots** / **Signals**; watch for WebSocket frames and XHR/fetch.
4. Right-click → **Save all as HAR with content** (do not share HAR publicly; it contains session tokens).

## Option C — `reverse-api-engineer` (client codegen)

If `reverse-api-engineer` is installed and you use Chrome MCP with your existing login:

```bash
reverse-api-engineer agent -p "List every API and WebSocket message used on the bots and signals pages when callouts and activity load, including URLs, methods, and JSON field names for alerts." -u "https://app.relaydesk.io/bots" --json
```

## What to look for in the capture

| Pattern | Meaning |
|---------|---------|
| `GET /api/bots` | Bot list + config |
| `GET /api/activity` or `/api/activity/summary` | Inbox-style alert stream |
| `GET /api/trades` | Fills tied to signals |
| WebSocket + `signalEvents` | Live alert fan-out |
| `/api/signals/{id}/history` | Per-signal alert history |

## Legal / ToS

Use captures only for **your account** and your automation research. Re-streaming partner community signals or bypassing RelayDesk billing likely violates their terms.

## Map to this repo

RelayDesk alerts ≈ your trader’s `DiscordEnvelope` / `messages` rows after the Listener. Use captures to compare **field names and timing**, not to replace the Listener for servers you don’t partner with.