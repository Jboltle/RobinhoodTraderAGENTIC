/**
 * Cards posted by the Callers' bots. Their layout is fixed, so the contract may
 * stand anywhere on the card and still be what was sold.
 */
import {
  IMPOSSIBLE_TOTAL,
  isPossibleTotal,
  isSoldOut,
  unclear,
  type ExitReading,
  type SoldTotal,
  type UnclearReading,
} from './messageReading.js';
import { readTarget } from './readTarget.js';

const CLOSE_OR_TRIM =
  /(?:^[^\w\n]*close or trim\b|\bclose or trim(?=\s*(?:&|and)\s*set\b))(?:\s*(?:&|and)\s*set (?:your )?(?:sl|stop) to (?:be|break\s?even)\b)?/gim;
/** "✂️ TRIM +25% — XYZ 100C · Jan 16" */
const HEADED_CARD = /\b(?:TRIM|SOLD ALL)\b[^—\nA-Za-z]{0,20}—\s*[A-Z]{1,6}\s+\d+(?:\.\d+)?[CP]\s*·/;
/** "Trimming XYZ 100 C 1/16", then "Value: @2.80" */
const TRIMMING_CARD = /^\W*Trimming [A-Z]{1,6} \d+(?:\.\d+)? ?[CP] \d{1,2}[./]\d{1,2}(?:\/\d{2,4})?\s*\|?\s*Value:/m;

const SOLD_TOTAL = /\bsold\s+(\d+)\s+of\s+(\d+)\b(?!\/)/gi;
const STILL_RUNNING = /\b(\d+)\s+still\s+running\b/gi;

/** The card's own words for a full exit, or a line that says only that. */
const CARD_FULL_EXIT =
  /\bSOLD ALL\b(?=[^—\nA-Za-z]{0,20}—)|\bposition\s+closed\b|^[^\w\n]*(?:fully out|all out|sold all)[^\w\n]*$/gim;
/** A sale typed under the card, which may be about another trade. */
const OTHER_SALE =
  /\b(?:(?:fully|completely|all|stopped)\s+out|out\s+of|i'?m\s+out|(?:sold|closed)\s+(?:all|everything|the\s+rest)|(?:closed|exited|exiting|closing)\s+(?:out\s+)?(?:my\s+|the\s+)?\$?[a-z]+)\b/i;
const TRIM_WORDS = /\b(?:trimm(?:ed|ing)|trim)\b(?:\s+(?:some|half|most))?|\brunners? only\b/gi;
const KEEPS_SOME =
  /\b(?:still|hold(?:ing)?|keep(?:ing)?|kept|runners?|(?<!(?:nothing|none)\s)left|leaving|half|partials?|some|most|except|besides|but|minus|swinging|riding)\b/i;

/** The card without its "Close or trim" line, whose "or" is not a doubt. */
export const withoutCloseOrTrim = (text: string): string => text.replace(CLOSE_OR_TRIM, ' ');

const isUpdate = (text: string): boolean => withoutCloseOrTrim(text) !== text;

export const isCard = (text: string): boolean => HEADED_CARD.test(text) || TRIMMING_CARD.test(text) || isUpdate(text);

export function readCard(text: string, occurredAt: Date): ExitReading | UnclearReading {
  const words = withoutCloseOrTrim(text);

  const totals = [...words.matchAll(SOLD_TOTAL)].map(([, sold, size]) => ({
    totalSoldSoFar: Number(sold),
    totalSize: Number(size),
  }));
  const soldTotal = totals[0] ?? null;
  if (totals.some((total) => !isSameTotal(total, soldTotal) || !isPossibleTotal(total)))
    return unclear(IMPOSSIBLE_TOTAL);

  const besideFullExit = words.replace(CARD_FULL_EXIT, ' ');
  if (OTHER_SALE.test(besideFullExit)) return unclear('adds a sale in other words to a card');

  const isFullExit = besideFullExit !== words || (soldTotal !== null && isSoldOut(soldTotal));
  if (isFullExit && ((soldTotal !== null && !isSoldOut(soldTotal)) || keepsSome(besideFullExit))) {
    return unclear('says fully out, but also that some is left');
  }

  const reading = readTarget(words, occurredAt);
  if ('problem' in reading) return unclear(reading.problem);
  if (reading.target.kind === 'ticker') return unclear('is laid out like a card, but names no contract');
  return {
    kind: isFullExit ? 'full_exit' : isUpdate(text) ? 'close_or_trim' : 'trim',
    target: reading.target,
    soldTotal,
  };
}

const isSameTotal = (a: SoldTotal, b: SoldTotal | null): boolean =>
  a.totalSoldSoFar === b?.totalSoldSoFar && a.totalSize === b.totalSize;

function keepsSome(words: string): boolean {
  const isStillRunning = [...words.matchAll(STILL_RUNNING)].some(([, count]) => Number(count) > 0);
  // A trim line may say "some"; only what is said beside it counts.
  return isStillRunning || KEEPS_SOME.test(words.replace(STILL_RUNNING, ' ').replace(TRIM_WORDS, ' '));
}
