import assert from "node:assert/strict";
import { test } from "node:test";

import { parseJson, redact, redactSentBody, redactSocketMessage, redactText, redactUrl } from "./redact.mjs";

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

test("removes webhook URLs, which work as passwords, and keeps webhookKind", () => {
  const discordUrl = `https://discord.com/api/webhooks/123456/${OPAQUE}`;
  const output = redact({
    webhookKind: "exact_contract",
    discordWebhookUrl: discordUrl,
    webhookUrl: `https://app.relaydesk.io/api/hooks/${OPAQUE}`,
    webhookId: OPAQUE,
    webhook: { url: `https://hooks.example.test/${OPAQUE}` },
    summary: `Send to ${discordUrl} or https://app.relaydesk.io/webhook/${OPAQUE} today`,
  });
  assertClean(output);
  assert.equal(output.webhookKind, "exact_contract");
  assert.match(output.summary, /^Send to .* or .* today$/);
  assertClean(redactUrl(`https://app.relaydesk.io/webhook/${OPAQUE}`));
  assertClean(redactText(`{"summary":"https:\\/\\/ptb.discord.com\\/api\\/v10\\/webhooks\\/1\\/${OPAQUE}`));
  const truncated = redactText(`{"webhookKind":"exact_contract","webhookUrl":"https://hooks.example.test/${OPAQUE}`);
  assertClean(truncated);
  assert.match(truncated, /exact_contract/);
});

test("keeps contracts and prices written with @", () => {
  for (const text of [
    "BTO XYZ 500c@1.25 exp 1/18",
    "XYZ@250.50",
    "100P@0.45",
    "avg@2.10",
    "10c@.85",
    "BTO XYZ 500c@1.25.SL 1.00",
    "XYZ 100P@2.Stop 1",
    "XYZ 5/16 100P@0.45each, ping @Caller.name",
  ]) {
    assert.equal(redactText(text), text);
    assert.deepEqual(redact({ messagePreview: text }), { messagePreview: text });
  }
});

test("removes emails however they are written", () => {
  for (const email of [
    "josé@example.test",
    "jose\u0301@example.test",
    "josé.garcía@example.test",
    "jane.doe@exämple.test",
    "pat.o'brien@example.test",
    "jane.doe%40example.test",
    "jane.doe%2540example.test",
    "jane.doe&#64;example.test",
    "jane.doe@[10.0.0.1]",
    "jane.doe@163.com",
    "jane2c@example.test",
    "jane.doe@mail.xn--exmple-cua.test",
  ]) {
    assert.equal(redactText(`ask ${email} now`), "ask REDACTED now");
  }
});

test("removes one-time codes from any URL in text or headers", () => {
  assertClean(
    redact({
      location: `/api/oauth/cb?code=${OPAQUE}&state=1`,
      referer: `https://app.relaydesk.io/bots?ticket=${OPAQUE}`,
      avatar: `https://cdn.example.test/a.png?w=1&sig=${OPAQUE}`,
      link: `https://app.relaydesk.io/x#code=${OPAQUE}`,
    }),
  );
});

test("keeps only the field names of a request body", () => {
  assert.equal(
    redactSentBody(JSON.stringify({ code: OPAQUE, nested: { password: OPAQUE, remember: true }, list: [1] })),
    '{"code":"REDACTED","nested":{"password":"REDACTED","remember":true},"list":["REDACTED"]}',
  );
  assertClean(redactSentBody(`--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n${OPAQUE}\r\n--b--`));
  assertClean(redactSentBody(`code=${OPAQUE}&state=1`));
  assert.equal(redactSentBody(null), null);
});

test("removes less common credential shapes", () => {
  assertClean(
    redact({
      privateKey: OPAQUE,
      signature: OPAQUE,
      sid: OPAQUE,
      "x-auth": OPAQUE,
      "x-csrf": OPAQUE,
      headers: [{ name: "Authorization", value: OPAQUE }],
    }),
  );
  assertClean(redactText(`Authorization: Basic ${OPAQUE}`));
  assertClean(redactText(`token: ${OPAQUE}`));
  assertClean(redactText(`{'token':'${OPAQUE}'}`));
  assertClean(redactText(`{"tokens":["${OPAQUE}"],"x":[`));
  assertClean(redactText(`{"credentials":{"a":{"b":1},"c":"${OPAQUE}"},"x":[`));
  assertClean(redactText(`{"password":"ab\\"${OPAQUE}","x":[`));
  assert.doesNotMatch(redactText('{"password":987654321,"x":['), /987654321/);
  assertClean(redactText(ID_TOKEN.replaceAll(".", "%2E")));
});

test("keeps harmless fields that resemble credentials", () => {
  const cursor = encode({ offset: 1, id: "invented" });
  const body = { emailNotifications: { on: true, perDay: 5 }, tokenCount: 3, nextCursor: cursor };
  assert.deepEqual(redact(body), body);
  assert.equal(redactText('{"id":1234567890123456789}'), '{"id":1234567890123456789}');
  assert.equal(JSON.stringify(redact(parseJson('{"id":1234567890123456789}'))), '{"id":1234567890123456789}');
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

test("removes the token from sign-in messages, whatever its field is called", () => {
  for (const message of [
    { type: "auth", token: ID_TOKEN, signalEvents: true },
    { type: "auth", t: OPAQUE },
    { type: "authentication", value: OPAQUE },
    { action: "auth", value: OPAQUE },
    { data: { type: "auth", t: OPAQUE } },
    { event: "login", data: { value: OPAQUE } },
    ["auth", OPAQUE],
  ]) {
    assertClean(redactSocketMessage(JSON.stringify(message), { isSent: true }));
  }
  assert.equal(
    redactSocketMessage(JSON.stringify({ type: "auth", token: ID_TOKEN, signalEvents: true }), { isSent: true }),
    '{"type":"auth","token":"REDACTED","signalEvents":true}',
  );
  assertClean(redactSocketMessage(OPAQUE, { isSent: true }));
  assertClean(redactSocketMessage(Buffer.from(`{"token":"${OPAQUE}"}`), { isSent: true }));
});

test("keeps received alerts readable", () => {
  const alert = JSON.stringify({ type: "signal_received", data: { symbol: "ZZZZ", contract: "ZZZZ 2030-01-18 10 CALL" } });
  assert.equal(redactSocketMessage(alert, { isSent: false }), alert);
});

test("handles long unbroken text quickly", () => {
  const startedAt = performance.now();
  for (const filler of ["a", '"', "\\", "token", "a.", "%", "a@", "a@a.", "/hooks/", "eyJ", '"token":"', "&code="]) {
    redactText(filler.repeat(Math.floor(200_000 / filler.length)));
  }
  assert.ok(performance.now() - startedAt < 5_000);
});
