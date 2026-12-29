"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { WebhookClient } = require("discord-self-lite");

loadDotEnv(path.join(__dirname, ".env"));

const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
if (!webhookUrl) {
  console.error(
    "Missing DISCORD_WEBHOOK_URL. Set it in .env (no user token required).",
  );
  process.exit(1);
}

async function main() {
  const webhook = new WebhookClient(webhookUrl);
  const embed = WebhookClient.createEmbed({
    title: "discord-self-lite playground",
    description: "Webhook path works without gateway login.",
    color: 0x5865f2,
  });
  await webhook.send({
    content: "Hello from `webhook-experiment.js`",
    embeds: [embed],
  });
  console.log("Webhook message sent.");
}

main().catch((err) => {
  console.error(err);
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