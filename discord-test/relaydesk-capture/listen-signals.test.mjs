import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fakeToken, startFakeRelayDesk, waitFor } from "./fake-relaydesk.mjs";
import {
  activityItems,
  createBearerSource,
  createDedupe,
  eventTime,
  extractAlertEvents,
  readBearers,
  resolveWsUrl,
  runListener,
  summarizeEvent,
} from "./listen-signals.mjs";

const FAST_POLL_MS = 20;

const entry = (id, extra = {}) => ({
  id: `activity-${id}`,
  alertId: `alert-${id}`,
  eventType: "entry",
  contract: "XYZ 2030-01-18 100 CALL",
  signalName: "Caller A",
  ...extra,
});

const signalFrame = (id, event = "signal_received") => ({
  v: 1,
  event,
  ts: "2026-12-29T15:00:00Z",
  data: { alertId: `alert-${id}`, symbol: "XYZ" },
});

/** Fake RelayDesk plus a running listener. Handlers may be swapped mid-test. */
async function startHarness(t, { tokens = ["good"], listener = {}, ...handlers }) {
  const outputDir = mkdtempSync(join(tmpdir(), "relaydesk-listen-"));
  const harness = await startFakeRelayDesk(handlers);
  Object.assign(harness, { tokens, outputDir, logs: [] });

  harness.records = () =>
    readdirSync(outputDir).flatMap((name) =>
      readFileSync(join(outputDir, name), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
    );
  harness.events = () => harness.records().filter((r) => r.record === "event");
  harness.transport = (kind) => harness.records().filter((r) => r.kind === kind);

  const stop = new AbortController();
  const running = runListener({
    readCandidates: () => harness.tokens,
    baseUrl: harness.baseUrl,
    wsUrl: harness.wsUrl,
    outputDir,
    pollMs: FAST_POLL_MS,
    tokenRecheckMs: FAST_POLL_MS,
    settleMs: 0,
    log: (line) => harness.logs.push(line),
    signal: stop.signal,
    ...listener,
    socketTiming: { minReconnectMs: 10, maxReconnectMs: 40, ...listener.socketTiming },
  });
  harness.nextPolls = async (count) => {
    const target = harness.requests.length + count;
    await waitFor(() => harness.requests.length >= target, `${count} more polls`);
  };
  harness.stop = () => {
    stop.abort();
    return running;
  };
  t.after(async () => {
    await harness.stop();
    await harness.close();
    rmSync(outputDir, { recursive: true, force: true });
  });
  return harness;
}

test("dedupe drops repeats and links one alert across transports", () => {
  const dedupe = createDedupe();
  assert.equal(dedupe.classify("ws", signalFrame(1), { at: 1_000 }).status, "new");
  assert.equal(dedupe.classify("ws", signalFrame(1), { at: 1_100 }).status, "repeat");

  const restCopy = dedupe.classify("rest", entry(1), { at: 5_000 });
  assert.equal(restCopy.status, "duplicate");
  assert.equal(restCopy.firstSource, "ws");
  assert.equal(restCopy.msAfterFirst, 4_000);
  assert.equal(dedupe.coverage().both, 1);
});

test("dedupe keeps a later frame about a known alert", () => {
  const dedupe = createDedupe();
  dedupe.classify("ws", signalFrame(1));
  assert.equal(dedupe.classify("ws", signalFrame(1, "signal_rejected")).status, "duplicate");
});

test("a REST item that changes under the same id is an update each time", () => {
  const dedupe = createDedupe();
  const open = entry(1, { state: "open" });
  const closed = entry(1, { state: "closed", eventType: "exit" });
  dedupe.classify("rest", open);

  const update = dedupe.classify("rest", closed);
  assert.equal(update.status, "updated");
  assert.deepEqual(update.changedFields.sort(), ["eventType", "state"]);
  assert.equal(dedupe.classify("rest", closed).status, "repeat");
  assert.equal(dedupe.classify("rest", open).status, "updated");
});

test("an item that gains its alertId in an update links to the socket copy", () => {
  const dedupe = createDedupe();
  dedupe.classify("rest", entry(1, { alertId: null }));
  dedupe.classify("rest", entry(1));
  assert.equal(dedupe.classify("ws", signalFrame(1)).status, "duplicate");
  assert.equal(dedupe.coverage().both, 1);
});

test("alerts that share only a signalId are different alerts", () => {
  const dedupe = createDedupe();
  dedupe.classify("rest", entry(1, { signalId: "caller-a" }));
  assert.equal(dedupe.classify("rest", entry(2, { signalId: "caller-a" })).status, "new");
});

test("only alert-like frames are extracted", () => {
  assert.equal(extractAlertEvents(signalFrame(1)).length, 1);
  assert.equal(extractAlertEvents({ type: "batch", signalEvents: [entry(1), entry(2)] }).length, 2);
  assert.equal(extractAlertEvents({ type: "something_else", alertId: "a" }).length, 1);
  assert.equal(extractAlertEvents({ type: "bot_update", signalName: "Caller A" }).length, 0);
  assert.equal(extractAlertEvents({ type: "position_updates_batch", updates: [] }).length, 0);
});

test("event times accept ISO, epoch seconds and epoch milliseconds", () => {
  const ms = Date.parse("2026-12-29T15:00:00Z");
  assert.deepEqual(eventTime({ createdAt: "2026-12-29T15:00:00Z" }), { ms, field: "createdAt" });
  assert.deepEqual(eventTime({ ts: ms / 1000 }), { ms, field: "ts" });
  assert.deepEqual(eventTime({ ts: ms }), { ms, field: "ts" });
  assert.equal(eventTime({ createdAt: "soon" }), null);
  assert.equal(eventTime({}), null);
});

test("the alert's own time beats the time its frame was sent", () => {
  const frame = { ts: "2026-12-29T15:00:20Z", data: { occurredAt: "2026-12-29T15:00:00Z" } };
  assert.deepEqual(eventTime(frame), {
    ms: Date.parse("2026-12-29T15:00:00Z"),
    field: "data.occurredAt",
  });
});

test("times in an unexpected unit are ignored", () => {
  assert.equal(eventTime({ ts: 1_798_556_400_000_000 }), null);
  assert.equal(eventTime({ ts: 1_798_556_400_000_000_000 }), null);
});

test("activity bodies with an unknown shape are not mistaken for empty ones", () => {
  assert.deepEqual(activityItems({ items: [] }), []);
  assert.equal(activityItems({ rows: [] }), null);
  assert.equal(activityItems("<html>"), null);
});

test("event summaries stay on one line", () => {
  assert.equal(
    summarizeEvent(entry(1, { signalName: "Caller\nA" })),
    "entry | XYZ 2030-01-18 100 CALL | Caller A",
  );
});

test("the socket URL must be RelayDesk over TLS", () => {
  assert.equal(resolveWsUrl(""), "wss://app.relaydesk.io/ws");
  assert.throws(() => resolveWsUrl("ws://app.relaydesk.io/ws"));
  assert.throws(() => resolveWsUrl("wss://relaydesk.io.evil.test/ws"));
  assert.throws(() => resolveWsUrl("wss://notrelaydesk.io/ws"));
});

test("the longest-lived bearer wins, with any Bearer prefix removed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relaydesk-env-"));
  const previous = process.env.RELAYDESK_BEARER;
  t.after(() => {
    if (previous === undefined) delete process.env.RELAYDESK_BEARER;
    else process.env.RELAYDESK_BEARER = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const older = fakeToken("older", 1_000);
  const newer = fakeToken("newer", 2_000);
  process.env.RELAYDESK_BEARER = older;
  writeFileSync(join(dir, ".env"), `RELAYDESK_BEARER="Bearer ${newer}"\n`);
  assert.deepEqual(readBearers(join(dir, ".env")), [newer, older]);
});

