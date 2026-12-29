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

function loadDotEnv(dir) {
  const path = join(dir, ".env");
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

loadDotEnv(dirname(fileURLToPath(import.meta.url)));

let cachedIdToken = process.env.RELAYDESK_BEARER?.trim() || "";
let cachedRefresh = process.env.RELAYDESK_FIREBASE_REFRESH_TOKEN?.trim() || "";
const apiKey = process.env.RELAYDESK_FIREBASE_API_KEY?.trim() || "";

export function getAccessToken() {
  return cachedIdToken;
}

export function hasRefreshCredentials() {
  return Boolean(apiKey && cachedRefresh);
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
  if (!apiKey || !cachedRefresh) {
    throw new Error("RELAYDESK_FIREBASE_API_KEY and RELAYDESK_FIREBASE_REFRESH_TOKEN required to refresh");
  }

  const url = `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`;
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

export async function ensureAccessToken({ force = false } = {}) {
  if (force || shouldRefreshProactively() || !cachedIdToken) {
    if (hasRefreshCredentials()) await refreshIdToken(force ? "force" : "proactive");
  }
  return cachedIdToken;
}