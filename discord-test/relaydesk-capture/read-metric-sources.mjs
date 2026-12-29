#!/usr/bin/env node
/**
 * Reads RelayDesk's possible sources of Caller metrics, once each, and prints only their shape.
 *
 *   node read-metric-sources.mjs <relaydesk-capture folder> [--also story,track-record]
 *
 * RelayDesk gets only GET requests, one per source, never repeated and never closer than REQUEST_GAP_MS.
 * The login is refreshed by that folder's own firebase-auth.mjs, which posts to Google and to nobody else.
 * Answers go to <folder>/out/, which must be git-ignored. A source with a saved answer is never asked again.
 * Prints status codes, field names, types and counts. Never prints a name, id, message, amount or token.
 *
 * The paths are the ones RelayDesk's public web app requests (main-DZpfZtpO.js, 2026-12-29).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const RELAYDESK_ORIGIN = "https://app.relaydesk.io";
const REQUEST_GAP_MS = 1_500;
const REQUEST_TIMEOUT_MS = 20_000;
const OWNER_ONLY = 0o600;
/** Asking for more after one of these would only add pressure. */
const STOP_STATUSES = new Set([401, 429]);

const SAFE_ID = /^[\w-]{1,64}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9_]{0,40}$/;
const SENSITIVE_KEY = /token|secret|password|authorization|cookie|e-?mail|webhook.*ur[li]/i;
const RESULT_FIELD = /pnl|profit|loss|gain|return|trackrecord|statcards|narrative|performance|metric|peak|totals|trades/i;
const WIN_FIELD = /(?:^w|W)in(?:s|ning)?(?![a-z])/;
/** Settings of a bot, not its results. */
const SETTING_FIELD = /stop_?loss|take_?profit|daily(?:loss|profit)|target|^max|cap$|mode$/i;
/** The metric names RelayDesk's app knows for a feed's stat cards. */
const STAT_METRICS = new Set(["return", "win_rate", "avg_r", "profit_factor", "pnl", "fires", "trades", "avg_hold_min", "custom"]);

const listIn = (body) => (Array.isArray(body) ? body : (Object.values(body ?? {}).find(Array.isArray) ?? []));
const pathWithId = (id, build) => (SAFE_ID.test(id ?? "") ? build(id) : null);

/** The busiest feed that sends full contracts, so an empty summary means there is nothing to see. */
function busiestFeed(answers) {
  const feeds = listIn(answers.strategies).filter((feed) => feed && !feed.archivedAt);
  const contractFeeds = feeds.filter((feed) => feed.webhookKind === "exact_contract");
  const alerts = (feed) => Number(feed.signals30d) || 0;
  return (contractFeeds.length > 0 ? contractFeeds : feeds).toSorted((a, b) => alerts(b) - alerts(a))[0]?.id;
}

const firstListing = (answers) => listIn(answers.catalog)[0]?.id;

const SOURCES = {
  strategies: () => "/api/strategies",
  history: (answers) => pathWithId(busiestFeed(answers), (id) => `/api/strategies/${id}/history-summary`),
  catalog: () => "/api/community-bots/catalog",
  story: (answers) => pathWithId(busiestFeed(answers), (id) => `/api/strategies/${id}/story`),
  "track-record": (answers) => pathWithId(firstListing(answers), (id) => `/api/community-bots/listings/${id}/track-record`),
};
const APPROVED = ["strategies", "history", "catalog"];
const EXTRA = ["story", "track-record"];

function readArguments([folder, flag, extras, ...rest]) {
  const also = flag === "--also" ? (extras ?? "").split(",") : [];
  const isValid = folder && rest.length === 0 && (flag === undefined || flag === "--also") && also.every((name) => EXTRA.includes(name));
  if (!isValid) throw new Error("usage: read-metric-sources.mjs <relaydesk-capture folder> [--also story,track-record]");
  return { folder: resolve(folder), names: [...APPROVED, ...also] };
}

function requireIgnored(folder, path) {
  try {
    execFileSync("git", ["check-ignore", "-q", path], { cwd: folder, stdio: "ignore" });
  } catch {
    throw new Error("Refusing to run: the out/ folder is not git-ignored here.");
  }
}

async function refreshLogin(folder) {
  const { refreshIdToken } = await import(pathToFileURL(join(folder, "firebase-auth.mjs")).href);
  if (!refreshIdToken) throw new Error("This folder's firebase-auth.mjs has no refreshIdToken.");
  try {
    return await refreshIdToken("metric sources");
  } catch (err) {
    const code = /\((\d{3})\)(?:: ([A-Z_]{4,40})\b)?/.exec(String(err?.message));
    throw new Error(`Login refresh failed${code ? ` (${code[1]}${code[2] ? ` ${code[2]}` : ""})` : ""}. No RelayDesk request was made.`);
  }
}

const parseBody = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const withoutSecrets = (key, value) => (SENSITIVE_KEY.test(key) && value !== null && typeof value !== "boolean" ? "REDACTED" : value);

