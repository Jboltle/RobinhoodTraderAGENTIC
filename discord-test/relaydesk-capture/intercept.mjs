#!/usr/bin/env node
/**
 * Capture RelayDesk API + WebSocket traffic while you use the app in Chromium.
 *
 * Usage:
 *   npm install
 *   node intercept.mjs
 *
 * 1. A Chromium window opens at RelayDesk login.
 * 2. Sign in, open Bots / Signals / Activity (where callouts appear).
 * 3. Wait for live alerts or scroll history.
 * 4. Press Ctrl+C in this terminal — writes out/relaydesk-capture-*.json
 *
 * Tokens and emails are redacted in the output file. Account data and paid-room
 * content are not: do not commit it.
 */

import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { redact, redactSocketMessage, redactText, redactUrl } from "./redact.mjs";

const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "out");
const START_URL = "https://app.relaydesk.io/login?next=/bots";
const captures = [];
const startedAt = new Date().toISOString();

function interesting(url) {
  try {
    const u = new URL(url);
    if (!u.hostname.includes("relaydesk.io")) return false;
    if (u.pathname.startsWith("/ingest") || u.pathname.startsWith("/assets"))
      return false;
    return (
      u.pathname.startsWith("/api/") ||
      u.protocol === "wss:" ||
      u.pathname.includes("signal") ||
      u.pathname.includes("activity")
    );
  } catch {
    return false;
  }
}

const browser = await chromium.launch({
  headless: false,
  channel: "chrome",
});
const context = await browser.newContext();
const page = await context.newPage();

page.on("request", (req) => {
  const url = req.url();
  if (!interesting(url)) return;
  captures.push({
    kind: "request",
    at: new Date().toISOString(),
    method: req.method(),
    url: redactUrl(url),
    resourceType: req.resourceType(),
    headers: redact(req.headers()),
    postData: redact(req.postData()),
  });
});

page.on("response", async (res) => {
  const url = res.url();
  if (!interesting(url)) return;
  let body = null;
  const ct = res.headers()["content-type"] ?? "";
  if (ct.includes("json") || ct.includes("text")) {
    try {
      body = redactText(await res.text());
      if (body.length > 200_000) body = body.slice(0, 200_000) + "\n…<truncated>";
    } catch {
      body = "<unreadable>";
    }
  }
  captures.push({
    kind: "response",
    at: new Date().toISOString(),
    status: res.status(),
    url: redactUrl(url),
    headers: redact(res.headers()),
    body,
  });
});

page.on("websocket", (ws) => {
  const url = redactUrl(ws.url());
  captures.push({
    kind: "websocket_open",
    at: new Date().toISOString(),
    url,
  });
  ws.on("framereceived", (frame) => {
    let payload = redactSocketMessage(frame.payload, { isSent: false });
    if (payload.length > 100_000) payload = payload.slice(0, 100_000) + "…";
    captures.push({
      kind: "websocket_in",
      at: new Date().toISOString(),
      url,
      payload,
    });
  });
  ws.on("framesent", (frame) => {
    captures.push({
      kind: "websocket_out",
      at: new Date().toISOString(),
      url,
      payload: redactSocketMessage(frame.payload, { isSent: true }),
    });
  });
});

await page.goto(START_URL, { waitUntil: "domcontentloaded" });
console.log(
  "\nRelayDesk capture running.\n" +
    "  → Sign in, open /bots, /signals, or /activity.\n" +
    "  → Ctrl+C here when you have seen callouts / alerts.\n",
);

async function shutdown() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const file = join(OUTPUT_DIR, `relaydesk-capture-${Date.now()}.json`);
  writeFileSync(
    file,
    JSON.stringify({ startedAt, endedAt: new Date().toISOString(), captures }, null, 2),
  );
  console.log(`Wrote ${file} (${captures.length} events)`);
  await browser.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await new Promise(() => {});
