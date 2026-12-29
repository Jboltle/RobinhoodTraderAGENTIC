/**
 * Exchange a Firebase refresh token for a new ID token (same as RelayDesk's SPA).
 *
 * From DevTools → Application → IndexedDB → firebaseLocalStorage:
 *   - fbase_key with apiKey in the JSON value
 *   - stsTokenManager.refreshToken
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function loadDotEnv(dir, fileName = ".env") {
  const path = join(dir, fileName);
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") process.env[key] = val;
  }
}

/** Public client key from RelayDesk's web bundle (`main-*.js`); not a server secret. */
const RELAYDESK_PUBLIC_FIREBASE_API_KEY = "AIzaSyAUsPwxLX7no5JZRPSZNa99NzsnjIjayD8";

const envDir = dirname(fileURLToPath(import.meta.url));

let cachedIdToken = "";
let cachedRefresh = "";

function firebaseApiKey() {
  return process.env.RELAYDESK_FIREBASE_API_KEY?.trim() || RELAYDESK_PUBLIC_FIREBASE_API_KEY;
}

function syncCredentialsFromEnv() {
  loadDotEnv(envDir, ".env");
  loadDotEnv(envDir, "secrets.env");
  if (process.env.RELAYDESK_BEARER?.trim()) cachedIdToken = process.env.RELAYDESK_BEARER.trim();
  if (process.env.RELAYDESK_FIREBASE_REFRESH_TOKEN?.trim()) {
    cachedRefresh = process.env.RELAYDESK_FIREBASE_REFRESH_TOKEN.trim();
  }
}

syncCredentialsFromEnv();

export function getAccessToken() {
  return cachedIdToken;
}

export function hasRefreshCredentials() {
  syncCredentialsFromEnv();
  return Boolean(firebaseApiKey() && cachedRefresh);
}

function jwtExpiresAtMs(idToken) {
  try {
    const payload = idToken.split(".")[1];
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof json.exp === "number") return json.exp * 1000;
  } catch {
    /* ignore */
  }
  return 0;
}

export function shouldRefreshProactively() {
  if (!cachedIdToken || !hasRefreshCredentials()) return false;
  const exp = jwtExpiresAtMs(cachedIdToken);
  if (!exp) return false;
  // Refresh when less than 10 minutes left
  return Date.now() > exp - 10 * 60 * 1000;
}

export async function refreshIdToken(reason = "scheduled") {
  syncCredentialsFromEnv();
  const key = firebaseApiKey();
  if (!key || !cachedRefresh) {
    throw new Error("RELAYDESK_FIREBASE_REFRESH_TOKEN in .env required to refresh (API key uses RelayDesk public client key)");
  }

  const url = `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(key)}`;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cachedRefresh,
  });

  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Firebase refresh failed (${res.status}): ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    throw new Error(
      `Firebase refresh failed (${res.status}): ${data.error?.message || data.error || text.slice(0, 200)}`,
    );
  }

  if (data.id_token) cachedIdToken = data.id_token;
  if (data.refresh_token) cachedRefresh = data.refresh_token;

  console.log(`[firebase] refreshed id token (${reason}), expires_in=${data.expires_in ?? "?"}`);
  return cachedIdToken;
}

function isAccessTokenExpired() {
  const exp = jwtExpiresAtMs(cachedIdToken);
  return Boolean(cachedIdToken && exp && Date.now() >= exp);
}

export async function ensureAccessToken({ force = false } = {}) {
  syncCredentialsFromEnv();
  const needs =
    force || !cachedIdToken || isAccessTokenExpired() || shouldRefreshProactively();
  if (needs && hasRefreshCredentials()) {
    await refreshIdToken(
      force ? "force" : isAccessTokenExpired() ? "expired" : "proactive",
    );
  }
  return cachedIdToken;
}