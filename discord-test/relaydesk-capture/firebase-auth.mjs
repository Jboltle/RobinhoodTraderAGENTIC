/**
 * Chooses the Firebase ID token for a capture run.
 *
 * From DevTools → Application → IndexedDB → firebaseLocalStorage:
 *   - fbase_key with apiKey in the JSON value
 *   - stsTokenManager.accessToken and stsTokenManager.refreshToken
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { REQUEST_TIMEOUT_MS } from "./access-policy.mjs";
import { redactText, removeSecret } from "./redact.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_FILES = [".env", "secrets.env"];
const FIREBASE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token";
/** A token must outlast a one-shot run. */
const MIN_TOKEN_LIFE_MS = 2 * 60 * 1000;

/** Values set in the shell win over .env, which wins over secrets.env. */
export function readEnv(dir = SCRIPT_DIR, shellEnv = process.env) {
  const env = { ...shellEnv };
  for (const path of ENV_FILES.map((name) => join(dir, name)).filter(existsSync)) {
    for (const [key, value] of Object.entries(parseEnv(readFileSync(path, "utf8")))) {
      env[key] ||= value;
    }
  }
  return env;
}

/**
 * `fetch` quotes a header it rejects, so a token pasted with a line break would be
 * printed. Refusing it here names the setting and never the value.
 */
function requireUnbroken(name, value) {
  if (!/^[\w.~+/=:-]*$/.test(value)) {
    throw new Error(`${name} contains a space, line break or other character a token cannot have. Paste it again as one line.`);
  }
  return value;
}

const readCredential = (env, name) =>
  requireUnbroken(name, (env[name] ?? "").trim().replace(/^Bearer\s+/i, ""));

/** 0 when the token does not say. */
function expiresAtMs(token) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof exp === "number" ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function refreshIdToken({ apiKey, refreshToken, fetchImpl, timeoutMs }) {
  if (!apiKey) {
    throw new Error("Set RELAYDESK_FIREBASE_API_KEY as well: RELAYDESK_FIREBASE_REFRESH_TOKEN needs it.");
  }
  const res = await fetchImpl(`${FIREBASE_TOKEN_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    // Following one could send the refresh token to another address.
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.id_token) {
    const reason = [refreshToken, apiKey].reduce(removeSecret, String(data?.error?.message ?? "no ID token"));
    throw new Error(`Firebase refresh failed (${res.status}): ${redactText(reason)}`);
  }
  return requireUnbroken("The refreshed ID token", data.id_token);
}

/**
 * RELAYDESK_BEARER is used only while it is known to be valid. Otherwise a
 * refreshed token replaces it for the whole run.
 */
export async function resolveAccessToken(
  env,
  { fetchImpl = fetch, now = Date.now(), timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
  const bearer = readCredential(env, "RELAYDESK_BEARER");
  const expiresAt = bearer ? expiresAtMs(bearer) : 0;
  if (expiresAt > now + MIN_TOKEN_LIFE_MS) return bearer;

  const refreshToken = readCredential(env, "RELAYDESK_FIREBASE_REFRESH_TOKEN");
  if (refreshToken) {
    const apiKey = readCredential(env, "RELAYDESK_FIREBASE_API_KEY");
    return refreshIdToken({ apiKey, refreshToken, fetchImpl, timeoutMs });
  }

  if (!bearer) {
    throw new Error(
      "Set RELAYDESK_BEARER, or RELAYDESK_FIREBASE_API_KEY and RELAYDESK_FIREBASE_REFRESH_TOKEN, in .env (see .env.example).",
    );
  }
  const isExpired = expiresAt !== 0 && expiresAt <= now;
  if (isExpired) throw new Error("RELAYDESK_BEARER has expired. Paste a new one into .env.");
  return bearer;
}
