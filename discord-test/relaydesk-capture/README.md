# RelayDesk callout / signal intercept

Goal: see **what RelayDesk sends to the browser** when community callouts arrive (REST + WebSocket). This is **not** raw Discord; it is RelayDesk’s normalized alerts after their server-side ingest.

> **Never commit real capture data.** This repo is public and captures contain paid-room content, so removing tokens is not enough. Keep every output in `out/` (gitignored) or outside the checkout. Only fixtures with invented values that match observed field shapes may be committed: see [`server/src/relaydesk/__fixtures__/`](../../server/src/relaydesk/__fixtures__/README.md).

A signed-in REST capture (Option A) ran on Dec 29, 2026, and its files are being recovered, so no new capture is needed now. Exits, trims and WebSocket messages are [still unconfirmed](../../docs/research/har-capture-instructions.md#what-the-dec-29-capture-settled).

## Option A — `capture-api-endpoints.mjs` (REST sweep from terminal)

```bash
cd discord-test/relaydesk-capture
npm install
```

Copy `.env.example` → `.env`. For long RTH capture, add **`RELAYDESK_FIREBASE_REFRESH_TOKEN`** (Apps secrets do not feed this shell script). API key is optional — we default to RelayDesk’s public Firebase client key.

```bash
RELAYDESK_FIREBASE_REFRESH_TOKEN=...
RELAYDESK_BEARER=eyJ...   # optional; refresh mints a new one
```

```bash
npm run capture                      # one-shot JSON under out/
```

**Do not use `capture:listen` or `capture:listen:rth` to watch for new alerts.** Each poll follows the cursor from the one before and never returns to the newest page, so they miss new alerts. Their WebSocket option (`RELAYDESK_WS_URL`) never sends the app's sign-in message either. Use `listen-signals.mjs` from [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) instead.

## Option B — `intercept.mjs` (browser + WebSocket while you click)

```bash
cd discord-test/relaydesk-capture
npm init -y
npm install playwright
node intercept.mjs
```

Sign in in the opened Chrome window, visit **Bots**, **Signals**, and **Activity**. When a callout hits (or you load history), press **Ctrl+C**. Inspect `relaydesk-capture-*.json`:

- `websocket_in` — messages pushed by RelayDesk; look for `signal_received` (likely the fastest path)
- `response` with `/api/activity`, `/api/bots`, `/api/trades`, `/api/signals/...`

## Option C — HAR export from Chrome (no install)

The route for shapes the REST capture missed, WebSocket messages above all. Full steps: [`docs/research/har-capture-instructions.md`](../../docs/research/har-capture-instructions.md).

1. Log in at [app.relaydesk.io](https://app.relaydesk.io), open **DevTools → Network**, then **reload** so the WebSocket is recorded from its first message.
2. Open **Bots**, then **Activity**. Scroll the history and wait for a live callout.
3. Export the HAR from the Network toolbar and move it into `out/` (`mkdir -p out` first).
4. Parse it, HAR path first:

```bash
node parse-har.mjs out/bots-activity.har --out out/relaydesk-signals-summary.json > /dev/null
```

| `parse-har.mjs` | |
|---------|---------|
| Keeps | Response bodies on `relaydesk.io` for `/api/activity`, `bots`, `trades`, `signals`, `community-bots`, `discord`, `partner-access`, `dashboard`; WebSocket messages |
| Limits | First 20 messages per WebSocket, 2,000 characters each; base64 bodies are not decoded |
| Prints | The whole summary to stdout, even with `--out` |
| **Does not redact** | The WebSocket sign-in message holds your ID token, and the rest is paid-room content, so treat the summary like the HAR |

No HAR? Copy single responses from the Network tab, or paste `browser-console-dump.js` into the Console. The console dump has [limits](../../docs/research/har-capture-instructions.md#if-the-har-does-not-work): no WebSocket messages, and it may get 401s.

## Option D — `reverse-api-engineer` (client codegen)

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
| WebSocket messages with `"event": "signal_received"` or `"signal_rejected"` | Live alerts. The names come from the web app's code; none has been captured yet. `signalEvents` is only a flag the app sends when it signs in |
| `/api/signals/{id}/history` | Per-signal alert history |

## Legal / ToS

Use captures only for **your account** and your automation research. Re-streaming partner community signals or bypassing RelayDesk billing likely violates their terms.

## Map to this repo

RelayDesk alerts ≈ your trader’s `DiscordEnvelope` / `messages` rows after the Listener. Use captures to compare **field names and timing**, not to replace the Listener for servers you don’t partner with.