async function read(path, token) {
  try {
    const res = await fetch(RELAYDESK_ORIGIN + path, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: parseBody((await res.text()).replaceAll(token, "REDACTED")) };
  } catch (err) {
    return { status: null, problem: err?.name === "TimeoutError" ? "timeout" : "network error", body: null };
  }
}

const isResultField = (name) => (RESULT_FIELD.test(name) || WIN_FIELD.test(name)) && !SETTING_FIELD.test(name);

const typeOf = (value) => (value === null ? "null" : Array.isArray(value) ? "list" : typeof value);
const isFilled = (value) => value !== null && value !== "" && !(typeof value === "object" && Object.keys(value).length === 0);
const isNonZero = (value) => ["number", "string"].includes(typeof value) && value !== "" && Number(value) !== 0 && !Number.isNaN(Number(value));

function collectShape(value, path, shape) {
  if (Array.isArray(value)) return value.forEach((item) => collectShape(item, `${path}[]`, shape));
  if (value === null || typeof value !== "object") return undefined;
  for (const [key, inner] of Object.entries(value)) {
    const here = `${path}.${FIELD_NAME.test(key) ? key : "<key>"}`;
    const field = (shape[here] ??= { types: new Set(), seen: 0, filled: 0, nonZero: 0 });
    field.types.add(typeOf(inner));
    field.seen += 1;
    field.filled += Number(isFilled(inner));
    field.nonZero += Number(isNonZero(inner));
    collectShape(inner, here, shape);
  }
  return undefined;
}

function countStatMetrics(value, counts = {}) {
  if (Array.isArray(value)) value.forEach((item) => countStatMetrics(item, counts));
  else if (value && typeof value === "object") {
    for (const card of Array.isArray(value.statCards) ? value.statCards : []) {
      const name = STAT_METRICS.has(card?.metric) ? card.metric : "other";
      counts[name] = (counts[name] ?? 0) + 1;
    }
    Object.values(value).forEach((inner) => countStatMetrics(inner, counts));
  }
  return counts;
}

function printShape(name, { status, problem, body }) {
  console.log(`\n## ${name}: ${status ?? problem}`);
  if (body === null || typeof body !== "object") {
    console.log(`  no JSON object or list in the answer (${typeOf(body)}, ${String(body ?? "").length} characters)`);
    return;
  }
  const rows = Array.isArray(body) || Object.values(body).some(Array.isArray) ? listIn(body).length : null;
  console.log(rows === null ? "  one object" : `  rows in its first list: ${rows}`);
  if (Number.isInteger(body.total)) console.log(`  total it reports: ${body.total}`);
  if (typeof body.nextCursor === "string") console.log("  more pages exist; only the first was read");
  const shape = {};
  collectShape(body, "", shape);
  const results = Object.entries(shape).filter(([path]) => isResultField(path.slice(path.lastIndexOf(".") + 1)));
  console.log("  fields, as type: filled of seen");
  for (const [path, { types, seen, filled }] of Object.entries(shape)) console.log(`    ${path}  ${[...types].join("|")}: ${filled} of ${seen}`);
  console.log(results.length > 0 ? "  possible result fields, as filled of seen, and how many are a number other than 0" : "  possible result fields: none");
  for (const [path, { seen, filled, nonZero }] of results) console.log(`    ${path}  ${filled} of ${seen}, ${nonZero}`);
  const metrics = countStatMetrics(body);
  if (Object.keys(metrics).length > 0) console.log(`  stat cards by metric: ${JSON.stringify(metrics)}`);
}

async function main() {
  const { folder, names } = readArguments(process.argv.slice(2));
  const outDir = join(folder, "out");
  const fileFor = (name) => join(outDir, `relaydesk-metric-source-${name}.json`);
  requireIgnored(folder, fileFor("strategies"));

  const saved = (name) => {
    try {
      return JSON.parse(readFileSync(fileFor(name), "utf8"));
    } catch {
      // The parser's own message quotes the file.
      throw new Error(`The saved answer for ${name} can't be read.`);
    }
  };
  const isSaved = (name) => existsSync(fileFor(name));
  const token = names.every(isSaved) ? null : await refreshLogin(folder);

  const answers = {};
  let requests = 0;
  let stoppedBy = null;
  for (const name of names) {
    if (isSaved(name)) {
      console.log(`\n(${name} was read before; showing the saved answer)`);
    } else {
      const path = SOURCES[name](answers);
      if (stoppedBy || !path) {
        console.log(`\n## ${name}: not requested, ${stoppedBy ? `stopped after ${stoppedBy}` : "no usable id from the earlier answers"}`);
        continue;
      }
      if (requests > 0) await new Promise((done) => setTimeout(done, REQUEST_GAP_MS));
      requests += 1;
      const answer = await read(path, token);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(fileFor(name), JSON.stringify({ at: new Date().toISOString(), path, ...answer }, withoutSecrets, 2), { mode: OWNER_ONLY });
      chmodSync(fileFor(name), OWNER_ONLY);
      if (STOP_STATUSES.has(answer.status)) stoppedBy = answer.status;
    }
    const answer = saved(name);
    if (answer.status === 200) answers[name] = answer.body;
    printShape(name, answer);
  }
  console.log(`\nRelayDesk requests made: ${requests}, all GET`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
