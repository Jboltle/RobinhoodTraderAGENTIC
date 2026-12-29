import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildReport, formatReport, socketSpans } from "./announcement-report.mjs";
import { fakeToken, startFakeRelayDesk, waitFor } from "./fake-relaydesk.mjs";
import { describeStatus, readRecords, runCheck, runListenOnly, sessionFileName } from "./listen-only.mjs";
import { createLogin, readRefreshCredentials } from "./login-renewal.mjs";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const REFRESH_TOKEN = "AMf-PLANTED-refresh";
const iso = (ms) => new Date(ms).toISOString();

const entry = (id, occurredAt, { bots = [], symbol = "ACME" } = {}) => ({
  id: `signal:${id}`,
  alertId: `strat-${id}`,
  eventType: "entry",
  occurredAt: iso(occurredAt),
  symbol,
  contract: `${symbol} 2030-01-18 100 CALL`,
  bots: bots.map(([botId, reasonCode = null]) => ({ botId, reasonCode })),
});
const message = (id, occurredAt, messagePreview, extra = {}) => ({
  id: `source:${id}`,
  eventType: "source_message",
  reasonCode: "management",
  occurredAt: iso(occurredAt),
  symbol: null,
  contract: null,
  bots: [],
  messagePreview,
  ...extra,
});
const frame = (botId, { symbol = "ACME", event = "signal_received", at = Date.now() } = {}) => ({
  v: 1,
  event,
  ts: iso(at),
  trace_id: `t-${botId}-${at}`,
  bot_id: botId,
  data: symbol ? { symbol, action: "buy" } : { rule: "entry_window" },
});

// --- Whole sessions against a fake RelayDesk ---------------------------------

const pageOf = (items, size) => ({ cursor }) => {
  const start = cursor ? items().findIndex((item) => item.id === cursor) : 0;
  const page = items().slice(start, start + size);
  return { body: { items: page, nextCursor: items()[start + size]?.id ?? null } };
};

/** A fake day. `begin` starts the listener on it, again after a stop if asked to. */
async function startDay(t, { lengthMs = 600, pageSize = 25, tokenLifeMs = HOUR_MS, onRenew, ...handlers } = {}) {
  const outputDir = mkdtempSync(join(tmpdir(), "relaydesk-only-"));
  let serial = 0;
  const day = { items: [], logs: [] };
  const fake = await startFakeRelayDesk({
    onActivity: pageOf(() => day.items, pageSize),
    onRenew: onRenew ?? (() => ({
      body: { id_token: fakeToken(`login${(serial += 1)}`, (Date.now() + tokenLifeMs) / SECOND_MS), refresh_token: REFRESH_TOKEN },
    })),
    ...handlers,
  });
  const window = { from: Date.now(), until: Date.now() + lengthMs };
  const path = join(outputDir, sessionFileName(window));
  const runs = [];
  const addresses = { baseUrl: fake.baseUrl, wsUrl: fake.wsUrl };
  const login = {
    tokenUrl: fake.tokenUrl,
    readCredentials: () => ({ apiKey: "key", refreshTokens: [REFRESH_TOKEN] }),
    readPastedTokens: () => [],
    checkEveryMs: 10,
    minRetryMs: 20,
    minForcedGapMs: 20,
  };
  Object.assign(day, fake, {
    fake, window, path, outputDir, login, addresses,
    records: () => readRecords(path),
    kind: (name) => readRecords(path).filter((record) => record.kind === name),
    begin(extra = {}) {
      const stop = new AbortController();
      const done = runListenOnly({
        ...window, ...addresses, outputDir, login,
        tokenRecheckMs: 10,
        fetchWaitsMs: [0, 40, 40],
        minReadGapMs: 0,
        history: { pageGapMs: 1, retryMs: { min: 5, max: 20 }, giveUpMs: 300 },
        socketTiming: { minReconnectMs: 10, maxReconnectMs: 40, pingMs: 20 },
        log: (line) => day.logs.push(line),
        signal: stop.signal,
        ...extra,
      });
      const run = { done, stop: () => (stop.abort(), done) };
      runs.push(run);
      return run;
    },
  });
  t.after(async () => {
    for (const run of runs) await run.stop().catch(() => {});
    await fake.close();
    rmSync(outputDir, { recursive: true, force: true });
  });
  return day;
}

