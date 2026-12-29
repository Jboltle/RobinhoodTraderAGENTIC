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