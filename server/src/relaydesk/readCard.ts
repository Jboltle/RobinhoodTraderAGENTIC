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
const TRIMMING_CARD =
  /^\W*Trimming [A-Z]{1,6} \d+(?:\.\d+)? ?[CP] \d{1,2}[./-]\d{1,2}(?:\/\d{2,4})?\s*\|?\s*Value:[^\n]*/m;
/** Where a card names its contract. The ticker is never another word there, so "NOW" is one too. */
const CONTRACT_SLOTS = [
  /(—\s*)([A-Z]{1,6}\s+\d+(?:\.\d+)?[CP]\s*·)/g,
  /^(\W*Trimming )([A-Z]{1,6} \d+(?:\.\d+)? ?[CP] \d)/gm,
  /^([^\w\n$]*)([A-Z]{1,6} \d+(?:\.\d+)?[CP] \d{4}-\d{2}-\d{2}\b)/gm,
];

/** The bot adds this once a trim pays for the rest. Its "can no" is not about the sale. */
const STOP_NOTE =
  /\bStop moved to break-?even\.\s*Trim filled at [^\n—]{1,80}—[^\n.]{0,80}\bcan no\b[^\n.]{0,80}\.[^\S\n]*$/gim;
/** A filler word in the bot's line about a pair. One that casts doubt or tells of a sale is not the bot's. */
const PAIR_WORD = String.raw`(?!(?:if|unless|once|when|until|might|may|maybe|can|could|would|should|will|shall|possibly|probably|likely|not?|never|without|want|wait|hope|try|soon|later|next|trim|sell|sold|sale|close|closed|exit|exited|out)\b)[a-z]+`;
/**
 * The bot adds this line to an update on one half of a call and put pair. It is
 * about the other half, so neither its contract nor its "already trimmed" counts.
 */
