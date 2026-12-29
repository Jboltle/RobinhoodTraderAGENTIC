/**
 * Runs the pasted script in real Chrome, because a fake `fetch` does not follow
 * redirects. Every host name resolves to a stand-in server on this machine.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { chromium } from "playwright";

import { RELAYDESK_ORIGIN, resolveAllowedUrl } from "./access-policy.mjs";

const SCRIPT = readFileSync(new URL("browser-console-dump.js", import.meta.url), "utf8");
const SETTLE_LIMIT_MS = 5_000;
/** Shorter pieces of a token also occur by chance. */
const LEAK_CHARS = 16;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const randomLooking = (length) => Array.from({ length }, (_, i) => ((i * 7919 + 13) % 36).toString(36)).join("");
const TOKEN = [
  encode({ alg: "none", kid: randomLooking(30) }),
  encode({ sub: "invented", pad: randomLooking(600) }),
  randomLooking(340).toUpperCase(),
].join(".");
const REFRESH_TOKEN = "invented-refresh-token";
const BROKER_BODY = "invented-broker-account";

let browser;
let server;
let skipReason;
let requests = [];
let answerBots;

const answerJson = (res, body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
const answerText = (res, body) => res.writeHead(400, { "content-type": "text/plain" }).end(body);

function serve(req, res) {
  if (req.url === "/page") return res.writeHead(200, { "content-type": "text/html" }).end("<title>stand-in</title>");
  if (!/^\/(?:api|elsewhere)/.test(req.url)) return res.writeHead(404).end();
  requests.push({ url: `https://${req.headers.host}${req.url}`, authorization: req.headers.authorization });
  if (req.url === "/api/bots") return answerBots(res);
  return answerJson(res, req.url === "/api/broker-connections" ? { account: BROKER_BODY } : { ok: true });
}

function createCertificate() {
  const dir = mkdtempSync(join(tmpdir(), "console-dump-"));
  const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(dir, name));
  const subject = ["-nodes", "-subj", "/CN=stand-in", "-days", "1"];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, ...subject], { stdio: "ignore" });
  const pair = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(dir, { recursive: true });
  return pair;
}

before(async () => {
  server = createServer(createCertificate(), serve);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    browser = await chromium.launch({
      channel: "chrome",
      args: ["--ignore-certificate-errors", `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`],
    });
  } catch (err) {
    if (!/is not found/.test(err.message)) throw err;
    skipReason = "Chrome is not installed";
  }
});

after(async () => {
  await browser?.close();
  server.closeAllConnections();
  server.close();
});

/** Runs in the page: signs in the way Firebase would, or leaves its database without a store. */
async function plantFirebaseLogin({ accessToken, refreshToken, hasStore }) {
  const db = await new Promise((resolve) => {
    const opening = indexedDB.open("firebaseLocalStorageDb", 1);
    opening.onupgradeneeded = () => {
      if (hasStore) opening.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
    };
    opening.onsuccess = () => resolve(opening.result);
  });
  if (hasStore) {
    await new Promise((resolve) => {
      const transaction = db.transaction("firebaseLocalStorage", "readwrite");
      transaction.oncomplete = resolve;
      transaction
        .objectStore("firebaseLocalStorage")
        .put({ fbase_key: "invented", value: { stsTokenManager: { accessToken, refreshToken } } });
    });
  }
  db.close();
}

/** DevTools takes `copy` away once the pasted line has run as far as its first `await`. */
const PASTED = `(() => { const running = ${SCRIPT} delete window.copy; return running; })()`;

async function pasteScript({ origin = RELAYDESK_ORIGIN, hasStore = true, bots = (res) => answerJson(res, []) } = {}) {
  requests = [];
  answerBots = bots;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    const output = [];
    const copied = [];
    page.on("console", (message) => output.push(message.text()));
    await page.goto(`${origin}/page`);
    await page.evaluate(plantFirebaseLogin, { accessToken: TOKEN, refreshToken: REFRESH_TOKEN, hasStore });
    await page.exposeFunction("copy", (text) => void copied.push(text));

    const settled = page.evaluate(PASTED).then(
      (result) => ({ result }),
      (err) => ({ error: err.message }),
    );
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, SETTLE_LIMIT_MS, { error: "never settled" });
    });
    const { result, error } = await Promise.race([settled, limit]);
    clearTimeout(timer);
    return { result, error, copied, output: [...output, ...copied, JSON.stringify(result), error].join("\n") };
  } finally {
    await context.close();
  }
}

