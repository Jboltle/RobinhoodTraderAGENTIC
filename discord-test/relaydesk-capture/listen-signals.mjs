#!/usr/bin/env node
/**
 * Research listener: records every callout-class event RelayDesk exposes, over
 * REST and WebSocket at once, so coverage, shape and latency can be compared.
 * Read-only. No database, no Callout mapping, no trading.
 *
 *   RELAYDESK_BEARER='eyJ...' node listen-signals.mjs --live
 *   node listen-signals.mjs --live --duration 23400 --pretty
 *
 * RELAYDESK_BEARER   required; Firebase ID token (see poll-activity.mjs). Lasts ~1h:
 *                    paste a fresh one into .env and the running listener picks it up.
 * RELAYDESK_WS_URL   optional; defaults to the app's own socket.
 *
 * Appends to out/relaydesk-signals-research-YYYY-MM-DD.jsonl (UTC date). Do not
 * commit it: it holds account data.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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
const RELAYDESK_HOST = "app.relaydesk.io";
const ACTIVITY_PATH = "/api/activity";

/** Floor set by the read-only access policy in docs/plans/relaydesk-migration-and-ui.md §2.1. */
const MIN_POLL_SECONDS = 30;
const MAX_CATCH_UP_PAGES = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const OWNER_ONLY = 0o600;
/** How long the slower transport gets to deliver its copy before an alert counts as missing. */
const SETTLE_MS = 60_000;
/** A single 401 or auth_error can be a hiccup; a second in a row means the token is dead. */
const MAX_REFUSALS_IN_A_ROW = 2;
/** An outage can refuse a good token twice, so one that has not expired is tried again. */
const REFUSED_TOKEN_RETRY_MS = 5 * 60_000;
const DEAD_CURSOR_STATUSES = new Set([400, 404, 410, 422]);

const MAX_UPDATES_PER_ITEM = 20;
const MAX_UPDATES_TOTAL = 5_000;
/** A field that changes in most items, this many polls in a row, is an age or counter. */
const VOLATILE_POLLS = 20;
const VOLATILE_MIN_ITEMS = 3;
/** Never ignored or limited per item, so a busy item cannot lose its final state. */
const KEY_FIELDS = new Set(["state", "eventType", "contract"]);
const isKeyField = (path) => KEY_FIELDS.has(path.split(".").at(-1));
/** Optional fields differ between frames of one type, so one frame does not show its shape. */
const DESCRIBED_FRAMES_PER_TYPE = 3;
const DESCRIBED_LIST_ENTRIES = 3;

const DEFAULT_SOCKET_TIMING = {
  pingMs: 25_000,
  silenceMs: 60_000,
  authTimeoutMs: 15_000,
  minReconnectMs: 1_000,
  maxReconnectMs: 30_000,
};
const ABNORMAL_CLOSE_CODE = 1006;
const TOKEN_RECHECK_MS = 5_000;
/** Longest delay a Node timer accepts; larger values fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `signalId` is left out on purpose: it names the signal source, not one alert. */
const ALERT_ID_FIELDS = ["id", "alertId", "eventId", "activityId"];
const ALERT_ONLY_FIELDS = ["alertId", "alertPrice", "signalName"];
const TIME_FIELDS = ["occurredAt", "receivedAt", "createdAt", "timestamp", "ts", "at"];
const SIGNAL_FRAME_TYPE = /signal|alert/i;
const ACCOUNT_FRAME_TYPE =
  /^(position_|bot_|trade_|broker_|research_|entitlements_|entry_filled|exit_|partial_exit|sl_|tp_|closed)/;
const ENGINE_SIGNAL_EVENTS = new Set(["signal_received", "signal_rejected"]);
const REFUSED_LOGIN_TYPES = new Set(["auth_error", "auth_required"]);
const EPOCH_MS_THRESHOLD = 1e11;
const PLAUSIBLE_TIME_MS = { min: Date.UTC(2000, 0), max: Date.UTC(2100, 0) };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const USABLE_TOKEN = /^[\x21-\x7e]+$/;
const JWT = /eyJ[\w-]+(\.[\w-]*)*/g;
/** Matches plain, JSON-escaped and percent-encoded URLs, and stops where the callout's text resumes. */
const WEBHOOK_URL = (() => {
  const slash = String.raw`(?:\\?/|%(?:25)*2F)`;
  const scheme = String.raw`(?:https?(?::|%(?:25)*3A)${slash}{2})?(?:[\w-]{1,63}\.){0,3}`;
  const discord = String.raw`discord(?:app)?\.com(?::\d+)?${slash}api${slash}(?:v\d+${slash})?webhooks${slash}`;
  const slack = String.raw`hooks\.slack\.com${slash}`;
  const relayDesk = String.raw`relaydesk\.io[^\s"'<>]{0,200}?hooks?(?:${slash}|\?|%(?:25)*3F)`;
  const rest = String.raw`(?:\\/|[\w\-./?=&%:~+])*`;
  return new RegExp(`${scheme}(?:${discord}|${slack}|${relayDesk})${rest}`, "gi");
})();
const WEBHOOK_FIELD = /hook/i;
const HARMLESS_WEBHOOK_FIELD = /^(webhookKind|kind|type|status|alertId|signalId|\w*At)$/i;
const CREDENTIAL_FIELD = /(url|token|id|secret|key)$/i;
const REDACTED_WEBHOOK = "<webhook>";
const MAX_REASON_LENGTH = 200;
const FRESH_TOKEN_HINT = "paste a fresh RELAYDESK_BEARER into .env";
const RATE_LIMIT_HEADERS = ["limit", "policy", "remaining", "reset"].flatMap((name) => [
  `ratelimit-${name}`,
  `x-ratelimit-${name}`,
]);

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

