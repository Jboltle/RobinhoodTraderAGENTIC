import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { WebSocketServer } from "ws";

import { getFromRelayDesk, RELAYDESK_ORIGIN, resolveAllowedUrl, resolveSocketUrl } from "./access-policy.mjs";
import { captureEndpoints, captureRest, captureWebSocket } from "./capture-api-endpoints.mjs";

const TOKEN = "invented-token";
const [NEWEST, OLDER, OLDEST] = ["/api/activity", "/api/activity?cursor=older", "/api/activity?cursor=oldest"];

function recordingFetch() {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? "GET", init });
    return Response.json({ items: [], email: "invented.person@example.test" });
  };
  return { requests, fetchImpl };
}

function assertAllAllowed(requests) {
  assert.ok(requests.length > 0);
  for (const { url, method } of requests) {
    assert.equal(method, "GET");
    assert.doesNotThrow(() => resolveAllowedUrl(url));
  }
}

test("allows the reads in ACCESS-POLICY.md", () => {
  for (const path of ["/api/activity", "/api/activity?cursor=invented"]) {
    assert.equal(resolveAllowedUrl(path).href, RELAYDESK_ORIGIN + path);
  }
});

test("refuses other paths and other hosts", () => {
  for (const path of [
    "/api/strategies",
    "/api/strategies/invented-1/history-summary",
    "/api/strategies/invented-1/story",
    "/api/community-bots/catalog",
    "/api/signals/invented-1/history",
    "/api/activity/summary",
    "/api/trades?limit=30",
    "/api/profile",
    "/api/bots",
    "/api/discord/identity",
    "/api/partner-access",
    "/api/partner-access/verify",
    "/api/bots/trade-summaries",
    "/api/community-bots/installed-overview",
    "/api/broker-connections",
    "/api/activity/../broker-connections",
    "/api/activity?action=delete",
    "/api/activity?limit=100000",
    "/api/activity/%2e%2e/broker-connections",
    "/ingest/e",
    "https://relaydesk.example.test/api/activity",
    "//relaydesk.example.test/api/activity",
    "http://app.relaydesk.io/api/activity",
  ]) {
    assert.throws(() => resolveAllowedUrl(path), /allowlist/, path);
  }
});

test("a refused path is never requested", async () => {
  const { requests, fetchImpl } = recordingFetch();
  await assert.rejects(getFromRelayDesk("/api/broker-connections", { token: TOKEN, fetchImpl }), /allowlist/);
  assert.equal(requests.length, 0);
});

test("requests are GETs that do not follow redirects off the allowlist", async () => {
  const { requests, fetchImpl } = recordingFetch();
  await getFromRelayDesk(NEWEST, { token: TOKEN, fetchImpl });
  assertAllAllowed(requests);
  assert.equal(requests[0].init.redirect, "manual");
});

test("the REST capture stays on the allowlist and redacts what it saves", async () => {
  const { requests, fetchImpl } = recordingFetch();
  const report = await captureRest({ token: TOKEN, fetchImpl });
  assertAllAllowed(requests);
  assert.equal(Object.values(report.endpoints).filter(({ status }) => status === 200).length, requests.length);
  assert.doesNotMatch(JSON.stringify(report), /invented\.person|invented-token/);
});

test("one endpoint that never answers does not lose the others", async (t) => {
  const keepAlive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(keepAlive));
  const fetchImpl = async (url, { signal }) =>
    url.href.endsWith(NEWEST)
      ? new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
      : Response.json({ ok: true });
  const endpoints = await captureEndpoints([NEWEST, OLDER], { token: TOKEN, fetchImpl, timeoutMs: 20 });
  assert.match(endpoints[NEWEST].error, /timeout/);
  assert.equal(endpoints[OLDER].status, 200);
});

test("the token never reaches the results, even when a response or error repeats it", async () => {
  const replies = {
    [NEWEST]: () => new Response(`bad header authorization: Bearer ${TOKEN}`, { status: 400 }),
    [OLDER]: () => Response.json({ note: `you sent ${TOKEN}` }),
    [OLDEST]: () => Promise.reject(new TypeError(`"Bearer ${TOKEN}" is an invalid header value.`)),
  };
  const endpoints = await captureEndpoints(Object.keys(replies), {
    token: TOKEN,
    fetchImpl: async (url) => replies[url.pathname + url.search](),
  });
  assert.doesNotMatch(JSON.stringify(endpoints), /invented-token/);
});

