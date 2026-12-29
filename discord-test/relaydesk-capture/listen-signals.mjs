#!/usr/bin/env node
/**
 * Research listener: records every callout-class event RelayDesk exposes, over
 * REST and WebSocket at once, so coverage, shape and latency can be compared.
 * Read-only. No database, no Callout mapping, no trading.
 *
 *   RELAYDESK_BEARER='eyJ...' node listen-signals.mjs
 *   node listen-signals.mjs --duration 23400 --pretty
 *
 * RELAYDESK_BEARER   required; Firebase ID token (see poll-activity.mjs). Lasts ~1h:
 *                    paste a fresh one into .env and the running listener picks it up.
 * RELAYDESK_WS_URL   optional; defaults to the app's own socket.
 *
 * Appends to out/relaydesk-signals-research-YYYY-MM-DD.jsonl (UTC date). Do not
 * commit it: it holds account data.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";

import WebSocket from "ws";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = join(SCRIPT_DIR, ".env");
const OUTPUT_DIR = join(SCRIPT_DIR, "out");

const BASE_URL = "https://app.relaydesk.io";
const DEFAULT_WS_URL = "wss://app.relaydesk.io/ws";
const RELAYDESK_DOMAIN = "relaydesk.io";
const ACTIVITY_PATH = "/api/activity";

/** Floor set by the read-only access policy in docs/plans/relaydesk-migration-and-ui.md §2.1. */
const MIN_POLL_SECONDS = 30;
const MAX_CATCH_UP_PAGES = 5;
const REQUEST_TIMEOUT_MS = 15_000;

const DEFAULT_SOCKET_TIMING = {
  pingMs: 25_000,
  silenceMs: 60_000,
  authTimeoutMs: 15_000,
  minReconnectMs: 1_000,
  maxReconnectMs: 30_000,
};
const TOKEN_RECHECK_MS = 5_000;
/** Longest delay a Node timer accepts; larger values fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `signalId` is left out on purpose: it names the signal source, not one alert. */
const ALERT_ID_FIELDS = ["id", "alertId", "eventId", "activityId"];
const ALERT_ONLY_FIELDS = ["alertId", "alertPrice", "signalName"];
const TIME_FIELDS = ["occurredAt", "receivedAt", "createdAt", "timestamp", "ts", "at"];
const SIGNAL_FRAME_TYPE = /signal|alert/i;
const ACCOUNT_FRAME_TYPE = /^(position_|bot_|trade_|broker_|research_|entitlements_)/;
const EPOCH_MS_THRESHOLD = 1e11;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Engine events nest their fields under `data`; REST items are flat. */
const fieldLayers = (event) => [event, event.data].filter(isObject);

function firstField(event, names) {
  for (const layer of fieldLayers(event)) {
    for (const name of names) {
      if (layer[name] != null && layer[name] !== "") return layer[name];
    }
  }
  return null;
}

// --- Credentials -----------------------------------------------------------