export function readEnvFile(path = ENV_PATH) {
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

/**
 * One per transport: RelayDesk may refuse a token on the socket and accept it on
 * REST. Tokens with spaces or line breaks are never used, because `fetch` quotes
 * a header it cannot send in its error message.
 */
export function createBearerSource(readCandidates, { retryMs = REFUSED_TOKEN_RETRY_MS, onRefused } = {}) {
  const refusalsInARow = new Map();
  let candidates = [];
  const isDead = (token) => {
    const refusals = refusalsInARow.get(token);
    if (!refusals || refusals.count < MAX_REFUSALS_IN_A_ROW) return false;
    return tokenExpiresAtMs(token) <= Date.now() || Date.now() - refusals.lastAt < retryMs;
  };
  return {
    current() {
      try {
        candidates = readCandidates();
      } catch {
        /* .env is unreadable, perhaps mid-save: keep the tokens already read */
      }
      return candidates.find((token) => USABLE_TOKEN.test(token) && !isDead(token)) ?? null;
    },
    accept: (token) => refusalsInARow.delete(token),
    refuse(token) {
      const count = (refusalsInARow.get(token)?.count ?? 0) + 1;
      refusalsInARow.set(token, { count, lastAt: Date.now() });
      onRefused?.(token);
    },
  };
}

export const withoutTokens = (text, token) =>
  (token ? text.replaceAll(token, "<token>") : text).replace(JWT, "<token>");

const withoutSecretText = (text) => text.replace(WEBHOOK_URL, REDACTED_WEBHOOK).replace(JWT, "<token>");

/** Anyone holding a webhook URL can send alerts through it, so it is treated like a password. */
function withoutSecrets(value, name = "", isInsideWebhook = false) {
  if (value == null || typeof value === "boolean") return value;
  const isWebhook = isInsideWebhook || WEBHOOK_FIELD.test(name);
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(item, name, isWebhook));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        withoutSecretText(key),
        withoutSecrets(child, key, isWebhook),
      ]),
    );
  }
  const isText = typeof value === "string";
  const isSecret = isWebhook && !HARMLESS_WEBHOOK_FIELD.test(name) && (isText || CREDENTIAL_FIELD.test(name));
  if (isSecret) return REDACTED_WEBHOOK;
  return isText ? withoutSecretText(value) : value;
}

function refusalReason(body, token) {
  const reason = isObject(body)
    ? [body.error, body.code, body.reason, body.message].filter((v) => typeof v === "string").join(": ")
    : String(body ?? "");
  return withoutTokens(reason, token).slice(0, MAX_REASON_LENGTH) || null;
}

export const isLoopback = (url) => LOOPBACK_HOSTS.has(new URL(url).hostname);

/** Keeps tests off the real service unless a run asks for it, and the token off every other host. */
export function assertAllowed(url, isLive) {
  const { hostname, origin, protocol } = new URL(url);
  if (isLoopback(url)) return;
  if (!isLive) {
    throw new Error(`Refusing to contact ${hostname}: add --live (or live: true) for a live run`);
  }
  if (protocol === "wss:") resolveWsUrl(url);
  else if (origin !== BASE_URL) throw new Error(`Refusing to send the token to ${origin}`);
}

/** The socket is sent the bearer token, so it may only go to the app itself over TLS. */
export function resolveWsUrl(raw) {
  const url = new URL(raw?.trim() || DEFAULT_WS_URL);
  if (url.protocol !== "wss:" || url.host !== RELAYDESK_HOST) {
    throw new Error(`RELAYDESK_WS_URL must be a wss:// URL on ${RELAYDESK_HOST}, on the default port`);
  }
  return url.href;
}

// --- Interpreting events ---------------------------------------------------

function toEpochMs(value) {
  const numeric = Number(value);
  const seconds = Number.isFinite(numeric) && numeric < EPOCH_MS_THRESHOLD;
  const ms = Number.isFinite(numeric) ? numeric * (seconds ? 1000 : 1) : Date.parse(value);
  return ms >= PLAUSIBLE_TIME_MS.min && ms <= PLAUSIBLE_TIME_MS.max ? ms : null;
}

/**
 * The best time the event carries, and which field it came from. Field names are
 * tried before layers, so an alert's own `occurredAt` beats its frame's send time.
 */
export function eventTime(event) {
  for (const name of TIME_FIELDS) {
    for (const layer of fieldLayers(event)) {
      const ms = layer[name] == null ? null : toEpochMs(layer[name]);
      if (ms != null) return { ms, field: layer === event ? name : `data.${name}` };
    }
  }
  return null;
}

export function alertIdentities(event) {
  const values = fieldLayers(event).flatMap((layer) => ALERT_ID_FIELDS.map((name) => layer[name]));
  return [...new Set(values.filter((v) => typeof v === "string" || typeof v === "number").map(String))];
}

const frameType = (frame) => String(frame.type ?? frame.event ?? "unknown");