test("records the backlog, then live alerts from both transports", async (t) => {
  let items = [entry(1)];
  const h = await startHarness(t, { onActivity: () => ({ body: { items, nextCursor: "older" } }) });
  await waitFor(() => h.events().length === 1 && h.transport("authenticated").length === 1, "baseline");

  h.push(signalFrame(2));
  await waitFor(() => h.events().length === 2, "socket alert");
  h.push({ type: "position_updates_batch", updates: [{ secretBalance: 987123 }] });
  items = [entry(2), entry(1)];
  await waitFor(() => h.events().length === 3, "REST copy");
  const summary = await h.stop();

  assert.deepEqual(
    h.events().map((r) => [r.source, r.status, r.backlog]),
    [["rest", "new", true], ["ws", "new", false], ["rest", "duplicate", false]],
  );
  assert.deepEqual(h.events()[2].raw, entry(2));
  assert.deepEqual(summary.liveCoverage, { both: 1, restOnly: 0, wsOnly: 0, unknown: 0, noId: 0 });
  assert.deepEqual(h.authFrames[0], { type: "auth", token: "good", signalEvents: true });
  assert.ok(h.requests.every((r) => r.method === "GET" && r.path === "/api/activity"));

  const written = JSON.stringify(h.records()) + h.logs.join("\n");
  assert.ok(!written.includes("987123"), "account values must not be written");
  assert.ok(!written.includes('"good"'), "the token must not be written");
});

test("saves the new version when a backlog item changes, without a lag", async (t) => {
  let items = [entry(1, { state: "open", occurredAt: "2026-12-29T15:00:00Z" })];
  const h = await startHarness(t, { onActivity: () => ({ body: { items } }) });
  await waitFor(() => h.requests.length >= 3, "unchanged polls");
  assert.equal(h.events().length, 1);

  items = [{ ...items[0], state: "closed" }];
  await waitFor(() => h.events().length === 2, "updated record");
  const summary = await h.stop();

  const update = h.events()[1];
  assert.equal(update.status, "updated");
  assert.equal(update.backlog, false);
  assert.equal(update.lagMs, null);
  assert.deepEqual(update.changedFields, ["state"]);
  assert.equal(update.raw.state, "closed");
  assert.equal(summary.events.updated, 1);
});

test("pages back only to fill a gap and always polls the newest page", async (t) => {
  let pages = { head: { items: [entry(1)], nextCursor: "ancient" } };
  const h = await startHarness(t, { onActivity: ({ cursor }) => ({ body: pages[cursor ?? "head"] }) });
  await waitFor(() => h.requests.length >= 3, "steady polling");
  assert.ok(h.requests.every((r) => r.cursor === null));

  pages = {
    head: { items: [entry(5), entry(4)], nextCursor: "p2" },
    p2: { items: [entry(3), entry(2)], nextCursor: "p3" },
    p3: { items: [entry(1)], nextCursor: "ancient" },
  };
  await waitFor(() => h.events().length === 5, "gap to fill");
  assert.ok(!h.requests.some((r) => r.cursor === "ancient"));
  assert.equal(h.transport("possible_gap").length, 0);
});