const ready = (day) => waitFor(() => day.kind("authenticated").length > 0 && day.kind("fetch_done").length > 0, "listening");

test("a quiet session reads Activity at the start and once after the end, never in between", async (t) => {
  const day = await startDay(t, { lengthMs: 400 });
  const run = day.begin();
  await ready(day);
  day.items = [message(1, Date.now(), "TRIM")];
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(day.requests.length, 1);
  const { isFinished, report } = await run.done;
  assert.equal(isFinished, true);
  assert.equal(day.requests.length, 2);
  assert.deepEqual(report.silentItems, { seenDuringTheDay: 0, seenOnlyAfterTheClose: 1 });
  assert.equal(report.isHistoryComplete, true);
});

test("a signal reads Activity until its callout appears", async (t) => {
  const day = await startDay(t);
  const run = day.begin();
  await ready(day);
  day.fake.push(frame("b1"));
  await waitFor(() => day.requests.length === 2, "first try");
  day.items = [entry(1, Date.now(), { bots: [["b1"]] })];
  await waitFor(() => day.kind("fetch_done").length === 2, "the callout");
  assert.equal(day.requests.length, 3);
  const { report } = await run.done;
  assert.deepEqual(report.fetches, { byReason: { start: 1, signal: 1 }, foundOnTry: { 2: 1 } });
  assert.equal(report.entries.withBot.total, 1);
  assert.equal(report.signalFrames.matchedBy.bot, 1);
  assert.ok(report.delaysInSeconds.detailsAfterAnnouncement.median >= 0);
});

test("a signal whose callout never appears costs three reads, however many bots report it", async (t) => {
  const day = await startDay(t);
  day.begin();
  await ready(day);
  for (const bot of ["b1", "b2", "b3"]) day.fake.push(frame(bot));
  await waitFor(() => day.kind("fetch_done").length === 4, "all three to give up");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(day.requests.length - 1 <= 4, `${day.requests.length - 1} reads`);
  assert.ok(day.kind("fetch_done").slice(1).every((record) => record.tries === 3 && !record.isFound));
});

test("a reconnect reads Activity once", async (t) => {
  const day = await startDay(t);
  day.begin();
  await ready(day);
  day.sockets[0].terminate();
  await waitFor(() => day.kind("authenticated").length === 2, "reconnect");
  await waitFor(() => day.requests.length === 2, "one read");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(day.requests.length, 2);
  assert.equal(day.kind("fetch_done").at(-1).reason, "reconnect");
});

test("the login is renewed before it expires, on the open socket", async (t) => {
  // Shorter than the renewal margin, so every check renews; the retry gap does not apply to successes.
  const day = await startDay(t, { tokenLifeMs: 5 * MINUTE_MS });
  const run = day.begin();
  await waitFor(() => day.kind("login_replaced").length >= 2, "renewed logins");
  const { report } = await run.done;
  assert.equal(day.sockets.length, 1);
  assert.equal(report.socket.logins, 1);
  assert.ok(report.login.renewals >= 3);
  assert.equal(day.kind("closed").length, 1);
});

test("a login RelayDesk refuses early is renewed at once", async (t) => {
  const refused = new Set();
  const day = await startDay(t, {
    onAuth: ({ token }) => ({ type: refused.has(token) ? "auth_error" : "authenticated" }),
  });
  day.begin();
  await ready(day);
  const [{ token }] = day.authFrames;
  refused.add(token);
  day.fake.push({ type: "auth_required" });
  await waitFor(() => day.authFrames.at(-1).token !== token && day.kind("authenticated").length === 2, "a new login");
});