/** Events worth recording in a decoded frame; empty for account and quote traffic. */
export function extractAlertEvents(frame) {
  if (Array.isArray(frame)) return frame.filter(isObject).flatMap(extractAlertEvents);
  if (!isObject(frame)) return [];
  if (Array.isArray(frame.signalEvents)) return frame.signalEvents.filter(isObject);
  if (isObject(frame.signalEvents)) return [frame.signalEvents];
  const type = frameType(frame);
  // Engine events also report the account's own fills and exits.
  if (frame.event != null && (frame.type == null || !SIGNAL_FRAME_TYPE.test(type))) {
    return ENGINE_SIGNAL_EVENTS.has(frame.event) ? [frame] : [];
  }
  if (ACCOUNT_FRAME_TYPE.test(type)) return [];
  const isAlert = SIGNAL_FRAME_TYPE.test(type) || firstField(frame, ALERT_ONLY_FIELDS) != null;
  return isAlert ? [frame] : [];
}

/** Keys can also be tickers or ids, which would show what the account holds. */
const isFieldName = (key) => /^[a-z_]\w{0,39}$/.test(key) && !/\d{4}|[0-9a-f]{16}/.test(key);

/** Nested field names without values. Keys that look like data are masked. */
function fieldPaths(value, prefix = "", depth = 0) {
  if (Array.isArray(value)) {
    const paths = value.slice(0, DESCRIBED_LIST_ENTRIES).flatMap((item) => fieldPaths(item, prefix, depth));
    return paths.length > 0 ? [...new Set(paths)] : [prefix].filter(Boolean);
  }
  if (!isObject(value) || depth > 3) return prefix ? [prefix] : [];
  const paths = Object.entries(value).flatMap(([key, child]) => {
    const name = isFieldName(key) ? key : "<key>";
    return fieldPaths(child, prefix ? `${prefix}.${name}` : name, depth + 1);
  });
  return [...new Set(paths)];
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

/** Same text for the same content: key order, list order and null fields do not count. */
function canonicalText(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalText).sort().join()}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "null";
  const fields = Object.keys(value)
    .sort()
    .filter((key) => value[key] != null)
    .map((key) => `${JSON.stringify(key)}:${canonicalText(value[key])}`);
  return `{${fields.join()}}`;
}

const contentHash = (event) => createHash("sha256").update(canonicalText(event)).digest("hex");

/** Null unless every entry is an object with its own id. */
function entriesById(value) {
  if (!Array.isArray(value) || !value.every((entry) => isObject(entry) && entry.id != null)) return null;
  const byId = new Map(value.map((entry) => [entry.id, entry]));
  return byId.size === value.length ? byId : null;
}

function changedFieldPaths(before, after, prefix = "") {
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((name) =>
      changedFieldPaths(before[name], after[name], prefix ? `${prefix}.${name}` : name),
    );
  }
  const [entriesBefore, entriesAfter] = [entriesById(before), entriesById(after)];
  const isSameEntries =
    entriesBefore != null &&
    entriesBefore.size === entriesAfter?.size &&
    [...entriesBefore.keys()].every((id) => entriesAfter.has(id));
  if (isSameEntries) {
    const paths = [...entriesBefore].flatMap(([id, entry]) =>
      changedFieldPaths(entry, entriesAfter.get(id), `${prefix}[]`),
    );
    return [...new Set(paths)];
  }
  return canonicalText(before) === canonicalText(after) ? [] : [prefix];
}

/** Spots fields that change in most items on every poll, which say nothing about an alert. */
function createVolatilityFilter() {
  const volatile = new Set();
  let streaks = new Map();
  let changedItems = new Map();
  let itemsSeenAgain = 0;
  return {
    meaningful(changedFields) {
      itemsSeenAgain += 1;
      for (const field of changedFields) changedItems.set(field, (changedItems.get(field) ?? 0) + 1);
      return changedFields.filter((field) => !volatile.has(field));
    },
    /** Returns the fields found to be volatile by the poll that just ended. */
    endPoll() {
      const isTelling = itemsSeenAgain >= VOLATILE_MIN_ITEMS;
      const next = new Map();
      for (const [field, count] of isTelling ? changedItems : []) {
        if (count > itemsSeenAgain / 2) next.set(field, (streaks.get(field) ?? 0) + 1);
      }
      if (isTelling) streaks = next;
      changedItems = new Map();
      itemsSeenAgain = 0;
      const found = [...streaks]
        .filter(([field, polls]) => polls >= VOLATILE_POLLS && !volatile.has(field))
        .map(([field]) => field)
        .filter((field) => !isKeyField(field));
      for (const field of found) volatile.add(field);
      return found;
    },
  };
}

/**
 * `repeat`: this transport already delivered this event; nothing to record.
 * `updated`: a REST item came back under the same id with different content.
 * `new`: first sight of the alert. `duplicate`: another event for a known alert,
 * usually the other transport's copy. Duplicates are recorded because comparing
 * the two copies is what the research is for.
 */