/** Activity as RelayDesk serves it: newest first, `size` a page, cursor = offset of an older item. */
function pagedActivity(size = 2) {
  const feed = { items: [], failNextCursor: null };
  feed.handler = ({ cursor }) => {
    if (cursor && feed.failNextCursor) {
      const failure = feed.failNextCursor;
      feed.failNextCursor = null;
      return failure;
    }
    const start = cursor ? feed.items.findIndex((item) => item.id === cursor) : 0;
    return { body: { items: feed.items.slice(start, start + size), nextCursor: feed.items[start + size]?.id ?? null } };
  };
  feed.add = (...ids) => feed.items.unshift(...ids.map((id) => entry(id)));
  return feed;
}

const savedIds = (h) => new Set(h.events().map((r) => r.raw.id));

test("retries a gap after a catch-up page fails", async (t) => {
  const feed = pagedActivity();
  feed.add(1);
  const h = await startHarness(t, { onActivity: feed.handler });
  await waitFor(() => h.events().length === 1, "baseline");
  feed.failNextCursor = { status: 500 };
  feed.add(7, 6, 5, 4, 3, 2);
  await waitFor(() => savedIds(h).size === 7, "every alert");
  assert.equal(h.transport("possible_gap").length, 1);
  assert.equal(h.transport("gap_filled").length, 1);
});

test("fills a burst longer than one poll may read, even while more arrives", async (t) => {
  const feed = pagedActivity();
  feed.add(1);
  const h = await startHarness(t, { onActivity: feed.handler });
  await waitFor(() => h.events().length === 1, "baseline");
  feed.add(...Array.from({ length: 30 }, (_, i) => 31 - i));
  await waitFor(() => h.transport("possible_gap").length === 1, "first partial read");
  feed.add(...Array.from({ length: 20 }, (_, i) => 51 - i));
  await waitFor(() => savedIds(h).size === 51, "every alert");
  await waitFor(() => h.transport("gap_filled").length > 0, "gap closed");
});

test("a known item that moves to the top does not hide a gap", async (t) => {
  const feed = pagedActivity(3);
  feed.add(2, 1);
  const h = await startHarness(t, { onActivity: feed.handler });
  await waitFor(() => h.events().length === 2, "baseline");
  const [second, first] = feed.items;
  feed.items = [{ ...first, state: "bumped" }, entry(6), entry(5), entry(4), entry(3), second];
  await waitFor(() => savedIds(h).size === 6, "alerts on the second page");
});

test("starts again from the top when a saved cursor is refused", async (t) => {
  const feed = pagedActivity();
  feed.add(1);
  const h = await startHarness(t, { onActivity: feed.handler });
  await waitFor(() => h.events().length === 1, "baseline");
  let refusals = 0;
  h.onActivity = (request) => {
    const isDeadCursor = request.cursor === "activity-5" && (refusals += 1) <= 2;
    return isDeadCursor ? { status: 400 } : feed.handler(request);
  };
  feed.add(7, 6, 5, 4, 3, 2);
  await waitFor(() => savedIds(h).size === 7, "every alert");
});

test("a token refused twice pauses until a new one appears", async (t) => {
  const h = await startHarness(t, {
    tokens: ["expired"],
    onActivity: ({ token }) =>
      token === "expired" ? { status: 401 } : { body: { items: [entry(1)] } },
    onAuth: ({ token }) => ({ type: token === "expired" ? "auth_error" : "authenticated" }),
  });
  await waitFor(() => h.transport("token_rejected").length === 2, "both transports to pause");
  assert.equal(h.requests.length, 2);
  await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS * 5));
  assert.equal(h.requests.length, 2);
  assert.equal(h.authFrames.length, 2);

  h.tokens = ["fresh", "expired"];
  await waitFor(() => h.events().length === 1 && h.transport("authenticated").length === 1, "recovery");
});

test("a good token refused twice during an outage is used again later", async (t) => {
  const inAnHour = Math.floor(Date.now() / 1000) + 3_600;
  let isDown = true;
  const h = await startHarness(t, {
    tokens: [fakeToken("good", inAnHour)],
    onActivity: () => (isDown ? { status: 401 } : { body: { items: [entry(1)] } }),
    listener: { refusedTokenRetryMs: 150 },
  });
  await waitFor(() => h.transport("token_rejected").length === 1, "REST to pause");
  assert.equal(h.requests.length, 2);
  isDown = false;
  await waitFor(() => h.events().length === 1, "recovery");
  const summary = await h.stop();
  assert.ok(Date.parse(summary.lastCompletePollAt) > Date.now() - 1_000);
});

test("an expired token that was refused is not tried again", () => {
  const expired = fakeToken("old", 1_000);
  const bearer = createBearerSource(() => [expired], { retryMs: 0 });
  for (let i = 0; i < 2; i += 1) bearer.refuse(expired);
  assert.equal(bearer.current(), null);
});

test("an open socket is sent the new token without reconnecting", async (t) => {
  const h = await startHarness(t, {
    tokens: ["first"],
    onActivity: () => ({ body: { items: [] } }),
    listener: { socketTiming: { pingMs: 20 } },
  });
  await waitFor(() => h.transport("authenticated").length === 1, "login");
  h.tokens = ["second"];
  await waitFor(() => h.transport("login_replaced").length === 1, "new login");
  assert.deepEqual(h.authFrames.map((frame) => [frame.token, frame.signalEvents]), [["first", true], ["second", true]]);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.transport("closed").length, 0);
});

