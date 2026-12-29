/**
 * Removes sign-in tokens and email addresses from captured traffic. Message text
 * and other account data stay, so redacted output is still private.
 */

export const REDACTED = "REDACTED";

const SENSITIVE_NAME =
  "token|secret|passw|authorization|cookie|credential|bearer|jwt|e-?mail|api[-_]?key|session[-_]?id";
const SENSITIVE_KEY = new RegExp(`${SENSITIVE_NAME}|^auth$`, "i");
/** Too generic to redact in a response body, but in a URL these carry credentials. */
const SENSITIVE_PARAM = /^(key|code|ticket|sig|signature|session|sid)$/i;
const SIGN_IN_TYPE = /^(auth|authenticate|authorize|login|sign[-_]?in|identify)$/i;

/** Repeats that come before a required match are bounded, so long unbroken text stays fast. */
const TEXT_RULES = [
  // "token":"…" in JSON that does not parse, such as a truncated body, escaped or not.
  [
    new RegExp(`("[\\w.-]{0,40}(?:${SENSITIVE_NAME})[\\w.-]{0,40}\\\\{0,8}"\\s{0,20}:\\s{0,20}\\\\{0,8}")(?:[^"\\\\]|\\\\[^"])*`, "gi"),
    `$1${REDACTED}`,
  ],
  // token=… in a URL or form body.
  [
    new RegExp(`((?:^|[?&#;\\s"'\\\\])[\\w.%-]{0,40}(?:${SENSITIVE_NAME})[\\w.%-]{0,40}=)[^&#\\s"'<>]+`, "gi"),
    `$1${REDACTED}`,
  ],
  [/\b(Bearer(?:\s|%20)+)[\w.~+/=-]{16,}/gi, `$1${REDACTED}`],
  // JWTs, including one cut short.
  [/eyJ[\w-]{8,}(?:\.[\w-]*){0,2}/g, REDACTED],
  // Google API keys and refresh tokens.
  [/AIza[\w-]{30,}|AMf-[\w-]{20,}|1\/\/[\w-]{20,}/g, REDACTED],
  [/[\w.+%-]{1,64}(?:@|%40|\\u0040)[\w-]{1,63}(?:\.[\w-]{1,63})+/gi, REDACTED],
];

/** The object or array in `text`, or null when it is not JSON or is a bare value. */
export function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export function redactText(text) {
  const parsed = parseJson(text);
  if (parsed) return JSON.stringify(redact(parsed));
  return TEXT_RULES.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/** Null and booleans are kept because they show the field's shape and hold no secret. */
const redactField = (value) => (value === null || typeof value === "boolean" ? value : REDACTED);

export function redact(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      redactText(key),
      SENSITIVE_KEY.test(key) ? redactField(field) : redact(field),
    ]),
  );
}

export function redactUrl(raw) {
  if (!URL.canParse(raw)) return redactText(raw);
  const url = new URL(raw);
  url.username = "";
  url.password = "";
  const params = [...url.searchParams].map(([name, value]) => {
    const isSensitive = SENSITIVE_KEY.test(name) || SENSITIVE_PARAM.test(name);
    return [name, isSensitive ? REDACTED : redactText(value)];
  });
  url.search = new URLSearchParams(params).toString();
  return redactText(url.href);
}

function isSignIn(message) {
  const type = Array.isArray(message) ? message[0] : (message.type ?? message.event ?? message.op);
  return typeof type === "string" && SIGN_IN_TYPE.test(type);
}

/** `isSent` is true for browser-to-server messages, where a bare string may be a token. */
export function redactSocketMessage(payload, { isSent }) {
  if (typeof payload !== "string") return `<binary, ${payload.length} bytes>`;
  const message = parseJson(payload);
  if (message && isSignIn(message)) return `<sign-in message ${REDACTED}>`;
  if (!message && isSent) return REDACTED;
  return redactText(payload);
}