export function createDedupe() {
  const latestByDelivery = new Map();
  const alertsByIdentity = new Map();
  const alerts = new Set();
  const volatility = createVolatilityFilter();

  // A REST item keeps its id across polls. One alert can cause several frames,
  // so frames only repeat when their whole content does.
  const deliveryKey = (source, event) =>
    source === "rest" && event.id != null ? `rest:${event.id}` : `${source}:${contentHash(event)}`;

  const merge = (into, other) => {
    if (other.firstSeenAt < into.firstSeenAt) {
      into.firstSeenAt = other.firstSeenAt;
      into.firstSource = other.firstSource;
    }
    into.possibleSince = Math.min(into.possibleSince, other.possibleSince);
    into.backlog ||= other.backlog;
    for (const source of other.sources) into.sources.add(source);
    for (const id of other.identities) into.identities.add(id);
    alerts.delete(other);
  };

  const linkToAlert = (source, event, { at, backlog, possibleSince }) => {
    const identities = alertIdentities(event);
    const [known, ...others] = new Set(
      identities.map((id) => alertsByIdentity.get(id)).filter(Boolean),
    );
    const alert = known ?? {
      sources: new Set(),
      identities: new Set(),
      firstSource: source,
      firstSeenAt: at,
      possibleSince,
      backlog,
    };
    for (const other of others) merge(alert, other);
    alert.sources.add(source);
    for (const id of identities) alert.identities.add(id);
    for (const id of alert.identities) alertsByIdentity.set(id, alert);
    alerts.add(alert);
    return { alert, identities, isKnown: Boolean(known) };
  };

  return {
    deliveryKey,

    endPoll() {
      const volatileFields = volatility.endPoll();
      // The updates so far were mostly noise, so they must not use up the limit for real ones.
      if (volatileFields.length > 0) for (const latest of latestByDelivery.values()) latest.updates = 0;
      return volatileFields;
    },

    /** `possibleSince` is the earliest the alert can have reached RelayDesk's feed. */
    classify(source, event, { at = Date.now(), backlog = false, possibleSince = at } = {}) {
      const key = deliveryKey(source, event);
      const previous = latestByDelivery.get(key);
      const changedFields = previous
        ? volatility.meaningful(changedFieldPaths(previous.event, event))
        : [];
      const updates = (previous?.updates ?? 0) + (changedFields.length > 0 ? 1 : 0);
      latestByDelivery.set(key, { event, updates });
      if (previous && changedFields.length === 0) return { status: "repeat" };

      const link = linkToAlert(source, event, { at, backlog, possibleSince });
      const { alert, identities, isKnown } = link;
      if (previous) return { status: "updated", identities, changedFields, updates };
      if (!isKnown) return { status: "new", identities };
      return {
        status: "duplicate",
        identities,
        firstSource: alert.firstSource,
        msAfterFirst: at - alert.firstSeenAt,
      };
    },

    /**
     * Live alerts by transport. One is called missing from a transport only when
     * that transport was up and had time to deliver it; otherwise it is unknown.
     * If no alert ever linked across the two, they may not share ids at all, and
     * an event without an id could be the copy that seems to be missing.
     */
    coverage({ couldSocketDeliver = () => false, couldRestDeliver = () => false } = {}) {
      const totals = { both: 0, restOnly: 0, wsOnly: 0, unknown: 0, noId: 0 };
      const live = [...alerts].filter((alert) => !alert.backlog);
      const linkable = live.filter((alert) => alert.identities.size > 0);
      const isFrom = (source) => (alert) => alert.sources.has(source);
      const idsAreShared = [...alerts].some((alert) => alert.sources.size > 1);
      const isComparable =
        idsAreShared || !linkable.some(isFrom("rest")) || !linkable.some(isFrom("ws"));
      const canBeMissingFrom = (source) =>
        isComparable && !live.some((alert) => alert.identities.size === 0 && isFrom(source)(alert));
      const isMissingFromSocket = (alert) => canBeMissingFrom("ws") && couldSocketDeliver(alert);
      const isMissingFromRest = (alert) => canBeMissingFrom("rest") && couldRestDeliver(alert);

      totals.noId = live.length - linkable.length;
      for (const alert of linkable) {
        if (alert.sources.size > 1) totals.both += 1;
        else if (alert.sources.has("rest")) totals[isMissingFromSocket(alert) ? "restOnly" : "unknown"] += 1;
        else totals[isMissingFromRest(alert) ? "wsOnly" : "unknown"] += 1;
      }
      return totals;
    },
  };
}

/** When each transport was able to deliver, so an outage is not read as a missing alert. */
function createAvailability(settleMs) {
  const socketSpans = [];
  let lastCompletePollAt = -Infinity;
  return {
    socketUp: () => {
      if (socketSpans.at(-1)?.to !== null) socketSpans.push({ from: Date.now(), to: null });
    },
    socketDown: (at) => {
      const span = socketSpans.at(-1);
      if (span?.to === null) span.to = at;
    },
    isSocketUp: () => socketSpans.at(-1)?.to === null,
    pollCompleted: (startedAt) => {
      lastCompletePollAt = startedAt;
    },
    couldSocketDeliver: ({ possibleSince, firstSeenAt }) =>
      socketSpans.some(
        ({ from, to }) => from <= possibleSince && (to ?? Date.now()) >= firstSeenAt + settleMs,
      ),
    lastCompletePollAt: () =>
      Number.isFinite(lastCompletePollAt) ? new Date(lastCompletePollAt).toISOString() : null,
    couldRestDeliver: ({ firstSeenAt }) => lastCompletePollAt >= firstSeenAt + settleMs,
  };
}

// --- Recording -------------------------------------------------------------

const dailyFileName = () => `relaydesk-signals-research-${new Date().toISOString().slice(0, 10)}.jsonl`;

