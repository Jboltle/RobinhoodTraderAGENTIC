#!/usr/bin/env node
/**
 * Listening-only session: hears RelayDesk's socket all day and never polls.
 * Read-only. No database, no Callout mapping, no trading.
 *
 *   node listen-only.mjs --live --check
 *   ./run-listen-only.sh --live --from 2030-01-02T14:25:00Z --until 2030-01-02T21:05:00Z
 *   node listen-only.mjs --status --from ... --until ...
 *
 * It reads Activity at the start, up to three times after a signal, once after a
 * reconnect, and once in full after the session. Everything goes to one file per
 * session in out/, so the same command after a crash carries on with the same day.
 *
 * RELAYDESK_FIREBASE_REFRESH_TOKEN   required, in .env or secrets.env; see login-renewal.mjs.
 *
 * Do not commit anything in out/: it holds account data and Caller messages.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { buildReport, findEntryFor, formatReport, isHistoryComplete } from "./announcement-report.mjs";
import {
  createActivityPoller,
  createContext,
  currentCommit,
  eventTime,
  fetchActivityPage,
  pause,
  streamSignalEvents,
  withoutTokens,
} from "./listen-signals.mjs";
import { createLogin, readRefreshCredentials } from "./login-renewal.mjs";

const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "out");

/** Waits before each try. A signal can arrive before REST shows its callout. */
const FETCH_WAITS_MS = [0, 1_000, 2_000];
const RECENT_ENTRY_MS = 5 * 60_000;
const TOKEN_WAIT_MS = 1_000;
/** Kept between any two requests to Activity, extra pages included. Signals this close together share a read. */
const MIN_READ_GAP_MS = 1_000;
/** Requests to Activity in one session, across restarts. The closing read has its own share. */
const MAX_READS = { day: 300, closing: 150 };
const READ_KIND = { day: "day_read", closing: "closing_read" };
const FAILED_READ_KINDS = ["http_error", "request_failed", "unrecognized_body"];

const HISTORY_PAGE_GAP_MS = 1_000;
/** Four times the busiest 24 hours seen, at 25 items a page. */
const MAX_HISTORY_PAGES = 80;
const HISTORY_RETRY_MS = { min: 5_000, max: 60_000 };
const HISTORY_GIVE_UP_MS = 60 * 60_000;
const CLOCK_CHECK_MS = 5_000;

const HEALTHY_SILENCE_MS = 90_000;
const STILL_RUNNING_EVERY_MS = 30_000;
const CHECK_TIMEOUT_MS = 45_000;
const CHECK_PING_MS = 2_000;

/** run-listen-only.sh starts the listener again after any other exit code. */
const EXIT_FINISHED = 0;
const EXIT_CRASHED = 1;
const EXIT_NEEDS_A_PERSON = 2;

export const sessionFileName = ({ from }) =>
  `relaydesk-listen-only-${new Date(from).toISOString().slice(0, 16).replace(":", "")}Z.jsonl`;

/** A crash can leave half a line at the end, which must not hide the rest of the day. */
export function readRecords(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return [];
      }
    });
}

/** Without this, the first record after a crash would join the half line and be lost with it. */
function endBrokenLine(path) {
  if (existsSync(path) && !readFileSync(path, "utf8").endsWith("\n")) appendFileSync(path, "\n");
}

async function waitUntil(time, signal) {
  while (!signal.aborted && Date.now() < time) {
    await pause(Math.min(time - Date.now(), CLOCK_CHECK_MS), signal);
  }
}

/**
 * Limits and spaces every request to Activity. Each one is written to the session
 * file before it is sent, so a restart cannot start the count again.
 */
function createReadBudget(records, { limits, minGapMs, note }) {
  const countOf = (kind) => records.filter((record) => record.kind === kind).length;
  const used = { day: countOf(READ_KIND.day), closing: countOf(READ_KIND.closing) };
  let lastReadAt = Date.parse(records.findLast(({ kind }) => Object.values(READ_KIND).includes(kind))?.at ?? 0);
  let phase = "day";
  const isSpent = () => used[phase] >= limits[phase];
  return {
    isSpent,
    startClosing: () => (phase = "closing"),
    async take(signal) {
      const waitMs = lastReadAt + minGapMs - Date.now();
      if (waitMs > 0) await pause(waitMs, signal);
      signal.throwIfAborted();
      if (isSpent()) throw new Error(`the ${phase} limit of ${limits[phase]} Activity requests is used up`);
      used[phase] += 1;
      lastReadAt = Date.now();
      note(READ_KIND[phase]);
    },
  };
}

