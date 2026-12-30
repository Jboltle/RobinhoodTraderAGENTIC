import type { ExitTarget } from './readTarget.js';

/**
 * "Sold X of Y": a running total, not the size of this sale, so it never sets
 * how much to sell. X equal to Y is a full close. Whether the card repeats an
 * earlier one is the trader's call: that takes the Caller's previous cards.
 */
export interface SoldTotal {
  readonly totalSoldSoFar: number;
  readonly totalSize: number;
}

/** `close_or_trim` is an automatic price update; `trim` is the Caller's own. Both sell the User's fixed %. */
export type ExitKind = 'trim' | 'full_exit' | 'close_or_trim';

export interface ExitReading {
  readonly kind: ExitKind;
  readonly target: ExitTarget;
  readonly soldTotal: SoldTotal | null;
}

/** A message that may be an exit. `problem` completes "message ..." and never quotes the Caller. */
export interface UnclearReading {
  readonly kind: 'unclear';
  readonly problem: string;
}

export type MessageReading =
  ExitReading | { readonly kind: 'average' } | { readonly kind: 'no_action' } | UnclearReading;

export const unclear = (problem: string): UnclearReading => ({ kind: 'unclear', problem });

export const IMPOSSIBLE_TOTAL = 'states sold totals that make no sense';

export const isPossibleTotal = ({ totalSoldSoFar, totalSize }: SoldTotal): boolean =>
  totalSoldSoFar > 0 && totalSoldSoFar <= totalSize;

export const isSoldOut = ({ totalSoldSoFar, totalSize }: SoldTotal): boolean => totalSoldSoFar === totalSize;