test("a token repeated in a header, encoded or cut short is removed too", async () => {
  const [header, payload, signature] = ["eyJhbGciOiJub25lIn0", "eyJzdWIiOiJpbnZlbnRlZCBwZXJzb24ifQ", "invented-signature-value"];
  const token = [header, payload, signature].join(".");
  const replies = {
    [NEWEST]: () => new Response("{}", { headers: { "content-type": `text/plain; t=${token}` } }),
    [OLDER]: () => new Response(`next=${token.replaceAll(".", "%252E")}`),
    [OLDEST]: () => new Response(`next=${header}%252E${payload.slice(0, 20)}…`),
  };
  const endpoints = await captureEndpoints(Object.keys(replies), { token, fetchImpl: async (url) => replies[url.pathname + url.search]() });
  const saved = JSON.stringify(endpoints);
  for (const secret of [payload.slice(0, 20), signature]) assert.ok(!saved.includes(secret), `${secret} left in ${saved}`);
  assert.match(endpoints[NEWEST].headers["content-type"], /^text\/plain/);
});

test("a badly pasted token is not printed", () => {
  for (const script of ["capture-api-endpoints.mjs", "poll-activity.mjs"]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
      env: { ...process.env, RELAYDESK_BEARER: "invented-start\ninvented-tail" },
      encoding: "utf8",
    });
    assert.equal(status, 1, script);
    assert.doesNotMatch(stdout + stderr, /invented-(start|tail)/, script);
    assert.match(stderr, /RELAYDESK_BEARER/, script);
  }
});

/** The two IndexedDB calls the dump makes, over the records Firebase would have stored. */
function fakeFirebaseStorage(records) {
  const respond = (result) => {
    const request = { result };
    queueMicrotask(() => request.onsuccess());
    return request;
  };
  const store = { getAll: () => respond(records) };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({ objectStore: () => store }),
    close() {},
  };
  return { open: () => respond(db) };
}

test("the pasted console dump signs in with the page's token, stays on the allowlist and hides the token", async () => {
  const { requests, fetchImpl } = recordingFetch();
  const printed = [];
  const source = readFileSync(new URL("browser-console-dump.js", import.meta.url), "utf8");
  await runInNewContext(source, {
    location: { origin: RELAYDESK_ORIGIN },
    fetch: async (url, init) => {
      await fetchImpl(url, init);
      return Response.json({ echoed: init.headers.authorization });
    },
    indexedDB: fakeFirebaseStorage([{ value: { stsTokenManager: { accessToken: TOKEN } } }]),
    AbortSignal,
    console: { log: (line) => printed.push(line) },
  });
  assertAllAllowed(requests);
  assert.ok(requests.every(({ init }) => init.headers.authorization === `Bearer ${TOKEN}`));
  assert.ok(requests.every(({ init }) => init.redirect === "manual"));
  assert.doesNotMatch(printed.join(), /invented-token/);
});

test("the socket sample signs in with a message, as the app does, and hides the token", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const upgradeHeaders = [];
  server.on("connection", (socket, { headers }) => {
    upgradeHeaders.push(headers);
    socket.on("message", (data) => {
      const { type, token, signalEvents } = JSON.parse(data);
      if (type !== "auth" || token !== TOKEN || !signalEvents) return;
      socket.send(JSON.stringify({ type: "authenticated", echo: TOKEN }));
      socket.send(JSON.stringify({ type: "signal_received", symbol: "ZZZZ" }));
    });
  });
  const { frames } = await captureWebSocket({
    wsUrl: `ws://127.0.0.1:${server.address().port}/ws`,
    token: TOKEN,
    seconds: 0.5,
  });
  assert.match(JSON.stringify(frames), /signal_received.*ZZZZ/);
  assert.doesNotMatch(JSON.stringify(frames), /invented-token/);
  assert.equal(upgradeHeaders[0].authorization, undefined);
});

test("the token is only sent to the app's own socket", () => {
  assert.equal(resolveSocketUrl("wss://app.relaydesk.io/ws"), "wss://app.relaydesk.io/ws");
  assert.equal(resolveSocketUrl("wss://app.relaydesk.io:443/ws"), "wss://app.relaydesk.io/ws");
  for (const url of [
    "ws://app.relaydesk.io/ws",
    "wss://relaydesk.io/ws",
    "wss://auth.relaydesk.io/anything",
    "wss://help.relaydesk.io/ws",
    "wss://a.app.relaydesk.io/ws",
    "wss://app.relaydesk.io:1/ws",
    "wss://app.relaydesk.io:8443/ws",
    "wss://app.relaydesk.io.example.test/ws",
    "wss://app.relaydesk.io@example.test/ws",
    "wss://notrelaydesk.io/ws",
  ]) {
    assert.throws(() => resolveSocketUrl(url), /wss:\/\/app\.relaydesk\.io/, url);
  }
});
