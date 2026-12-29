import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { getFromRelayDesk, RELAYDESK_ORIGIN, resolveAllowedUrl, resolveSocketUrl } from "./access-policy.mjs";
import { captureEndpoints, captureRest } from "./capture-api-endpoints.mjs";

const TOKEN = "invented-token";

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
  for (const path of [
    "/api/activity",
    "/api/activity?cursor=invented",
    "/api/activity/summary",
    "/api/trades?limit=30",
    "/api/profile",
    "/api/bots",
    "/api/signals/invented-1/history",
  ]) {
    assert.equal(resolveAllowedUrl(path).href, RELAYDESK_ORIGIN + path);
  }
});

test("refuses other paths and other hosts", () => {
  for (const path of [
    "/api/discord/identity",
    "/api/partner-access",
    "/api/partner-access/verify",
    "/api/bots/trade-summaries",
    "/api/community-bots/installed-overview",
    "/api/broker-connections",
    "/api/activity/../broker-connections",
    "/api/bots?action=delete",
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
  await getFromRelayDesk("/api/bots", { token: TOKEN, fetchImpl });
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
    url.pathname === "/api/bots"
      ? new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
      : Response.json({ ok: true });
  const endpoints = await captureEndpoints(["/api/bots", "/api/profile"], { token: TOKEN, fetchImpl, timeoutMs: 20 });
  assert.match(endpoints["/api/bots"].error, /timeout/);
  assert.equal(endpoints["/api/profile"].status, 200);
});

test("the token never reaches the results, even when a response or error repeats it", async () => {
  const replies = {
    "/api/bots": () => new Response(`bad header authorization: Bearer ${TOKEN}`, { status: 400 }),
    "/api/profile": () => Response.json({ note: `you sent ${TOKEN}` }),
    "/api/activity": () => Promise.reject(new TypeError(`"Bearer ${TOKEN}" is an invalid header value.`)),
  };
  const endpoints = await captureEndpoints(Object.keys(replies), {
    token: TOKEN,
    fetchImpl: async (url) => replies[url.pathname](),
  });
  assert.doesNotMatch(JSON.stringify(endpoints), /invented-token/);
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
  return { open: () => respond({ transaction: () => ({ objectStore: () => store }), close() {} }) };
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
  assert.doesNotMatch(printed.join(), /invented-token/);
});

test("the token is only sent to a RelayDesk socket over TLS", () => {
  assert.equal(resolveSocketUrl("wss://app.relaydesk.io/ws"), "wss://app.relaydesk.io/ws");
  for (const url of ["ws://app.relaydesk.io/ws", "wss://relaydesk.io.example.test/ws", "wss://notrelaydesk.io/ws"]) {
    assert.throws(() => resolveSocketUrl(url), /wss:\/\/ URL on relaydesk\.io/, url);
  }
});
