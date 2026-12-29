/**
 * How much of their own position a Caller's exit sells, for exits read by the
 * parser engine. Each account then sells that portion of what it holds. The
 * Caller's count never reaches an order: entries are sized from the user's
 * settings, so it does not fit the account's position. Jev sets its own portion.
 */
import { optionLabel, type Callout, type ExitPortion } from '../../shared/types.js';
import { DEFAULT_TRIM, SELL_ALL } from './decide.js';
import { readExitPortion } from './parseCallout.js';

const TRIM_WORDS =
  /\btrim|\brunners?\b|\bpartial|\bhalf\b|\bscal(?:e|ed|ing)\s+out\b|\b(?:some|most)\s+off\b|\b(?:sell|sold|selling|took|taking)\s+(?:some|most|part)\b/i;

/** Absorbs the float error a fraction leaves in the running position. */
const COUNT_EPSILON = 1e-6;

type CountUnit = 'units' | 'usd';

const countUnit = ({ sizeHint }: Callout): CountUnit | null => {
  if (!sizeHint) return null;
  return sizeHint.kind === 'usd' ? 'usd' : 'units';
};

const countIn = (callout: Callout, unit: CountUnit): number | null =>
  countUnit(callout) === unit ? callout.sizeHint!.value : null;

/**
 * The exit's portion: the fraction the Caller wrote ("Sold 4 of 20"), else
 * their stated count against what they had left, else half for a Trim and all
 * of it for a Sell. Null leaves an option Trim that says no more than "trim"
 * to the size-word rule in resolveExitContracts.
 *
 * `text` is the Caller's own words; `earlier` their callouts in this ticker
 * before this one, oldest first.
 */
export function callerExitPortion(exit: Callout, text: string, earlier: readonly Callout[]): ExitPortion | null {
  const written = readExitPortion(text);
  if (written && written.kind !== 'all_but_one') return written;

  const counted = portionOfStatedPosition(exit, earlier.filter((callout) => sameInstrument(callout, exit)));
  if (counted) return counted;

  if (!isTrim(exit, text)) return SELL_ALL;
  return exit.assetType === 'option' ? null : (written ?? DEFAULT_TRIM);
}

const isTrim = (exit: Callout, text: string): boolean =>
  TRIM_WORDS.test(text) || exit.positionSize === 'medium' || exit.positionSize === 'small';

function portionOfStatedPosition(exit: Callout, earlier: readonly Callout[]): ExitPortion | null {
  const unit = countUnit(exit);
  if (unit === null) return null;
  const left = statedPosition(earlier, unit);
  if (left === null) return null;
  const count = countIn(exit, unit)!;
  return count >= left - COUNT_EPSILON ? SELL_ALL : { kind: 'fraction', value: count / left };
}

/**
 * What the Caller has left by their own numbers; null once any part of it was
 * never stated.
 * ponytail: an exit the Caller never posted leaves the count too high, so a
 * later full exit sells only a part. Upgrade path: drop entries after a while.
 */
function statedPosition(earlier: readonly Callout[], unit: CountUnit): number | null {
  let held: number | null = null;
  for (const callout of earlier) {
    const count = countIn(callout, unit);
    if (callout.action === 'sell') held = leftAfterExit(held, callout, count);
    else if (held !== null) held = count === null ? null : held + count;
    else held = callout.isAddition ? null : count;
  }
  return held;
}

function leftAfterExit(held: number | null, { exitPortion, tickerOnlyExit }: Callout, count: number | null): number | null {
  if (tickerOnlyExit || exitPortion?.kind === 'all') return 0;
  if (held === null) return null;
  if (count !== null) return Math.max(held - count, 0);
  switch (exitPortion?.kind) {
    case 'fraction':
      return held * (1 - exitPortion.value);
    case 'all_but_one':
      return Math.min(held, 1);
    case undefined:
      return null;
  }
}

function sameInstrument(a: Callout, b: Callout): boolean {
  if (a.option === null || b.option === null) return a.option === b.option;
  return optionLabel(a.option) === optionLabel(b.option);
}
