# RelayDesk callout / signal intercept

Goal: see **what RelayDesk sends to the browser** when community callouts arrive (REST + WebSocket). This is **not** raw Discord; it is RelayDesk’s normalized alerts after their server-side ingest.

The scripts follow [`ACCESS-POLICY.md`](ACCESS-POLICY.md): read-only, and only the endpoints listed there.

## Option A — `capture-api-endpoints.mjs` (REST sweep from terminal)

```bash
cd discord-test/relaydesk-capture
npm install
```

Copy `.env.example` → `.env` and set one of these. Apps secrets do not feed these scripts.

| Set | Good for |
|-----|----------|
| `RELAYDESK_BEARER` | About an hour, until the token expires |
| `RELAYDESK_FIREBASE_API_KEY` and `RELAYDESK_FIREBASE_REFRESH_TOKEN` | Repeat runs: each run gets a new token when the bearer is missing or expired |

There is no built-in API key. All three values come from your own signed-in session; `.env.example` says where to find them.

```bash
npm run capture     # one-shot JSON under out/
npm test            # no network or RelayDesk account needed; the console script's tests use Chrome
```

For live capture, use the research listener, `listen-signals.mjs`, from [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27). This script no longer has `--listen`, because it followed `nextCursor` between polls and could miss new alerts.

Optional: set `RELAYDESK_WS_URL` from HAR/`intercept.mjs` for a 15-second WebSocket sample. It must be on `app.relaydesk.io`, because your token is sent there. The sample signs in with a message, as the app does, so alerts that arrive while it runs should appear in it.

## Option B — `intercept.mjs` (browser + WebSocket while you click)

```bash
cd discord-test/relaydesk-capture
npm install
node intercept.mjs
```

Sign in in the opened Chrome window, visit **Bots**, **Signals**, and **Activity**. When a callout hits (or you load history), press **Ctrl+C**. Inspect `out/relaydesk-capture-*.json`:

- `websocket_in` — real-time `signalEvents` pushes (likely the fastest path)
- `response` with `/api/activity`, `/api/bots`, `/api/trades`, `/api/strategies/...`

## Option C — Chrome DevTools (no install)

1. Log in at [app.relaydesk.io](https://app.relaydesk.io).
2. **DevTools → Network** → filter `api` or `WS`.
3. Open **Bots** / **Signals**; watch for WebSocket frames and XHR/fetch.
4. Right-click → **Save all as HAR with content** (do not share HAR publicly; it contains session tokens).
5. `node parse-har.mjs <file.har> --out relaydesk-signals-summary.json` writes a summary to `out/`, whatever directory you run it from. Without `--out` it prints the summary instead. For each WebSocket it keeps the first 20 messages and every signal message, and `omittedCount` says how many it left out.

## Option D — `reverse-api-engineer` (client codegen)

If `reverse-api-engineer` is installed and you use Chrome MCP with your existing login:

```bash
reverse-api-engineer agent -p "List every API and WebSocket message used on the bots and signals pages when callouts and activity load, including URLs, methods, and JSON field names for alerts." -u "https://app.relaydesk.io/bots" --json
```

## What to look for in the capture

The page requests these itself. Our scripts request only `/api/activity`.

| Pattern | Meaning |
|---------|---------|
| `GET /api/bots` | Bot list + config |
| `GET /api/activity` or `/api/activity/summary` | Inbox-style alert stream |
| `GET /api/trades` | Fills tied to signals |
| WebSocket + `signalEvents` | Live alert fan-out |
| `GET /api/strategies/{id}/history-summary` | Alert and trade counts for one feed |
| `GET /api/strategies/{id}/story` | One feed's own page, with its recent alerts |

## What is redacted

`parse-har.mjs`, `intercept.mjs`, `capture-api-endpoints.mjs` and `poll-activity.mjs` remove tokens, API keys, one-time codes, webhook URLs and email addresses from URLs, headers and responses. Request bodies and sent WebSocket messages, including the sign-in message, keep only their field names and message type.

**Read every capture before you share it.** The rules match known patterns and can miss a credential or an email address, such as a value in a response field named only `code` or `session`.

A callout with no space after a full stop, such as `XYZ 500c@market.Stop below`, looks like an email address. When it is unclear, the text is kept, because a lost strike or price cannot be recovered. An email address in a similar form, such as `500c@example.test` or `HR@example.test`, is therefore kept too. An all-lowercase callout such as `swing@support.trim` is still removed.

Message text, names, ids, phone numbers and other account data stay, so **never commit a capture or summary**. A HAR file is not redacted at all, and `browser-console-dump.js` removes only the token it used. That script runs only on `https://app.relaydesk.io`.

## Legal / ToS

Use captures only for **your account** and your automation research. Re-streaming partner community signals or bypassing RelayDesk billing likely violates their terms.

## Map to this repo

RelayDesk alerts ≈ your trader’s `DiscordEnvelope` / `messages` rows after the Listener. Use captures to compare **field names and timing**.
