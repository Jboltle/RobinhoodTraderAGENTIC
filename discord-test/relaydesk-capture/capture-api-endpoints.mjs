#!/usr/bin/env node
/**
 * One-shot capture of RelayDesk REST (+ optional WebSocket sample) for research.
 * Requests only the reads in ACCESS-POLICY.md.
 *
 *   node capture-api-endpoints.mjs     # credentials from .env, see .env.example
 *
 * Writes out/relaydesk-api-<timestamp>.json. Tokens and emails are redacted, but
 * the file still holds account data and paid-room content: do not commit it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getFromRelayDesk, RELAYDESK_ORIGIN, resolveSocketUrl } from "./access-policy.mjs";
import { readEnv, resolveAccessToken } from "./firebase-auth.mjs";
import { parseJson, redact, redactSocketMessage, redactText, redactUrl } from "./redact.mjs";

const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "out");
const REST_PATHS = [
  "/api/profile",
  "/api/bots",
  "/api/activity",
  "/api/activity/summary",
  "/api/trades?limit=30",
];
const MAX_TEXT_BODY_CHARS = 50_000;
const MAX_FRAME_CHARS = 100_000;
const DEFAULT_WS_SECONDS = 15;

async function captureEndpoint(path, options) {
  const res = await getFromRelayDesk(path, options);
  const text = await res.text();
  return {
    status: res.status,
    headers: {
      "content-type": res.headers.get("content-type"),
      "x-ratelimit-limit": res.headers.get("x-ratelimit-limit"),
      "x-ratelimit-remaining": res.headers.get("x-ratelimit-remaining"),
    },
    body: redact(parseJson(text)) ?? redactText(text).slice(0, MAX_TEXT_BODY_CHARS),
  };
}

export async function captureRest(options) {
  const capturedAt = new Date().toISOString();
  const endpoints = {};
  for (const path of REST_PATHS) {
    try {
      endpoints[path] = await captureEndpoint(path, options);
    } catch (err) {
      endpoints[path] = { error: redactText(String(err.cause ?? err)) };
    }
  }
  return { capturedAt, base: RELAYDESK_ORIGIN, endpoints };
}

async function captureWebSocket({ wsUrl, token, seconds }) {
  if (!wsUrl) return { skipped: true, reason: "RELAYDESK_WS_URL not set" };

  const { default: WebSocket } = await import("ws");
  const frames = [];
  const record = (kind, details) => frames.push({ at: new Date().toISOString(), kind, ...details });

  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
    socket.on("open", () => record("open"));
    socket.on("message", (data, isBinary) => {
      const payload = redactSocketMessage(isBinary ? data : data.toString(), { isSent: false });
      record("message", { payload: payload.slice(0, MAX_FRAME_CHARS) });
    });
    socket.on("error", (err) => record("error", { message: redactText(String(err)) }));
    setTimeout(() => {
      socket.terminate();
      resolve({ url: redactUrl(wsUrl), seconds, frames });
    }, seconds * 1000);
  });
}

async function main() {
  if (process.argv.length > 2) {
    throw new Error("This script takes no options. For live capture use listen-signals.mjs (see README.md).");
  }
  const env = readEnv();
  const wsUrl = env.RELAYDESK_WS_URL?.trim() ? resolveSocketUrl(env.RELAYDESK_WS_URL.trim()) : null;
  const token = await resolveAccessToken(env);

  const rest = await captureRest({ token });
  const websocket = await captureWebSocket({
    wsUrl,
    token,
    seconds: Number(env.RELAYDESK_WS_SECONDS || DEFAULT_WS_SECONDS),
  });

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const outPath = join(OUTPUT_DIR, `relaydesk-api-${rest.capturedAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(outPath, JSON.stringify({ rest, websocket }, null, 2));

  console.log("REST summary:");
  for (const [path, row] of Object.entries(rest.endpoints)) {
    console.log(`  ${row.status ?? row.error}\t${path}`);
  }
  console.log(`\nWrote ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
