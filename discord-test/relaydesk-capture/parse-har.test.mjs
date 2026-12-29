import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { summarizeHar } from "./parse-har.mjs";

const SCRIPT = fileURLToPath(new URL("parse-har.mjs", import.meta.url));
const OUTPUT_NAME = `relaydesk-signals-test-${process.pid}.json`;
const OUTPUT_PATH = fileURLToPath(new URL(`out/${OUTPUT_NAME}`, import.meta.url));

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ID_TOKEN = `${encode({ alg: "none" })}.${encode({ sub: "invented" })}.inventedsignature`;
const OPAQUE = "invented-opaque-value";
const EMAIL = "invented.person@example.test";
const SECRETS = [ID_TOKEN, "inventedsignature", OPAQUE, EMAIL];

const apiEntry = (path, content) => ({
  request: { method: "GET", url: `https://app.relaydesk.io${path}` },
  response: { status: 200, content: { mimeType: "application/json", ...content } },
});

const HAR = {
  log: {
    entries: [
      apiEntry(`/api/activity?token=${OPAQUE}`, { text: JSON.stringify({ items: [{ symbol: "ZZZZ" }] }) }),
      apiEntry("/api/discord/identity", { text: JSON.stringify({ email: EMAIL }) }),
      apiEntry("/api/bots", {
        encoding: "base64",
        text: Buffer.from(JSON.stringify({ owner: EMAIL, bots: ["Invented Bot"] })).toString("base64"),
      }),
      // A body cut off inside a value, long enough to be truncated again.
      apiEntry("/api/trades", { text: `{"pad":"${"x".repeat(3_970)}","token":"${OPAQUE}` }),
      {
        _resourceType: "websocket",
        request: { method: "GET", url: `wss://app.relaydesk.io/ws?token=${ID_TOKEN}` },
        _webSocketMessages: [
          { type: "send", time: 1, opcode: 1, data: JSON.stringify({ type: "auth", token: ID_TOKEN, signalEvents: true }) },
          { type: "send", time: 2, opcode: 2, data: Buffer.from(OPAQUE).toString("base64") },
          { type: "receive", time: 3, opcode: 1, data: JSON.stringify({ type: "signal_received", symbol: "YYYY" }) },
        ],
      },
    ],
  },
};

const workDir = mkdtempSync(join(tmpdir(), "parse-har-"));
const harPath = join(workDir, `${EMAIL}.har`);
writeFileSync(harPath, JSON.stringify(HAR));
after(() => {
  rmSync(workDir, { recursive: true });
  rmSync(OUTPUT_PATH, { force: true });
});

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: workDir, encoding: "utf8" });

function assertUsefulAndClean(text) {
  for (const secret of [...SECRETS, Buffer.from(OPAQUE).toString("base64")]) {
    assert.ok(!text.includes(secret), `${secret} left in output`);
  }
  const summary = JSON.parse(text);
  assert.equal(summary.httpCallCount, 4);
  assert.equal(summary.http[0].body.items[0].symbol, "ZZZZ");
  assert.deepEqual(summary.http[2].body.bots, ["Invented Bot"]);
  assert.match(summary.websockets[0].samples[2].data, /YYYY/);
}

test("prints a redacted summary to stdout", () => {
  const { status, stdout, stderr } = run(harPath);
  assert.equal(status, 0, stderr);
  assertUsefulAndClean(stdout);
});

test("--out writes the redacted summary to the ignored out/ folder and not to stdout", () => {
  const { status, stdout, stderr } = run(harPath, "--out", OUTPUT_NAME);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assertUsefulAndClean(readFileSync(OUTPUT_PATH, "utf8"));
  assert.equal(statSync(OUTPUT_PATH).mode & 0o777, 0o600);
  assert.equal(spawnSync("git", ["check-ignore", "-q", OUTPUT_PATH], { cwd: join(SCRIPT, "..") }).status, 0);
});

test("keeps late signal messages and counts the ones it leaves out", () => {
  const messages = Array.from({ length: 60 }, (_, i) => ({
    type: "receive",
    time: i,
    opcode: 1,
    data: JSON.stringify(i === 59 ? { event: "signal_received", data: { symbol: "ZZZZ" } } : { type: "position_update" }),
  }));
  const [socket] = summarizeHar({
    log: { entries: [{ _resourceType: "websocket", request: { url: "wss://app.relaydesk.io/ws" }, _webSocketMessages: messages }] },
  }).websockets;
  assert.equal(socket.messageCount, 60);
  assert.equal(socket.omittedCount, 39);
  assert.match(socket.samples.at(-1).data, /ZZZZ/);
});

test("a message type too large for a JavaScript number does not stop the summary", () => {
  const message = { type: "receive", time: 1, opcode: 1, data: '{"type":12345678901234567890}' };
  const [socket] = summarizeHar({
    log: {
      entries: [
        { _resourceType: "websocket", request: { url: "wss://app.relaydesk.io/ws" }, _webSocketMessages: Array(21).fill(message) },
      ],
    },
  }).websockets;
  assert.equal(socket.omittedCount, 1);
  assert.equal(socket.samples[0].data, message.data);
});

test("does not quote a HAR it cannot parse", () => {
  const brokenPath = join(workDir, "broken.har");
  writeFileSync(brokenPath, `{"token":"${OPAQUE}" oops}`);
  const { status, stdout, stderr } = run(brokenPath);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.equal(stderr.trim(), "The HAR file is not valid JSON.");
});