test("a socket that does not answer the new token is replaced", async (t) => {
  const h = await startHarness(t, {
    tokens: ["first"],
    onActivity: () => ({ body: { items: [] } }),
    onAuth: () => (h.authFrames.length === 2 ? null : { type: "authenticated" }),
    listener: { socketTiming: { pingMs: 20, authTimeoutMs: 40 } },
  });
  await waitFor(() => h.transport("authenticated").length === 1, "login");
  h.tokens = ["second"];
  await waitFor(() => h.transport("authenticated").length === 2, "new connection");
  assert.equal(h.authFrames.at(-1).token, "second");
});

test("one stray 401 does not stop REST", async (t) => {
  let calls = 0;
  const h = await startHarness(t, {
    onActivity: () => ((calls += 1) % 2 ? { status: 401 } : { body: { items: [entry(1)] } }),
  });
  await waitFor(() => h.requests.length >= 8, "polling to continue");
  assert.equal(h.transport("token_rejected").length, 0);
});

test("a token refused by the socket keeps working on REST, and the reason is saved", async (t) => {
  const h = await startHarness(t, {
    tokens: ["secret-token"],
    onActivity: () => ({ body: { items: [entry(1)] } }),
    onAuth: ({ token }) => ({ type: "auth_error", message: `socket plan required for ${token}` }),
  });
  await waitFor(() => h.transport("token_rejected").length === 1, "socket to pause");
  await h.nextPolls(3);
  assert.match(h.transport("auth_error")[0].reason, /socket plan required/);
  assert.ok(!JSON.stringify(h.records()).includes("secret-token"));
  assert.ok(!h.logs.join().includes("secret-token"));
});

test("auth_required mid-session logs in again", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [] } }) });
  await waitFor(() => h.transport("authenticated").length === 1, "first login");
  h.push({ type: "auth_required" });
  await waitFor(() => h.transport("authenticated").length === 2, "second login");
});

test("a token with a line break is never used or written", async (t) => {
  const h = await startHarness(t, {
    tokens: ["broken-start\nbroken-end"],
    onActivity: () => ({ body: { items: [] } }),
  });
  await waitFor(() => h.records().length > 0, "a record");
  await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS * 3));
  assert.ok(!(JSON.stringify(h.records()) + h.logs.join()).includes("broken-"));
  assert.equal(h.requests.length + h.authFrames.length, 0);
});

test("the last good token is kept while .env cannot be read", () => {
  let isReadable = true;
  const bearer = createBearerSource(() => {
    if (!isReadable) throw new Error("EACCES");
    return ["good"];
  });
  assert.equal(bearer.current(), "good");
  isReadable = false;
  assert.equal(bearer.current(), "good");
});

test("an event with an unreadable time is saved without stopping the run", async (t) => {
  const badTime = 1_798_556_400_000_000_000;
  let items = [];
  const h = await startHarness(t, { onActivity: () => ({ body: { items } }) });
  await waitFor(() => h.transport("authenticated").length === 1, "login");
  h.push({ ...signalFrame(1), ts: badTime });
  items = [entry(2, { occurredAt: badTime })];
  await waitFor(() => h.events().length === 2, "both events");
  assert.ok(h.events().every((r) => r.lagMs === null));
  await h.nextPolls(1);
});

const coverageAfter = async (t, act, options = {}) => {
  const state = { items: [entry(1)] };
  const h = await startHarness(t, { onActivity: () => ({ body: { items: state.items } }), ...options });
  await waitFor(() => h.events().length === 1 && h.transport("authenticated").length === 1, "baseline");
  await h.nextPolls(1);
  await act(h, state);
  return (await h.stop()).liveCoverage;
};

test("coverage: an alert REST shows while the socket is connected is missing from the socket", async (t) => {
  const coverage = await coverageAfter(t, async (h, state) => {
    state.items = [entry(2), entry(1)];
    await waitFor(() => h.events().length === 2, "REST alert");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 0, restOnly: 1, wsOnly: 0, unknown: 0, noId: 0 });
});

test("coverage: an alert only the socket sends is missing from REST after a later poll", async (t) => {
  const coverage = await coverageAfter(t, async (h) => {
    h.push(signalFrame(2));
    await waitFor(() => h.events().length === 2, "socket alert");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 0, restOnly: 0, wsOnly: 1, unknown: 0, noId: 0 });
});

test("coverage: alerts that arrive while the socket is down are unknown", async (t) => {
  const coverage = await coverageAfter(t, async (h, state) => {
    h.acceptsSockets = false;
    h.sockets.at(-1).terminate();
    await waitFor(() => h.transport("closed").length > 0, "drop");
    state.items = [entry(3), entry(2), entry(1)];
    await waitFor(() => h.events().length === 3, "REST alerts");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 0, restOnly: 0, wsOnly: 0, unknown: 2, noId: 0 });
});

test("coverage: one last poll catches an alert the socket sent just before the end", async (t) => {
  const coverage = await coverageAfter(
    t,
    async (h, state) => {
      state.items = [entry(2), entry(1)];
      h.push(signalFrame(2));
      await waitFor(() => h.events().length === 2, "socket alert");
    },
    { listener: { pollMs: 200 } },
  );
  assert.equal(coverage.both, 1);
});

test("coverage: without any shared id, nothing is called missing", async (t) => {
  const coverage = await coverageAfter(t, async (h, state) => {
    state.items = [entry(2), entry(1)];
    h.push({ v: 1, event: "signal_received", data: { alertId: "other-scheme-2" } });
    h.push({ v: 1, event: "signal_received", data: { symbol: "XYZ" } });
    await waitFor(() => h.events().length === 4, "all events");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 0, restOnly: 0, wsOnly: 0, unknown: 2, noId: 1 });
});