test("listening goes on while Google is down, and the login recovers", async (t) => {
  let isDown = false;
  let serial = 0;
  const day = await startDay(t, {
    onRenew: () => {
      if (isDown) return { status: 503, body: "<html>" };
      return { body: { id_token: fakeToken(`g${(serial += 1)}`, (Date.now() + 5 * MINUTE_MS) / SECOND_MS) } };
    },
  });
  day.begin();
  await ready(day);
  isDown = true;
  await waitFor(() => day.kind("login_renewal_failed").length >= 2, "failures");
  day.fake.push(frame("b1"));
  await waitFor(() => day.records().some((record) => record.source === "ws" && record.record === "event"), "a signal");
  isDown = false;
  const renewals = day.kind("login_renewed").length;
  await waitFor(() => day.kind("login_renewed").length > renewals, "recovery");
  assert.equal(day.kind("login_renewal_failed")[0].problem, "HTTP_503");
});

test("a restart keeps the whole day", async (t) => {
  const day = await startDay(t, { lengthMs: 1_000 });
  const first = day.begin();
  await ready(day);
  day.items = [entry(1, Date.now(), { bots: [["b1"]] })];
  day.fake.push(frame("b1"));
  await waitFor(() => day.kind("fetch_done").length === 2, "first callout");
  assert.equal((await first.stop()).isFinished, false);
  assert.equal(day.kind("history_read_started").length, 0);
  appendFileSync(day.path, '{"runId":"cut off');

  day.items = [entry(2, Date.now(), { symbol: "OTHR" }), ...day.items];
  const { isFinished, report } = await day.begin().done;
  assert.equal(isFinished, true);
  assert.equal(report.starts, 2);
  assert.equal(report.items, 2);
  assert.equal(report.signalFrames.matchedBy.bot, 1);

  const requests = day.requests.length;
  const again = await day.begin().done;
  assert.equal(day.requests.length, requests, "a finished day is not read again");
  assert.deepEqual(again.report, report);
});

test("the closing read covers the whole day, past failures, and stops at its start", async (t) => {
  let calls = 0;
  const day = await startDay(t, { lengthMs: 250, pageSize: 2 });
  const older = Array.from({ length: 20 }, (_, i) => message(`old${i}`, day.window.from - (i + 1) * MINUTE_MS, "x"));
  day.items = older;
  const run = day.begin();
  await ready(day);
  day.items = [...Array.from({ length: 15 }, (_, i) => message(i, Date.now() - i, "x")), ...older];
  const page = day.fake.onActivity;
  day.fake.onActivity = (request) => ((calls += 1) % 3 === 0 ? { status: 500 } : page(request));
  const { report } = await run.done;
  assert.equal(report.isHistoryComplete, true);
  assert.equal(report.items, 15);
  assert.ok(!day.records().some((record) => record.raw?.id === "source:old5"));
});

test("a closing read that cannot finish says so", async (t) => {
  const day = await startDay(t, { lengthMs: 200 });
  const run = day.begin();
  await ready(day);
  day.fake.onActivity = () => ({ status: 500 });
  const { report } = await run.done;
  assert.equal(report.isHistoryComplete, false);
  assert.match(formatReport(report), /INCOMPLETE/);
});

test("it waits for the session to begin before contacting RelayDesk", async (t) => {
  const day = await startDay(t);
  const from = Date.now() + 200;
  const run = day.begin({ from, until: from + 200 });
  await waitFor(() => day.renewals.length === 1, "login");
  assert.equal(day.requests.length + day.authFrames.length, 0);
  await run.done;
  assert.ok(day.authFrames.length === 1 && day.requests.length === 2);
});

test("no token is written or shown", async (t) => {
  const day = await startDay(t, { lengthMs: 300 });
  await day.begin().done;
  const output = readFileSync(day.path, "utf8") + day.logs.join("\n");
  assert.ok(!output.includes("PLANTED") && !output.includes("login1"));
  assert.ok(day.requests.every(({ method, path }) => method === "GET" && path === "/api/activity"));
});

// --- Limits ------------------------------------------------------------------

