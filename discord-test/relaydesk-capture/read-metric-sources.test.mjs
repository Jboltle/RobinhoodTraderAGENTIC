/** Runs the real script against a fake RelayDesk and a fake Google. Every value is invented. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./read-metric-sources.mjs", import.meta.url));
const REFRESH_TOKEN = "AMf-invented-refresh-token-000000";
const LOGIN_TOKEN = "eyJinvented.eyJsogin.token000000";
const PRIVATE = ["SECRET", REFRESH_TOKEN, LOGIN_TOKEN, "4321", "feed-", "listing-"];
const APPROVED_PATHS = ["/api/strategies", "/api/strategies/feed-busy/history-summary", "/api/community-bots/catalog"];

/** What the capture machine's firebase-auth.mjs does, for this script's purposes. */
const STAND_IN_AUTH = `export async function refreshIdToken(reason) {
  const res = await fetch("https://securetoken.googleapis.com/v1/token?key=x", { method: "POST", body: new URLSearchParams({ refresh_token: ${JSON.stringify(REFRESH_TOKEN)} }) });
  const data = JSON.parse(await res.text());
  if (!res.ok) throw new Error("Firebase refresh failed (" + res.status + "): " + data.error.message);
  console.log("[firebase] refreshed id token (" + reason + "), expires_in=" + data.expires_in);
  return data.id_token;
}`;

/** Sends both hosts to the fake server and refuses every other address. */
const preload = (port) => `const real = globalThis.fetch;
const hosts = { "app.relaydesk.io": "relaydesk", "securetoken.googleapis.com": "google" };
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.protocol !== "https:" || !hosts[url.hostname]) throw new Error("unexpected address");
  return real("http://127.0.0.1:${port}/" + hosts[url.hostname] + url.pathname + url.search, init);
};`;

const feed = (id, signals30d, extra = {}) => ({ id, name: "SECRETNAME", webhookKind: "exact_contract", signals30d, webhookToken: "SECRETHOOK", archivedAt: null, ...extra });
const REPLIES = {
  "/api/strategies": [feed("feed-quiet", 1), feed("feed-busy", 30), feed("feed-plain", 99, { webhookKind: "standard" }), feed("feed-old", 80, { archivedAt: "2026-01-01" })],
  "/api/strategies/feed-busy/history-summary": { asOf: "SECRETDATE", windowDays: 30, alerts: 4321, alertsTraded: 2, daily: [{ date: "2026-12-01", traded: 1 }] },
  "/api/community-bots/catalog": { listings: [{ id: "listing-a", name: "SECRETNAME", stopLossPercentage: 20, trackRecord: null }], nextCursor: "SECRETCURSOR", total: 12 },
  "/api/strategies/feed-busy/story": { name: "SECRETNAME", "SECRET NAME": 1, pageContent: { narrative: "SECRETTEXT", statCards: [{ metric: "win_rate", value: "4321" }, { metric: "SECRETMETRIC", value: "" }] } },
  "/api/community-bots/listings/listing-a/track-record": { records: [{ versionId: "SECRETID", totals: { trades: 5, wins: 0, netPnl: "4321.00" } }] },
};

async function setUp(t, { replies = {}, googleStatus = 200, ignored = true } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const [, host, path] = /^\/(google|relaydesk)(\/.*)$/.exec(req.url);
    requests.push({ host, path, method: req.method, authorization: req.headers.authorization, at: Date.now() });
    if (host === "google") {
      res.writeHead(googleStatus);
      return res.end(JSON.stringify(googleStatus === 200 ? { id_token: LOGIN_TOKEN, expires_in: "3600" } : { error: { message: "TOKEN_EXPIRED SECRET" } }));
    }
    const { status = 200, body = REPLIES[path] } = replies[path] ?? {};
    res.writeHead(body === undefined ? 404 : status);
    return res.end(typeof body === "string" ? body : JSON.stringify(body ?? "SECRET page"));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());

  const folder = mkdtempSync(join(tmpdir(), "metric-sources-"));
  execFileSync("git", ["init", "-q"], { cwd: folder });
  if (ignored) writeFileSync(join(folder, ".gitignore"), "out/\n.env\n");
  if (process.env.REAL_AUTH) {
    copyFileSync(process.env.REAL_AUTH, join(folder, "firebase-auth.mjs"));
    writeFileSync(join(folder, ".env"), `RELAYDESK_FIREBASE_REFRESH_TOKEN=${REFRESH_TOKEN}\n`);
  } else {
    writeFileSync(join(folder, "firebase-auth.mjs"), STAND_IN_AUTH);
  }
  const preloadPath = join(folder, "preload.mjs");
  writeFileSync(preloadPath, preload(server.address().port));

  const run = (...args) =>
    new Promise((done) => {
      const child = spawn(process.execPath, ["--import", preloadPath, SCRIPT, folder, ...args]);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (code) => done({ code, output }));
    });
  const relaydesk = () => requests.filter(({ host }) => host === "relaydesk");
  const files = () => (existsSync(join(folder, "out")) ? readdirSync(join(folder, "out")).map((name) => join(folder, "out", name)) : []);
  return { run, requests, relaydesk, files };
}