function createRecorder({ outputDir, fileName, pretty, log, runId, maxUpdatesPerItem }) {
  mkdirSync(outputDir, { recursive: true });
  const dedupe = createDedupe();
  const counts = { new: 0, duplicate: 0, updated: 0, repeat: 0 };
  const updatesByField = {};
  let updatesSaved = 0;
  let isLimitReported = false;
  let failedWrites = 0;
  let privatePath = null;

  const append = (record) => {
    const path = join(outputDir, fileName());
    try {
      appendFileSync(path, `${JSON.stringify(withoutSecrets({ runId, ...record }))}\n`, { mode: OWNER_ONLY });
      // `mode` applies only to new files, and an older version created them readable by everyone.
      if (path !== privatePath) chmodSync(path, OWNER_ONLY);
      privatePath = path;
    } catch (err) {
      failedWrites += 1;
      if (failedWrites === 1) log(`[listener] cannot write to ${path}: ${err.code ?? err.message}`);
    }
  };

  /** Connection, auth and rate-limit facts, for the auth and rate-limit questions. */
  const transport = (source, kind, details = {}, { isRoutine = false } = {}) => {
    append({ record: "transport", at: new Date().toISOString(), source, kind, ...details });
    if (isRoutine) return;
    const text = Object.keys(details).length ? ` ${JSON.stringify(withoutSecrets(details))}` : "";
    log(`[${source}] ${kind}${text}`);
  };

  const mayUpdateBeSaved = ({ changedFields, updates }) => {
    for (const field of changedFields) updatesByField[field] = (updatesByField[field] ?? 0) + 1;
    const isKeyChange = changedFields.some(isKeyField);
    if ((isKeyChange || updates <= maxUpdatesPerItem) && updatesSaved < MAX_UPDATES_TOTAL) {
      updatesSaved += 1;
      return true;
    }
    if (!isLimitReported) transport("listener", "update_limit_reached", { changedFields });
    isLimitReported = true;
    return false;
  };

  return {
    counts,
    dedupe,
    updatesByField,
    transport,
    failedWrites: () => failedWrites,

    endPoll() {
      const volatileFields = dedupe.endPoll();
      for (const field of volatileFields) transport("rest", "volatile_field", { field });
      if (volatileFields.length > 0) updatesSaved = 0;
    },

    event(source, event, { isHistory = false, possibleSince } = {}) {
      const at = Date.now();
      const { status, ...match } = dedupe.classify(source, event, { at, backlog: isHistory, possibleSince });
      const backlog = isHistory && status !== "updated";
      counts[status] += 1;
      if (status === "repeat" || (status === "updated" && !mayUpdateBeSaved(match))) return;

      const time = eventTime(event);
      // The event's time is when the alert happened, so it says nothing about an update's delay.
      const lagMs = time && !backlog && status !== "updated" ? at - time.ms : null;
      append({
        record: "event",
        at: new Date(at).toISOString(),
        source,
        status,
        backlog,
        ...match,
        eventTime: time && new Date(time.ms).toISOString(),
        eventTimeField: time?.field ?? null,
        lagMs,
        raw: event,
      });

      const shownEvent = withoutSecrets(event);
      const lag = lagMs == null ? "" : ` lag=${(lagMs / 1000).toFixed(1)}s from ${time.field}`;
      const label = backlog ? `${status}, backlog` : status;
      const changes = match.changedFields ? ` changed=${match.changedFields.join(",")}` : "";
      log(`[${label}] [${source}] ${summarizeEvent(shownEvent)}${lag}${changes}`);
      if (pretty) log(JSON.stringify(shownEvent, null, 2));
    },
  };
}

export async function pause(ms, signal) {
  try {
    await sleep(Math.min(ms, MAX_TIMER_MS), undefined, { signal });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}

// --- REST ------------------------------------------------------------------

function retryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Math.max(0, ms || 0);
}

