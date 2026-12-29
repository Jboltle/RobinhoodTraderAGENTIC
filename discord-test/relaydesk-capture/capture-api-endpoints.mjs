#!/usr/bin/env node
/**
 * One-shot capture of RelayDesk REST (+ optional WebSocket sample) for research.
 * Requests only the reads in ACCESS-POLICY.md.
 *
 *   node capture-api-endpoints.mjs     # credentials from .env, see .env.example
 *
 * Writes out/relaydesk-api-<timestamp>.json. Credentials and emails are redacted,
 * but the file still holds account data and paid-room content: do not commit it.
 */
import { pathToFileURL } from "node:url";

import { getFromRelayDesk, RELAYDESK_ORIGIN, resolveSocketUrl } from "./access-policy.mjs";
import { readEnv, resolveAccessToken } from "./firebase-auth.mjs";
import { writeCapture } from "./output.mjs";
import { parseJson, redact, redactSocketMessage, redactText, redactUrl, removeSecret } from "./redact.mjs";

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

const SAVED_HEADERS = ["content-type", "x-ratelimit-limit", "x-ratelimit-remaining"];

/** The run knows its own token, so it is removed by value and not only by pattern. */
const redactReply = (text, token) => redactText(removeSecret(text, token));

function readHeader(res, name, token) {
  const value = res.headers.get(name);
  return value === null ? null : redactReply(value, token);
}

async function captureEndpoint(path, options) {
  const res = await getFromRelayDesk(path, options);
  const text = removeSecret(await res.text(), options.token);
  return {
    status: res.status,
    headers: Object.fromEntries(SAVED_HEADERS.map((name) => [name, readHeader(res, name, options.token)])),
    body: redact(parseJson(text)) ?? redactText(text).slice(0, MAX_TEXT_BODY_CHARS),
  };
}

export async function captureEndpoints(paths, options) {
  const endpoints = {};
  for (const path of paths) {
    try {
      endpoints[path] = await captureEndpoint(path, options);
    } catch (err) {
      endpoints[path] = { error: redactReply(String(err.cause ?? err), options.token) };
    }
  }
  return endpoints;
}

export async function captureRest(options) {
  const capturedAt = new Date().toISOString();
  return { capturedAt, base: RELAYDESK_ORIGIN, endpoints: await captureEndpoints(REST_PATHS, options) };
}

/** `wsUrl` is sent the token, so it must come from `resolveSocketUrl`. */
export async function captureWebSocket({ wsUrl, token, seconds }) {
  if (!wsUrl) return { skipped: true, reason: "RELAYDESK_WS_URL not set" };

  const { default: WebSocket } = await import("ws");
  const frames = [];
  const record = (kind, details) => frames.push({ at: new Date().toISOString(), kind, ...details });

  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl);
    socket.on("open", () => {
      record("open");
      // RelayDesk signs in by message, and sends alerts only when signalEvents is set.
      socket.send(JSON.stringify({ type: "auth", token, signalEvents: true }));
    });
    socket.on("message", (data, isBinary) => {
      const payload = redactSocketMessage(isBinary ? data : removeSecret(data.toString(), token), { isSent: false });
      record("message", { payload: payload.slice(0, MAX_FRAME_CHARS) });
    });
    socket.on("error", (err) => record("error", { message: redactReply(String(err), token) }));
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

  const fileName = `relaydesk-api-${rest.capturedAt.replace(/[:.]/g, "-")}.json`;
  const outPath = writeCapture(fileName, { rest, websocket });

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
