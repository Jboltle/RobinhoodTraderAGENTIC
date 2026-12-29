#!/usr/bin/env node
/**
 * Extract RelayDesk API + WebSocket traffic from a Chrome HAR export.
 *
 *   node parse-har.mjs out/bots-activity.har
 *   node parse-har.mjs out/bots-activity.har --out out/relaydesk-signals-summary.json
 *
 * The HAR path comes first. The summary also goes to stdout when --out is set.
 *
 * Output is NOT redacted: the WebSocket auth message carries a live ID token.
 * It is also paid-room content. Never commit it; keep it in out/ (gitignored).
 * Capture steps: docs/research/har-capture-instructions.md
 */
import { readFileSync, writeFileSync } from "node:fs";

const harPath = process.argv[2];
const outIdx = process.argv.indexOf("--out");
const outPath = outIdx === -1 ? null : process.argv[outIdx + 1];

if (!harPath) {
  console.error("Usage: node parse-har.mjs <file.har> [--out summary.json]");
  process.exit(1);
}

const har = JSON.parse(readFileSync(harPath, "utf8"));
const entries = har.log?.entries ?? [];

const INTEREST =
  /\/api\/(activity|bots|trades|signals|community-bots|discord|partner-access|dashboard)/i;

function parseBody(text, mime) {
  if (!text) return null;
  if (mime?.includes("json") || text.trimStart().startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, 4000);
    }
  }
  return text.slice(0, 500);
}

const http = [];
const ws = [];

for (const e of entries) {
  const url = e.request?.url ?? "";
  if (!url.includes("relaydesk.io")) continue;

  if (e._resourceType === "websocket" || url.startsWith("wss://")) {
    const msgs = e._webSocketMessages ?? [];
    ws.push({
      url,
      messageCount: msgs.length,
      samples: msgs.slice(0, 20).map((m) => ({
        type: m.type,
        time: m.time,
        data: String(m.data ?? "").slice(0, 2000),
      })),
    });
    continue;
  }

  if (!INTEREST.test(url)) continue;

  const res = e.response;
  const content = res?.content;
  http.push({
    method: e.request.method,
    url,
    status: res?.status,
    mime: content?.mimeType,
    body: parseBody(content?.text, content?.mimeType),
  });
}

const summary = {
  harFile: harPath,
  parsedAt: new Date().toISOString(),
  httpCallCount: http.length,
  webSocketStreams: ws.length,
  http,
  websockets: ws,
};

const text = JSON.stringify(summary, null, 2);
if (outPath) writeFileSync(outPath, text);
console.log(text);

console.error(
  `\nSummary: ${http.length} API responses, ${ws.length} WebSocket streams. ` +
    "Inspect http[].body and websockets[].samples for alert/callout payloads.",
);