test("coverage: a socket copy without an id is not blamed on the socket", async (t) => {
  const coverage = await coverageAfter(t, async (h, state) => {
    state.items = [entry(2), entry(1)];
    h.push({ v: 1, event: "signal_received", data: { symbol: "XYZ" } });
    await waitFor(() => h.events().length === 3, "both copies");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 0, restOnly: 0, wsOnly: 0, unknown: 1, noId: 1 });
});

test("coverage: one shared id does not prove that an alert without one is missing", async (t) => {
  const coverage = await coverageAfter(t, async (h, state) => {
    state.items = [entry(3), entry(2), entry(1)];
    h.push(signalFrame(2));
    h.push({ v: 1, event: "signal_received", data: { symbol: "XYZ" } });
    await waitFor(() => h.events().length === 5, "all copies");
    await h.nextPolls(2);
  });
  assert.deepEqual(coverage, { both: 1, restOnly: 0, wsOnly: 0, unknown: 1, noId: 1 });
});

test("coverage: an update that links two known alerts merges them", () => {
  const dedupe = createDedupe();
  dedupe.classify("rest", entry(1, { alertId: null }));
  dedupe.classify("ws", signalFrame(1));
  dedupe.classify("rest", entry(1));
  const { both, unknown } = dedupe.coverage();
  assert.deepEqual({ both, unknown }, { both: 1, unknown: 0 });
});

test("an alert that arrived before a late first poll is not backlog", async (t) => {
  let isUp = false;
  const h = await startHarness(t, {
    onActivity: () =>
      isUp
        ? { body: { items: [entry(2, { occurredAt: new Date(Date.now() + 5).toISOString() }), entry(1, { occurredAt: "2026-01-01T00:00:00Z" })] } }
        : { status: 503 },
  });
  await waitFor(() => h.transport("http_error").length > 1, "failed polls");
  isUp = true;
  await waitFor(() => h.events().length >= 2, "first good poll");
  assert.deepEqual(h.events().slice(0, 2).map((r) => r.backlog), [false, true]);
});

const HOUR_MS = 3_600_000;
const hoursAgo = (hours) => new Date(Date.now() - hours * HOUR_MS).toISOString();

test("history exposed when an item leaves the first page is not read or called live", async (t) => {
  const feed = pagedActivity(3);
  feed.items = Array.from({ length: 30 }, (_, i) => entry(i, { occurredAt: hoursAgo(i + 1) }));
  const h = await startHarness(t, { onActivity: feed.handler });
  await waitFor(() => h.events().length === 3, "baseline");
  feed.items = feed.items.slice(1);
  await h.nextPolls(4);
  assert.ok(h.events().every((r) => r.backlog && r.lagMs === null));
  assert.equal(h.events().length, 4);
  assert.ok(h.requests.every((r) => r.cursor === null));
});

test("a late first poll reads every page of alerts that arrived since the start", async (t) => {
  const feed = pagedActivity(2);
  const h = await startHarness(t, { onActivity: () => ({ status: 503 }) });
  await waitFor(() => h.transport("http_error").length > 0, "failed poll");
  const now = new Date().toISOString();
  feed.items = [5, 4, 3, 2, 1].map((id) => entry(id, { occurredAt: now }));
  feed.items.push(...[1, 2, 3, 4].map((id) => entry(`old-${id}`, { occurredAt: hoursAgo(id) })));
  h.onActivity = feed.handler;
  await waitFor(() => savedIds(h).size >= 5, "every live alert");
  await h.nextPolls(2);
  assert.equal(h.events().filter((r) => !r.backlog).length, 5);
  assert.ok(!savedIds(h).has("activity-old-2"));
});

test("a redirect is reported, not followed with the token", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ status: 302, headers: { location: "/api/broker-connections" } }),
  });
  await waitFor(() => h.transport("http_error").length > 1, "refused redirects");
  assert.equal(h.transport("http_error")[0].status, 302);
  assert.ok(h.requests.every((r) => r.path === "/api/activity"));
});

test("alerts that change state together keep reporting it", async (t) => {
  const states = ["queued", "sent", "accepted", "filled", "trimmed"];
  let step = 0;
  let last = "trimmed";
  const h = await startHarness(t, {
    onActivity: () => {
      const state = states[step] ?? last;
      step += 1;
      return { body: { items: [1, 2, 3, 4].map((id) => entry(id, { state, stage: `s-${state}` })) } };
    },
  });
  await waitFor(() => step > states.length, "steps");
  last = "exited";
  await waitFor(() => h.events().filter((r) => r.raw.state === "exited").length === 4, "exits");
  assert.deepEqual(h.events().at(-1).changedFields.sort(), ["stage", "state"]);
  assert.equal(h.transport("volatile_field").length, 0);
});

test("state is never ignored, however often it changes", () => {
  const dedupe = createDedupe();
  for (let poll = 0; poll < 50; poll += 1) {
    for (const id of [1, 2, 3, 4]) dedupe.classify("rest", entry(id, { state: `s${poll}`, ageMs: poll }));
    assert.ok(!dedupe.endPoll().includes("state"));
  }
  assert.deepEqual(dedupe.classify("rest", entry(1, { state: "exited", ageMs: 99 })).changedFields, ["state"]);
});

test("a varying field inside a list does not hide the rest of that list", () => {
  const dedupe = createDedupe();
  const item = (id, lastSeen, decision = "queued") => entry(id, { bots: [{ id: "a", lastSeen }, { id: "b", lastSeen, decision }] });
  for (let poll = 0; poll < 30; poll += 1) {
    for (const id of [1, 2, 3, 4]) dedupe.classify("rest", item(id, poll));
    dedupe.endPoll();
  }
  assert.equal(dedupe.classify("rest", item(1, 98)).status, "repeat");
  assert.deepEqual(dedupe.classify("rest", item(1, 99, "filled")).changedFields, ["bots[].decision"]);
});

