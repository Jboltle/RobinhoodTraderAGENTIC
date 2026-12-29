import assert from "node:assert/strict";
import { test } from "node:test";

import { redact, redactSocketMessage, redactText, redactUrl } from "./redact.mjs";

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ID_TOKEN = `${encode({ alg: "none" })}.${encode({ sub: "invented" })}.inventedsignature`;
const OPAQUE = "invented-opaque-value";
const EMAIL = "invented.person@example.test";

function assertClean(output) {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  for (const secret of [ID_TOKEN, ID_TOKEN.split(".")[1], "inventedsignature", OPAQUE, "invented.person"]) {
    assert.ok(!text.includes(secret), `${secret} left in ${text}`);
  }
}

test("removes credentials from URLs and keeps the rest", () => {
  const url = redactUrl(
    `https://user:${OPAQUE}@app.relaydesk.io/api/activity?limit=30&access_token=${OPAQUE}&code=${OPAQUE}&next=${ID_TOKEN}&who=${encodeURIComponent(EMAIL)}`,
  );
  assertClean(url);
  assert.match(url, /^https:\/\/app\.relaydesk\.io\/api\/activity\?limit=30&/);
});

test("removes credentials from URL paths, fragments, nested JSON and relative URLs", () => {
  assertClean(redactUrl(`wss://app.relaydesk.io/ws/${ID_TOKEN}#id_token=${OPAQUE}`));
  assertClean(redactUrl(`wss://app.relaydesk.io/ws?p=${encodeURIComponent(JSON.stringify({ token: OPAQUE }))}`));
  assertClean(redactUrl(`/ws?token=${OPAQUE}`));
});

test("removes sensitive fields at any depth and keeps the shape of the others", () => {
  const output = redact({
    items: [{ symbol: "ZZZZ", user: { email: EMAIL, refreshToken: OPAQUE }, note: `ask ${EMAIL}` }],
    apiKey: OPAQUE,
    email: null,
    emailVerified: true,
    [EMAIL]: 1,
  });
  assertClean(output);
  assert.equal(output.items[0].symbol, "ZZZZ");
  assert.equal(output.email, null);
  assert.equal(output.emailVerified, true);
});

test("removes credentials from text that is not valid JSON", () => {
  assertClean(redactText(`{"user":{"email":"${EMAIL}","token":"${OPAQUE}"},"items":[{"id":`));
  assertClean(redactText(`{"payload":"{\\"token\\":\\"${OPAQUE}\\",\\"x`));
  assertClean(redactText(`{"token":"${OPAQUE}`));
  assertClean(redactText(`grant_type=refresh_token&refresh_token=${OPAQUE}`));
  assertClean(redactText(`Authorization: Bearer ${OPAQUE}`));
  assertClean(redactText(ID_TOKEN.slice(0, 40)));
  assertClean(redactText(`42["auth",{"token":"${OPAQUE}"}]`));
});

test("leaves callout-like text alone", () => {
  const text = "Bought ZZZZ 10c @ 1.25, bearer of good news. Trim half @everyone";
  assert.equal(redactText(text), text);
  assert.deepEqual(redact({ nextCursor: "invented-cursor", reasonCode: "no_entry_recognized", signalId: "s-1" }), {
    nextCursor: "invented-cursor",
    reasonCode: "no_entry_recognized",
    signalId: "s-1",
  });
});

test("replaces sign-in messages whole, whatever the token field is called", () => {
  for (const message of [
    { type: "auth", token: ID_TOKEN, signalEvents: true },
    { type: "auth", t: OPAQUE },
    { event: "login", data: { value: OPAQUE } },
    ["auth", OPAQUE],
  ]) {
    assertClean(redactSocketMessage(JSON.stringify(message), { isSent: true }));
  }
  assertClean(redactSocketMessage(OPAQUE, { isSent: true }));
  assertClean(redactSocketMessage(Buffer.from(`{"token":"${OPAQUE}"}`), { isSent: true }));
});

test("keeps received alerts readable", () => {
  const alert = JSON.stringify({ type: "signal_received", data: { symbol: "ZZZZ", contract: "ZZZZ 2030-01-18 10 CALL" } });
  assert.equal(redactSocketMessage(alert, { isSent: false }), alert);
});

test("handles long unbroken text quickly", () => {
  const startedAt = performance.now();
  for (const filler of ["a", '"', "\\", "token", "a.", "%"]) {
    redactText(filler.repeat(Math.floor(200_000 / filler.length)));
  }
  assert.ok(performance.now() - startedAt < 5_000);
});
