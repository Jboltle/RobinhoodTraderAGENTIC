# discord-self-lite playground

Quick local sandbox using the published [`discord-self-lite`](https://www.npmjs.com/package/discord-self-lite) package (not the cloned source under `../discord-self-lite`).

**Warning:** User-token automation (selfbots) violates [Discord's Terms of Service](https://discord.com/terms). Use a throwaway test account only.

## Setup

```bash
cd discord-test/playground
npm install
cp .env.example .env
# Edit .env — set DISCORD_TOKEN (and optionally DISCORD_CHANNEL_ID)
```

## Forward messages (recommended)

Use an **official bot** when the bot is allowed in the source and destination servers:

1. [Discord Developer Portal](https://discord.com/developers/applications) → New Application → Bot → copy token.
2. Under **Privileged Gateway Intents**, enable **Message Content Intent**.
3. OAuth2 → URL Generator: scopes `bot`, permissions **View Channels**, **Read Message History**, **Send Messages** (source + dest guilds).
4. In `.env`: `DISCORD_BOT_TOKEN`, `SOURCE_CHANNEL_IDS`, and `FORWARD_CHANNEL_ID` and/or `FORWARD_WEBHOOK_URL`.

```bash
npm run forward
```

The bot re-posts each message (author, channel, text, link; attachments when using `FORWARD_CHANNEL_ID`).

**Limitation:** A bot cannot read channels in servers where it was never invited. If the source is a server you only access as your **user account** (no bot invite), Discord does not offer a stable supported API—that is what user-token listeners try to do, and tokens get invalidated.

This repo’s production capture path is the Python listener (`server/listener/`), which archives to Postgres—not a simple mirror.

## Run

Gateway client (messages, `!ping` → reply):

```bash
npm start
# or: DEBUG_DISCORD=1 npm start
```

Webhook only (no token):

```bash
npm run webhook
```

## Library tests (optional)

The full upstream repo clone with unit tests lives in `../discord-self-lite`:

```bash
cd ../discord-self-lite && npm test
```