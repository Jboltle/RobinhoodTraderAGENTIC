import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readEnv, resolveAccessToken } from "./firebase-auth.mjs";

const NOW = Date.UTC(2030, 0, 1);
const HOUR_MS = 60 * 60 * 1000;
const tokenExpiringIn = (ms) =>
  `header.${Buffer.from(JSON.stringify({ exp: (NOW + ms) / 1000 })).toString("base64url")}.signature`;
const VALID = tokenExpiringIn(HOUR_MS);
const EXPIRED = tokenExpiringIn(-HOUR_MS);
const REFRESHED = "invented-refreshed-token";
const REFRESH_CREDENTIALS = {
  RELAYDESK_FIREBASE_API_KEY: "invented-key",
  RELAYDESK_FIREBASE_REFRESH_TOKEN: "invented-refresh",
};

function fakeFirebase(respond = () => Response.json({ id_token: REFRESHED })) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), body: String(init.body), redirect: init.redirect });
    return respond();
  };
  return { requests, resolve: (env) => resolveAccessToken(env, { fetchImpl, now: NOW }) };
}

test("an expired bearer does not override a refreshed token", async () => {
  const { requests, resolve } = fakeFirebase();
  assert.equal(await resolve({ RELAYDESK_BEARER: EXPIRED, ...REFRESH_CREDENTIALS }), REFRESHED);
  assert.deepEqual(requests, [
    {
      url: "https://securetoken.googleapis.com/v1/token?key=invented-key",
      body: "grant_type=refresh_token&refresh_token=invented-refresh",
      redirect: "error",
    },
  ]);
});

test("a bearer that is about to expire, or does not say when, is refreshed", async () => {
  for (const bearer of [tokenExpiringIn(30_000), "invented-opaque-token"]) {
    assert.equal(await fakeFirebase().resolve({ RELAYDESK_BEARER: bearer, ...REFRESH_CREDENTIALS }), REFRESHED);
  }
});

test("a valid bearer is used without a refresh", async () => {
  const { requests, resolve } = fakeFirebase();
  assert.equal(await resolve({ RELAYDESK_BEARER: `Bearer ${VALID}`, ...REFRESH_CREDENTIALS }), VALID);
  assert.equal(requests.length, 0);
});

test("refreshing requires the API key from the environment", async () => {
  const { requests, resolve } = fakeFirebase();
  await assert.rejects(resolve({ RELAYDESK_FIREBASE_REFRESH_TOKEN: "invented-refresh" }), /RELAYDESK_FIREBASE_API_KEY/);
  assert.equal(requests.length, 0);
});

test("a token with a line break is refused without quoting it or sending anything", async () => {
  for (const name of ["RELAYDESK_BEARER", "RELAYDESK_FIREBASE_REFRESH_TOKEN"]) {
    const { requests, resolve } = fakeFirebase();
    await assert.rejects(resolve({ ...REFRESH_CREDENTIALS, [name]: "invented-start\ninvented-tail" }), ({ message }) => {
      assert.match(message, new RegExp(name));
      assert.doesNotMatch(message, /invented/);
      return true;
    });
    assert.equal(requests.length, 0);
  }
});

test("a refresh that never answers times out", async (t) => {
  const keepAlive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(keepAlive));
  const fetchImpl = (_url, { signal }) =>
    new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  await assert.rejects(resolveAccessToken(REFRESH_CREDENTIALS, { fetchImpl, now: NOW, timeoutMs: 20 }), /timeout/);
});

test("missing or expired credentials stop the run", async () => {
  await assert.rejects(fakeFirebase().resolve({}), /Set RELAYDESK_BEARER/);
  await assert.rejects(fakeFirebase().resolve({ RELAYDESK_BEARER: EXPIRED }), /has expired/);
});

test("a failed refresh is an error, not a fallback to the expired bearer", async () => {
  const { resolve } = fakeFirebase(() => Response.json({ error: { message: "TOKEN_EXPIRED" } }, { status: 400 }));
  await assert.rejects(resolve({ RELAYDESK_BEARER: EXPIRED, ...REFRESH_CREDENTIALS }), /400.*TOKEN_EXPIRED/);
});

test("a failed refresh does not print the credentials it quotes", async () => {
  for (const message of ["bad invented-refresh", "key invented-key not valid", "next=invented%2Drefresh invented-refresh"]) {
    const { resolve } = fakeFirebase(() => Response.json({ error: { message } }, { status: 400 }));
    await assert.rejects(resolve(REFRESH_CREDENTIALS), (err) => {
      assert.doesNotMatch(err.message, /invented-(?:refresh|key)/);
      return true;
    });
  }
});

test("shell values win over .env, which wins over secrets.env", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relaydesk-env-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, ".env"), "A=file\nB='file'\nC=\n");
  writeFileSync(join(dir, "secrets.env"), "B=secrets\nC=secrets\n");
  assert.deepEqual(readEnv(dir, { A: "shell" }), { A: "shell", B: "file", C: "secrets" });
});
