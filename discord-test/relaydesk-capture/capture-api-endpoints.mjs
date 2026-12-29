#!/usr/bin/env node
/**
 * One-shot (or short poll) capture of RelayDesk REST (+ optional WebSocket) for research.
 *
 *   export RELAYDESK_BEARER='eyJ...'   # Firebase ID token from logged-in session
 *   export RELAYDESK_WS_URL='wss://...' # optional; from HAR / intercept.mjs
 *   node capture-api-endpoints.mjs
 *   node capture-api-endpoints.mjs --listen 120   # poll activity every 5s for 120s
 *
 * Writes:
 *   out/relaydesk-api-<timestamp>.json
 *   out/relaydesk-signals-<date>.jsonl  (when --listen)
 *
 * Do not commit files under out/ — they may contain account data.
 */

import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureAccessToken, getAccessToken, hasRefreshCredentials, refreshIdToken } from "./firebase-auth.mjs";

function loadDotEnv(dir, fileName = ".env") {
  const path = join(dir, fileName);
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") process.env[key] = val;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotEnv(__dirname, ".env");
loadDotEnv(__dirname, "secrets.env");
const BASE = "https://app.relaydesk.io";

const REST_PATHS = [
  "/api/profile",
  "/api/discord/identity",
  "/api/partner-access",
  "/api/partner-access/verify",
  "/api/bots",
  "/api/bots/trade-summaries",
  "/api/activity",
  "/api/activity/summary",
  "/api/trades?limit=30",
  "/api/community-bots/installed-overview",
  "/api/broker-connections",
];

const wsUrl = process.env.RELAYDESK_WS_URL?.trim();
const outDir = join(__dirname, "out");
mkdirSync(outDir, { recursive: true });

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function fetchEndpoint(path) {
  const url = BASE + path;
  const headers = { accept: "application/json" };
  const token = getAccessToken();
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.length > 50_000 ? text.slice(0, 50_000) + "\n<truncated>" : text;
  }
  return {
    path,
    url,
    status: res.status,
    ok: res.ok,
    headers: {
      "content-type": res.headers.get("content-type"),
      "x-ratelimit-limit": res.headers.get("x-ratelimit-limit"),
      "x-ratelimit-remaining": res.headers.get("x-ratelimit-remaining"),
    },
    body,
  };
}

function collectAlertIds(payload, into = new Set(), depth = 0) {
  if (depth > 8 || payload == null) return into;
  if (typeof payload === "object") {
    for (const [k, v] of Object.entries(payload)) {
      if (/^(id|signalId|alertId|eventId|activityId)$/i.test(k) && (typeof v === "string" || typeof v === "number")) {
        into.add(String(v));
      }
      collectAlertIds(v, into, depth + 1);
    }
  }
  return into;
}

async function captureRest() {
  const capturedAt = new Date().toISOString();
  const endpoints = {};
  for (const path of REST_PATHS) {
    try {
      endpoints[path] = await fetchEndpoint(path);
    } catch (err) {
      endpoints[path] = { error: String(err) };
    }
  }
  return {
    capturedAt,
    base: BASE,
    authenticated: Boolean(getAccessToken()),
    endpoints,
  };
}

