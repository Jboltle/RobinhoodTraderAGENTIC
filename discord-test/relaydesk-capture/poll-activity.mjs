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
import { captureEndpoints } from "./capture-api-endpoints.mjs";
import { readEnv, resolveAccessToken } from "./firebase-auth.mjs";

const PATHS = [
  "/api/activity",
  "/api/activity/summary",
  "/api/bots",
  "/api/trades?limit=20",
];

try {
  const token = await resolveAccessToken(readEnv());
  const endpoints = await captureEndpoints(PATHS, { token });
  const results = Object.entries(endpoints).map(([path, result]) => ({ path, ...result }));
  console.log(JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
