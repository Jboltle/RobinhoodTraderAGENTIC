/**
 * Keeps a RelayDesk login fresh for a whole session. RelayDesk signs in with
 * Firebase: its login token lasts about an hour, and the web app trades a
 * long-lived refresh token for the next one at Google. This makes the same
 * exchange, which changes nothing in the RelayDesk account.
 *
 * Tokens stay in memory. Only Google's error codes are reported, never its text.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isLoopback, pause, readBearers, readEnvFile, tokenExpiresAtMs } from "./listen-signals.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_FILES = [".env", "secrets.env"].map((name) => join(SCRIPT_DIR, name));
const GOOGLE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token";
/** From RelayDesk's web bundle. It names their Firebase project and is not a secret. */
const RELAYDESK_PUBLIC_API_KEY = "AIzaSyAUsPwxLX7no5JZRPSZNa99NzsnjIjayD8";

const RENEW_BEFORE_EXPIRY_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const CHECK_EVERY_MS = 5_000;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
/** If RelayDesk refuses the replacement too, the token is not the problem: don't hammer Google. */
const MIN_FORCED_RENEWAL_GAP_MS = 30_000;

const REFRESH_TOKEN = /^[\w.~+/=-]+$/;
const LOOKS_LIKE_LOGIN_TOKEN = /^eyJ/;
const ERROR_CODE = /^[A-Z]+(?:_[A-Z]+)+\b/;

/** Shell values first, then .env, then secrets.env. Read again each time, so a pasted value is picked up. */
export function readRefreshCredentials(envFiles = ENV_FILES, shellEnv = process.env) {
  const sources = [shellEnv, ...envFiles.map(readEnvFile)];
  const valuesOf = (name) => sources.map((env) => env[name]?.trim()).filter(Boolean);
  return {
    apiKey: valuesOf("RELAYDESK_FIREBASE_API_KEY")[0] ?? RELAYDESK_PUBLIC_API_KEY,
    refreshTokens: valuesOf("RELAYDESK_FIREBASE_REFRESH_TOKEN").filter(
      (token) => REFRESH_TOKEN.test(token) && !LOOKS_LIKE_LOGIN_TOKEN.test(token),
    ),
  };
}

async function exchange({ tokenUrl, apiKey, refreshToken, signal }) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res;
  let body;
  try {
    res = await fetch(`${tokenUrl}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      // A followed redirect could send the refresh token to another address.
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    });
    body = await res.json();
  } catch (err) {
    return { problem: res ? `HTTP_${res.status}` : (err.cause?.code ?? err.name) };
  }
  const isUsable = res.ok && tokenExpiresAtMs(String(body?.id_token)) > Date.now();
  if (isUsable) return { idToken: body.id_token, refreshToken: body.refresh_token };
  const code = ERROR_CODE.exec(String(body?.error?.message))?.[0];
  return { problem: code ?? (res.ok ? "UNUSABLE_LOGIN_TOKEN" : `HTTP_${res.status}`) };
}

export function createLogin({
  readCredentials = readRefreshCredentials,
  readPastedTokens = readBearers,
  tokenUrl = GOOGLE_TOKEN_URL,
  live = false,
  checkEveryMs = CHECK_EVERY_MS,
  minRetryMs = MIN_RETRY_MS,
  minForcedGapMs = MIN_FORCED_RENEWAL_GAP_MS,
  report = () => {},
}) {
  if (!isLoopback(tokenUrl) && !(live && tokenUrl === GOOGLE_TOKEN_URL)) {
    throw new Error("Refusing to send the refresh token: add --live for a live run");
  }
  let idToken = null;
  let rotatedRefreshToken = null;
  let renewedAt = -Infinity;
  let isRefused = false;
  let retryMs = minRetryMs;
  let retryAt = 0;

  /** Google may replace the refresh token; the saved one stays as a fallback. */
  const renew = async (signal) => {
    const { apiKey, refreshTokens } = readCredentials();
    const candidates = new Set([rotatedRefreshToken, ...refreshTokens].filter(Boolean));
    let problem = "NO_REFRESH_TOKEN";
    for (const refreshToken of candidates) {
      const result = await exchange({ tokenUrl, apiKey, refreshToken, signal });
      if (result.idToken) {
        ({ idToken } = result);
        rotatedRefreshToken = result.refreshToken ?? refreshToken;
        renewedAt = Date.now();
        isRefused = false;
        retryMs = minRetryMs;
        report("login_renewed", { expiresAt: new Date(tokenExpiresAtMs(idToken)).toISOString() });
        return true;
      }
      ({ problem } = result);
    }
    if (signal?.aborted) return false;
    report("login_renewal_failed", { problem });
    retryAt = Date.now() + retryMs;
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    return false;
  };

  const needsRenewal = () => {
    if (Date.now() < retryAt) return false;
    const expiresSoon = !idToken || tokenExpiresAtMs(idToken) - Date.now() < RENEW_BEFORE_EXPIRY_MS;
    return expiresSoon || (isRefused && Date.now() - renewedAt >= minForcedGapMs);
  };

  return {
    renew,
    /** A token pasted into .env still works, should renewal fail. Expired ones are left out. */
    candidates: () =>
      [idToken, ...readPastedTokens()]
        .filter((token) => token && tokenExpiresAtMs(token) > Date.now())
        .sort((a, b) => tokenExpiresAtMs(b) - tokenExpiresAtMs(a)),
    onRefused(token) {
      if (token === idToken) isRefused = true;
    },
    async keepFresh(signal) {
      while (!signal.aborted) {
        if (needsRenewal()) await renew(signal);
        await pause(checkEveryMs, signal);
      }
    },
  };
}