async function noteStillRunning(recorder, signal) {
  while (!signal.aborted) {
    recorder.transport("listener", "still_running", {}, { isRoutine: true });
    await pause(STILL_RUNNING_EVERY_MS, signal);
  }
}

// --- Fetching when told to ---------------------------------------------------

/**
 * Reads Activity only when asked. Requests that are due together share one read,
 * so several bots reporting one callout cost no more than one of them.
 */
function createFetcher(ctx, poller, { fetchWaitsMs, minReadGapMs }) {
  const { recorder, restBearer, readBudget, signal, tokenRecheckMs } = ctx;
  let waiting = [];
  let recentEntries = [];
  let quietUntil = 0;
  let wake = new AbortController();

  const remember = (items) => {
    const isRecent = (item) => (eventTime(item)?.ms ?? 0) > Date.now() - RECENT_ENTRY_MS;
    const entries = items.filter((item) => item.eventType === "entry");
    recentEntries = [...new Map([...recentEntries, ...entries].map((item) => [item.id, item])).values()].filter(isRecent);
  };

  const isSatisfied = (request, read) =>
    request.frame ? findEntryFor(request.frame, recentEntries) != null : read.isComplete;

  const readActivity = async (token) => {
    try {
      return await poller.pollOnce({ token, signal });
    } catch (err) {
      if (!signal.aborted) {
        recorder.transport("rest", "request_failed", { message: withoutTokens(String(err.cause ?? err), token) });
      }
      return { items: [], isComplete: false, waitMs: 0 };
    }
  };

  const settle = (request, read) => {
    request.tries += 1;
    const isFound = isSatisfied(request, read);
    if (!isFound && request.tries < fetchWaitsMs.length) {
      request.dueAt = Date.now() + fetchWaitsMs[request.tries];
      return true;
    }
    const details = { reason: request.reason, tries: request.tries, isFound, ms: Date.now() - request.askedAt };
    recorder.transport("rest", "fetch_done", details, { isRoutine: isFound });
    return false;
  };

  return {
    ask(reason, frame = null) {
      waiting.push({ reason, frame, tries: 0, askedAt: Date.now(), dueAt: Date.now() + fetchWaitsMs[0] });
      wake.abort();
    },

    async run() {
      while (!signal.aborted && !readBudget.isSpent()) {
        wake = new AbortController();
        const nextAt = Math.max(quietUntil, Math.min(...waiting.map((request) => request.dueAt)));
        if (nextAt > Date.now()) {
          await pause(nextAt - Date.now(), AbortSignal.any([signal, wake.signal]));
          continue;
        }
        const token = restBearer.current();
        if (!token) {
          await pause(tokenRecheckMs, signal);
          continue;
        }
        const due = waiting.filter((request) => request.dueAt <= Date.now());
        const read = await readActivity(token);
        if (signal.aborted) return;
        remember(read.items);
        quietUntil = Date.now() + Math.max(read.waitMs, minReadGapMs);
        const isDone = new Set(due.filter((request) => !settle(request, read)));
        waiting = waiting.filter((request) => !isDone.has(request));
      }
      if (signal.aborted) return;
      recorder.transport("rest", "read_limit_reached");
      // Signals are still saved, so the session goes on without reads.
      await waitUntil(Infinity, signal);
    },
  };
}

// --- The closing read --------------------------------------------------------

/** One pass through the day, newest first. A page that fails is asked for again, not the whole day. */
async function readHistory(ctx, { from, pageGapMs, retryMs, giveUpMs }) {
  const { recorder, restBearer, readBudget, signal } = ctx;
  recorder.transport("rest", "history_read_started");
  readBudget.startClosing();
  let deadline = Date.now() + giveUpMs;
  let waitMs = retryMs.min;
  let cursor = null;
  let pages = 0;
  let items = 0;
  let isComplete = false;

  const readPage = async () => {
    const token = restBearer.current();
    if (!token) return { items: null, waitMs: 0 };
    try {
      return await fetchActivityPage(ctx, { token, cursor, signal });
    } catch (err) {
      if (!signal.aborted) {
        recorder.transport("rest", "request_failed", { message: withoutTokens(String(err.cause ?? err), token) });
      }
      return { items: null, waitMs: 0 };
    }
  };

  const mayContinue = () => !readBudget.isSpent() && pages < MAX_HISTORY_PAGES && Date.now() < deadline;
  while (!signal.aborted && !isComplete && mayContinue()) {
    const page = await readPage();
    if (!page.items) {
      if (page.isDeadCursor) cursor = null;
      await pause(Math.max(waitMs, page.waitMs), signal);
      waitMs = Math.min(waitMs * 2, retryMs.max);
      continue;
    }
    pages += 1;
    waitMs = retryMs.min;
    deadline = Date.now() + giveUpMs;
    items += page.items.length;
    for (const item of page.items) recorder.event("rest", item, { isHistory: true });
    const oldestAt = eventTime(page.items.at(-1) ?? {})?.ms;
    isComplete = page.items.length === 0 || !page.nextCursor || (oldestAt != null && oldestAt < from);
    cursor = page.nextCursor;
    if (!isComplete) await pause(pageGapMs, signal);
  }
  recorder.transport("rest", "history_read", { isComplete, pages, items });
  return isComplete;
}