test("updates caused by a varying field do not use up an item's limit", async (t) => {
  let tick = 0;
  let note = "a";
  const h = await startHarness(t, {
    onActivity: () => {
      tick += 1;
      return { body: { items: [1, 2, 3, 4].map((id) => entry(id, { ageMs: tick, note })) } };
    },
    listener: { maxUpdatesPerItem: 5 },
  });
  await waitFor(() => h.transport("volatile_field").length === 1, "volatile report");
  const saved = h.events().length;
  note = "b";
  await waitFor(() => h.events().length === saved + 4, "real updates");
  assert.deepEqual(h.events().at(-1).changedFields, ["note"]);
});

test("reordered or null-versus-absent fields are not updates, and real ones are named in full", () => {
  const dedupe = createDedupe();
  const item = entry(1, { counts: { filled: 0, queued: 1 }, bots: [{ id: "a" }, { id: "b" }], note: null });
  dedupe.classify("rest", item);
  const { note, ...withoutNote } = item;
  const shuffled = { ...withoutNote, counts: { queued: 1, filled: 0 }, bots: [{ id: "b" }, { id: "a" }] };
  assert.equal(dedupe.classify("rest", shuffled).status, "repeat");

  const update = dedupe.classify("rest", { ...item, counts: { filled: 1, queued: 1 } });
  assert.deepEqual(update.changedFields, ["counts.filled"]);
});

test("a field that changes on every poll is reported once, then ignored", async (t) => {
  let tick = 0;
  let state = "open";
  const h = await startHarness(t, {
    onActivity: () => {
      tick += 1;
      return { body: { items: [1, 2, 3, 4].map((id) => entry(id, { ageMs: tick, state: id === 1 ? state : "open" })) } };
    },
  });
  await waitFor(() => h.transport("volatile_field").length === 1, "volatile report");
  assert.equal(h.transport("volatile_field")[0].field, "ageMs");
  const saved = h.events().length;
  await h.nextPolls(5);
  assert.equal(h.events().length, saved);

  state = "closed";
  await waitFor(() => h.events().length === saved + 1, "the real update");
  assert.deepEqual(h.events().at(-1).changedFields, ["state"]);
});

test("one item cannot fill the file with updates", async (t) => {
  let tick = 0;
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [entry(1, { flips: (tick += 1) })] } }),
    listener: { maxUpdatesPerItem: 3 },
  });
  await waitFor(() => h.requests.length > 10, "many changes");
  const summary = await h.stop();
  assert.equal(h.events().filter((r) => r.status === "updated").length, 3);
  assert.equal(h.transport("update_limit_reached").length, 1);
  assert.ok(summary.events.updated > 3);
  assert.equal(summary.updatesByField.flips, summary.events.updated);
});

test("a final state is saved even when another field has used up the item's limit", async (t) => {
  let tick = 0;
  let state = "active";
  const h = await startHarness(t, {
    onActivity: () => {
      tick += 1;
      const steady = [2, 3, 4, 5].map((id) => entry(id));
      return { body: { items: [entry(1, { lastPrice: tick, state }), ...steady] } };
    },
    listener: { maxUpdatesPerItem: 3 },
  });
  await waitFor(() => h.transport("update_limit_reached").length === 1, "the limit");
  state = "exited";
  await waitFor(() => h.events().some((r) => r.raw.state === "exited"), "the final state");
});

test("the file shows the run was alive, with rate limits and clock offset", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ headers: { "ratelimit-remaining": "985", "ratelimit-policy": "1000;w=900" }, body: { activityEnabled: false, items: [] } }),
  });
  await waitFor(() => h.transport("poll").length > 2 && h.transport("authenticated").length === 1, "polls");
  await h.nextPolls(2);
  const [start] = h.records();
  assert.equal(start.kind, "started");
  assert.ok(start.runId);
  assert.ok(h.records().every((r) => r.runId === start.runId));
  const poll = h.transport("poll").at(-1);
  assert.equal(poll.activityEnabled, false);
  assert.deepEqual(poll.rateLimit, { "ratelimit-policy": "1000;w=900", "ratelimit-remaining": "985" });
  assert.equal(typeof poll.serverClockAheadMs, "number");
  assert.equal(poll.socketConnected, true);
  assert.ok(!h.logs.some((line) => line.startsWith("[rest] poll")), "routine polls stay off the console");
});

test("fills and exits are not saved, even when they carry a signal name", () => {
  for (const event of ["entry_filled", "tp_filled", "partial_exit", "closed"]) {
    assert.deepEqual(extractAlertEvents({ v: 1, event, data: { signalName: "Caller A", alertId: "a" } }), []);
  }
});

test("fills named by type are not saved either", () => {
  const signal = { signalName: "Caller A", alertId: "a" };
  for (const type of ["entry_filled", "exit_requested", "partial_exit", "sl_triggered", "tp_filled", "closed"]) {
    assert.deepEqual(extractAlertEvents({ type, ...signal }), []);
    assert.deepEqual(extractAlertEvents({ type: "event", event: type, data: signal }), []);
  }
  assert.equal(extractAlertEvents({ type: "event", event: "signal_received", data: signal }).length, 1);
});