function assertNoTokenPiece(output) {
  for (let i = 0; i + LEAK_CHARS <= TOKEN.length; i++) {
    assert.ok(!output.includes(TOKEN.slice(i, i + LEAK_CHARS)), `token characters from ${i} are in the output`);
  }
  assert.ok(!output.includes(REFRESH_TOKEN));
}

const browserTest = (name, run) => test(name, async (t) => (skipReason ? t.skip(skipReason) : run(t)));

browserTest("reads only the allowed paths, signed in, and hides the token", async () => {
  const { result, copied, output } = await pasteScript({ bots: (res) => answerJson(res, [{ name: "Invented Bot" }]) });
  assert.equal(requests.length, 5);
  for (const { url, authorization } of requests) {
    assert.doesNotThrow(() => resolveAllowedUrl(url));
    assert.equal(authorization, `Bearer ${TOKEN}`);
  }
  assert.deepEqual(result.endpoints["/api/bots"], { status: 200, body: [{ name: "Invented Bot" }] });
  assert.deepEqual(copied.map((text) => JSON.parse(text)), [result]);
  assertNoTokenPiece(output);
});

browserTest("does not follow redirects, on the same site or to another one", async () => {
  for (const location of ["/api/broker-connections", "https://help.relaydesk.io/elsewhere", "https://example.test/elsewhere"]) {
    const { result, output } = await pasteScript({ bots: (res) => res.writeHead(302, { location }).end() });
    assert.equal(requests.length, 5, `followed a redirect to ${location}`);
    assert.ok(!output.includes(BROKER_BODY));
    assert.match(result.endpoints["/api/bots"].error, /redirect/i);
    assert.equal(result.endpoints["/api/profile"].status, 200);
  }
});

browserTest("hides a token the server repeats, whole, cut or encoded", async () => {
  const [header, payload, signature] = TOKEN.split(".");
  const replies = {
    "in JSON": (res) => answerJson(res, { message: `bad Bearer ${TOKEN}`, [TOKEN]: 1 }),
    "across the length limit": (res) => answerText(res, `${"x".repeat(1_100)} Bearer ${TOKEN}`),
    "cut by the server": (res) => answerText(res, `bad ${TOKEN.slice(0, 400)}…`),
    "percent-encoded": (res) => answerText(res, `next=${TOKEN.replaceAll(".", "%2E")}`),
    "percent-encoded in lower case": (res) => answerText(res, `next=${TOKEN.replaceAll(".", "%2e")}`),
    "percent-encoded twice": (res) => answerText(res, `next=${TOKEN.replaceAll(".", "%252E")}`),
    "percent-encoded and cut": (res) => answerText(res, `next=${header}%252E${payload.slice(0, 200)}`),
    "with JSON escapes": (res) => res.writeHead(200).end(`{"message":"${TOKEN.replaceAll(".", "\\u002e")}"}`),
    "wrapped over lines": (res) => answerJson(res, { message: TOKEN.match(/.{1,76}/g).join("\n") }),
    "without its header": (res) => answerJson(res, { payload, signature }),
  };
  for (const [name, bots] of Object.entries(replies)) {
    const { error, output } = await pasteScript({ bots });
    assert.equal(error, undefined, name);
    assert.doesNotThrow(() => assertNoTokenPiece(output), name);
  }
});

browserTest("refuses to run on any other site, even one with a Firebase login", async () => {
  for (const origin of ["https://example.test", "https://help.relaydesk.io", "https://app.relaydesk.io.example.test"]) {
    const { error, output } = await pasteScript({ origin });
    assert.match(error, /app\.relaydesk\.io/, origin);
    assert.equal(requests.length, 0);
    assertNoTokenPiece(output);
  }
});

browserTest("stops when Firebase's database has no store", async () => {
  const { error } = await pasteScript({ hasStore: false });
  assert.match(error, /Sign in first/);
  assert.equal(requests.length, 0);
});
