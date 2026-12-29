import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { WebSocketServer } from "ws";

import {
  activityItems,
  createDedupe,
  extractAlertEvents,
  occurredAtMs,
  readBearers,
  resolveWsUrl,
  runListener,
  summarizeEvent,
} from "./listen-signals.mjs";

const FAST_POLL_MS = 20;
const WAIT_LIMIT_MS = 3_000;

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

const fakeToken = (name, expSeconds) =>
  `${name}.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.sig`;

async function waitFor(condition, description) {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Fake RelayDesk plus a running listener. Handlers may be swapped mid-test. */
async function startHarness(t, { onActivity, onAuth, tokens = ["good"], listener = {} }) {
  const outputDir = mkdtempSync(join(tmpdir(), "relaydesk-listen-"));
  const harness = { requests: [], authFrames: [], sockets: [], tokens, onActivity, logs: [] };

  const http = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const token = req.headers.authorization?.replace("Bearer ", "");
    // Editors and cloud VMs probe newly opened local ports; those are not the listener.
    if (!token) return res.writeHead(401).end();
    harness.requests.push({ method: req.method, path: url.pathname, cursor: url.searchParams.get("cursor"), token });
    const { status = 200, headers = {}, body } = harness.onActivity({ cursor: url.searchParams.get("cursor"), token });
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket) => {
    harness.sockets.push(socket);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type !== "auth") return;
      harness.authFrames.push(frame);
      const reply = onAuth ? onAuth(frame) : { type: "authenticated" };
      if (reply) socket.send(JSON.stringify(reply));
    });
  });

  harness.records = () =>
    readdirSync(outputDir).flatMap((name) =>
      readFileSync(join(outputDir, name), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
    );
  harness.events = () => harness.records().filter((r) => r.record === "event");
  harness.transport = (kind) => harness.records().filter((r) => r.kind === kind);
  harness.push = (frame) => harness.sockets.at(-1).send(JSON.stringify(frame));

  const stop = new AbortController();
  const { port } = http.address();
  const running = runListener({
    readCandidates: () => harness.tokens,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    outputDir,
    pollMs: FAST_POLL_MS,
    tokenRecheckMs: FAST_POLL_MS,
    log: (line) => harness.logs.push(line),
    signal: stop.signal,
    ...listener,
    socketTiming: { minReconnectMs: 10, maxReconnectMs: 40, ...listener.socketTiming },
  });
  harness.stop = () => {
    stop.abort();
    return running;
  };
  t.after(async () => {
    await harness.stop();
    for (const socket of wss.clients) socket.terminate();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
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
  assert.deepEqual(dedupe.coverage(), { restOnly: 0, wsOnly: 0, both: 1 });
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
  assert.deepEqual(dedupe.coverage(), { restOnly: 1, wsOnly: 0, both: 0 });
});

test("an item that gains its alertId in an update links to the socket copy", () => {
  const dedupe = createDedupe();
  dedupe.classify("rest", entry(1, { alertId: null }));
  dedupe.classify("rest", entry(1));
  assert.equal(dedupe.classify("ws", signalFrame(1)).status, "duplicate");
  assert.deepEqual(dedupe.coverage(), { restOnly: 0, wsOnly: 0, both: 1 });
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
  const expected = Date.parse("2026-12-29T15:00:00Z");
  assert.equal(occurredAtMs({ createdAt: "2026-12-29T15:00:00Z" }), expected);
  assert.equal(occurredAtMs({ ts: expected / 1000 }), expected);
  assert.equal(occurredAtMs({ ts: expected }), expected);
  assert.equal(occurredAtMs({ createdAt: "soon" }), null);
  assert.equal(occurredAtMs({}), null);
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
  assert.equal(resolveWsUrl("wss://live.relaydesk.io/x"), "wss://live.relaydesk.io/x");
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
  h.push({ type: "position_updates_batch", updates: [{ secretBalance: 123 }] });
  items = [entry(2), entry(1)];
  await waitFor(() => h.events().length === 3, "REST copy");
  const summary = await h.stop();

  assert.deepEqual(
    h.events().map((r) => [r.source, r.status, r.backlog]),
    [["rest", "new", true], ["ws", "new", false], ["rest", "duplicate", false]],
  );
  assert.deepEqual(h.events()[2].raw, entry(2));
  assert.deepEqual(summary.liveCoverage, { restOnly: 0, wsOnly: 0, both: 1 });
  assert.deepEqual(h.authFrames[0], { type: "auth", token: "good", signalEvents: true });
  assert.ok(h.requests.every((r) => r.method === "GET" && r.path === "/api/activity"));

  const written = JSON.stringify(h.records()) + h.logs.join("\n");
  assert.ok(!written.includes("secretBalance"), "account frames must not be written");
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

test("reports a gap it could not fill", async (t) => {
  let isFlooded = false;
  let next = 100;
  const h = await startHarness(t, {
    onActivity: () => ({ body: { items: [entry(isFlooded ? next++ : 1)], nextCursor: "more" } }),
  });
  await waitFor(() => h.events().length === 1, "baseline");
  isFlooded = true;
  await waitFor(() => h.transport("possible_gap").length > 0, "gap report");
  assert.equal(h.transport("possible_gap")[0].catchUpPagesRead, 5);
});

test("a rejected token stops both transports until a new one appears", async (t) => {
  const h = await startHarness(t, {
    tokens: ["expired"],
    onActivity: ({ token }) =>
      token === "expired" ? { status: 401 } : { body: { items: [entry(1)] } },
    onAuth: ({ token }) => ({ type: token === "expired" ? "auth_error" : "authenticated" }),
  });
  await waitFor(() => h.transport("token_rejected").length === 1, "rejection");
  const requestsAtRejection = h.requests.length;
  await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS * 5));
  assert.equal(h.requests.length, requestsAtRejection);

  h.tokens = ["fresh", "expired"];
  await waitFor(() => h.events().length === 1 && h.transport("authenticated").length === 1, "recovery");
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