// --- The session -------------------------------------------------------------

async function listen(ctx, { until, ...fetching }) {
  const session = new AbortController();
  const signal = AbortSignal.any([ctx.signal, session.signal]);
  const socketHooks = {};
  const listening = { ...ctx, signal, socketHooks };
  const fetcher = createFetcher(listening, createActivityPoller(listening), fetching);

  let logins = 0;
  socketHooks.onReady = () => {
    logins += 1;
    if (logins > 1) fetcher.ask("reconnect");
  };
  socketHooks.onSignal = (raw) => fetcher.ask("signal", { atMs: Date.now(), raw });
  socketHooks.onHeartbeat = (lastFrameAt) =>
    ctx.recorder.transport(
      "ws",
      "socket_alive",
      { lastFrameAt: new Date(lastFrameAt).toISOString() },
      { isRoutine: true },
    );

  fetcher.ask("start");
  const parts = [fetcher.run(), streamSignalEvents(listening), waitUntil(until, signal)];
  // The first part to end, or to fail, ends the others too.
  await Promise.race(parts).finally(() => session.abort());
  await Promise.all(parts);
}

/**
 * Resolves to `{ isFinished, report }`. It is not finished when someone stopped it
 * early; the same call then carries on with the same day.
 */
export async function runListenOnly({
  from,
  until,
  commit = null,
  outputDir = OUTPUT_DIR,
  login: loginOptions = {},
  fetchWaitsMs = FETCH_WAITS_MS,
  minReadGapMs = MIN_READ_GAP_MS,
  maxReads = MAX_READS,
  history = {},
  log = console.log,
  signal,
  ...options
}) {
  const fileName = sessionFileName({ from });
  const path = join(outputDir, fileName);
  const finish = (isFinished) => ({ isFinished, report: buildReport(readRecords(path), { from, until }) });
  if (isHistoryComplete(readRecords(path))) return finish(true);
  endBrokenLine(path);

  let recorder;
  const login = createLogin({
    live: options.live,
    ...loginOptions,
    report: (kind, details) => recorder.transport("login", kind, details),
  });
  const ctx = createContext({
    tokenRecheckMs: TOKEN_WAIT_MS,
    ...options,
    outputDir,
    fileName: () => fileName,
    readCandidates: login.candidates,
    onTokenRefused: login.onRefused,
    readBudget: createReadBudget(readRecords(path), {
      limits: maxReads,
      minGapMs: minReadGapMs,
      note: (kind) => recorder.transport("rest", kind, {}, { isRoutine: true }),
    }),
    startedAt: from,
    log,
    signal,
  });
  ({ recorder } = ctx);
  recorder.transport("listener", "started", { commit, mode: "listen-only" });

  const loginEnd = new AbortController();
  const helpersSignal = AbortSignal.any([signal, loginEnd.signal]);
  const helpers = [login.keepFresh(helpersSignal), noteStillRunning(recorder, helpersSignal)];
  try {
    if (Date.now() < from) recorder.transport("listener", "waiting", { until: new Date(from).toISOString() });
    await waitUntil(from, signal);
    if (!signal.aborted && Date.now() < until) await listen(ctx, { until, fetchWaitsMs, minReadGapMs });
    if (!signal.aborted) {
      await readHistory(ctx, {
        from,
        pageGapMs: HISTORY_PAGE_GAP_MS,
        retryMs: HISTORY_RETRY_MS,
        giveUpMs: HISTORY_GIVE_UP_MS,
        ...history,
      });
    }
  } finally {
    loginEnd.abort();
    await Promise.all(helpers);
  }

  if (signal.aborted) {
    recorder.transport("listener", "stopped");
    return finish(false);
  }
  const result = finish(true);
  recorder.transport("listener", "report", { ...result.report, failedWrites: recorder.failedWrites() }, { isRoutine: true });
  return result;
}