function readEnvFile(path = ENV_PATH) {
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

export function tokenExpiresAtMs(token) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof exp === "number" ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/** Shell and .env tokens, longest-lived first, so a token pasted mid-run wins. */
export function readBearers(envPath = ENV_PATH) {
  return [process.env.RELAYDESK_BEARER, readEnvFile(envPath).RELAYDESK_BEARER]
    .map((token) => token?.trim().replace(/^Bearer\s+/i, ""))
    .filter(Boolean)
    .sort((a, b) => tokenExpiresAtMs(b) - tokenExpiresAtMs(a));
}

/** Both transports share this, so a token refused by one is not retried by the other. */
export function createBearerSource(readCandidates) {
  const rejected = new Set();
  return {
    current: () => readCandidates().find((token) => !rejected.has(token)) ?? null,
    reject: (token) => rejected.add(token),
  };
}

/** The socket is sent the bearer token, so it may only go to RelayDesk over TLS. */
export function resolveWsUrl(raw) {
  const url = new URL(raw?.trim() || DEFAULT_WS_URL);
  const isRelayDesk =
    url.hostname === RELAYDESK_DOMAIN || url.hostname.endsWith(`.${RELAYDESK_DOMAIN}`);
  if (url.protocol !== "wss:" || !isRelayDesk) {
    throw new Error(`RELAYDESK_WS_URL must be a wss:// URL on ${RELAYDESK_DOMAIN}`);
  }
  return url.href;
}

// --- Interpreting events ---------------------------------------------------

export function occurredAtMs(event) {
  const value = firstField(event, TIME_FIELDS);
  if (value == null) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric < EPOCH_MS_THRESHOLD ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function alertIdentities(event) {
  const values = fieldLayers(event).flatMap((layer) => ALERT_ID_FIELDS.map((name) => layer[name]));
  return [...new Set(values.filter((v) => typeof v === "string" || typeof v === "number").map(String))];
}

const frameType = (frame) => String(frame.type ?? frame.event ?? "unknown");

/** Events worth recording in a decoded frame; empty for account and quote traffic. */
export function extractAlertEvents(frame) {
  if (Array.isArray(frame.signalEvents)) return frame.signalEvents.filter(isObject);
  if (isObject(frame.signalEvents)) return [frame.signalEvents];
  const type = frameType(frame);
  if (ACCOUNT_FRAME_TYPE.test(type)) return [];
  const isAlert = SIGNAL_FRAME_TYPE.test(type) || firstField(frame, ALERT_ONLY_FIELDS) != null;
  return isAlert ? [frame] : [];
}

/** Null when the response is not a recognised activity list. */
export function activityItems(body) {
  if (Array.isArray(body)) return body.filter(isObject);
  return Array.isArray(body?.items) ? body.items.filter(isObject) : null;
}

export function summarizeEvent(event) {
  const parts = [
    ["eventType", "event", "type", "state"],
    ["contract", "symbol"],
    ["direction"],
    ["signalName", "title"],
  ].map((names) => firstField(event, names));
  return parts
    .filter((part) => part != null)
    .map((part) => (typeof part === "object" ? JSON.stringify(part) : String(part)))
    .join(" | ")
    .replace(/\s+/g, " ");
}

// --- Dedupe ----------------------------------------------------------------

const contentHash = (event) => createHash("sha256").update(JSON.stringify(event)).digest("hex");

const changedFieldNames = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]),
  );

/**
 * `repeat`: this transport already delivered this exact event; nothing to record.
 * `updated`: a REST item came back under the same id with different content.
 * `new`: first sight of the alert. `duplicate`: another event for a known alert,
 * usually the other transport's copy. Duplicates are recorded because comparing
 * the two copies is what the research is for.
 */
export function createDedupe() {
  const latestByDelivery = new Map();
  const alertsByIdentity = new Map();
  const alerts = new Set();

  // A REST item keeps its id across polls. One alert can cause several frames,
  // so frames only repeat when their whole content does.
  const deliveryKey = (source, event) =>
    source === "rest" && event.id != null ? `rest:${event.id}` : `${source}:${contentHash(event)}`;

  const linkToAlert = (source, event, at, backlog) => {
    const identities = alertIdentities(event);
    const known = identities.map((id) => alertsByIdentity.get(id)).find(Boolean);
    const alert = known ?? { sources: new Set(), firstSource: source, firstSeenAt: at, backlog };
    alert.sources.add(source);
    alerts.add(alert);
    for (const id of identities) alertsByIdentity.set(id, alert);
    return { alert, identities, isKnown: Boolean(known) };
  };

  return {
    hasDelivered: (source, event) => latestByDelivery.has(deliveryKey(source, event)),

    classify(source, event, { at = Date.now(), backlog = false } = {}) {
      const key = deliveryKey(source, event);
      const previous = latestByDelivery.get(key);
      const changedFields = previous ? changedFieldNames(previous, event) : [];
      if (previous && changedFields.length === 0) return { status: "repeat" };
      latestByDelivery.set(key, event);

      const { alert, identities, isKnown } = linkToAlert(source, event, at, backlog);
      if (previous) return { status: "updated", identities, changedFields };
      if (!isKnown) return { status: "new", identities };
      return {
        status: "duplicate",
        identities,
        firstSource: alert.firstSource,
        msAfterFirst: at - alert.firstSeenAt,
      };
    },

    /** Live alerts only: the backlog was never offered to the socket. */
    coverage() {
      const totals = { restOnly: 0, wsOnly: 0, both: 0 };
      for (const { sources, backlog } of alerts) {
        if (backlog) continue;
        if (sources.size > 1) totals.both += 1;
        else if (sources.has("rest")) totals.restOnly += 1;
        else totals.wsOnly += 1;
      }
      return totals;
    },
  };
}

