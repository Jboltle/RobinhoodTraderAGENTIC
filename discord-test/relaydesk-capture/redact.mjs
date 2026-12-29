/**
 * Removes credentials and email addresses from captured traffic. Message text,
 * phone numbers and other account data stay, so redacted output is still private.
 */

export const REDACTED = "REDACTED";

/** A webhook URL works as a password. Its other fields, such as webhookKind, do not. */
const WEBHOOK_NAME = "webhook(?![\\w.-]{0,20}(?:kind|type|status|enabled|count|name|at)\\b)";
const SENSITIVE_NAME = [
  "token(?![-_]?(?:count|usage|limit))",
  "e-?mail(?![-_]?(?:notif|verif|enabled|pref))",
  "secret|passw|authorization|cookie|credential|bearer|jwt|signature|csrf|xsrf|x-auth",
  "(?:api|private)[-_]?key|session[-_]?id",
  WEBHOOK_NAME,
].join("|");
const SENSITIVE_KEY = new RegExp(`${SENSITIVE_NAME}|^(?:auth|sid|otp)$`, "i");
/** Too generic to redact in a response body, but in a URL these carry credentials. */
const CREDENTIAL_PARAM = "key|code|ticket|sig|session|sid|auth|otp";
const SENSITIVE_PARAM = new RegExp(`^(?:${CREDENTIAL_PARAM})$`, "i");

const NAME_PART = "[\\w.-]{0,40}";
const NAME = `${NAME_PART}(?:${SENSITIVE_NAME})${NAME_PART}`;
const COLON = "\\s{0,20}:\\s{0,20}";
const SLASH = "(?:\\\\{0,8}/|%2F)";
const URL_REST = `(?:[^\\s"'<>\\\\]|\\\\{1,8}/)+`;

const EMAIL_LOCAL = "[\\p{L}\\p{M}\\p{N}_.+%'’-]{1,64}";
const EMAIL_AT = "(?:@|%40|%2540|\\\\u0040|&#64;|&#x40;|&commat;)";
/** Callouts write contract@price, such as 500c@1.25, 500c@1.25.SL or 100P@2.Stop. */
const NOT_A_PRICE = "(?!\\d*\\.\\d)(?!(?<=\\d[cp]@)\\d)";
const EMAIL_LABEL = "[\\p{L}\\p{M}\\p{N}_-]{1,63}";
const EMAIL_DOMAIN = `(?:${EMAIL_LABEL}\\.){1,10}\\p{L}[\\p{L}\\p{M}\\p{N}-]{1,62}|\\[[\\da-f.:]{3,45}\\]`;

/** Repeats that come before a required match are bounded, so long unbroken text stays fast. */
const TEXT_RULES = [
  // In JSON that does not parse, such as a truncated body, where an object or list ends is unknown.
  [new RegExp(`("${NAME}\\\\{0,8}"${COLON})[[{][^]*`, "i"), `$1${REDACTED}`],
  [new RegExp(`("${NAME}\\\\{0,8}"${COLON})-?\\d[\\d.eE+-]*`, "gi"), `$1${REDACTED}`],
  [new RegExp(`("${NAME}"${COLON}")(?:[^"\\\\]|\\\\[^])*`, "gi"), `$1${REDACTED}`],
  [new RegExp(`("${NAME}\\\\{1,8}"${COLON}\\\\{0,8}")(?:[^"\\\\]|\\\\[^"])*`, "gi"), `$1${REDACTED}`],
  // token=… in a URL or form body, and code=… in a URL.
  [
    new RegExp(`((?:^|[?&#;\\s"'\\\\])[\\w.%-]{0,40}(?:${SENSITIVE_NAME})[\\w.%-]{0,40}=)[^&#\\s"'<>]+`, "gi"),
    `$1${REDACTED}`,
  ],
  [new RegExp(`([?&#;](?:${CREDENTIAL_PARAM})=)[^&#\\s"'<>]+`, "gi"), `$1${REDACTED}`],
  [new RegExp(`(${SLASH}(?:web)?hooks?${SLASH})${URL_REST}`, "gi"), `$1${REDACTED}`],
  [new RegExp(`(\\bhooks\\.slack\\.com${SLASH})${URL_REST}`, "gi"), `$1${REDACTED}`],
  // token: … in plain text. The length keeps ordinary words after a colon.
  [
    new RegExp(`((?:${SENSITIVE_NAME})${NAME_PART}['"]?${COLON}['"]?(?:(?:Basic|Bearer)\\s{1,3})?)[^\\s"',;<>]{12,}`, "gi"),
    `$1${REDACTED}`,
  ],
  [/\b((?:Bearer|Basic)(?:\s|%20)+)[\w.~+/=-]{16,}/gi, `$1${REDACTED}`],
  // JWTs, including one cut short. The first part is a plain header, so it alone is not secret.
  [/eyJ[\w-]{8,1000}(?:\.|%2E)[\w-]*(?:(?:\.|%2E)[\w-]*)?/gi, REDACTED],
  // Google API keys and refresh tokens.
  [/AIza[\w-]{30,}|AMf-[\w-]{20,}|1\/\/[\w-]{20,}/g, REDACTED],
  [new RegExp(`${EMAIL_LOCAL}${EMAIL_AT}${NOT_A_PRICE}(?:${EMAIL_DOMAIN})`, "giu"), REDACTED],
];

/** Integers too large for a JavaScript number keep every digit when written back out. */
function keepLargeIntegers(_key, value, { source }) {
  return Number.isInteger(value) && !Number.isSafeInteger(value) ? JSON.rawJSON(source) : value;
}

/** The object or array in `text`, or null when it is not JSON or is a bare value. */
export function parseJson(text) {
  try {
    const value = JSON.parse(text, keepLargeIntegers);
    return typeof value === "object" && !JSON.isRawJSON(value) ? value : null;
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
  if (value === null || typeof value !== "object" || JSON.isRawJSON(value)) return value;

  const isSensitivePair = typeof value.name === "string" && SENSITIVE_KEY.test(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      const isSensitive = SENSITIVE_KEY.test(key) || (isSensitivePair && key === "value");
      return [redactText(key), isSensitive ? redactField(field) : redact(field)];
    }),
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

const MESSAGE_TYPE_KEY = /^(?:type|event|action|op)$/;
const MESSAGE_TYPE = /^[a-z][a-z_.:-]{0,39}$/i;

function keepFieldNames(value, key) {
  if (Array.isArray(value)) return value.map((item) => keepFieldNames(item));
  if (value === null || typeof value !== "object" || JSON.isRawJSON(value)) {
    const isMessageType = MESSAGE_TYPE_KEY.test(key) && MESSAGE_TYPE.test(value);
    return isMessageType ? value : redactField(value);
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [redactText(name), keepFieldNames(field, name)]),
  );
}

/**
 * For anything the browser sends. The research is about what RelayDesk returns, so
 * a sent body keeps its field names and message type, and loses every other value.
 */
export function redactSentBody(text) {
  if (text === null) return null;
  const parsed = parseJson(text);
  return parsed ? JSON.stringify(keepFieldNames(parsed)) : REDACTED;
}

export function redactSocketMessage(payload, { isSent }) {
  if (typeof payload !== "string") return `<binary, ${payload.length} bytes>`;
  return isSent ? redactSentBody(payload) : redactText(payload);
}