function assertPrivate(output) {
  for (const text of PRIVATE) assert.ok(!output.includes(text), `printed ${text}`);
}

test("asks for the three approved sources once each, by GET, at least a second apart", async (t) => {
  const { run, relaydesk, requests, files } = await setUp(t);
  const { code, output } = await run();

  assert.equal(code, 0, output);
  assert.deepEqual(relaydesk().map(({ path }) => path), APPROVED_PATHS);
  assert.ok(relaydesk().every(({ method, authorization }) => method === "GET" && authorization === `Bearer ${LOGIN_TOKEN}`));
  relaydesk().slice(1).forEach(({ at }, i) => assert.ok(at - relaydesk()[i].at >= 1000));
  assert.equal(requests.length, 4);

  assertPrivate(output);
  assert.match(output, /\.alerts {2}number: 1 of 1/);
  assert.match(output, /total it reports: 12/);
  assert.match(output, /possible result fields[^\n]*\n {4}\.listings\[\]\.trackRecord {2}0 of 1, 0\n/);

  assert.equal(files().length, 3);
  for (const path of files()) {
    const content = readFileSync(path, "utf8");
    assert.ok(!content.includes(LOGIN_TOKEN) && !content.includes(REFRESH_TOKEN) && !content.includes("SECRETHOOK"));
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test("a second run asks for nothing again, and extras are asked for only by name", async (t) => {
  const { run, requests, relaydesk } = await setUp(t);
  await run();
  const again = await run();
  assert.equal(requests.length, 4);
  assert.match(again.output, /RelayDesk requests made: 0/);

  const { output } = await run("--also", "story,track-record");
  assert.deepEqual(relaydesk().slice(3).map(({ path }) => path), ["/api/strategies/feed-busy/story", "/api/community-bots/listings/listing-a/track-record"]);
  assertPrivate(output);
  assert.match(output, /stat cards by metric: \{"win_rate":1,"other":1\}/);
  assert.match(output, /\.records\[\]\.totals\.netPnl {2}1 of 1, 1/);
  assert.match(output, /\.records\[\]\.totals\.wins {2}1 of 1, 0/);
});

for (const status of [401, 429]) {
  test(`stops after a ${status} without a retry`, async (t) => {
    const { run, relaydesk } = await setUp(t, { replies: { "/api/strategies": { status, body: { message: "SECRET" } } } });
    const { output } = await run();
    assert.equal(relaydesk().length, 1);
    assertPrivate(output);
  });
}

test("a refused or non-JSON answer is reported and not retried", async (t) => {
  const { run, relaydesk } = await setUp(t, { replies: { "/api/strategies": { status: 500, body: "<html>SECRET</html>" } } });
  const { output } = await run();
  assert.deepEqual(relaydesk().map(({ path }) => path), ["/api/strategies", "/api/community-bots/catalog"]);
  assert.match(output, /history: not requested, no usable id/);
  assertPrivate(output);
});

test("an id that could change the path is not used", async (t) => {
  const { run, relaydesk } = await setUp(t, { replies: { "/api/strategies": { body: [feed("../bots", 5)] } } });
  await run();
  assert.ok(relaydesk().every(({ path }) => !path.includes("bots/history") && !path.includes("..")));
  assert.equal(relaydesk().length, 2);
});

test("makes no RelayDesk request when the login fails, out/ is not ignored, or an option is unknown", async (t) => {
  const badLogin = await setUp(t, { googleStatus: 400 });
  const failed = await badLogin.run();
  assert.equal(failed.code, 1);
  assert.match(failed.output, /Login refresh failed \(400 TOKEN_EXPIRED\)/);
  assertPrivate(failed.output);

  const notIgnored = await setUp(t, { ignored: false });
  assert.equal((await notIgnored.run()).code, 1);
  const unknown = await setUp(t);
  assert.equal((await unknown.run("--also", "bots")).code, 1);

  assert.equal(badLogin.relaydesk().length + notIgnored.requests.length + unknown.requests.length, 0);
});
