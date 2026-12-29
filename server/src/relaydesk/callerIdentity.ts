/**
 * Which Caller a RelayDesk signal belongs to, read from the name on its
 * entries. RelayDesk sends no Caller id: it splits one Caller into up to three
 * signals, such as "Name" and "Name — High Risk", and posts their exits under
 * only one of them.
 *
 * Only decides for a signal seen for the first time. After that the database
 * holds the answer (callerDirectory.ts), so it can be corrected there.
 */

const RISK_SUFFIX = /[\s\p{Pd}]+(?:high[\s\p{Pd}]*risk|speculative)$/iu;
/** Anywhere in the name: missing a label would let a risky callout pass as a normal one. */
const RISK_LABELS: readonly (readonly [RegExp, RiskLabel])[] = [
  [/\bhigh[\s\p{Pd}]*risk\b/iu, 'High Risk'],
  [/\bspeculative\b/iu, 'Speculative'],
];
const SPACES_AND_DASHES = /[\s\p{Pd}]+/gu;
/** RelayDesk sends "(Testing)". Wider than that, because skipping a feed is safer than buying what a test feed posts. */
const TEST_LABEL = /\btest(?:ing)?\d*\b/iu;
/** Postgres cannot index much longer ones. */
const NAME_MAX_LENGTH = 200;

export type RiskLabel = 'High Risk' | 'Speculative';

export interface CallerIdentity {
  /** The same for every signal of one Caller: lower case, without spaces or dashes. */
  readonly nameKey: string;
  readonly displayName: string;
  readonly isTest: boolean;
  /** Belongs to the signal, not to the Caller. */
  readonly riskLabel: RiskLabel | null;
  /** The label is written in a way we do not remove, so this may be a Caller we know by another name. */
  readonly isLabelInName: boolean;
}

const findRiskLabel = (name: string): RiskLabel | null =>
  RISK_LABELS.find(([pattern]) => pattern.test(name))?.[1] ?? null;

/** Null when the name cannot tell one Caller from another. */
export function identifyCaller(signalName: string | null): CallerIdentity | null {
  const fullName = signalName?.normalize('NFKC').replace(/\s+/gu, ' ').trim() ?? '';
  if (fullName === '' || fullName.length > NAME_MAX_LENGTH) return null;
  const displayName = fullName.replace(RISK_SUFFIX, '');
  const nameKey = displayName.toLowerCase().replace(SPACES_AND_DASHES, '');
  if (nameKey === '') return null;
  return {
    nameKey,
    displayName,
    isTest: TEST_LABEL.test(fullName),
    riskLabel: findRiskLabel(fullName),
    isLabelInName: findRiskLabel(displayName) !== null,
  };
}
