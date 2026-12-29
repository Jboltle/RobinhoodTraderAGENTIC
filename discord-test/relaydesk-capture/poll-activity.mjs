#!/usr/bin/env node
/**
 * Poll RelayDesk activity API using a Firebase ID token (from your session).
 *
 * Do NOT commit tokens. Get one from a logged-in browser (one-time):
 *   DevTools → Application → IndexedDB → firebaseLocalStorage → find apiKey + stsTokenManager.accessToken
 *   OR from HAR: request to /api/* with Authorization: Bearer eyJ...
 *
 *   export RELAYDESK_BEARER='eyJ...'
 *   node poll-activity.mjs
 */
const BASE = "https://app.relaydesk.io";

const paths = [
  "/api/activity",
  "/api/activity/summary",
  "/api/bots",
  "/api/trades?limit=20",
];

const token = process.env.RELAYDESK_BEARER?.trim();
if (!token) {
  console.error(
    "Set RELAYDESK_BEARER to a Firebase ID token from your logged-in session (see file header).",
  );
  process.exit(1);
}

async function get(path) {
  const res = await fetch(BASE + path, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
    },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { path, status: res.status, body };
}

const results = await Promise.all(paths.map(get));
console.log(JSON.stringify({ at: new Date().toISOString(), results }, null, 2));