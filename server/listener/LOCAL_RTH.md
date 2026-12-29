# Local Listener during market hours (split deploy)

Use this when the **trader stays in the cloud** (Railway) but you want **Discord capture on your Mac** during regular trading hours. Home IP and an always-open laptop session tend to be more stable than a datacenter gateway login.

Messages still flow the same way: Listener → `messages` table → trader **poller** (no HTTP forward step).

## Rules

1. **One `DISCORD_USER_TOKEN` = one gateway session.** Never run the Listener on Railway and on your Mac at the same time.
2. **Same database** as production: local Listener and cloud trader must share `SUPABASE_DB_URL`.
3. **Same channel filters** as production: `DISCORD_ALLOWED_CHANNEL_IDS`, `DISCORD_RECAP_CHANNEL_IDS`, `DISCORD_ALLOWED_AUTHOR_IDS`.

## One-time setup

1. Install [uv](https://docs.astral.sh/uv/) if needed.
2. Repo root `.env` (or `.env.development`) must include at least:
   - `DISCORD_USER_TOKEN` — user token (see main README self-bot section)
   - `SUPABASE_DB_URL` — **production** Postgres URL (same as Railway `RobinhoodTradingServer`)
   - Channel/author IDs (same values as Railway)
3. On **Railway production**, set:
   - `LISTENER_DISABLED=true`
   - Redeploy so the supervisor starts **trader only** (staging already runs without a Listener).

## Each trading day

**Before the open**

```bash
cd server/listener
uv sync          # first time, or after pyproject.toml changes
cd ..
npm run listener
```

Wait for log line: `connected as <user>, watching N channel(s)`.

**After the close**

- `Ctrl+C` the Listener on your Mac.
- Optional: remove `LISTENER_DISABLED` on Railway and redeploy if you want cloud capture overnight (usually not worth the token risk).

## Verify end-to-end

1. Post a test message in a watched channel (or wait for a real one).
2. Listener log: `captured <id> (callout|recap) from #...`
3. Railway trader logs: poller processing (or check dashboard / `messages` in DB).

If the trader runs but nothing trades, remember: fan-out only hits users with a `broker_connections` row (see main README).

## Troubleshooting

| Symptom | Likely cause |
|--------|----------------|
| `LoginFailure` / token rejected | Refresh token; no `Bearer` prefix; not a bot token |
| `channel … is not visible` | Wrong channel ID or account lost access |
| Captures locally, trader silent | Wrong `SUPABASE_DB_URL`, or second trader DB; rival poller warning in logs |
| Two outcomes per message | Listener ran in **two** places at once earlier — avoid |

## Schedule (optional)

Use macOS **Shortcuts**, **launchd**, or a calendar reminder to start/stop `npm run listener`; the repo does not enforce market hours in code (avoids timezone/holiday surprises).