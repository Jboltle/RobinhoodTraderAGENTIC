/** Enforces ACCESS-POLICY.md. Change both together. */

export const RELAYDESK_ORIGIN = "https://app.relaydesk.io";
const RELAYDESK_DOMAIN = "relaydesk.io";

const ALLOWED_PATHS = [
  /^\/api\/activity$/,
  /^\/api\/activity\/summary$/,
  /^\/api\/trades$/,
  /^\/api\/profile$/,
  /^\/api\/bots$/,
  /^\/api\/signals\/[\w:.-]+\/history$/,
];

export function resolveAllowedUrl(path) {
  const url = new URL(path, RELAYDESK_ORIGIN);
  const isAllowed =
    url.origin === RELAYDESK_ORIGIN && ALLOWED_PATHS.some((pattern) => pattern.test(url.pathname));
  if (!isAllowed) throw new Error(`Not on the RelayDesk allowlist (ACCESS-POLICY.md): ${url.origin}${url.pathname}`);
  return url;
}

/** Read-only by construction: callers cannot choose the method, and redirects are not followed. */
export async function getFromRelayDesk(path, { token, fetchImpl = fetch }) {
  return fetchImpl(resolveAllowedUrl(path), {
    method: "GET",
    redirect: "manual",
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  });
}

/** The socket is sent the token, so it may only go to RelayDesk over TLS. */
export function resolveSocketUrl(raw) {
  const url = new URL(raw);
  const isRelayDesk =
    url.hostname === RELAYDESK_DOMAIN || url.hostname.endsWith(`.${RELAYDESK_DOMAIN}`);
  if (url.protocol !== "wss:" || !isRelayDesk) {
    throw new Error(`RELAYDESK_WS_URL must be a wss:// URL on ${RELAYDESK_DOMAIN}`);
  }
  return url.href;
}