test("signals sent as a bare array are saved, and unknown frames show nested field names only", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [] } }) });
  await waitFor(() => h.transport("authenticated").length === 1, "login");
  h.push([signalFrame(1), signalFrame(2)]);
  h.push({ type: "mystery", data: { amount: 987654, "trade-111": { size: 1 } } });
  await waitFor(() => h.events().length === 2 && h.transport("ignored_frame_type").length === 1, "frames");
  const written = JSON.stringify(h.records());
  assert.deepEqual(h.transport("ignored_frame_type")[0].fields, ["type", "data.amount", "data.<key>.size"]);
  assert.ok(!written.includes("987654") && !written.includes("trade-111"));
});

test("the first few frames of each other type are described by field name only", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [] } }) });
  await waitFor(() => h.transport("authenticated").length === 1, "login");
  for (const extra of [{}, { reason: "PLANTED" }, { XYZ: { size: 1 } }, { late: 1 }, { later: 1 }]) {
    h.push({ v: 1, event: "partial_exit", trade_id: "PLANTED", data: { quantity: 987123, ...extra } });
  }
  h.push({ type: "position_updates_batch", updates: [{ price: 987123 }, { price: 1, stop: 987123 }] });
  await waitFor(() => h.transport("ignored_frame_type").length === 4, "descriptions");
  const summary = await h.stop();

  const described = h.transport("ignored_frame_type");
  const exits = described.filter((r) => r.type === "partial_exit").map((r) => r.fields);
  const always = ["v", "event", "trade_id", "data.quantity"];
  assert.deepEqual(exits, [always, [...always, "data.reason"], [...always, "data.<key>.size"]]);
  assert.deepEqual(described.at(-1).fields, ["type", "updates.price", "updates.stop"]);
  assert.equal(summary.frameTypes.partial_exit, 5);
  assert.ok(!/PLANTED|987123|XYZ/.test(JSON.stringify(h.records()) + h.logs.join()));
});

test("only the app's own socket address may receive the token", () => {
  assert.equal(resolveWsUrl("wss://app.relaydesk.io:443/ws"), "wss://app.relaydesk.io/ws");
  for (const url of [
    "wss://auth.relaydesk.io/ws",
    "wss://relaydesk.io/ws",
    "wss://app.relaydesk.io:8443/ws",
    "wss://app.relaydesk.io.example.test/ws",
    "wss://app.relaydesk.io@example.test/ws",
  ]) {
    assert.throws(() => resolveWsUrl(url), /app\.relaydesk\.io/, url);
  }
});

test("a live run sends the token to no other host, even when called from code", async () => {
  const signal = AbortSignal.abort();
  const run = { live: true, readCandidates: () => ["fake"], log: () => {}, signal };
  await assert.rejects(runListener({ ...run, wsUrl: "wss://auth.example.test/ws" }), /RELAYDESK_WS_URL/);
  await assert.rejects(runListener({ ...run, baseUrl: "https://auth.example.test" }), /auth\.example\.test/);
});

test("waits out Retry-After when the socket upgrade is rate limited", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [] } }),
    onUpgrade: (socket) => {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n");
      return true;
    },
  });
  await waitFor(() => h.transport("upgrade_refused").length === 1, "refusal");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(h.upgrades, 1);
  assert.equal(h.transport("upgrade_refused")[0].status, 429);
});

const WEBHOOK_SECRET = "PLANTED-webhook_secret";

test("webhook URLs and credentials are never written or shown", async (t) => {
  const discord = `https://discord.com/api/webhooks/123/${WEBHOOK_SECRET}`;
  const item = entry(1, {
    discordWebhookUrl: `https://hooks.example.test/${WEBHOOK_SECRET}`,
    webhook: { id: WEBHOOK_SECRET, token: WEBHOOK_SECRET, alertId: "strat-kept" },
    webhookKind: "discord",
    signalName: `Caller ${discord}`,
    messagePreview: [
      `before (${discord}), after`,
      `https://ptb.discordapp.com/api/v10/webhooks/123/${WEBHOOK_SECRET}?wait=true`,
      `https:\\/\\/discord.com\\/api\\/webhooks\\/123\\/${WEBHOOK_SECRET}`,
      encodeURIComponent(discord),
      `https://app.relaydesk.io/api/webhook/${WEBHOOK_SECRET}`,
    ].join(" "),
  });
  const h = await startHarness(t, {
    listener: { pretty: true },
    onActivity: () => ({ body: { items: [item] } }),
  });
  await waitFor(() => h.events().length === 1 && h.transport("authenticated").length === 1, "backlog");
  h.push({ v: 1, event: "signal_received", data: { alertId: "strat-9", note: discord } });
  await waitFor(() => h.events().length === 2, "socket event");
  h.push({ type: "auth_error", message: `refused ${discord}` });
  await waitFor(() => h.transport("auth_error").length === 1, "refusal");
  await h.stop();

  const output = JSON.stringify(h.records()) + h.logs.join("\n");
  assert.ok(!output.includes(WEBHOOK_SECRET));
  const { raw } = h.events()[0];
  assert.equal(raw.webhookKind, "discord");
  assert.equal(raw.webhook.alertId, "strat-kept");
  assert.match(raw.messagePreview, /^before \(<webhook>\), after <webhook>/);
});

