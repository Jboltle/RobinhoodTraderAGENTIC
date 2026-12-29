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
- `RELAYDESK_BEARER` lasts about an hour. Each transport stops using a token after two refusals in a row and tries it again every five minutes until it expires. Paste a new one into `.env` and it resumes at once, on the open socket too. It does not use the Firebase refresh token.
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

- **Updates** are only seen while the item is on the newest Activity page. Key order, list order and null fields do not count as changes. A field that changes in most items 20 polls in a row is reported once as `volatile_field`, then ignored; `state`, `eventType` and `contract` never are. At most 20 updates per item and 5,000 per run are saved, and changes to those three fields do not count toward the 20; `updatesByField` in the summary counts them all.
- **Gaps:** a poll that cannot reach known items writes `possible_gap`. Later polls continue from there and write `gap_filled` once they get through. `openGaps` in the summary should be 0.
- **Socket frames that are not alerts** (positions, bots, quotes, fills) are counted by type. The first three of each type are described by field name, and their values are never saved. Names that look like tickers or ids become `<key>`.
- **Rate limits:** each `poll` record has the rate-limit headers of its first page in `rateLimit`.
- `failedWrites` in the summary should be 0. A failed write is reported on screen once and does not end the run.
- **The file holds Caller message text**, so only its owner can read it. Do not commit or share it publicly. It can also contain email addresses, which are not removed: scrub any excerpt before sharing it.

## Listening-only session — `listen-only.mjs` (no polling)

Measures how much of a day the socket announces by itself. It keeps the socket open for the whole session and has no polling timer. It reads `GET /api/activity` only:

- once at the start, and once after each reconnect
- after a signal: at once, then about 1 and 3 seconds later if the callout has not appeared
- after the session: once through the whole day, as the reference for the results

A read normally takes one request. It takes up to five more when items were missed since the last one, and a failed read is tried again. Every request counts toward these limits, which hold across restarts because each one is noted in the session file:

- at least 1 second between requests
- 300 requests during the session. After that it only listens, and still saves every signal
- 150 more for the read after the session

```bash
node listen-only.mjs --live --check       # before the session: login, renewal, socket, one read
tmux new-session -d -s relaydesk-listen-only \
  "./run-listen-only.sh --live --from 2030-01-02T14:25:00Z --until 2030-01-02T21:05:00Z"
node listen-only.mjs --status --from 2030-01-02T14:25:00Z --until 2030-01-02T21:05:00Z
tmux send-keys -t relaydesk-listen-only C-c   # stop early
```

- **Login:** needs `RELAYDESK_FIREBASE_REFRESH_TOKEN` in `secrets.env` or `.env`. It gets a new login token from Google ten minutes before the old one expires, and sends it on the open socket. This changes nothing in the RelayDesk account.
- **Restarts:** everything goes to one file per session, `out/relaydesk-listen-only-<start>.jsonl`. `run-listen-only.sh` starts the listener again after a crash, at most 10 times, waiting 5 seconds at first and up to 5 minutes later. After a stop or a reboot, run the start command again with the same `--from` and `--until`. A finished session is not read again.
- **`--status`** reads only that file. It exits with 0 when all is well and 2 when something needs attention, such as a listener that has shown no sign of life for 90 seconds or a failed last read.
- **Results** are printed at the end and saved as the `report` record. They hold counts, shares and delays, with no names, ids, tickers or message text. The rest of the file, and `out/listen-only-console.log`, hold Caller messages: do not commit or share them.

How the results are worked out:

- A signal belongs to an entry that lists its bot, or failing that has its ticker, and that happened between 10 seconds after it and 2 minutes before it.
- An entry or message is judged only if the socket was up for the whole minute after it.
- Messages carry no ticker or bot. One counts as announced only if a signal shares its id. A signal that fits no entry and arrives near a message makes it "possibly" announced.
- "Exits and trims" are picked out by a simple word check, so that count is approximate. "Close or trim" price updates are left out.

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