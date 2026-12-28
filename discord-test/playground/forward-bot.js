"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  AttachmentBuilder,
} = require("discord.js");

loadDotEnv(path.join(__dirname, ".env"));

const botToken = process.env.DISCORD_BOT_TOKEN;
const sourceChannelIds = parseIdList(
  process.env.SOURCE_CHANNEL_IDS,
  "SOURCE_CHANNEL_IDS",
);
const forwardWebhookUrl = process.env.FORWARD_WEBHOOK_URL || "";
const forwardChannelId = process.env.FORWARD_CHANNEL_ID || "";

if (!botToken) {
  console.error("Missing DISCORD_BOT_TOKEN (Bot → Token from Developer Portal).");
  process.exit(1);
}

if (!forwardWebhookUrl && !forwardChannelId) {
  console.error(
    "Set FORWARD_WEBHOOK_URL and/or FORWARD_CHANNEL_ID as the destination.",
  );
  process.exit(1);
}

if (!sourceChannelIds.length) {
  console.error(
    "Set SOURCE_CHANNEL_IDS to comma-separated channel IDs to watch.",
  );
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

client.once(Events.ClientReady, (c) => {
  console.log(`Bot ready as ${c.user.tag}`);
  console.log(`Watching channels: ${sourceChannelIds.join(", ")}`);
  if (forwardChannelId) console.log(`Forwarding to channel ${forwardChannelId}`);
  if (forwardWebhookUrl) console.log("Also forwarding to webhook URL");
});

client.on(Events.MessageCreate, async (message) => {
  if (!sourceChannelIds.includes(message.channelId)) return;
  if (message.author?.bot) return;

  const header = `**${message.author?.username ?? "unknown"}** in <#${message.channelId}>`;
  const body = message.content?.trim() || "(no text)";
  const link = message.url ? `\n${message.url}` : "";
  const text = `${header}\n${body}${link}`;

  try {
    if (forwardChannelId) {
      const dest = await client.channels.fetch(forwardChannelId);
      if (!dest?.isTextBased()) {
        console.error("FORWARD_CHANNEL_ID is not a text channel");
        return;
      }
      const files = message.attachments.map(
        (a) => new AttachmentBuilder(a.url, { name: a.name ?? "file" }),
      );
      await dest.send({
        content: text.slice(0, 1900),
        files: files.slice(0, 10),
      });
    }

    if (forwardWebhookUrl) {
      await fetch(forwardWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: text.slice(0, 1900),
          username: "forward-bot",
        }),
      });
    }
  } catch (err) {
    console.error("[forward failed]", err.message);
  }
});

client.login(botToken).catch((err) => {
  console.error("Bot login failed:", err.message);
  process.exit(1);
});

function parseIdList(raw, name) {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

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