async function captureWebSocket(seconds) {
  if (!wsUrl) return { skipped: true, reason: "RELAYDESK_WS_URL not set" };
  const token = getAccessToken();
  if (!token) return { skipped: true, reason: "RELAYDESK_BEARER required for WS" };

  const { default: WebSocket } = await import("ws");
  const frames = [];
  const deadline = Date.now() + seconds * 1000;

  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${token}` },
    });

    const done = (result) => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(result);
    };

    ws.on("open", () => {
      frames.push({ at: new Date().toISOString(), kind: "open", url: wsUrl });
    });

    ws.on("message", (data) => {
      let payload = data.toString();
      if (payload.length > 100_000) payload = payload.slice(0, 100_000) + "…";
      frames.push({ at: new Date().toISOString(), kind: "message", payload });
    });

    ws.on("error", (err) => {
      frames.push({ at: new Date().toISOString(), kind: "error", message: String(err) });
    });

    const tick = setInterval(() => {
      if (Date.now() >= deadline) {
        clearInterval(tick);
        done({ url: wsUrl, seconds, frames });
      }
    }, 500);
  });
}

function appendJsonl(jsonlPath, record) {
  appendFileSync(jsonlPath, JSON.stringify(record) + "\n");
}

/** Likely tradeable signal vs noise (parser skip, mentorship spam, etc.). */
function isTradeRelevantActivityItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.contract != null || item.symbol) return true;
  if (item.alertId) return true;
  if (item.reasonCode === "no_entry_recognized") return false;
  const placed = (item.counts?.orderPlaced ?? 0) > 0 || (item.counts?.expected ?? 0) > 0;
  if (placed) return true;
  return /order|fill|trade|entry|exit|trim|sell|buy/i.test(
    `${item.state ?? ""} ${item.title ?? ""} ${item.summary ?? ""}`,
  );
}

async function fetchActivity(cursor) {
  const path = cursor ? `/api/activity?cursor=${encodeURIComponent(cursor)}` : "/api/activity";
  return fetchEndpoint(path);
}

async function runWebSocketSidecar(jsonlPath, endAtMs) {
  const url = wsUrl;
  if (!url) {
    console.log(
      "[websocket] skipped — set RELAYDESK_WS_URL from intercept.mjs HAR (live push alongside REST poll)",
    );
    return { skipped: true };
  }

  const token = getAccessToken();
  if (!token) return { skipped: true, reason: "no bearer" };

  const { default: WebSocket } = await import("ws");
  console.log(`[websocket] connecting ${url} until listen ends`);

  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${getAccessToken()}` } });
    let closed = false;

    const finish = (summary) => {
      if (closed) return;
      closed = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(summary);
    };

    ws.on("open", () => {
      appendJsonl(jsonlPath, { at: new Date().toISOString(), kind: "websocket_open", url });
      console.log("[websocket] open");
    });

    ws.on("message", (data) => {
      let payload = data.toString();
      if (payload.length > 200_000) payload = payload.slice(0, 200_000) + "…";
      appendJsonl(jsonlPath, { at: new Date().toISOString(), kind: "websocket_in", url, payload });
      if (/signal|alert|trade|order|contract/i.test(payload)) {
        console.log("[websocket] trade-related frame", payload.slice(0, 200));
      }
    });

    ws.on("error", (err) => {
      appendJsonl(jsonlPath, { at: new Date().toISOString(), kind: "websocket_error", message: String(err) });
    });

    ws.on("close", () => {
      if (!closed && Date.now() < endAtMs) console.warn("[websocket] closed early — will rely on REST poll");
    });

    const tick = setInterval(() => {
      if (Date.now() >= endAtMs) {
        clearInterval(tick);
        finish({ url, ok: true });
      }
    }, 2000);
  });
}