// --- Recording -------------------------------------------------------------

function createRecorder({ outputDir, pretty, log }) {
  mkdirSync(outputDir, { recursive: true });
  const dedupe = createDedupe();
  const counts = { new: 0, duplicate: 0, updated: 0, repeat: 0 };

  const append = (record) => {
    const day = new Date().toISOString().slice(0, 10);
    const path = join(outputDir, `relaydesk-signals-research-${day}.jsonl`);
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  };

  return {
    counts,
    dedupe,

    event(source, event, { backlog = false } = {}) {
      const at = Date.now();
      const { status, ...match } = dedupe.classify(source, event, { at, backlog });
      counts[status] += 1;
      if (status === "repeat") return;

      const occurredAt = occurredAtMs(event);
      // `occurredAt` is when the alert happened, so it says nothing about an update's delay.
      const hasLag = occurredAt != null && !backlog && status !== "updated";
      const lagMs = hasLag ? at - occurredAt : null;
      append({
        record: "event",
        at: new Date(at).toISOString(),
        source,
        status,
        backlog,
        ...match,
        occurredAt: occurredAt == null ? null : new Date(occurredAt).toISOString(),
        lagMs,
        raw: event,
      });

      const lag = lagMs == null ? "" : ` lag=${(lagMs / 1000).toFixed(1)}s`;
      const label = backlog ? `${status}, backlog` : status;
      const changes = match.changedFields ? ` changed=${match.changedFields.join(",")}` : "";
      log(`[${label}] [${source}] ${summarizeEvent(event)}${lag}${changes}`);
      if (pretty) log(JSON.stringify(event, null, 2));
    },

    /** Connection, auth and rate-limit facts, for the auth and rate-limit questions. */
    transport(source, kind, details = {}) {
      append({ record: "transport", at: new Date().toISOString(), source, kind, ...details });
      const text = Object.keys(details).length ? ` ${JSON.stringify(details)}` : "";
      log(`[${source}] ${kind}${text}`);
    },
  };
}

