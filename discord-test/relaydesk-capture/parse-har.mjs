#!/usr/bin/env node
/**
 * Extract RelayDesk API + WebSocket traffic from a Chrome HAR export.
 *
 *   node parse-har.mjs /path/to/export.har
 *   node parse-har.mjs /path/to/export.har --out relaydesk-signals-summary.json
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { parseJson, redact, redactSocketMessage, redactText, redactUrl } from "./redact.mjs";

const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "out");
const INTEREST =
  /\/api\/(activity|bots|trades|signals|community-bots|discord|partner-access|dashboard)/i;
const MAX_BODY_CHARS = 4000;
const MAX_SAMPLES_PER_SOCKET = 20;
const MAX_SAMPLE_CHARS = 2000;
const BINARY_OPCODE = 2;

function readBody(content) {
  if (!content?.text) return null;
  // Chrome stores some JSON bodies as base64, which would hide tokens from redaction.
  const text =
    content.encoding === "base64" ? Buffer.from(content.text, "base64").toString("utf8") : content.text;
  return redact(parseJson(text)) ?? redactText(text).slice(0, MAX_BODY_CHARS);
}

function readSocketMessage({ type, time, opcode, data }) {
  const payload = opcode === BINARY_OPCODE ? Buffer.from(data ?? "", "base64") : String(data ?? "");
  const text = redactSocketMessage(payload, { isSent: type === "send" });
  return { type, time, data: text.slice(0, MAX_SAMPLE_CHARS) };
}

/** Redacts before truncating, so a cut-off token cannot slip past the patterns. */
export function summarizeHar(har) {
  const http = [];
  const websockets = [];

  for (const entry of har.log?.entries ?? []) {
    const rawUrl = entry.request?.url ?? "";
    if (!rawUrl.includes("relaydesk.io")) continue;

    const url = redactUrl(rawUrl);
    if (entry._resourceType === "websocket" || rawUrl.startsWith("wss://")) {
      const messages = entry._webSocketMessages ?? [];
      websockets.push({
        url,
        messageCount: messages.length,
        samples: messages.slice(0, MAX_SAMPLES_PER_SOCKET).map(readSocketMessage),
      });
    } else if (INTEREST.test(rawUrl)) {
      const { status, content } = entry.response ?? {};
      http.push({
        method: entry.request.method,
        url,
        status,
        mime: content?.mimeType,
        body: readBody(content),
      });
    }
  }

  return { httpCallCount: http.length, webSocketStreams: websockets.length, http, websockets };
}

function readHar(path) {
  const text = readFileSync(path, "utf8");
  const har = parseJson(text);
  // JSON.parse errors quote the file, which could print part of a token.
  if (!har) throw new Error("The HAR file is not valid JSON.");
  return har;
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" } },
  });
  if (positionals.length !== 1) throw new Error("Usage: node parse-har.mjs <file.har> [--out summary.json]");

  const [harPath] = positionals;
  const summary = {
    harFile: basename(harPath),
    parsedAt: new Date().toISOString(),
    ...summarizeHar(readHar(harPath)),
  };
  const text = JSON.stringify(summary, null, 2);

  if (values.out) {
    // Only out/ is sure to be gitignored, whatever directory this runs from.
    const outPath = join(OUTPUT_DIR, basename(values.out));
    mkdirSync(OUTPUT_DIR, { recursive: true });
    writeFileSync(outPath, text);
    console.error(`Wrote ${outPath}`);
  } else {
    console.log(text);
  }
  console.error(
    `\nSummary: ${summary.httpCallCount} API responses, ${summary.webSocketStreams} WebSocket streams. ` +
      "Inspect http[].body and websockets[].samples for alert/callout payloads.",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