function rateLimitOf(headers) {
  const present = RATE_LIMIT_HEADERS.map((name) => [name, headers.get(name)]).filter(([, v]) => v);
  return present.length > 0 ? Object.fromEntries(present) : null;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function fetchActivityPage({ baseUrl, restBearer, recorder, readBudget }, { token, cursor, signal }) {
  await readBudget?.take(signal);
  const url = new URL(ACTIVITY_PATH, baseUrl);
  if (cursor) url.searchParams.set("cursor", cursor);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(url, {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    // A followed redirect would take the token to a path the access policy does not allow.
    redirect: "manual",
  });
  const body = parseJson(await res.text());
  const rateLimit = rateLimitOf(res.headers);

  if (!res.ok) {
    if (res.status === 401) restBearer.refuse(token);
    const retryAfter = res.headers.get("retry-after");
    recorder.transport("rest", "http_error", {
      status: res.status,
      reason: refusalReason(body, token),
      retryAfter,
      rateLimit,
    });
    return {
      items: null,
      waitMs: retryAfterMs(retryAfter),
      isDeadCursor: Boolean(cursor) && DEAD_CURSOR_STATUSES.has(res.status),
    };
  }

  restBearer.accept(token);
  const items = activityItems(body);
  if (!items) {
    recorder.transport("rest", "unrecognized_body", {
      contentType: res.headers.get("content-type"),
      keys: isObject(body) ? Object.keys(body) : null,
    });
  }
  const serverTime = Date.parse(res.headers.get("date"));
  return {
    items,
    nextCursor: body?.nextCursor ?? null,
    waitMs: 0,
    facts: {
      activityEnabled: body?.activityEnabled ?? null,
      rateLimit,
      serverClockAheadMs: Number.isNaN(serverTime) ? null : serverTime - Date.now(),
    },
  };
}

/**
 * Reads the feed from the top down to items it already holds, or to history from
 * before the listener started. `nextCursor` leads to older items. A page ends the
 * read only when its oldest item is known: a known item higher up may have moved
 * there. When a read is cut short, the items above the hole and the cursor into
 * it are kept, and the next poll continues from there.
 */
function createFeedReader(ctx, isHistory) {
  const keyOf = (item) => ctx.recorder.dedupe.deliveryKey("rest", item);
  const joinedToHistory = new Set();
  let openGaps = [];

  const readDown = async (head, request) => {
    const items = [...head.items];
    const readKeys = new Set(items.map(keyOf));
    let page = head;
    let pagesRead = 0;

    const cutShort = (cursor, waitMs = 0) => {
      openGaps.unshift({ keys: readKeys, cursor });
      ctx.recorder.transport("rest", "possible_gap", { catchUpPagesRead: pagesRead });
      return { items, pagesRead, isComplete: false, waitMs };
    };

    while (page.items.length > 0) {
      const oldestItem = page.items.at(-1);
      const oldest = keyOf(oldestItem);
      if (joinedToHistory.has(oldest) || isHistory(oldestItem)) break;

      let cursor = page.nextCursor;
      const reached = openGaps.findIndex((gap) => gap.keys.has(oldest));
      if (reached >= 0) {
        const passed = openGaps.splice(0, reached + 1);
        for (const gap of passed) for (const key of gap.keys) readKeys.add(key);
        cursor = passed.at(-1).cursor ?? cursor;
      }
      if (!cursor) break;
      if (pagesRead === MAX_CATCH_UP_PAGES) return cutShort(cursor);

      let next;
      try {
        next = await fetchActivityPage(ctx, { ...request, cursor });
      } catch {
        return cutShort(cursor);
      }
      if (!next.items) return cutShort(next.isDeadCursor ? null : cursor, next.waitMs);
      page = next;
      pagesRead += 1;
      items.push(...page.items);
      for (const item of page.items) readKeys.add(keyOf(item));
    }

    for (const key of readKeys) joinedToHistory.add(key);
    openGaps = [];
    return { items, pagesRead, isComplete: true, waitMs: 0 };
  };

  return {
    openGapCount: () => openGaps.length,
    readDown,
  };
}

export function createActivityPoller(ctx) {
  const { recorder, availability, startedAt } = ctx;
  let lastPollAt = null;

  /** Without a time, only the first poll can tell that an item was already there. */
  const isHistory = (item) => {
    const occurredAt = eventTime(item)?.ms;
    return occurredAt == null ? lastPollAt == null : occurredAt < startedAt;
  };
  const reader = createFeedReader(ctx, isHistory);

  const record = (item) => {
    const sinceLastPoll = lastPollAt ?? startedAt;
    recorder.event("rest", item, {
      isHistory: isHistory(item),
      possibleSince: Math.min(sinceLastPoll, eventTime(item)?.ms ?? sinceLastPoll),
    });
  };

  return {
    hasPolled: () => lastPollAt != null,
    openGapCount: reader.openGapCount,

    async pollOnce(request) {
      const pollStartedAt = Date.now();
      const head = await fetchActivityPage(ctx, request);
      if (!head.items) return { items: [], isComplete: false, waitMs: head.waitMs };

      // Saved before older pages are read, which would make the newest items look late.
      for (const item of head.items) record(item);
      const hadGap = reader.openGapCount() > 0;
      const read = await reader.readDown(head, request);
      for (const item of read.items.slice(head.items.length)) record(item);
      recorder.endPoll();

      lastPollAt = pollStartedAt;
      if (read.isComplete) availability.pollCompleted(pollStartedAt);
      if (read.isComplete && hadGap) recorder.transport("rest", "gap_filled");
      const facts = {
        ...head.facts,
        items: read.items.length,
        pages: read.pagesRead + 1,
        socketConnected: availability.isSocketUp(),
      };
      recorder.transport("rest", "poll", facts, { isRoutine: true });
      return { items: read.items, isComplete: read.isComplete, waitMs: read.waitMs };
    },
  };
}

async function pollActivity(ctx, poller) {
  const { restBearer, recorder, signal, pollMs, tokenRecheckMs } = ctx;
  let isWaitingForToken = false;
  let quietUntil = 0;

  while (!signal.aborted) {
    const token = restBearer.current();
    if (!token) {
      if (!isWaitingForToken) recorder.transport("rest", "token_rejected", { fix: FRESH_TOKEN_HINT });
      isWaitingForToken = true;
      await pause(tokenRecheckMs, signal);
      continue;
    }
    isWaitingForToken = false;

    let waitMs = 0;
    try {
      ({ waitMs } = await poller.pollOnce({ token, signal }));
    } catch (err) {
      if (signal.aborted) break;
      const message = withoutTokens(String(err.cause ?? err), token);
      recorder.transport("rest", "request_failed", { message });
    }
    quietUntil = Date.now() + waitMs;
    await pause(Math.max(pollMs, waitMs), signal);
  }
  return { mayPollAgain: Date.now() >= quietUntil };
}

/** Gives REST a chance to show alerts the socket delivered after the last regular poll. */
async function pollOneLastTime({ restBearer, recorder }, poller) {
  const token = restBearer.current();
  if (!token || !poller.hasPolled()) return;
  try {
    await poller.pollOnce({ token });
  } catch (err) {
    const message = withoutTokens(String(err.cause ?? err), token);
    recorder.transport("rest", "request_failed", { message });
  }
}

// --- WebSocket -------------------------------------------------------------

function createFrameHandler(ctx, { currentToken, socket, onAuthenticated, onRefused }) {
  const { recorder, socketBearer, frameTypes, socketHooks } = ctx;
  return (text) => {
    const frame = parseJson(text);
    const type = Array.isArray(frame) ? "list" : isObject(frame) ? frameType(frame) : "non_json";
    if (type === "pong") {
      socketHooks.onPong?.();
      return;
    }

    const token = currentToken();
    if (type === "authenticated") {
      socketBearer.accept(token);
      onAuthenticated();
      return;
    }
    if (REFUSED_LOGIN_TYPES.has(type)) {
      socketBearer.refuse(token);
      onRefused();
      recorder.transport("ws", type, { reason: refusalReason(frame, token) });
      socket.close();
      return;
    }

    const seenOfType = (frameTypes.get(type) ?? 0) + 1;
    frameTypes.set(type, seenOfType);

    const events = extractAlertEvents(frame);
    for (const event of events) {
      recorder.event("ws", event);
      socketHooks.onSignal?.(event);
    }
    if (events.length === 0 && seenOfType <= DESCRIBED_FRAMES_PER_TYPE) {
      // Field names only: these frames carry positions and other account data.
      const details = { type, fields: fieldPaths(frame) };
      recorder.transport("ws", "ignored_frame_type", details, { isRoutine: seenOfType > 1 });
    }
  };
}

/**
 * Resolves when the socket closes, with how long it was logged in and how long to stay away.
 * A replaced token is sent on the open socket, as the app does when it changes its login
 * options, so renewing the login leaves no gap in which a signal could be missed.
 */
function runSocketSession(ctx, firstToken) {
  const { wsUrl, recorder, availability, signal, socketTiming, socketBearer, socketHooks } = ctx;
  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl, { handshakeTimeout: REQUEST_TIMEOUT_MS });
    let token = firstToken;
    let authenticatedAt = null;
    let authTimer = null;
    let lastFrameAt = Date.now();
    let waitMs = 0;

    const logIn = (withToken) => {
      token = withToken;
      socket.send(JSON.stringify({ type: "auth", token, signalEvents: true }));
      clearTimeout(authTimer);
      authTimer = setTimeout(() => {
        recorder.transport("ws", "auth_timeout");
        socket.terminate();
      }, socketTiming.authTimeoutMs);
    };

    const handleFrame = createFrameHandler(ctx, {
      currentToken: () => token,
      socket,
      onAuthenticated: () => {
        clearTimeout(authTimer);
        const isFirstLogin = authenticatedAt == null;
        authenticatedAt ??= Date.now();
        availability.socketUp();
        recorder.transport("ws", isFirstLogin ? "authenticated" : "login_replaced");
        if (isFirstLogin) socketHooks.onReady?.();
      },
      onRefused: () => {
        // An immediate second try could hit the same short fault and retire a good token.
        if (socketBearer.current() === token) waitMs = socketTiming.maxReconnectMs;
      },
    });

    const heartbeat = setInterval(() => {
      if (Date.now() - lastFrameAt > socketTiming.silenceMs) {
        socket.terminate();
        return;
      }
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: "ping" }));
      if (authenticatedAt == null) return;
      socketHooks.onHeartbeat?.(lastFrameAt);
      const latestToken = socketBearer.current();
      if (latestToken && latestToken !== token) logIn(latestToken);
    }, socketTiming.pingMs);
    const terminate = () => socket.terminate();
    signal.addEventListener("abort", terminate, { once: true });

    socket.on("open", () => logIn(token));
    socket.on("message", (data) => {
      lastFrameAt = Date.now();
      try {
        handleFrame(data.toString());
      } catch (err) {
        recorder.transport("ws", "frame_failed", { message: withoutTokens(String(err), token) });
      }
    });
    socket.on("unexpected-response", (_request, response) => {
      const retryAfter = response.headers["retry-after"] ?? null;
      waitMs = retryAfterMs(retryAfter);
      recorder.transport("ws", "upgrade_refused", { status: response.statusCode, retryAfter });
      socket.terminate();
    });
    socket.on("error", (err) => {
      const message = withoutTokens(err.message, token);
      if (!signal.aborted) recorder.transport("ws", "error", { message });
    });
    socket.on("close", (code) => {
      clearInterval(heartbeat);
      clearTimeout(authTimer);
      signal.removeEventListener("abort", terminate);
      // A dropped connection may have been dead since the last frame it delivered.
      const wasCleanClose = signal.aborted || code !== ABNORMAL_CLOSE_CODE;
      const upUntil = wasCleanClose ? Date.now() : lastFrameAt;
      availability.socketDown(upUntil);
      const details = { code, upUntil: new Date(upUntil).toISOString() };
      recorder.transport("ws", "closed", details, { isRoutine: signal.aborted });
      resolve({ authenticatedMs: authenticatedAt == null ? 0 : Date.now() - authenticatedAt, waitMs });
    });
  });
}