// --- Checks ------------------------------------------------------------------

/**
 * Proves the login, its renewal and the socket before a session: two renewals, one
 * read of Activity, and one socket login that is then replaced by the renewed one.
 */
export async function runCheck({
  outputDir = OUTPUT_DIR,
  login: loginOptions = {},
  timeoutMs = CHECK_TIMEOUT_MS,
  signal = new AbortController().signal,
  socketTiming = {},
  ...options
}) {
  const kinds = [];
  let recorder;
  let pongs = 0;
  const login = createLogin({
    live: options.live,
    ...loginOptions,
    report: (kind, details) => recorder.transport("login", kind, details),
  });
  const end = new AbortController();
  const ctx = createContext({
    ...options,
    outputDir,
    fileName: () => "relaydesk-listen-only-check.jsonl",
    readCandidates: login.candidates,
    signal: AbortSignal.any([signal, end.signal, AbortSignal.timeout(timeoutMs)]),
    socketTiming: { pingMs: CHECK_PING_MS, ...socketTiming },
    socketHooks: { onPong: () => (pongs += 1) },
    log: () => {},
  });
  ({ recorder } = ctx);
  const { transport } = recorder;
  recorder.transport = (source, kind, ...rest) => {
    kinds.push(kind);
    transport(source, kind, ...rest);
  };
  const seen = async (isDone) => {
    while (!isDone() && !ctx.signal.aborted) await pause(50, ctx.signal);
    return isDone();
  };

  const isLoginRenewed = await login.renew(ctx.signal);
  const socket = isLoginRenewed ? streamSignalEvents(ctx) : null;
  const isSocketUp = isLoginRenewed && (await seen(() => kinds.includes("authenticated")));
  // Google can hand back the same token twice within a second.
  if (isSocketUp) await pause(1_100, ctx.signal);
  const isRenewedAgain = isSocketUp && (await login.renew(ctx.signal));
  const hasAnswered = () => kinds.includes("login_replaced") || kinds.includes("closed");
  if (isRenewedAgain) await seen(hasAnswered);
  const isLoginReplaced = kinds.includes("login_replaced");
  const isAnswering = isSocketUp && (await seen(() => pongs > 0));
  let activity = null;
  if (isLoginRenewed) {
    const request = { token: ctx.restBearer.current(), signal: ctx.signal };
    activity = await fetchActivityPage(ctx, request).catch(() => null);
  }
  end.abort();
  await socket;

  return [
    { name: "Login renewed at Google", isOk: isLoginRenewed },
    { name: "Socket accepted the login", isOk: isSocketUp },
    { name: "Socket answers pings", isOk: isAnswering },
    { name: "Login renewed a second time", isOk: isRenewedAgain },
    {
      name: "Open socket accepted the renewed login",
      isOk: isLoginReplaced,
      isOptional: true,
      note: "the session will reconnect at each renewal instead, which leaves short gaps",
    },
    {
      name: `Activity is switched on and can be read (${activity?.items?.length ?? 0} items)`,
      isOk: Boolean(activity?.items) && activity.facts.activityEnabled !== false,
    },
    { name: "Results can be saved", isOk: recorder.failedWrites() === 0 },
  ];
}