test("signals share the day's limit on reads, and are still saved once it is used up", async (t) => {
  const day = await startDay(t, { lengthMs: 500 });
  const run = day.begin({ maxReads: { day: 6, closing: 5 } });
  await ready(day);
  let sent = 0;
  const flood = setInterval(() => day.fake.push(frame(`b${(sent += 1)}`)), 10);
  await waitFor(() => day.kind("read_limit_reached").length === 1, "the limit");
  assert.equal(day.requests.length, 6);
  const heardAtLimit = day.records().filter((record) => record.source === "ws" && record.record === "event").length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  clearInterval(flood);
  assert.equal(day.requests.length, 6);
  const { isFinished, report } = await run.done;
  assert.ok(report.signalFrames.total > heardAtLimit);
  assert.equal(isFinished, true);
  assert.equal(day.requests.length, 7);
  assert.equal(report.isHistoryComplete, true);
  assert.deepEqual(report.activityRequests, { duringTheDay: 6, closingRead: 1, refused: 0, failed: 0, isDayLimitReached: true });
  assert.match(formatReport(report), /reads ran out/);
});

test("a restart carries on with the same count of reads", async (t) => {
  const day = await startDay(t, { lengthMs: 1_500 });
  const maxReads = { day: 5, closing: 5 };
  const first = day.begin({ maxReads });
  await ready(day);
  day.fake.push(frame("b1"));
  await waitFor(() => day.kind("fetch_done").length === 2, "three tries");
  await first.stop();
  assert.equal(day.requests.length, 4);
  appendFileSync(day.path, '{"runId":"cut off');

  const second = day.begin({ maxReads });
  await waitFor(() => day.kind("read_limit_reached").length === 1, "the limit");
  assert.equal(day.requests.length, 5);
  await second.stop();

  const { report } = await day.begin({ maxReads }).done;
  assert.equal(report.starts, 3);
  assert.equal(day.requests.length, 6, "the third start made only the closing read");
  assert.equal(report.isHistoryComplete, true);
});

test("the read after the close has its own limit, which a restart does not reset", async (t) => {
  const day = await startDay(t, { lengthMs: 200, onActivity: () => ({ status: 500 }) });
  const maxReads = { day: 1, closing: 4 };
  const history = { pageGapMs: 1, retryMs: { min: 5, max: 5 }, giveUpMs: 1_000 };
  const { report } = await day.begin({ maxReads, history }).done;
  assert.equal(day.requests.length, 5);
  assert.equal(report.isHistoryComplete, false);
  await day.begin({ maxReads, history }).done;
  assert.equal(day.requests.length, 5);
  assert.equal(describeStatus(day.records(), day.window).isOk, false);
});

