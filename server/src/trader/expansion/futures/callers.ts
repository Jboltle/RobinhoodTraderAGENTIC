/**
 * Discord author ids for futures-only callers (Stormzy, Mitro/Metro, …).
 * Comma-separated in FUTURES_CALLER_IDS; unset means no caller is futures-only.
 */
export function futuresCallerIds(envValue: string | undefined): ReadonlySet<string> {
  const ids = (envValue ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return new Set(ids);
}