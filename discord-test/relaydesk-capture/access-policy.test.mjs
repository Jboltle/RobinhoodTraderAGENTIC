import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { getFromRelayDesk, RELAYDESK_ORIGIN, resolveAllowedUrl, resolveSocketUrl } from "./access-policy.mjs";
import { captureRest } from "./capture-api-endpoints.mjs";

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

test("the pasted console dump stays on the allowlist", async () => {
  const { requests, fetchImpl } = recordingFetch();
  const source = readFileSync(new URL("browser-console-dump.js", import.meta.url), "utf8");
  await runInNewContext(source, {
    location: { origin: RELAYDESK_ORIGIN },
    fetch: fetchImpl,
    console: { log() {} },
  });
  assertAllAllowed(requests);
});

test("the token is only sent to a RelayDesk socket over TLS", () => {
  assert.equal(resolveSocketUrl("wss://app.relaydesk.io/ws"), "wss://app.relaydesk.io/ws");
  for (const url of ["ws://app.relaydesk.io/ws", "wss://relaydesk.io.example.test/ws", "wss://notrelaydesk.io/ws"]) {
    assert.throws(() => resolveSocketUrl(url), /wss:\/\/ URL on relaydesk\.io/, url);
  }
});
