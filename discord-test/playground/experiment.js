"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("discord-self-lite");

loadDotEnv(path.join(__dirname, ".env"));

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error(
    "Missing DISCORD_TOKEN. Copy .env.example to .env and set your token.",
  );
  process.exit(1);
}

const probeChannelId = process.env.DISCORD_CHANNEL_ID || null;

const client = new Client();

client.on("debug", (msg) => {
  if (process.env.DEBUG_DISCORD === "1") {
    console.log("[debug]", msg);
  }
});

client.on("ready", (data) => {
  const tag = client.user?.tag ?? data?.user?.username ?? "unknown";
  console.log(`Ready as ${tag}`);
  console.log(
    "Listening for messages. Try !ping in a channel this account can see.",
  );
  if (probeChannelId) {
    console.log(`DISCORD_CHANNEL_ID set — will reply to !ping in ${probeChannelId}`);
  }
});

client.on("messageCreate", async (message) => {
  if (message.author?.id === client.user?.id) return;

  console.log(
    `[message] #${message.channelId} ${message.author?.username}: ${message.content}`,
  );

  if (message.content === "!ping") {
    if (probeChannelId && message.channelId !== probeChannelId) return;
    await message.reply("pong (discord-self-lite playground)");
  }
});

client.on("error", (err) => {
  console.error("[error]", err?.message ?? err);
});

async function shutdown(signal) {
  console.log(`\n${signal} — disconnecting…`);
  try {
    client.disconnect();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

client.login(token).catch((err) => {
  console.error("Login failed:", err.message);
  process.exit(1);
});

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}