async function listenActivity(totalSeconds) {
  const jsonlPath = join(outDir, `relaydesk-signals-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const seenItemIds = new Set();
  const intervalSec = 30;
  const end = Date.now() + totalSeconds * 1000;
  let consecutive401 = 0;
  let pollCount = 0;
  let activityCursor = null;

  console.log(
    `Listening: RelayDesk outbound API (not inbound webhooks to this script).\n` +
      `  • GET /api/activity every ${intervalSec}s (+ cursor when available)\n` +
      `  • GET /api/trades every ~5 polls\n` +
      `  • WebSocket if RELAYDESK_WS_URL is set\n` +
      `  ~${Math.round(totalSeconds / 3600)}h → ${jsonlPath}`,
  );

  const wsPromise = runWebSocketSidecar(jsonlPath, end);

  while (Date.now() < end) {
    await ensureAccessToken();
    let snap = await fetchActivity(activityCursor);
    if (snap.status === 401 && hasRefreshCredentials()) {
      try {
        await refreshIdToken("401");
        snap = await fetchActivity(activityCursor);
      } catch (err) {
        console.error("[firebase]", err.message);
      }
    }
    if (snap.status === 401) {
      consecutive401 += 1;
      if (consecutive401 >= 3) {
        console.error(
          "Stopping listen: 3 consecutive 401s — update RELAYDESK_BEARER or add Firebase refresh vars in .env",
        );
        break;
      }
    } else {
      consecutive401 = 0;
    }

    pollCount += 1;
    if (snap.status === 200 && snap.body && typeof snap.body === "object") {
      if (snap.body.nextCursor) activityCursor = snap.body.nextCursor;
      const items = Array.isArray(snap.body.items) ? snap.body.items : [];
      for (const item of items) {
        const id = item?.id;
        if (!id || seenItemIds.has(id)) continue;
        seenItemIds.add(id);
        const tradeRelevant = isTradeRelevantActivityItem(item);
        appendJsonl(jsonlPath, {
          at: new Date().toISOString(),
          kind: tradeRelevant ? "signal_candidate" : "activity_item",
          id,
          item,
        });
        console.log(tradeRelevant ? "[signal_candidate]" : "[activity_item]", id, item.title ?? item.state ?? "");
      }
    }

    if (pollCount % 5 === 0) {
      const trades = await fetchEndpoint("/api/trades?limit=30");
      if (trades.status === 200) {
        appendJsonl(jsonlPath, {
          at: new Date().toISOString(),
          kind: "trades_poll",
          status: trades.status,
          body: trades.body,
        });
        console.log("[trades_poll] ok");
      }
    }

    if (pollCount === 1) {
      appendJsonl(jsonlPath, {
        at: new Date().toISOString(),
        kind: "activity_snapshot",
        status: snap.status,
        body: snap.body,
      });
    }

    if (snap.status === 401) {
      console.warn("[activity_poll] 401 — add RELAYDESK_FIREBASE_* refresh credentials or paste new accessToken");
    }
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }

  const wsSummary = await wsPromise;
  return { jsonlPath, uniqueIds: [...seenItemIds], websocket: wsSummary };
}

async function main() {
  const args = process.argv.slice(2);
  const listenIdx = args.indexOf("--listen");
  const listenSec = listenIdx >= 0 ? Number(args[listenIdx + 1] || 60) : 0;
  const wsSec = Number(process.env.RELAYDESK_WS_SECONDS || 15);

  await ensureAccessToken();

  if (!getAccessToken()) {
    console.warn(
      "No access token — requests will return 401.\n" +
        "  Option A: RELAYDESK_BEARER=accessToken in .env\n" +
        "  Option B (long runs): RELAYDESK_FIREBASE_API_KEY + RELAYDESK_FIREBASE_REFRESH_TOKEN\n" +
        "  IndexedDB → firebaseLocalStorage on app.relaydesk.io\n",
    );
  } else if (hasRefreshCredentials()) {
    console.log("[firebase] refresh credentials present — ID token will auto-refresh during --listen");
  }

  const rest = await captureRest();
  const ws = await captureWebSocket(wsSec);

  const report = { rest, websocket: ws };
  const outPath = join(outDir, `relaydesk-api-${stamp()}.json`);
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log("\nREST summary:");
  for (const [path, row] of Object.entries(rest.endpoints)) {
    const status = row.status ?? row.error ?? "?";
    console.log(`  ${status}\t${path}`);
  }
  console.log(`\nWrote ${outPath}`);

  if (listenSec > 0 && getAccessToken()) {
    const listen = await listenActivity(listenSec);
    console.log("Listen done:", listen);
  } else if (listenSec > 0 && !getAccessToken()) {
    console.log("Skipped --listen (no bearer).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});