async function pause(ms, signal) {
  try {
    await sleep(Math.min(ms, MAX_TIMER_MS), undefined, { signal });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}

// --- REST ------------------------------------------------------------------

function retryAfterMs(headers) {
  const value = headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Math.max(0, ms || 0);
}

async function fetchActivityPage({ baseUrl, bearer, recorder, signal }, token, cursor) {
  const url = new URL(ACTIVITY_PATH, baseUrl);
  if (cursor) url.searchParams.set("cursor", cursor);
  const res = await fetch(url, {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  const text = await res.text();

  if (!res.ok) {
    if (res.status === 401) bearer.reject(token);
    recorder.transport("rest", "http_error", {
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      rateLimitRemaining: res.headers.get("x-ratelimit-remaining"),
    });
    return { items: null, waitMs: retryAfterMs(res.headers) };
  }

  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* reported below as an unrecognised body */
  }
  const items = activityItems(body);
  if (!items) {
    recorder.transport("rest", "unrecognized_body", {
      contentType: res.headers.get("content-type"),
      keys: isObject(body) ? Object.keys(body) : null,
    });
  }
  return { items, nextCursor: body?.nextCursor ?? null, waitMs: 0 };
}

/**
 * Always reads from the newest page. `nextCursor` leads to older items, so it is
 * followed only until it reaches something already seen, to fill a gap.
 */
async function pollActivityOnce(ctx, token, isBaseline) {
  const { recorder } = ctx;
  const head = await fetchActivityPage(ctx, token);
  if (!head.items) return { succeeded: false, waitMs: head.waitMs };

  const items = [...head.items];
  const reachesKnown = (page) => page.some((item) => recorder.dedupe.hasDelivered("rest", item));
  let page = head;
  let pagesRead = 0;
  let failed = false;
  while (!isBaseline && page.nextCursor && page.items.length > 0 && !reachesKnown(page.items)) {
    if (pagesRead === MAX_CATCH_UP_PAGES) {
      failed = true;
      break;
    }
    try {
      page = await fetchActivityPage(ctx, token, page.nextCursor);
    } catch {
      failed = true;
      break;
    }
    if (!page.items) {
      failed = true;
      break;
    }
    pagesRead += 1;
    items.push(...page.items);
  }

  for (const item of items) recorder.event("rest", item, { backlog: isBaseline });
  if (failed) recorder.transport("rest", "possible_gap", { catchUpPagesRead: pagesRead });
  return { succeeded: true, waitMs: page.waitMs };
}

async function pollActivity(ctx) {
  const { bearer, recorder, signal, pollMs, tokenRecheckMs } = ctx;
  let isBaseline = true;
  let isWaitingForToken = false;

  while (!signal.aborted) {
    const token = bearer.current();
    if (!token) {
      if (!isWaitingForToken) {
        recorder.transport("rest", "token_rejected", { fix: "paste a fresh RELAYDESK_BEARER into .env" });
      }
      isWaitingForToken = true;
      await pause(tokenRecheckMs, signal);
      continue;
    }
    isWaitingForToken = false;

    let waitMs = 0;
    try {
      const result = await pollActivityOnce(ctx, token, isBaseline);
      if (result.succeeded) isBaseline = false;
      waitMs = result.waitMs;
    } catch (err) {
      if (signal.aborted) return;
      recorder.transport("rest", "request_failed", { message: String(err.cause ?? err) });
    }
    await pause(Math.max(pollMs, waitMs), signal);
  }
}

// --- WebSocket -------------------------------------------------------------

function createFrameHandler({ recorder, bearer, frameTypes }, { token, socket, onAuthenticated }) {
  return (text) => {
    let frame = null;
    try {
      frame = JSON.parse(text);
    } catch {
      /* counted below as non_json */
    }
    const type = isObject(frame) ? frameType(frame) : "non_json";
    if (type === "pong") return;

    if (type === "authenticated") {
      onAuthenticated();
      recorder.transport("ws", "authenticated");
      return;
    }
    if (type === "auth_error") {
      bearer.reject(token);
      recorder.transport("ws", "auth_error", { fix: "paste a fresh RELAYDESK_BEARER into .env" });
      socket.close();
      return;
    }

    const isFirstOfType = !frameTypes.has(type);
    frameTypes.set(type, (frameTypes.get(type) ?? 0) + 1);

    const events = isObject(frame) ? extractAlertEvents(frame) : [];
    for (const event of events) recorder.event("ws", event);
    if (events.length === 0 && isFirstOfType) {
      // Field names only: these frames carry positions and other account data.
      recorder.transport("ws", "ignored_frame_type", {
        type,
        keys: isObject(frame) ? Object.keys(frame) : null,
      });
    }
  };
}

/** Resolves when the socket closes, with how long it stayed authenticated. */
function runSocketSession(ctx, token) {
  const { wsUrl, recorder, signal, socketTiming } = ctx;
  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl, { handshakeTimeout: REQUEST_TIMEOUT_MS });
    let authenticatedAt = null;
    let lastFrameAt = Date.now();

    const handleFrame = createFrameHandler(ctx, {
      token,
      socket,
      onAuthenticated: () => {
        authenticatedAt = Date.now();
      },
    });

    const heartbeat = setInterval(() => {
      if (Date.now() - lastFrameAt > socketTiming.silenceMs) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
    }, socketTiming.pingMs);
    let authTimer = null;
    const terminate = () => socket.terminate();
    signal.addEventListener("abort", terminate, { once: true });

    socket.on("open", () => {
      socket.send(JSON.stringify({ type: "auth", token, signalEvents: true }));
      authTimer = setTimeout(() => {
        if (authenticatedAt != null) return;
        recorder.transport("ws", "auth_timeout");
        socket.terminate();
      }, socketTiming.authTimeoutMs);
    });
    socket.on("message", (data) => {
      lastFrameAt = Date.now();
      handleFrame(data.toString());
    });
    socket.on("error", (err) => {
      if (!signal.aborted) recorder.transport("ws", "error", { message: err.message });
    });
    socket.on("close", (code) => {
      clearInterval(heartbeat);
      clearTimeout(authTimer);
      signal.removeEventListener("abort", terminate);
      if (!signal.aborted) recorder.transport("ws", "closed", { code });
      resolve(authenticatedAt == null ? 0 : Date.now() - authenticatedAt);
    });
  });
}

