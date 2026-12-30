# Discord-driven Robinhood Auto-Trader

An invite-only, multi-tenant system. One Discord ingest fans out to each signed-up user's own Robinhood account, settings and risk limits.

- **`server/listener/`** — the **Listener**: a Python Discord gateway client (`discord.py-self`) that reads watched channels **as a member with your own user token** and writes every captured message raw into the `messages` table. Capture only — it never parses, trades, or posts.
- **`server/src/trader/`** — a Fastify HTTP service whose poller drains unprocessed `messages` rows, uses an LLM to extract a structured trade callout **once** per message, then runs it per connected user: their settings, their risk state, their [Robinhood Trading MCP](https://agent.robinhood.com/mcp/trading) session (Streamable HTTP + OAuth).
- **`client/`** — a TanStack Start dashboard. Users sign in with their invited email and a password, connect their own Robinhood account, edit their own limits, and watch their own feed.

All state lives in Postgres (Railway in production). Users, their brokerage accounts, per-account trades, per-account settings, encrypted per-account broker tokens — and now the raw Discord archive — are rows, not files. **The database is the entire interface between capture and trading** ([ADR-0001](docs/adr/0001-database-as-integration-boundary.md)): the Listener only writes, the trader only polls, and nothing forwards anything anywhere.

## Self-bot risk — read before setting DISCORD_USER_TOKEN

The Listener authenticates with a Discord **user token**, because the channels worth copying live in servers where you are a member and cannot invite a bot. Automating a user account is prohibited by Discord's Terms of Service and the enforcement outcome is **account termination**. The codebase keeps the account's behaviour close to a normal idle client: one gateway session (never run two Listeners on one token), the library's own backoff/RESUME handling (a hot reconnect loop is a strong automation signal), no member-list chunking, and `discord.py-self` pinned to a commit that tracks the current Discord client fingerprint (see `server/listener/pyproject.toml`). The token bypasses two-factor auth — treat it like a password, and note the Listener redacts it from its own logs. If a source channel is an *Announcement* channel, prefer Discord's native Follow feature: it needs no token and carries no ToS exposure.

## Architecture

```
Discord Gateway ──▶ Listener (Python, user token) ──INSERT──▶ messages (Postgres)
                                                                  │
                                            trader poller (~1s): unprocessed rows
                                                                  │
                                            LLM parse ONCE ──▶ disposition + parse
                                                                  │
                                          ┌───────────────────────┴─────┐
                                       user A                        user B
                                   their settings                their settings
                                   derived risk state            derived risk state
                                   their Robinhood MCP           their Robinhood MCP
                                          └───────────────────────┬─────┘
                                                                  ▼
                                                          decisions in `trades`

browser (client/) ──session token──▶ /api/* ──owner connection──▶ Postgres
```

One parse serves everyone, which is the cost saving that matters as accounts are added. The outcome is then decided once per connected account (a user can hold more than one), each under its own settings and against its own lots. Accounts run concurrently — separate broker sessions — while each account's own messages stay serialized so no account ever has two orders in flight. Every message gets a **disposition** (`callout`, `not_callout`, `failed`, `missed`, `recap`) recorded on its row; a Callout is simply a message whose disposition says so, with its parse attached. If the trader is down, messages pile up unprocessed and the poller's first drain on boot is the catch-up — anything older than the **2-minute** staleness window is recorded as *missed* rather than executed at a price that has since moved. The system is Discord-read-only: the dashboard is the only output surface.

### Access model

- Every route is behind a Fastify `preHandler` that resolves the bearer token to a live row in `sessions`. The only public ones are `/health` and `/api/auth/login`.
- Sign-in is an email and its password, and nothing is ever emailed. The owner sets each user's password from a terminal ([below](#4-invite-yourself)); a user without one cannot sign in, and nothing on the sign-in page creates a user or chooses a password. `POST /api/auth/login` returns a random session token that lasts 30 days. The database holds only the token's SHA-256 and a salted scrypt hash of the password. An unknown email, a missing password and a wrong one all get the same 401.
- Guesses are limited to 10 per address and 30 per email in 15 minutes ([`server/src/trader/signInLimiter.ts`](server/src/trader/signInLimiter.ts)). The address is the `X-Real-IP` Railway's edge sets. An address a user has already signed in from is exempt from the email limit, so someone else's guesses do not keep that user out.
- [`server/src/trader/db.ts`](server/src/trader/db.ts) is the only module that talks to the database. Settings, trades and broker tokens belong to an account, and every method that touches them takes `accountId` as its first argument so a caller cannot forget to scope a query. A route never takes an account from the request: the session resolves to the user's selected account (`requireAccount` in [`server/src/trader/auth.ts`](server/src/trader/auth.ts)), which is always one of their own.
- RLS stays on with default-deny for every table, but nothing is exposed through a public data API: the browser only ever talks to the trader, which connects as the table owner.

### Alpaca paper

The dashboard's Connect dialog offers **Robinhood** or **Alpaca paper**. Alpaca paper is reached directly through Alpaca's Trading API ([`server/src/trader/alpaca/`](server/src/trader/alpaca/)), opened by the same registry and behind the same write guard as Robinhood.

- **Keys.** Set `ALPACA_API_KEY` and `ALPACA_API_SECRET`; while either is absent the option is off. Only a paper key is ever connected: `ALPACA_PAPER=false` turns the option off. When `ALPACA_OWNER_EMAIL` is set, only that sign-in (case ignored) is offered it.
- **Route.** `POST /api/alpaca/paper` reads the Alpaca account and adds (or reconnects) one `accounts` row for it. A new account copies no settings: trading is off, it asks before each trade, has no entry amount and follows nobody. It must name the viewed account (`x-viewed-account`) like every other change, and places no order.
- **Connected.** An Alpaca account stores no credentials: it is connected while it is not disconnected and does not need reconnecting. A Robinhood account is connected while it has stored credentials.
- **Legacy SnapTrade rows.** SnapTrade was removed. A row it left behind is kept for its trade history, listed as unusable, never connected and never traded.

### Schema (`sql/greenfield/`)

On `relaydesk`, sign-in, accounts and trades run on the tables in [`sql/greenfield/`](sql/greenfield/README.md). A database made from `supabase/migrations/` no longer works with this trader: `/health` answers 503 and the log says why. Those files stay for the version on `main`.

| Table | Scope | Holds |
| --- | --- | --- |
| `users` | per-user | One row per person: `id`, `email`, and `selected_account_id`, the account the dashboard and Settings show. |
| `accounts` | per-account | One row per brokerage account, owned by a user: how it is reached (`adapter`, `institution`, `adapter_data`), its trade settings as typed columns (authoritative; no env or file layer behind them), and its broker tokens in `credentials`, AES-256-GCM encrypted under `RH_TOKENS_VAULT_KEY`, so the database only ever holds ciphertext. |
| `callers` | shared | Everyone who can be followed, by a uuid. Following holds these ids, not Discord ones. |
| `trades` | per-account | One decision row per callout per account, and one per Max Loss sale. Denormalized so it reads standalone. |
| `user_passwords` | per-user | One salted password hash per user; no row, no sign-in. Replacing it deletes the user's `sessions`. |
| `allowed_emails` | shared | Who may be given an account. |

The Discord queue and feed still read `messages`, `recaps`, `recap_insights` and `tracked_callouts`, which `sql/greenfield/` does not have. On `callout-trader` they were added by hand. The RelayDesk tables replace them in later changes. Until then, a trader on the plain tables signs people in and saves settings, and its feed says it cannot be read.

Daily trade counts and per-ticker cooldowns are **derived** from `trades` with two count queries rather than stored, so a restart no longer resets the daily cap.

In `messages`, deletes are soft (`deleted_at`): a retracted alert is itself a signal, so the archive shows that it existed and was withdrawn. Edits update the row; on recap channels they also reset the processing marks so corrected P/L numbers re-ingest, while callout-channel edits never re-trigger trades.

## Setup

Backend code lives in `server/`, the dashboard in `client/`; run `npm` (server) or `bun` (client) commands from the matching folder. The server's `.env` stays at the repo root; the client has its own `client/.env`.

### 1. Install deps

```bash
cd server && npm install
cd ../client && bun install
```

The Listener needs [uv](https://docs.astral.sh/uv/) on PATH (one-time):

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
```

That's the whole Python setup — `uv run` provisions CPython and syncs the Listener's locked dependencies automatically on first start.

### 2. Make a local database

Any PostgreSQL 15 or later. From the **repo root**:

```bash
createdb trader_dev
for f in sql/greenfield/*.sql; do psql trader_dev -X -1 -v ON_ERROR_STOP=1 -f "$f" || break; done
```

### 3. Configure

```bash
# from the repo root
cp .env.example .env
```

Fill in:

| Var | Value |
| --- | --- |
| `DISCORD_USER_TOKEN` | your own Discord **user** token — see "Self-bot risk" above before setting it |
| `DISCORD_ALLOWED_CHANNEL_IDS` | channel(s) the Listener captures |
| `DISCORD_ALLOWED_AUTHOR_IDS` | authors captured in callout channels (empty = everyone) |
| `LLM_MODEL` | Model id. Backend is inferred (`qwen3:8b` → Ollama, `gpt-4o` → OpenAI, `claude-*` → Anthropic). Optional `openai/` / `anthropic/` / `ollama/` prefix. Startup fails if unset. |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | only for the matching cloud provider |
| `SUPABASE_DB_URL` | Postgres connection string; both the trader and the Listener write over it. Local: `postgresql://127.0.0.1:5432/trader_dev`, with your Postgres user. Railway: `${{Postgres.DATABASE_URL}}` |
| `RH_TOKENS_VAULT_KEY` | any long random string (e.g. from a password manager, or `openssl rand -hex 32`). Encrypts Robinhood tokens at rest; losing it means everyone reconnects. |

The trader refuses to boot without `SUPABASE_DB_URL` and `RH_TOKENS_VAULT_KEY`; the Listener refuses without the user token and `SUPABASE_DB_URL`.

Then the dashboard's own build-time config:

```bash
cp client/.env.example client/.env
```

`API_URL` points at the trader (`http://localhost:3000` by default). It is the dashboard's only setting: sign-in goes through the trader too.

### 4. Invite yourself

An email can be given a password once it has an account or is on the `allowed_emails` invite list, and the list starts empty. Add yourself — locally with `psql trader_dev`, in production with `psql` against the Railway Postgres service:

```sql
insert into public.allowed_emails (email) values ('you@example.com');
```

The email must be lowercase (there is a check constraint).

Then set the password. The command asks for it twice without showing it, and signs that user out everywhere; run it again to reset one.

```bash
cd server && npm run password:set -- you@example.com     # local, on SUPABASE_DB_URL

# deployed: runs inside the service's container
railway ssh --service RobinhoodTradingServer --environment production -- node dist/scripts/setPassword.js you@example.com
```

## Run

The database needs to be up first. Then the trader, from `server/`:

```bash
cd server
npm run trader
```

`npm run dev` starts the Listener as well, which needs the `messages` table. It starts the trader first, waits for `GET /health`, then starts the Listener (`uv run python -m listener` — first run installs its locked deps automatically). Both processes read the same root `.env`. The Listener only captures messages whose channel is in `DISCORD_ALLOWED_CHANNEL_IDS` / `DISCORD_RECAP_CHANNEL_IDS`; `DISCORD_ALLOWED_AUTHOR_IDS` remains an optional author allowlist on the callout channels.

And the dashboard, from `client/`:

```bash
cd client
bun run dev      # http://localhost:3001
```

On the sign-in screen, enter that email and password, then connect Robinhood from the dashboard — there is no boot-time OAuth prompt any more, because tokens are per account. The connect dialog warns about two things worth knowing up front: the "can't reach this page" error after consent is expected (Robinhood only allows loopback redirects, so the redirect dead-ends on your own machine and you paste the URL back), and connecting burns that Robinhood account's Claude Code slot.

On restart the trader reconnects every account that already had stored tokens, so its MCP session is warm before the first callout rather than during it.

`GET /health` is public and returns `{ ok }` — it is a liveness signal, not an auth report. Per-user Robinhood state is at `GET /api/broker/status`.

### RelayDesk ingest worker (not deployed)

`server/src/relaydesk/` copies RelayDesk activity into `ingest_events` and does nothing else. `npm run dev` does not start it, and nothing trades on `ingest_events` yet.

```bash
npm run relaydesk:dry-run    # logs what it would store; needs no database
npm run relaydesk            # SUPABASE_DB_URL must point at a database with the greenfield tables
```

Both need `RELAYDESK_FIREBASE_API_KEY` and `RELAYDESK_FIREBASE_REFRESH_TOKEN` (see `.env.example`).

- **One row per event.** `external_id` is the activity item's id, and a repeat insert is ignored, so it does not matter what found an item or how often. Only `GET /api/activity` stores events.
- **Three things ask for a fetch**, and all lead to the same one, one at a time:
  - A signal frame on RelayDesk's socket: at once, then after 1 and 3 seconds until an entry for its symbol is stored. Frames for the same symbol within 5 seconds count as one callout, and a burst of signals gets at most one fetch a second.
  - Every connection of the socket.
  - A regular check every `RELAYDESK_CHECK_INTERVAL_SECONDS` in market hours (5 by default, the pace of RelayDesk's own Activity screen) and every 4 minutes outside them, which keeps the worker-contact alert quiet. RelayDesk's socket seems to announce only entries a bot follows, so exits depend on this check.
- **It slows down when told to.** After a `429` it waits as long as RelayDesk asks, or a minute and then longer if it does not say or refuses again, then slows the regular check to every 30 seconds for an hour. After other failures it retries within 30 seconds. A signal or reconnect skips every wait except one RelayDesk asked for. `Retry-After` is honored up to 15 minutes. Rate-limit headers are logged hourly and on every failure.
- **New events are stored at once, even after an outage.** It reads pages until it reaches a stored event. If that is too far back, it saves the missed period in `ingest_status`, stores the newest events, and fills the rest a page at a time between fetches. At least every third fetch is followed by a page, so slow answers or a `429` cannot hold it up. Only a signal can go first or interrupt it, and only for 30 seconds: then one page is read whatever happens. If the period gets no shorter for 10 minutes, the worker logs `CATCH-UP STALLED` and sends a one-off alert. A restart resumes the fill. The very first run reads back 24 hours.
- **A period it cannot fill is saved in `ingest_gaps`**, logged as `INGEST GAP` and sent as a one-off alert ([ingest health alerts](docs/ops/ingest-health-alerts.md)). That happens after 300 pages, after 3 hours in which older pages fail while the newest one works, or when RelayDesk's history ends too soon. Every start repeats the alert until `acknowledged_at` is set.
- **An event the database refuses** is stored without its content and judged `failed`, so it cannot block the others. The error log and an `EVENT REFUSED` alert give its id and code, never the message text. Its verdict has the code `refused_by_database`. Until the operator sets `acknowledged_at` on that verdict, it is kept past the 90-day cleanup, and the Caller's exits that name only a ticker are flagged instead of copied, because it may have been an entry. [How to clear it](docs/ops/ingest-health-alerts.md#clearing-a-refused-event).
- **An event that breaks a database rule** (Postgres error class 23) is not stored without its content, because the rule may be the mistake. The events beside it are stored, checks go on at their usual pace, and it is read again every few minutes, also after a restart. While it is among the newest events, health turns red. The repeats share the limit of 300 pages, so the longer the missed period, the less time there is to fix the rule: about a day for a single page, but under half an hour for 120. After that it is a gap.
- **Following means the whole Caller.** RelayDesk splits one Caller into up to three signals, such as "Name", "Name — High Risk" and "Name — Speculative", and posts their exits under only one of them. `caller_signals` says whose each `signalId` is, by the name without its risk label, case, spaces and dashes, and database triggers give every event its Caller from there. The event keeps its own `signal_id` too.
- **Only entries name a signal**, because messages carry other names. Until its first entry, a signal has no row there and its events have no Caller, so nobody trades them. A message from such a signal may be an exit, so the operator gets an `UNKNOWN FEED` alert. Once the signal gets a Caller, its stored events get them too. That starts no trade, but the database opens a missed-exit notice for the holders of each exit that was judged without a Caller.
- **A signal whose first entry has a test name gets no Caller**, so nobody can follow it. That is a name with the word "test" or "testing".
- **A renamed signal keeps its Caller.** The worker updates its name and label, but only from an entry newer than those stored, and sends a `FEED RENAMED` alert if more than the label changed. While the new name is a test name, `is_test` is on: the database refuses its buys, and the Caller's exits still count.
- **The operator is told about each new signal** (`FEED ADDED`) and can correct its row, which the worker then leaves alone. [RelayDesk feeds and Callers](docs/ops/relaydesk-feeds.md) says how, and how to fill the table before going live.
- **First write wins.** If RelayDesk later changes an entry, or a message whose text and time stay the same, the change is logged and the stored row stays. If it reuses the id for something else, such as an exit, that is logged and stored as a second event.
- **Healthy means read and stored.** The worker-contact alert counts only a fetch that got a usable page and saved everything new.
- **It wakes the trader** with `pg_notify` on `ingest_events_captured` once new rows are committed.
- **A rejected login stops ingest, not the process.** The worker logs `INGEST STOPPED` at once and then hourly, and makes no more requests. Set a new `RELAYDESK_FIREBASE_REFRESH_TOKEN` and restart it. Outages are retried without a restart.
- **Read-only.** It sends `GET /api/activity`, the socket's sign-in and pings, and Google's token refresh, and nothing else.

## Ollama in WSL (local LLM)

Never install Linux GPU drivers inside WSL — the Windows NVIDIA driver is passed through. Verify with:

```bash
nvidia-smi   # should show your GPU from inside WSL
```

Then install Ollama and pull the parser model:

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama pull qwen3:8b
```

With `LLM_MODEL=qwen3:8b` in `.env`, the trader uses it at `OLLAMA_BASE_URL` (default `http://localhost:11434`).

## Tests and typecheck

```bash
cd server
npm run test        # unit tests
npm run typecheck   # tsc -p . --noEmit
```

The suite is hermetic: routes run against an in-memory database, so no Postgres or Robinhood account is needed.

The dashboard has its own suite:

```bash
cd client
bun run test
bun run typecheck
```



## Robinhood OAuth On WSL

If Robinhood shows ChatGPT/agent access as connected but the trader does not continue, the Robinhood website authorized successfully but the local callback did not reach the WSL process. The app needs to receive a redirect like:

```text
http://127.0.0.1:8788/oauth/callback?code=...
```

Recommended WSL settings (the redirect URI is derived from the host + port, so
you usually only set the host):

```env
ROBINHOOD_OAUTH_REDIRECT_HOST=127.0.0.1
ROBINHOOD_OAUTH_CALLBACK_PORT=8788
ROBINHOOD_OAUTH_CALLBACK_HOST=0.0.0.0
```

While the trader is waiting for OAuth, open this in the same Windows browser:

```text
http://127.0.0.1:8788/oauth/callback
```

If the callback listener is reachable, you should see a "Waiting for Robinhood..." page and the trader logs should show an OAuth callback request. If it does not load, use the WSL IP instead:

```bash
hostname -I
```

Then set:

```env
ROBINHOOD_OAUTH_REDIRECT_HOST=YOUR_WSL_IP
ROBINHOOD_OAUTH_CALLBACK_HOST=0.0.0.0
```

Restart `npm run dev` after changing the redirect URI and use the newly printed Robinhood auth URL.

If Robinhood says the agent is already connected but this app never continues, that user's Robinhood account may hold only partial OAuth state and no usable tokens. Clear it and start again (the account, its settings and its trades stay):

```bash
npm run auth:reset you@example.com   # email or user id
npm run dev
```

This does not disconnect anything inside Robinhood; it only removes the stored OAuth client/verifier/tokens for that one user so a new authorization flow can produce usable ones. `npm run connect <email or user id>` runs the same flow from the CLI instead of the dashboard, and additionally checks our canonical tool names against what the MCP server actually advertises.

## Test With Your Discord Channel

For safe end-to-end Discord testing, run in approval mode first:

```env
DISCORD_ALLOWED_CHANNEL_IDS=your_test_channel_id
DISCORD_ALLOWED_AUTHOR_IDS=your_discord_user_id
TRADE_EXECUTION_MODE=approval
```

`TRADE_EXECUTION_MODE` is the global kill-switch and it wins: in `approval` it holds every user, whatever their own `executionMode` says. Turn off `regularHoursOnly` on the Settings page if you want to test outside market hours.

Then start everything:

```bash
npm run dev
```

In your allowed Discord channel, send test callouts like:

```text
BTO $QQQ 710p 06/08 0.97
RISKY SIZE APPROPRIATE
```

```text
Buy To Open
SPY 755C 0DTE $0.71
```

```text
Close or Trim & Set SL to BE
TRIM
QQQ 707C 2026-06-11
1.5900 -> 1.75 P/L: +10.06% ($16.00)
```

In `approval` mode every user gets an approval-required outcome and no order is submitted. Switch to `TRADE_EXECUTION_MODE=immediate` only when you want passed callouts to submit live orders.

One thing that surprises people: the pipeline fans out to accounts that have stored broker credentials, so if nobody has connected Robinhood yet, a callout is parsed and stored but produces no per-account outcomes. Connect at least one account before wondering where the decisions went.

## Deployment

Owned separately — see `server/docker-compose.yml` and `server/Dockerfile.server` (the image carries Node, running the trader's TypeScript through tsx, and the uv binary for the Listener; uv provisions its own CPython). In outline: the trader and the Listener run as one process tree so the single `/health` keep-alive ping also keeps the Discord Gateway socket alive, the dashboard deploys as a separate service (a UI deploy must never restart the gateway session or warm broker sessions), and production data lives in the Railway project's Postgres service. The trader's `SUPABASE_DB_URL` there is `${{Postgres.DATABASE_URL}}`, the private-network URL, so database traffic is never billed as egress. A new file in `supabase/migrations/` is applied to Railway by hand with `psql "<public database URL>" -X -1 -v ON_ERROR_STOP=1 -f <file>` (one transaction, stop at the first error); the files are guarded to run on both that database and the local stack. The accounts migration has its own procedure, [below](#accounts-migration-production). Run exactly one instance: one gateway session per token, and the poller assumes no sibling.

Production configuration lives only in Railway variables; no `.env` file ships in either image. The complete set each service reads (`npm run env:audit` in `server/` checks the code against `.env.example`):

| Service | Variables |
| --- | --- |
| trader + Listener | `SUPABASE_DB_URL`, `RH_TOKENS_VAULT_KEY`, `DISCORD_USER_TOKEN`, `DISCORD_ALLOWED_CHANNEL_IDS`, `DISCORD_ALLOWED_AUTHOR_IDS`, `DISCORD_RECAP_CHANNEL_IDS`, `JEV_API_KEY`, `LLM_MODEL`, `OPENAI_API_KEY` (or `ANTHROPIC_API_KEY`), `TRADE_EXECUTION_MODE`, `NODE_ENV=production`; optional `LOG_LEVEL`, `JEV_MODEL`, `DECISION_ENGINE`, `KEEP_ALIVE_URL`, `FILL_LOOKBACK_DAYS`. Leave the `HEALTHCHECKS_*` variables unset here: the [ingest health alerts](docs/ops/ingest-health-alerts.md) belong on `callout-trader` |
| dashboard | `API_URL` only. It is read at runtime by `client/server.ts`; nothing is baked into the bundle, and no secret belongs on this service. |

### Accounts migration (production)

Three files. Each is one statement, so it applies entirely or not at all, and it gives up after 5 seconds rather than queue behind a lock; a failed run changes nothing and can be repeated.

- `supabase/migrations/20261111200000_accounts_expand.sql` adds `accounts` and the triggers that carry the previous code's writes onto it.
- `supabase/migrations/20261111210000_accounts_contract.sql` drops the old settings columns and `broker_connections`.
- `supabase/rollback/accounts_reverse_copy.sql` is the rollback. It is not a migration and nothing applies it automatically.

Every step runs outside market hours with PostgreSQL 18 client tools. To apply a file is `psql "<public database URL>" -X -1 -v ON_ERROR_STOP=1 -f <file>`, and only exit status 0 is success. The three files and the Railway commands below were rehearsed on Staging (with `--environment Staging`).

1. **Stop the trader.** Note `select count(*) from public.broker_connections` (8 when this was written), then `railway down --service RobinhoodTradingServer --environment production --yes`, which removes the running deployment within about 15 seconds. Confirm the previous code cannot come back: `railway service status --service RobinhoodTradingServer --environment production` reports `NO DEPLOYMENT`, `/health` answers 404 `Application not found` (Railway's edge, no longer the trader), nothing is merged to `main` before step 5 (a merge deploys), no local process holds production's `SUPABASE_DB_URL`, and this returns no rows (on staging a running trader showed as idle `postgres.js` connections, and Railway kept none of its own):

   ```sql
   select pid, client_addr, application_name, state from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid();
   ```

2. **Back up**, only now: a dump taken while the trader runs can hold a refresh token that a later refresh retires. `pg_dump "<public database URL>" -Fc -f <path outside the repository>`. The dump holds the encrypted broker logins and the sessions.
3. **Expand.** Apply `supabase/migrations/20261111200000_accounts_expand.sql`.
4. **Verify.** The first query must return no rows, the second `0`, the third the count noted in step 1:

   ```sql
   select u.email
     from public.users u
     left join public.accounts a on a.user_id = u.id and a.adapter = 'robinhood'
     left join public.broker_connections b on b.user_id = u.id
    where a.id is null
       or a.credentials is distinct from b.encrypted_tokens
       or u.selected_account_id is distinct from a.id
       or (u.execution_mode, u.max_trades_per_day, u.followed_caller_ids, u.max_loss_pct, u.exit_mode)
          is distinct from
          (a.execution_mode, a.max_trades_per_day, a.followed_caller_ids, a.max_loss_pct, a.exit_mode);
   select count(*) from public.trades where account_id is null;
   select count(*) from public.accounts where credentials is not null;
   ```

5. **Deploy the accounts code** (merge `staging` to `main`) with `RH_TOKENS_VAULT_KEY` unchanged: the logins were copied as ciphertext, and only that key opens them. If the merge starts no deployment on the stopped service, `railway redeploy --service RobinhoodTradingServer --environment production --from-source --yes` brings it up from the head of `main`. Wait for `/health` to answer 200, which can come some seconds after the deployment reads `SUCCESS`. The trader's boot log must show `restoring broker sessions` with `accounts` at the third number from step 4.
6. **Rollback, only before step 7.** The accounts code writes `accounts` alone, so the old columns and `broker_connections` go stale from its first write: old settings, a refresh token Robinhood has retired, a disconnected user still traded for. Stop the trader as in step 1, apply `supabase/rollback/accounts_reverse_copy.sql`, run the first query of step 4 again (no rows), then deploy the previous code with `railway redeploy --service RobinhoodTradingServer --environment production --commit <full SHA of the previous main commit> --yes`. That deploys the commit once without pinning it, and the next push to `main` deploys `main` again, so revert `main` before anything else is merged. Never start the previous code against this database any other way.
7. **Contract**, once the accounts code will not be rolled back, and before any deploy that can create a second account for a user (until this step a unique index refuses one): stop the trader as in step 1, apply `supabase/migrations/20261111210000_accounts_contract.sql`, then bring the trader back with `railway redeploy --service RobinhoodTradingServer --environment production --from-source --yes`, which builds the head of `main` (60 to 90 seconds on staging until `/health` answers 200). After `railway down` a plain `railway redeploy` or `railway restart` answers `No deployment found for service`. From here there is no rollback: the previous code fails on its first settings read, and the reverse copy refuses to run.

### callout-trader

Railway's `callout-trader` environment holds the version that reads RelayDesk alerts instead of Discord. It deploys from the `relaydesk` branch once CI passes and has its own Postgres. It has no Discord token and no broker or parser keys, and its services never sleep.

It starts with the dashboard and Postgres only, neither with a public address, and the dashboard answers 503 on `/api`. `CALLOUT_TRADER_RUNS` in [`.railway/railway.ts`](.railway/railway.ts) turns on the RelayDesk worker and the trader (`paper_only`, `DECISION_ENGINE=jev`).

It is the only environment the file can be applied to. Run this from an up-to-date `relaydesk` checkout, with a project token for `callout-trader` only in `RAILWAY_TOKEN` and no `RAILWAY_API_TOKEN`:

```bash
(cd .railway && npm ci)
railway config plan --environment production       # must be refused; if it prints a plan, the token is too wide: stop
railway config plan --environment callout-trader   # read it before every apply
railway config apply --environment callout-trader
```

- **Never apply a saved plan** (`railway config apply --plan <file>`). It does not run the file, so it gets past the check that protects `production` and `Staging`.
- **Before the first apply, the environment must be empty:** no services, volumes, deployments, variables (shared ones included) or staged changes. The plan must show a Create line for both `Postgres` and `RobinhoodTraderWebsite`, and `0 to destroy`. A service that already exists gets no Create line and keeps its data, its variables and its public address.
- **Do not add `--confirm-destructive`** unless you mean to delete what the plan lists. An apply deletes services, and variables on them, that the file leaves out.

To turn on a service, one at a time and the worker first:

1. Apply the tables it needs. If that takes a public database address, the next apply removes it; check that it did.
2. Turn it on in `CALLOUT_TRADER_RUNS`, merge, then plan and apply. A service that is off does not exist yet, so its variables cannot be set earlier. The first start fails without them, which is harmless.
3. Set each variable below. This form keeps the value off the command line: `railway variable set <NAME> --stdin --skip-deploys --service <service> --environment callout-trader`. The plan does not warn about one that was never set.
4. Start it: `railway redeploy --service <service> --environment callout-trader --from-source --yes`. For the trader, check that the log says `execution policy` with `paper_only`.

| Variable | Service | Who sets it |
| --- | --- | --- |
| `SUPABASE_DB_URL` | trader, worker | The file, as a reference inside `callout-trader` |
| `API_URL` | dashboard | The same, once the trader is on |
| `TRADE_EXECUTION_MODE`, `DECISION_ENGINE`, `PORT` | trader | The file, as fixed values |
| `NODE_ENV` | trader, worker | The file, as a fixed value |
| `RH_TOKENS_VAULT_KEY` | trader | The owner: a new one from `openssl rand -hex 32`, **never production's** |
| `JEV_API_KEY` | trader | The owner: a separate key, **never production's**. The trader does not start without it |
| `LLM_MODEL` | trader | Anyone; it is not a secret |
| `RELAYDESK_FIREBASE_API_KEY`, `RELAYDESK_FIREBASE_REFRESH_TOKEN` | worker | The owner, from a signed-in RelayDesk tab. The refresh token is a login |
| `HEALTHCHECKS_WORKER_URL`, `HEALTHCHECKS_NOTICE_URL` | worker | The owner, from Healthchecks.io. Treat them as secrets |

An apply deletes any variable set by hand that the file does not list, so add it to the file first. To pause a service, use `railway down --service <service> --environment callout-trader`; turning it off in the file deletes it with its variables.

### Staging

Railway's `Staging` environment is production without the Listener: the trader, the dashboard and its own Postgres, under the same service names, deploying from the `staging` branch. A change is merged to `staging`, checked there, then merged to `main`.

All three environments (`production`, `Staging` and [`callout-trader`](#callout-trader)) are described in one file, [`.railway/railway.ts`](.railway/railway.ts) (Railway infrastructure as code). Railway does not read it during deploys, so committing it deploys nothing; it changes Railway only through `railway config apply`, which the file refuses for `production` and `Staging` whatever the token. For any other environment name it throws an error. Secrets stay in Railway (`preserve()` in the file).

```bash
(cd .railway && npm ci)                        # the `railway` SDK that evaluates the file
railway config plan --environment production   # must always report no changes
railway config plan --environment Staging      # how staging differs from the file
```

What keeps staging apart from production:

- **No Listener.** Staging starts the trader alone (`node dist/trader/index.js`) and has no `DISCORD_USER_TOKEN`: one gateway session per Discord user token.
- **No real-money orders.** `TRADE_EXECUTION_MODE=paper_only` is pinned in the file. For every account but a paper one, every callout stops at waiting for approval, Approve is refused and nothing writes to a broker, Max Loss included. A paper account trades as its own settings say; it is a direct Alpaca account flagged paper ([`server/src/trader/broker/paperAccount.ts`](server/src/trader/broker/paperAccount.ts)). Production's value is held in Railway, not in the file, so it can be flipped there at once.
- **No Robinhood login.** A `read_only` or `paper_only` deployment refuses `POST /api/broker/connect` and `/api/broker/callback`. The agentic connection is one slot per account, so a login from staging would take production's. Staging has its own `RH_TOKENS_VAULT_KEY`.
- **Alpaca paper connect is allowed.** Connecting places no order, and under `paper_only` the write guard refuses every order for every account that is not a paper account.
- **Own database.** `SUPABASE_DB_URL` is `${{Postgres.DATABASE_URL}}`, the Postgres in the same environment.
- **Own trader behind the dashboard.** Staging's `API_URL` is `https://${{RobinhoodTradingServer.RAILWAY_PUBLIC_DOMAIN}}`, the trader in the same environment. Production's is a fixed address held in Railway.

Staging services sleep when idle (Railway app sleeping, on for the trader and the dashboard) and wake on the next request. A sleeping trader picks up no `messages` rows, so request its `/health` before inserting a test row. Staging has no edge caching, and its dashboard deploys without waiting for CI.

The generated `*.up.railway.app` addresses are created with `railway domain`; they are not in the file. The staging site signs in like production but with passwords of its own, set with `--environment Staging`, and holds a copy of every user's history and settings.

Staging's database is a clone of production taken on demand, without the broker tokens, sessions or passwords: `accounts` is copied without its `credentials` column, and if a stored broker login, a session or a password reaches the target all the same, the script removes it there and fails. `pg_dump` must be at least the server's major version, 18 (`brew install libpq`, which is not put on `PATH`):

```bash
PATH="$(brew --prefix libpq)/bin:$PATH" SOURCE_DB_URL="<production public URL>" TARGET_DB_URL="<staging public URL>" \
  server/scripts/seed-staging.sh
```

The closing row counts must show `sessions` and `user_passwords` at zero. A new copy also removes the passwords staging had, so nobody can sign in there until each is set again.

The clone has production's schema. While `staging` is ahead of `main` by a migration, a fresh clone is missing it and the staging trader will not start against it, so list the files production has not had yet and the script applies them after the copy, each in one transaction:

```bash
POST_CLONE_MIGRATIONS="supabase/migrations/20261111200000_accounts_expand.sql supabase/migrations/20261111210000_accounts_contract.sql" \
  PATH="$(brew --prefix libpq)/bin:$PATH" SOURCE_DB_URL="<production public URL>" TARGET_DB_URL="<staging public URL>" \
  server/scripts/seed-staging.sh
```

Drop a file from the list once production has had it (the expand step refuses to run after the contract step, and neither is needed once production has both).

Local staging, using the Homebrew Postgres already on the box:

```bash
initdb -D ~/.local/share/rh-staging-pg -U postgres --auth=trust
pg_ctl -D ~/.local/share/rh-staging-pg -o "-p 54342 -c listen_addresses=127.0.0.1" -l /tmp/pg-staging.log start
psql postgresql://postgres@127.0.0.1:54342/postgres -c "create database staging"
# seed as above with TARGET_DB_URL=postgresql://postgres@127.0.0.1:54342/staging, then:
cd server && SUPABASE_DB_URL=postgresql://postgres@127.0.0.1:54342/staging TRADE_EXECUTION_MODE=read_only \
  RH_TOKENS_VAULT_KEY=$(openssl rand -hex 16) TRADER_PORT=3100 NODE_ENV=production npm run trader
```

## Risk controls

Per account, not per environment. Each account has its own settings in its `accounts` row, edited from the dashboard's Settings page (whom it follows can also be changed on the Callers page, so a settings save that leaves the followed list out keeps it); the defaults below live in `TradeSettingsSchema` ([`server/src/shared/types.ts`](server/src/shared/types.ts)) and are the only source. There is no env or file layer behind them.

| Setting | Default | Purpose |
| --- | --- | --- |
| `tradingEnabled` | `false` | Whether the account buys. A switch with its own route (`POST /api/settings/trading`), not part of a settings save. Off never stops a sale. Turning it on needs `entryPct`, `closeOrTrimPct` when a Caller's exits are copied, and a Max Loss on a live account |
| `entryPct` | none | What one trade may use, as % of buying power, for stock and options alike. Until it is set, buys are skipped as `entry_size_required`. It cannot be emptied while trading is on |
| `maxSingleContractPct` | 5 | Skip options trades where even 1 contract exceeds this % of buying power |
| `maxTradesPerDay` | 10 | Total daily submitted trades across all tickers |
| `cooldownSeconds` | 300 | Minimum gap between two trades on the same ticker |
| `allowedTickers` / `blockedTickers` | `[]` / `[]` | Symbol allow/block lists; empty allowlist means allow everything |
| `minConfidence` | 0.7 | Drop callouts the LLM rates below this confidence |
| `regularHoursOnly` | `true` | Reject orders outside US/Eastern 09:30–16:00 weekdays |
| `allowRiskyTrades` | `false` | Buy callouts marked risky, such as lottos. Off skips them as `risky_blocked`; exits always go through |
| `riskyMaxPct` / `riskyMaxUsd` | none | The most one risky trade may cost, as % of the account's total value or in dollars. Allowing risky trades needs at least one; the lower counts. When not even one share or contract fits, the buy is skipped as `risky_over_limit` |
| `buyUnpricedCallouts` | `false` | Buy callouts that state no price, at the live price. Off skips them as `no_stated_price`; exits always go through |
| `slippagePct` | 5 | How far above the live price a buy with no stated price may go, from 0 to 10%. Priced buys never use it |
| `exitMode` | `caller` | How positions are sold: `caller` copies each Caller's exits, `ladder` uses the account's own targets, `both` does whichever comes first. `ladder` and `both` need a Max Loss |
| `closeOrTrimPct` | none | How much of what is left each copied trim sells, in % |
| `followedCallerIds` | `[]` | Which Callers to copy, by `callers.id`. Empty means nobody, so a new account trades nothing until its owner picks some |
| `executionMode` | `approval` | This account's own switch: `approval` sizes and parks each trade for a per-row Approve/Reject in the dashboard, `immediate` submits as soon as risk checks pass |

**Every buy uses the same amount.** `entryPct` is taken directly off buying power, for stock and options. A size word, share count, contract count or dollar amount the Caller states is ignored. The quantity is rounded down. The one exception is an option whose single contract costs more than the amount: one contract is still bought if `maxSingleContractPct` allows it. For a risky callout the risky limit comes on top and is never exceeded.

**A copied trim sells `closeOrTrimPct` of what is left**, whatever share the Caller states: at least one, but never the last one. Only the Caller's full close sells that.

**A buy with no stated price is skipped unless you turn it on, and is never a market order.** With `buyUnpricedCallouts` off, the default, it is recorded as `no_stated_price` and nothing is sent. With it on, the trader reads a live quote from the account's own broker and places a limit at most `slippagePct` above it, rounded down to a price the broker accepts for that contract ([`server/src/trader/pipeline/unpricedBuy.ts`](server/src/trader/pipeline/unpricedBuy.ts)). Size limits are checked at that limit price. A live quote is a current bid and ask, or the broker's mark when it reports neither: never a last trade, a previous close, a quote with no bid, or one more than 2 minutes old. Without one the buy is skipped as `no_quote`, and so is a buy where no accepted price fits between the live price and your slippage limit; the reason says which. A held one uses your settings as they are when you approve it: it is quoted again, its quantity can shrink to fit the trade's own budget and your size limits at the new price but never grows, the receipt says what changed from the trade you saw, and if you have since turned `buyUnpricedCallouts` off it is not bought. If the quote or your account cannot be read at that moment, nothing is sent and the trade stays pending, so you can approve it again. Exits are unaffected.

`maxTradesPerDay` and `cooldownSeconds` are enforced against the `trades` table rather than an in-process counter, so they hold across restarts. They are checked when the callout arrives, which for an approval-mode trade is not when it is submitted — approving a backlog can therefore outrun the daily cap.

**Approving a trade sends it at most once.** Approve takes the trade in the database before calling the broker, so two tabs, two clicks or two trader processes cannot both send it. Until the broker's answer is saved, the trade reads `order_unknown`. If the trader stops in between, it stays that way and is never sent again: check the broker account to see whether the order was placed.

The one remaining env-level control is `TRADE_EXECUTION_MODE`, a global kill-switch enforced in front of every broker write (`guardWrites` in [`server/src/trader/broker/writeGuard.ts`](server/src/trader/broker/writeGuard.ts), applied to each broker the registry opens) and at the gates that lead to it. It can only tighten: a trader booted in `approval` mode parks every callout-driven trade regardless of the account's own `executionMode` and rejects the dashboard's Approve button with a 409, so no callout ever submits; Max Loss, which the user opted into as protection, still flattens. `read_only` goes further and stops every broker write, Max Loss included — a breach is logged, not sold — which is what a historical replay runs with. `paper_only`, which staging runs with, is `read_only` for every account except a paper one, and `immediate` for that one. Unset means `immediate`: the per-account setting decides. The mode is logged once at boot (`execution policy`).

## Project layout

```
server/
├── listener/          the Listener: Python/uv gateway capture (user token) -> messages table
│   ├── src/listener/  config, models, db, gateway client, __main__
│   └── tests/         pytest suite (gates, models, config)
├── src/
│   ├── index.ts       supervises trader + Listener as one process tree
│   ├── shared/        config + validation, types, logger, LLM providers
│   ├── relaydesk/     RelayDesk ingest worker: activity -> ingest_events (own process, not deployed)
│   ├── scripts/       one-shot operator CLIs (connect, password:set, auth:reset)
│   ├── ops/           Healthchecks.io alerts: stale ingest, worker health, one-off events
│   └── trader/
│       ├── index.ts   process entrypoint (wires deps, starts the server + poller)
│       ├── poller.ts  the consumer loop: unprocessed messages -> pipeline (catch-up included)
│       ├── server.ts  Fastify routes: GET /health, /api/*
│       ├── auth.ts    sign-in and the session preHandler; the public-route list lives here
│       ├── db.ts      the only database client; every per-account method takes accountId first
│       ├── pipeline/  parse-once + per-account fan-out, riskFilter, execute, summarize
│       ├── broker/    per-account broker registry, shared broker errors, tick rounding
│       └── robinhood/ MCP client, OAuth, token crypto, tool wrappers
supabase/
├── config.toml        local stack config (ports shifted off the CLI defaults)
└── migrations/        the schema of the version on `main`
sql/greenfield/        the schema the trader runs on; applied by hand to an empty database
client/                web dashboard (TanStack Start)
```

## Out of scope (v1)

- Multi-leg options, crypto, and advanced order management beyond simple equity and single-leg option buy/sell
- Self-service signup — the allowlist is managed by hand, and connecting burns a Robinhood account's Claude Code slot, which is the hard blocker on opening this up
- Replaying historical callouts beyond catch-up-on-wake