test("less usual webhook and token shapes are removed too", async (t) => {
  const url = `https://hooks.example.test/${WEBHOOK_SECRET}`;
  const discord = `https://discord.com/api/webhooks/1/${WEBHOOK_SECRET}`;
  const item = entry(1, {
    webhookKey: WEBHOOK_SECRET,
    webhookUrls: [url],
    hookUrl: url,
    webhook: url,
    webhookConfig: { config: { url }, kind: "discord" },
    [discord]: true,
    messagePreview: [
      `https://relaydesk.io/webhook?token=${WEBHOOK_SECRET}`,
      `https://app.relaydesk.io/api/hooks/${WEBHOOK_SECRET}`,
      `https://hooks.slack.com/services/T1/B1/${WEBHOOK_SECRET}`,
      encodeURIComponent(encodeURIComponent(discord)),
      `eyJhbGciOiJub25lIn0.${WEBHOOK_SECRET}.sig`,
    ].join(" "),
  });
  const h = await startHarness(t, {
    listener: { pretty: true },
    onActivity: () => ({ body: { items: [item] } }),
  });
  await waitFor(() => h.events().length === 1, "backlog");
  await h.stop();
  assert.ok(!(JSON.stringify(h.records()) + h.logs.join("\n")).includes(WEBHOOK_SECRET));
  assert.equal(h.events()[0].raw.webhookConfig.kind, "discord");
  assert.equal(h.events()[0].raw.signalName, "Caller A");
});

test("callouts written with @ and no spaces are saved unchanged", async (t) => {
  const messagePreview = "BTO XYZ 500c@1.25 exp 1/18, XYZ@250.50, 100P@0.45, avg@2.10";
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [entry(1, { messagePreview })] } }),
  });
  await waitFor(() => h.events().length === 1, "backlog");
  h.push({ v: 1, event: "signal_received", data: { alertId: "strat-9", messagePreview } });
  await waitFor(() => h.events().length === 2, "socket event");
  await h.stop();
  assert.equal(h.events()[0].raw.messagePreview, messagePreview);
  assert.equal(h.events()[1].raw.data.messagePreview, messagePreview);
});

test("only the owner can read the output file", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [entry(1)] } }) });
  await waitFor(() => h.events().length === 1, "a record");
  const [name] = readdirSync(h.outputDir);
  assert.equal(statSync(join(h.outputDir, name)).mode & 0o777, 0o600);
});

test("an output file left by an older version becomes private", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [] } }) });
  const [name] = readdirSync(h.outputDir);
  const path = join(h.outputDir, name);
  await h.stop();
  chmodSync(path, 0o644);
  const stop = new AbortController();
  stop.abort();
  await runListener({
    readCandidates: () => [],
    baseUrl: "http://127.0.0.1:9",
    wsUrl: "ws://127.0.0.1:9/ws",
    outputDir: h.outputDir,
    log: () => {},
    signal: stop.signal,
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a failed write does not end the run and is counted", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: { items: [entry(1)] } }) });
  await waitFor(() => h.events().length === 1, "backlog");
  rmSync(h.outputDir, { recursive: true });
  await h.nextPolls(3);
  const summary = await h.stop();
  assert.ok(summary.failedWrites >= 3);
  assert.equal(h.logs.filter((line) => line.includes("cannot write")).length, 1);
});

test("the socket waits before trying a refused token again", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [] } }),
    onAuth: () => (h.authFrames.length === 1 ? { type: "auth_error" } : { type: "authenticated" }),
    listener: { socketTiming: { minReconnectMs: 5, maxReconnectMs: 300 } },
  });
  await waitFor(() => h.transport("auth_error").length === 1, "refusal");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(h.authFrames.length, 1);
  await waitFor(() => h.transport("authenticated").length === 1, "second try");
});

test("RelayDesk is refused unless live mode is asked for", async () => {
  const stop = new AbortController();
  const outputDir = mkdtempSync(join(tmpdir(), "relaydesk-guard-"));
  const options = { readCandidates: () => ["fake"], outputDir, log: () => {}, signal: stop.signal };
  setTimeout(() => stop.abort(), 200);
  const local = "http://127.0.0.1:9";
  await assert.rejects(runListener(options), /live/);
  await assert.rejects(runListener({ ...options, baseUrl: local }), /live/);
  await assert.rejects(runListener({ ...options, wsUrl: "ws://127.0.0.1:9/ws" }), /live/);
  rmSync(outputDir, { recursive: true, force: true });

  const script = fileURLToPath(new URL("./listen-signals.mjs", import.meta.url));
  const cli = spawnSync(process.execPath, [script, "--duration", "1"], {
    env: { PATH: process.env.PATH, RELAYDESK_BEARER: "fake" },
    encoding: "utf8",
  });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /--live/);
});

test("waits out Retry-After on 429", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ status: 429, headers: { "retry-after": "60" } }),
  });
  await waitFor(() => h.transport("http_error").length === 1, "429 record");
  await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS * 5));
  assert.equal(h.requests.length, 1);
  assert.equal(h.transport("http_error")[0].status, 429);
});

test("reconnects after a drop and after a silent socket", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [] } }),
    answersPing: false,
    listener: { socketTiming: { pingMs: 20, silenceMs: 60 } },
  });
  await waitFor(() => h.authFrames.length === 1, "first connection");
  h.sockets[0].terminate();
  await waitFor(() => h.authFrames.length === 2, "reconnect after drop");
  await waitFor(() => h.authFrames.length === 3, "reconnect after silence");
});

test("gives up on a socket that never confirms auth", async (t) => {
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [] } }),
    onAuth: () => null,
    listener: { socketTiming: { authTimeoutMs: 30 } },
  });
  await waitFor(() => h.transport("auth_timeout").length === 1 && h.authFrames.length === 2, "auth retry");
});

test("reports a body it does not recognise instead of showing no alerts", async (t) => {
  const h = await startHarness(t, { onActivity: () => ({ body: "<!doctype html>" }) });
  await waitFor(() => h.transport("unrecognized_body").length > 0, "shape warning");
});