export async function streamSignalEvents(ctx) {
  const { socketBearer, recorder, signal, socketTiming, tokenRecheckMs } = ctx;
  const { minReconnectMs, maxReconnectMs } = socketTiming;
  let reconnectMs = minReconnectMs;
  let isWaitingForToken = false;

  while (!signal.aborted) {
    const token = socketBearer.current();
    if (!token) {
      if (!isWaitingForToken) recorder.transport("ws", "token_rejected", { fix: FRESH_TOKEN_HINT });
      isWaitingForToken = true;
      await pause(tokenRecheckMs, signal);
      continue;
    }
    isWaitingForToken = false;

    const { authenticatedMs, waitMs } = await runSocketSession(ctx, token);
    // A server that accepts and drops at once must not be redialled every second.
    if (authenticatedMs >= maxReconnectMs) reconnectMs = minReconnectMs;
    await pause(Math.max(reconnectMs, waitMs), signal);
    reconnectMs = Math.min(reconnectMs * 2, maxReconnectMs);
  }
}

// --- Entry point -----------------------------------------------------------

/** Everything both listening modes share. Refuses any address the token may not go to. */
export function createContext({
  readCandidates = readBearers,
  baseUrl = BASE_URL,
  wsUrl = DEFAULT_WS_URL,
  live = false,
  outputDir = OUTPUT_DIR,
  fileName = dailyFileName,
  pollMs = MIN_POLL_SECONDS * 1000,
  tokenRecheckMs = TOKEN_RECHECK_MS,
  refusedTokenRetryMs = REFUSED_TOKEN_RETRY_MS,
  onTokenRefused,
  settleMs = SETTLE_MS,
  maxUpdatesPerItem = MAX_UPDATES_PER_ITEM,
  socketTiming = {},
  socketHooks = {},
  startedAt = Date.now(),
  readBudget = null,
  pretty = false,
  log = console.log,
  signal,
}) {
  for (const url of [baseUrl, wsUrl]) assertAllowed(url, live);
  const bearerOptions = { retryMs: refusedTokenRetryMs, onRefused: onTokenRefused };
  return {
    baseUrl,
    wsUrl,
    pollMs,
    settleMs,
    tokenRecheckMs,
    signal,
    startedAt,
    socketHooks,
    readBudget,
    recorder: createRecorder({ outputDir, fileName, pretty, log, runId: randomUUID(), maxUpdatesPerItem }),
    availability: createAvailability(settleMs),
    restBearer: createBearerSource(readCandidates, bearerOptions),
    socketBearer: createBearerSource(readCandidates, bearerOptions),
    frameTypes: new Map(),
    socketTiming: { ...DEFAULT_SOCKET_TIMING, ...socketTiming },
  };
}

