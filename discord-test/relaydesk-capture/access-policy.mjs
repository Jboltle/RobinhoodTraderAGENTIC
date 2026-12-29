/** Enforces ACCESS-POLICY.md. Change both together. */

export const RELAYDESK_ORIGIN = "https://app.relaydesk.io";
const RELAYDESK_DOMAIN = "relaydesk.io";

export const REQUEST_TIMEOUT_MS = 15_000;

const ALLOWED_READS = [
  { path: /^\/api\/activity$/, params: ["cursor"] },
  { path: /^\/api\/activity\/summary$/, params: [] },
  { path: /^\/api\/trades$/, params: ["limit"] },
  { path: /^\/api\/profile$/, params: [] },
  { path: /^\/api\/bots$/, params: [] },
  { path: /^\/api\/signals\/[\w:.-]+\/history$/, params: [] },
];

export function resolveAllowedUrl(path) {
  const url = new URL(path, RELAYDESK_ORIGIN);
  const read = ALLOWED_READS.find((allowed) => allowed.path.test(url.pathname));
  const isAllowed =
    url.origin === RELAYDESK_ORIGIN &&
    read !== undefined &&
    [...url.searchParams.keys()].every((name) => read.params.includes(name));
  if (!isAllowed) throw new Error(`Not on the RelayDesk allowlist (ACCESS-POLICY.md): ${url.origin}${url.pathname}`);
  return url;
}

/** Read-only by construction: callers cannot choose the method, and redirects are not followed. */
export async function getFromRelayDesk(path, { token, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return fetchImpl(resolveAllowedUrl(path), {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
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
