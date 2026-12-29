/**
 * Which Caller a RelayDesk signal belongs to, read from the name on its
 * entries. RelayDesk sends no Caller id: it splits one Caller into up to three
 * signals, such as "Name" and "Name — High Risk", and posts their exits under
 * only one of them.
 *
 * Only decides for a signal seen for the first time. After that the database
 * holds the answer (callerDirectory.ts), so it can be corrected there.
 */

/** RelayDesk's exact form. A name in any other form becomes a Caller of its own, which nobody follows yet. */
const RISK_SUFFIX = / — (?:High Risk|Speculative)$/iu;
/** Anywhere in the name: missing a label would let a risky callout pass as a normal one. */
const RISK_LABELS: readonly (readonly [RegExp, RiskLabel])[] = [
  [/\bhigh[\s-]?risk\b/iu, 'High Risk'],
  [/\bspeculative\b/iu, 'Speculative'],
];
/** RelayDesk sends "(Testing)". Wider than that, because skipping a feed is safer than buying what a test feed posts. */
const TEST_LABEL = /\btest(?:ing)?\b/iu;
/** Postgres cannot index much longer ones. */
const NAME_MAX_LENGTH = 200;

export type RiskLabel = 'High Risk' | 'Speculative';

export interface CallerIdentity {
  /** The same for every signal of one Caller. */
  readonly nameKey: string;
  readonly displayName: string;
  /** Never to be followed. */
  readonly isTest: boolean;
  /** Belongs to the signal, not to the Caller. */
  readonly riskLabel: RiskLabel | null;
}

/** Null when the name cannot tell one Caller from another. */
export function identifyCaller(signalName: string | null): CallerIdentity | null {
  const fullName = signalName?.normalize('NFKC').replace(/\s+/gu, ' ').trim() ?? '';
  if (fullName === '' || fullName.length > NAME_MAX_LENGTH) return null;
  const displayName = fullName.replace(RISK_SUFFIX, '');
  return {
    nameKey: displayName.toLowerCase(),
    displayName,
    isTest: TEST_LABEL.test(fullName),
    riskLabel: RISK_LABELS.find(([pattern]) => pattern.test(fullName))?.[1] ?? null,
  };
}