const PAIR_NOTE = new RegExp(
  String.raw`^[^\S\n]*🔗 ${PAIR_WORD} with the (\d+(?:\.\d+)?[CP]) — ` +
    String.raw`(?:both ${PAIR_WORD} now run the ${PAIR_WORD} plan` +
    String.raw`|this (?:${PAIR_WORD} ){1,4}the ${PAIR_WORD} plan; the \1 ${PAIR_WORD} its own ${PAIR_WORD} \(it has already trimmed\))` +
    String.raw`\.[^\S\n]*$`,
  'gim'
);
/** The Caller's own remarks at the end of a Trimming card. */
const TRIMMING_NOTES = /^\W*Notes:[\s\S]*/m;
/** A note that is about the sale, or that may take it back. */
const NOTE_ON_SALE =
  /\b(?:trim\w*|sell\w*|sold|sale|exit\w*|clos(?:e|ed|ing)|fill(?:ed|s)?|out|plan\w*|wait(?:ing)?|yet|never|did(?:n't| not)|should|yesterday|bought back|re-?enter\w*)\b|\b(?:do|doing|did|take|taking)\s+(?:it|this|that)\b|^(?:\W*Notes:)?\W*(?:if|when|once|unless)\b/i;
const TAKEN_BACK =
  /\b(?:ignore|disregard|typo|wrong|correction|cancel\w*|mistake|scratch|instead|meant|nvm|never\s?mind|hold off|oops|my bad|delete|(?:an?|just|only) (?:plan|idea)|no(?:t my)? trade|actually an? (?:put|call))\b/i;

const SOLD_TOTAL = /\bsold\s+(\d+)\s+of\s+(\d+)\b(?!\/)/gi;
const STILL_RUNNING = /\b(\d+)\s+still\s+running\b/gi;

/** The card's own words for a full exit, or a line that says only that. */
const CARD_FULL_EXIT =
  /\bSOLD ALL\b(?=[^—\nA-Za-z]{0,20}—)|\bposition\s+closed\b|^[^\w\n]*(?:fully out|all out|sold all)[^\w\n]*$/gim;
/** Other words for a full exit. They agree with a card that sold everything, and contradict one that trimmed. */
const ADDED_FULL_EXIT =
  /\b(?:(?:fully|completely|all|stopped)\s+out|i'?m\s+out|out\s+of\s+(?!the\s+money)\$?[a-z]+|(?:sold|closed|exited)\s+(?:all|everything|(?:the|my)\s+(?:rest|remaining|remainder|last))|(?:closed|exited|exiting|closing)\s+(?:out|(?:(?:my|the|this)\s+)?position))\b/i;
/** "Closed XYZ": the words may be in any case, the ticker may not. */
const ADDED_TICKER_EXIT =
  /\b(?:[Cc]los(?:ed|ing)|CLOSED|[Ee]xit(?:ed|ing)|EXITED)\s+(?:(?:my|the)\s+)?(?:\$[A-Za-z]|[A-Z]{2,5}\b)/;
/** "Out of principal, risk free runners": the stake is out, the runners are not. */
const STAKE_OUT =
  /(?<!\b(?:[Aa]ll|[Ff]ully|[Cc]ompletely|[Ii]'?m|am)\s)\b[Oo]ut of [a-z]+,?\s+(?:and\s+)?(?:with\s+)?risk[\s-]free runners?\b/g;
const TRIM_WORDS = /\b(?:trimm(?:ed|ing)|trim)\b(?:\s+(?:some|half|most))?|\brunners? only\b/gi;
const KEEPS_SOME =
  /\b(?:still|hold(?:ing)?|keep(?:ing)?|kept|runners?|(?<!(?:nothing|none)\s)left|leaving|half|partials?|some|most|except|besides|but|minus|swinging|riding)\b/i;

/** The card without its "Close or trim" line, whose "or" is not a doubt. */
export const withoutCloseOrTrim = (text: string): string => text.replace(CLOSE_OR_TRIM, ' ');

/**
 * The part of the text in which a word such as "can", "next" or "?" casts doubt
 * on the sale. A Trimming card with a price states a sale that was made, so its
 * notes count only where they are about that sale.
 */
export function openToDoubt(text: string): string {
  const words = withoutCloseOrTrim(text).replace(PAIR_NOTE, ' ').replace(STOP_NOTE, ' ');
  const isPricedTrim = /Value:.*\d/.test(words.match(TRIMMING_CARD)?.[0] ?? '');
  return isPricedTrim ? words.replace(TRIMMING_NOTES, notesOnSale) : words;
}

const notesOnSale = (notes: string): string =>
  notes
    .replace(STAKE_OUT, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => NOTE_ON_SALE.test(sentence))
    .join('\n');

const isUpdate = (text: string): boolean => withoutCloseOrTrim(text) !== text;

export const isCard = (text: string): boolean => HEADED_CARD.test(text) || TRIMMING_CARD.test(text) || isUpdate(text);

export function readCard(text: string, occurredAt: Date): ExitReading | UnclearReading {
  const words = withoutCloseOrTrim(text).replace(PAIR_NOTE, ' ');

  const totals = [...words.matchAll(SOLD_TOTAL)].map(([, sold, size]) => ({
    totalSoldSoFar: Number(sold),
    totalSize: Number(size),
  }));
  const soldTotal = totals[0] ?? null;
  if (totals.some((total) => !isSameTotal(total, soldTotal) || !isPossibleTotal(total)))
    return unclear(IMPOSSIBLE_TOTAL);

  const besideFullExit = words.replace(CARD_FULL_EXIT, ' ');
  const isFullExit = besideFullExit !== words || (soldTotal !== null && isSoldOut(soldTotal));
  if (isFullExit && ((soldTotal !== null && !isSoldOut(soldTotal)) || keepsSome(besideFullExit))) {
    return unclear('says fully out, but also that some is left');
  }

  if (TAKEN_BACK.test(words)) return unclear('may take back what the card says');

  const besideStake = words.replace(STAKE_OUT, ' ');
  if (!isFullExit && (ADDED_FULL_EXIT.test(besideStake) || ADDED_TICKER_EXIT.test(besideStake)))
    return unclear('adds a full exit to a card that says otherwise');

  const reading = readTarget(withMarkedTickers(words), occurredAt);
  if ('problem' in reading) return unclear(reading.problem);
  if (reading.target.kind === 'ticker') return unclear('is laid out like a card, but names no contract');
  return {
    kind: isFullExit ? 'full_exit' : isUpdate(text) ? 'close_or_trim' : 'trim',
    target: reading.target,
    soldTotal,
  };
}

const withMarkedTickers = (words: string): string =>
  CONTRACT_SLOTS.reduce((text, slot) => text.replace(slot, '$1$$$2'), words);

const isSameTotal = (a: SoldTotal, b: SoldTotal | null): boolean =>
  a.totalSoldSoFar === b?.totalSoldSoFar && a.totalSize === b.totalSize;

function keepsSome(words: string): boolean {
  const isStillRunning = [...words.matchAll(STILL_RUNNING)].some(([, count]) => Number(count) > 0);
  // A trim line may say "some"; only what is said beside it counts.
  return isStillRunning || KEEPS_SOME.test(words.replace(STILL_RUNNING, ' ').replace(TRIM_WORDS, ' '));
}