const ageText = (ms) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Reads the saved file only. It never contacts RelayDesk. */
export function describeStatus(records, { from, until }, now = Date.now()) {
  const last = (...kinds) => records.findLast((record) => kinds.includes(record.kind));
  const count = (kind) => records.filter((record) => record.kind === kind).length;
  if (records.length === 0) return { isOk: false, lines: ["Not started: no file for this session yet."] };

  const ending = last("report", "stopped", "started");
  if (ending?.kind === "report" || isHistoryComplete(records)) {
    return {
      isOk: isHistoryComplete(records),
      lines: ["Finished.", "", formatReport(buildReport(records, { from, until }))],
    };
  }
  if (ending?.kind === "stopped") {
    return { isOk: false, lines: ["Stopped early. The start command carries on with the same day."] };
  }

  const loginRecord = last("login_renewed", "login_renewal_failed");
  const expiresAt = Date.parse(last("login_renewed")?.expiresAt ?? 0);
  const isLoginOk = expiresAt > now;
  const loginLine = isLoginOk
    ? `Login valid for ${ageText(expiresAt - now)}, renewed ${count("login_renewed")} time(s)`
    : `PROBLEM: no valid login (${loginRecord?.problem ?? "never renewed"})`;
  const lastSignOfLife = Date.parse(last("still_running")?.at ?? 0);
  if (now - lastSignOfLife > HEALTHY_SILENCE_MS) {
    return {
      isOk: false,
      lines: [
        "PROBLEM: the listener is not running. If its tmux session is still there, it is waiting to restart.",
        "If not, the start command carries on with the same day.",
      ],
    };
  }
  if (now < from) return { isOk: isLoginOk, lines: [`Waiting to start in ${ageText(from - now)}.`, loginLine] };
  if (now >= until) return { isOk: isLoginOk, lines: ["Reading the day's history.", loginLine] };

  const alive = last("socket_alive", "authenticated");
  const silentMs = alive ? now - Date.parse(alive.lastFrameAt ?? alive.at) : Infinity;
  const isDown = Date.parse(last("closed")?.at ?? 0) > Date.parse(alive?.at ?? 0);
  const isSocketOk = !isDown && silentMs < HEALTHY_SILENCE_MS;
  const frames = records.filter((record) => record.record === "event" && record.source === "ws").length;
  const isReadOk = !FAILED_READ_KINDS.includes(last("poll", ...FAILED_READ_KINDS)?.kind);
  return {
    isOk: isLoginOk && isSocketOk && isReadOk,
    lines: [
      isSocketOk ? `Listening. Last frame ${ageText(silentMs)} ago.` : "PROBLEM: the socket is not up.",
      loginLine,
      ...(isReadOk ? [] : ["PROBLEM: the last read of Activity failed."]),
      ...(last("read_limit_reached") ? ["NOTE: the day's reads are used up. Signals are still saved."] : []),
      `Signals heard: ${frames}. Activity requests: ${count(READ_KIND.day)} of ${MAX_READS.day}. Socket logins: ${count("authenticated")}. Starts: ${count("started")}.`,
    ],
  };
}

// --- Command line ------------------------------------------------------------

class UsageError extends Error {}

function parseTime(name, value) {
  const time = /Z$|[+-]\d\d:\d\d$/.test(value ?? "") ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) throw new UsageError(`--${name} must be a time with its zone, such as 2030-01-02T14:25:00Z`);
  return time;
}

function requireRefreshToken() {
  if (readRefreshCredentials().refreshTokens.length > 0) return;
  throw new UsageError(
    "Set RELAYDESK_FIREBASE_REFRESH_TOKEN in secrets.env. In a signed-in browser it is under DevTools, " +
      "Application, IndexedDB, firebaseLocalStorage, stsTokenManager.refreshToken. It does not start with eyJ.",
  );
}

async function check(live) {
  const results = await runCheck({ live });
  for (const { name, isOk, isOptional, note } of results) {
    const label = isOk ? "ok  " : isOptional ? "note" : "FAIL";
    console.log(`${label} ${name}${!isOk && note ? `: ${note}` : ""}`);
  }
  const isReady = results.every(({ isOk, isOptional }) => isOk || isOptional);
  console.log(isReady ? "READY" : "NOT READY");
  return isReady ? EXIT_FINISHED : EXIT_NEEDS_A_PERSON;
}

const isUsageError = (err) => err instanceof UsageError || Boolean(err.code?.startsWith("ERR_PARSE_ARGS"));

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      until: { type: "string" },
      live: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      status: { type: "boolean", default: false },
    },
  });
  if (!values.status && !values.live) throw new UsageError("Refusing to contact RelayDesk: add --live for a live run");
  if (!values.status) requireRefreshToken();
  if (values.check) return check(values.live);

  const window = { from: parseTime("from", values.from), until: parseTime("until", values.until) };
  if (window.until <= window.from) throw new UsageError("--until must be later than --from");
  if (values.status) {
    const status = describeStatus(readRecords(join(OUTPUT_DIR, sessionFileName(window))), window);
    console.log(status.lines.join("\n"));
    return status.isOk ? EXIT_FINISHED : EXIT_NEEDS_A_PERSON;
  }

  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(name, () => stop.abort());
  const { isFinished, report } = await runListenOnly({
    ...window,
    live: values.live,
    commit: currentCommit(),
    signal: stop.signal,
  });
  console.log(isFinished ? `\n${formatReport(report)}` : "Stopped early. The same command carries on with the same day.");
  return EXIT_FINISHED;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(isUsageError(err) ? err.message : err);
      process.exit(isUsageError(err) ? EXIT_NEEDS_A_PERSON : EXIT_CRASHED);
    },
  );
}