test("every request keeps its distance from the last, extra pages and restarts included", async (t) => {
  const minReadGapMs = 60;
  const day = await startDay(t, { lengthMs: 1_200, pageSize: 2 });
  const first = day.begin({ minReadGapMs });
  await ready(day);
  day.items = Array.from({ length: 7 }, (_, i) => message(i, Date.now() - i, "x"));
  for (const bot of ["b1", "b2", "b3"]) {
    day.fake.push(frame(bot));
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await waitFor(() => day.kind("fetch_done").length === 4, "all three to give up");
  assert.ok(day.requests.some(({ cursor }) => cursor), "extra pages were read");
  await first.stop();
  await day.begin({ minReadGapMs }).done;
  const gaps = day.requests.slice(1).map(({ at }, i) => at - day.requests[i].at);
  const timerSlackMs = 10;
  assert.ok(Math.min(...gaps) >= minReadGapMs - timerSlackMs, `gaps: ${gaps}`);
});

test("the newest items are saved before older pages are waited for", async (t) => {
  const minReadGapMs = 150;
  const day = await startDay(t, { lengthMs: 1_500, pageSize: 2 });
  day.begin({ minReadGapMs });
  await ready(day);
  day.items = [entry(1, Date.now(), { bots: [["b1"]] }), ...Array.from({ length: 5 }, (_, i) => message(i, Date.now() - 1 - i, "x"))];
  day.fake.push(frame("b1"));
  const isSaved = (id) => day.records().some((record) => record.raw?.id === id);
  await waitFor(() => isSaved("signal:1"), "the entry");
  assert.equal(isSaved("source:4"), false);
  await waitFor(() => isSaved("source:4"), "the older pages");
});

test("an empty bot in an item does not stop the session or its report", async (t) => {
  const day = await startDay(t, { lengthMs: 400 });
  const run = day.begin();
  await ready(day);
  day.items = [{ ...entry(1, Date.now(), { bots: [["b1"]] }), bots: [null, { botId: "b1", reasonCode: null }] }];
  day.fake.push(frame("b1"));
  const { report } = await run.done;
  assert.equal(report.signalFrames.matchedBy.bot, 1);
});

/** Runs run-listen-only.sh with a listener that ends with `exitCode`, and returns its starts and waits. */
function runRunner(t, exitCode) {
  const dir = mkdtempSync(join(tmpdir(), "relaydesk-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "run-listen-only.sh");
  copyFileSync(fileURLToPath(new URL("./run-listen-only.sh", import.meta.url)), runner);
  const calls = join(dir, "calls");
  const stub = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("node", `echo "start $*" >> "${calls}"; exit ${exitCode}`);
  stub("sleep", `echo "wait $1" >> "${calls}"`);
  const { status } = spawnSync("bash", [runner, "--live"], { env: { PATH: `${dir}:${process.env.PATH}` }, timeout: 10_000 });
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  return {
    status,
    starts: lines.filter((line) => line === "start listen-only.mjs --live").length,
    waits: lines.filter((line) => line.startsWith("wait")).map((line) => Number(line.split(" ")[1])),
  };
}

test("a listener that keeps crashing is restarted ten times, with growing waits", (t) => {
  const { status, starts, waits } = runRunner(t, 1);
  assert.equal(starts, 11);
  assert.deepEqual(waits, [5, 10, 20, 40, 80, 160, 300, 300, 300, 300]);
  assert.equal(status, 2);
});

test("a listener that finished or needs a person is not restarted", (t) => {
  for (const exitCode of [0, 2]) assert.deepEqual(runRunner(t, exitCode), { status: exitCode, starts: 1, waits: [] });
});

// --- Login -------------------------------------------------------------------

test("a refresh token is read from any env file, and a login token pasted in its place is ignored", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relaydesk-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [join(dir, ".env"), join(dir, "secrets.env")];
  writeFileSync(files[0], "RELAYDESK_FIREBASE_REFRESH_TOKEN=eyJhbGciOi.x.y\n");
  writeFileSync(files[1], `RELAYDESK_FIREBASE_REFRESH_TOKEN="${REFRESH_TOKEN}"\n`);
  assert.deepEqual(readRefreshCredentials(files, {}).refreshTokens, [REFRESH_TOKEN]);
  assert.match(readRefreshCredentials(files, {}).apiKey, /^AIza/);
});

test("a replaced refresh token is used next, and the saved one is the fallback", async (t) => {
  let rejected = "none";
  const fake = await startFakeRelayDesk({
    onRenew: ({ refreshToken }) =>
      refreshToken === rejected
        ? { status: 400, body: { error: { message: "TOKEN_EXPIRED" } } }
        : { body: { id_token: fakeToken("x", Date.now() / SECOND_MS + 3_600), refresh_token: "rotated" } },
  });
  t.after(fake.close);
  const login = createLogin({
    tokenUrl: fake.tokenUrl,
    readCredentials: () => ({ apiKey: "k", refreshTokens: ["saved"] }),
    readPastedTokens: () => [],
  });
  await login.renew();
  await login.renew();
  rejected = "rotated";
  assert.equal(await login.renew(), true);
  assert.deepEqual(fake.renewals.map(({ refreshToken }) => refreshToken), ["saved", "rotated", "rotated", "saved"]);
});

test("a rejected refresh token is reported by Google's code only", async (t) => {
  const reports = [];
  const fake = await startFakeRelayDesk({
    onRenew: () => ({ status: 400, body: { error: { message: `INVALID_REFRESH_TOKEN : ${REFRESH_TOKEN}` } } }),
  });
  t.after(fake.close);
  const login = createLogin({
    tokenUrl: fake.tokenUrl,
    readCredentials: () => ({ apiKey: "k", refreshTokens: [REFRESH_TOKEN] }),
    readPastedTokens: () => [fakeToken("expired", 1)],
    report: (...report) => reports.push(report),
  });
  assert.equal(await login.renew(), false);
  assert.deepEqual(reports, [["login_renewal_failed", { problem: "INVALID_REFRESH_TOKEN" }]]);
  assert.deepEqual(login.candidates(), []);
});

test("the refresh token goes to Google only, and only in a live run", () => {
  assert.throws(() => createLogin({}), /--live/);
  assert.throws(() => createLogin({ live: true, tokenUrl: "https://example.test/v1/token" }), /Refusing/);
  createLogin({ live: true });
});

// --- Check and status --------------------------------------------------------

const checkDay = (day) =>
  runCheck({ ...day.addresses, outputDir: day.outputDir, login: day.login, timeoutMs: 2_500, socketTiming: { pingMs: 20, authTimeoutMs: 60 } });
const failures = (results) => results.filter(({ isOk }) => !isOk).map(({ name }) => name);

test("the check proves the login, its renewal, the socket and Activity with one read", async (t) => {
  const day = await startDay(t);
  assert.deepEqual(failures(await checkDay(day)), []);
  assert.equal(day.requests.length, 1);
  assert.equal(day.renewals.length, 2);
  assert.equal(day.sockets.length, 1);
});

test("the check fails when Activity is switched off for the account", async (t) => {
  const day = await startDay(t, { onActivity: () => ({ body: { activityEnabled: false, items: [] } }) });
  assert.deepEqual(failures(await checkDay(day)), ["Activity is switched on and can be read (0 items)"]);
});

test("the check names what is wrong", async (t) => {
  const rejected = await startDay(t, { onRenew: () => ({ status: 400, body: { error: { message: "TOKEN_EXPIRED" } } }) });
  const names = failures(await checkDay(rejected));
  assert.ok(names.includes("Login renewed at Google") && names.includes("Socket accepted the login"));
  assert.equal(rejected.requests.length + rejected.sockets.length, 0);

  const deaf = await startDay(t, { onAuth: () => (deaf.authFrames.length === 2 ? null : { type: "authenticated" }) });
  const [only, ...others] = (await checkDay(deaf)).filter(({ isOk }) => !isOk);
  assert.equal(only.isOptional, true);
  assert.equal(others.length, 0);
});

test("the status tells listening from a dead socket, an expired login and a stop", () => {
  const now = Date.now();
  const window = { from: now - HOUR_MS, until: now + HOUR_MS };
  const at = iso(now - 10 * SECOND_MS);
  const records = [
    { runId: "a", kind: "started", at },
    { runId: "a", kind: "login_renewed", at, expiresAt: iso(now + HOUR_MS) },
    { runId: "a", kind: "authenticated", source: "ws", at },
    { runId: "a", kind: "socket_alive", source: "ws", at, lastFrameAt: at },
    { runId: "a", kind: "still_running", source: "listener", at },
  ];
  assert.equal(describeStatus([], window).isOk, false);
  assert.equal(describeStatus(records, window, now).isOk, true);
  assert.match(describeStatus(records, window, now + 3 * MINUTE_MS).lines[0], /PROBLEM/);
  assert.match(describeStatus([...records, { runId: "a", kind: "closed", at: iso(now) }], window, now).lines[0], /PROBLEM/);
  assert.match(describeStatus([...records, { runId: "a", kind: "stopped", at }], window, now).lines[0], /Stopped early/);
  const expired = records.map((record) => (record.expiresAt ? { ...record, expiresAt: iso(now - 1) } : record));
  assert.match(describeStatus(expired, window, now).lines[1], /PROBLEM: no valid login/);
});

test("the status notices a listener that died while waiting or in the closing read", () => {
  const now = Date.now();
  const records = [
    { kind: "started", at: iso(now) },
    { kind: "login_renewed", at: iso(now), expiresAt: iso(now + HOUR_MS) },
    { kind: "still_running", at: iso(now) },
  ];
  const waiting = { from: now + HOUR_MS, until: now + 2 * HOUR_MS };
  const closing = { from: now - HOUR_MS, until: now - 1 };
  for (const window of [waiting, closing]) {
    assert.equal(describeStatus(records, window, now).isOk, true);
    const later = describeStatus(records, window, now + 2 * MINUTE_MS);
    assert.equal(later.isOk, false);
    assert.match(later.lines[0], /PROBLEM: the listener is not running/);
  }
});

test("the status reports failed reads until one works, and a used up limit", () => {
  const now = Date.now();
  const window = { from: now - HOUR_MS, until: now + HOUR_MS };
  const at = iso(now);
  const records = [
    { kind: "started", at },
    { kind: "login_renewed", at, expiresAt: iso(now + HOUR_MS) },
    { kind: "still_running", at },
    { kind: "authenticated", source: "ws", at },
  ];
  for (const kind of ["http_error", "request_failed", "unrecognized_body"]) {
    const failed = describeStatus([...records, { kind: "poll", at }, { kind, at }], window, now);
    assert.equal(failed.isOk, false);
    assert.match(failed.lines.join(), /last read of Activity failed/);
    assert.equal(describeStatus([...records, { kind, at }, { kind: "poll", at }], window, now).isOk, true);
  }
  const limited = describeStatus([...records, { kind: "day_read", at }, { kind: "read_limit_reached", at }], window, now);
  assert.equal(limited.isOk, true);
  assert.match(limited.lines.join(), /reads are used up.*Activity requests: 1 of 300/);
});

test("the command refuses to run without --live, a refresh token or a time zone", () => {
  const script = fileURLToPath(new URL("./listen-only.mjs", import.meta.url));
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const refused = run(["--check"], { RELAYDESK_FIREBASE_REFRESH_TOKEN: REFRESH_TOKEN });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--live/);
  assert.match(run(["--status", "--from", "2030-01-02T14:25", "--until", "2030-01-02T21:05:00Z"]).stderr, /zone/);
});

// --- Report ------------------------------------------------------------------

const DAY = { from: Date.parse("2030-01-02T14:25:00Z"), until: Date.parse("2030-01-02T21:05:00Z") };
const noon = DAY.from + 3 * HOUR_MS;
const rest = (raw, at) => ({ runId: "a", record: "event", source: "rest", at: iso(at), raw });
const heard = (at, ...args) => ({ runId: "a", record: "event", source: "ws", at: iso(at), raw: frame(...args) });
const upAllDay = [
  { runId: "a", source: "ws", kind: "authenticated", at: iso(DAY.from) },
  { runId: "a", source: "ws", kind: "closed", at: iso(DAY.until), upUntil: iso(DAY.until) },
];
const finished = [
  { runId: "a", kind: "history_read_started", at: iso(DAY.until) },
  { runId: "a", kind: "history_read", at: iso(DAY.until), isComplete: true, pages: 1 },
];

test("the report splits entries by bot, and gives shares and delays", () => {
  const report = buildReport(
    [
      ...upAllDay,
      heard(noon + 200, "b1"),
      heard(noon + 300, "b2", { event: "signal_rejected", symbol: null }),
      rest(entry(1, noon, { bots: [["b1"], ["b2", "entry_window_closed"], ["b3", "bot_inactive"]] }), noon + 1_200),
      ...finished,
      rest(entry(2, noon + HOUR_MS, { bots: [["b3", "bot_inactive"]] }), DAY.until),
      rest(entry(3, noon + 2 * HOUR_MS), DAY.until),
    ],
    DAY,
  );
  const { all, withBot, withActiveBot, withInactiveBotsOnly, withoutBot } = report.entries;
  assert.deepEqual([all.announced, all.judged, all.announcedPercent], [1, 3, 33.3]);
  assert.deepEqual([withBot.announced, withBot.judged], [1, 2]);
  assert.equal(withActiveBot.announcedPercent, 100);
  assert.equal(withInactiveBotsOnly.announcedPercent, 0);
  assert.equal(withoutBot.announcedPercent, 0);
  assert.equal(withActiveBot.received, 1);
  assert.deepEqual(report.botResults.bot_inactive, { withFrame: 0, withoutFrame: 2 });
  assert.equal(report.delaysInSeconds.announcementAfterCallout.median, 0.2);
  assert.equal(report.delaysInSeconds.detailsAfterAnnouncement.median, 1);
  assert.equal(report.silentItems.seenOnlyAfterTheClose, 2);
});

test("an entry whose bots only rejected it is not counted as received", () => {
  const records = [
    ...upAllDay,
    heard(noon + 200, "b1", { event: "signal_rejected" }),
    rest(entry(1, noon, { bots: [["b1", "entry_window_closed"]] }), noon + 1_000),
    ...finished,
  ];
  const { withActiveBot } = buildReport(records, DAY).entries;
  assert.deepEqual([withActiveBot.announced, withActiveBot.received], [1, 0]);
});

test("callouts made while the socket was down do not count against it", () => {
  const down = [
    { runId: "a", source: "ws", kind: "authenticated", at: iso(DAY.from) },
    { runId: "a", source: "ws", kind: "closed", at: iso(noon), upUntil: iso(noon) },
    { runId: "a", source: "ws", kind: "authenticated", at: iso(noon + 10 * MINUTE_MS) },
    { runId: "a", source: "ws", kind: "closed", at: iso(DAY.until), upUntil: iso(DAY.until) },
  ];
  const { entries, socket } = buildReport([...down, rest(entry(1, noon + MINUTE_MS), noon), ...finished], DAY);
  assert.deepEqual([entries.all.total, entries.all.judged, entries.all.announcedPercent], [1, 0, null]);
  assert.equal(socket.longestGapSeconds, 600);
  assert.equal(socket.upPercent, 97.5);
});

test("a run that died was up until its last sign of life", () => {
  const spans = socketSpans([
    { runId: "a", source: "ws", kind: "authenticated", at: iso(noon) },
    { runId: "a", source: "ws", kind: "socket_alive", at: iso(noon + 25_000), lastFrameAt: iso(noon + 24_000) },
    { runId: "b", source: "ws", kind: "authenticated", at: iso(noon + 60_000) },
  ]);
  assert.deepEqual(spans[0], { from: noon, to: noon + 24_000 });
});

test("a frame goes to the entry that lists its bot, not another with the same ticker", () => {
  const report = buildReport(
    [
      ...upAllDay,
      heard(noon + 5_000, "b1"),
      rest(entry(1, noon + 4_900), noon + 6_000),
      rest(entry(2, noon, { bots: [["b1"]] }), noon + 6_000),
      ...finished,
    ],
    DAY,
  );
  assert.equal(report.entries.withBot.announced, 1);
  assert.equal(report.entries.withoutBot.announced, 0);
});

test("exits count as announced only by id, and as possible when an unexplained frame is near", () => {
  const report = buildReport(
    [
      ...upAllDay,
      heard(noon + 100, "b9", { symbol: "OTHR" }),
      rest(message(1, noon, "Sold 1 of 2"), noon + 1_000),
      rest(message(2, noon + HOUR_MS, "+25%, close or trim"), noon + HOUR_MS),
      rest(message(3, noon + 2 * HOUR_MS, "nice day", { reasonCode: "market_commentary" }), noon + 2 * HOUR_MS),
      ...finished,
    ],
    DAY,
  );
  const { all, positionMessages, exitsAndTrims } = report.messages;
  assert.deepEqual([all.total, positionMessages.total, exitsAndTrims.total], [3, 2, 1]);
  assert.deepEqual([exitsAndTrims.announced, exitsAndTrims.possiblyAnnounced], [0, 1]);
  assert.equal(report.signalFrames.unmatched, 1);
});

test("the report holds no ids, tickers or message text", () => {
  const report = buildReport(
    [...upAllDay, heard(noon, "b1"), rest(entry(1, noon, { bots: [["b1"]] }), noon), rest(message(2, noon, "SECRETWORD"), noon), ...finished],
    DAY,
  );
  assert.ok(!/ACME|SECRETWORD|strat-|"b1"/.test(JSON.stringify(report) + formatReport(report)));
});