async function streamSignalEvents(ctx) {
  const { bearer, signal, socketTiming, tokenRecheckMs } = ctx;
  const { minReconnectMs, maxReconnectMs } = socketTiming;
  let reconnectMs = minReconnectMs;

  while (!signal.aborted) {
    const token = bearer.current();
    if (!token) {
      await pause(tokenRecheckMs, signal);
      continue;
    }
    const authenticatedMs = await runSocketSession(ctx, token);
    // A server that accepts and drops at once must not be redialled every second.
    if (authenticatedMs >= maxReconnectMs) reconnectMs = minReconnectMs;
    await pause(reconnectMs, signal);
    reconnectMs = Math.min(reconnectMs * 2, maxReconnectMs);
  }
}

// --- Entry point -----------------------------------------------------------

export async function runListener({
  readCandidates = readBearers,
  baseUrl = BASE_URL,
  wsUrl = DEFAULT_WS_URL,
  outputDir = OUTPUT_DIR,
  pollMs = MIN_POLL_SECONDS * 1000,
  tokenRecheckMs = TOKEN_RECHECK_MS,
  socketTiming = {},
  pretty = false,
  log = console.log,
  signal,
}) {
  const recorder = createRecorder({ outputDir, pretty, log });
  const ctx = {
    baseUrl,
    wsUrl,
    pollMs,
    tokenRecheckMs,
    signal,
    recorder,
    bearer: createBearerSource(readCandidates),
    frameTypes: new Map(),
    socketTiming: { ...DEFAULT_SOCKET_TIMING, ...socketTiming },
  };
  await Promise.all([pollActivity(ctx), streamSignalEvents(ctx)]);

  const summary = {
    events: recorder.counts,
    liveCoverage: recorder.dedupe.coverage(),
    frameTypes: Object.fromEntries(ctx.frameTypes),
  };
  recorder.transport("listener", "summary", summary);
  return summary;
}

function parseSeconds(name, value, minimum) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < minimum) {
    throw new Error(`--${name} must be a number of seconds, at least ${minimum}`);
  }
  return seconds;
}

async function main() {
  const { values } = parseArgs({
    options: {
      interval: { type: "string", default: String(MIN_POLL_SECONDS) },
      duration: { type: "string" },
      pretty: { type: "boolean", default: false },
    },
  });
  const pollMs = parseSeconds("interval", values.interval, MIN_POLL_SECONDS) * 1000;
  const durationMs = values.duration ? parseSeconds("duration", values.duration, 1) * 1000 : null;
  const wsUrl = resolveWsUrl(process.env.RELAYDESK_WS_URL || readEnvFile().RELAYDESK_WS_URL);

  const [token] = readBearers();
  if (!token) {
    throw new Error(
      "Set RELAYDESK_BEARER to a Firebase ID token from your logged-in session (see poll-activity.mjs).",
    );
  }
  const expiresAt = tokenExpiresAtMs(token);
  if (expiresAt) console.log(`Token expires ${new Date(expiresAt).toISOString()}`);

  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const durationTimer =
    durationMs && setTimeout(() => stop.abort(), Math.min(durationMs, MAX_TIMER_MS));

  console.log(`Listening on REST and WebSocket, writing to ${OUTPUT_DIR}. Ctrl+C to stop.`);
  await runListener({ wsUrl, pollMs, pretty: values.pretty, signal: stop.signal });
  clearTimeout(durationTimer);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