export async function runListener({ commit = null, ...options }) {
  const ctx = createContext(options);
  const { recorder, availability, pollMs, settleMs } = ctx;
  recorder.transport("listener", "started", { commit, pollMs, settleMs });

  const poller = createActivityPoller(ctx);
  const [{ mayPollAgain }] = await Promise.all([pollActivity(ctx, poller), streamSignalEvents(ctx)]);
  if (mayPollAgain) await pollOneLastTime(ctx, poller);

  const summary = {
    events: recorder.counts,
    updatesByField: recorder.updatesByField,
    liveCoverage: recorder.dedupe.coverage(availability),
    lastCompletePollAt: availability.lastCompletePollAt(),
    openGaps: poller.openGapCount(),
    failedWrites: recorder.failedWrites(),
    frameTypes: Object.fromEntries(ctx.frameTypes),
  };
  recorder.transport("listener", "summary", summary);
  return summary;
}

export function currentCommit() {
  try {
    const options = { cwd: SCRIPT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
    return execFileSync("git", ["rev-parse", "HEAD"], options).trim();
  } catch {
    return null;
  }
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
      live: { type: "boolean", default: false },
    },
  });
  const pollMs = parseSeconds("interval", values.interval, MIN_POLL_SECONDS) * 1000;
  const durationMs = values.duration ? parseSeconds("duration", values.duration, 1) * 1000 : null;
  const wsUrl = resolveWsUrl(process.env.RELAYDESK_WS_URL || readEnvFile().RELAYDESK_WS_URL);
  assertAllowed(BASE_URL, values.live);

  const token = createBearerSource(readBearers).current();
  if (!token) {
    throw new Error(
      "Set RELAYDESK_BEARER to a Firebase ID token from your logged-in session (see poll-activity.mjs). " +
        "It must be one unbroken line.",
    );
  }
  const expiresAt = tokenExpiresAtMs(token);
  if (expiresAt) console.log(`Token expires ${new Date(expiresAt).toISOString()}`);

  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(name, () => stop.abort());
  const durationTimer =
    durationMs && setTimeout(() => stop.abort(), Math.min(durationMs, MAX_TIMER_MS));

  console.log(`Listening on REST and WebSocket, writing to ${OUTPUT_DIR}. Ctrl+C to stop.`);
  await runListener({
    wsUrl,
    live: values.live,
    commit: currentCommit(),
    pollMs,
    pretty: values.pretty,
    signal: stop.signal,
  });
  clearTimeout(durationTimer);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
