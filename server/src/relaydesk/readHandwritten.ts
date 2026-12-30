/**
 * Sales a Caller types by hand.
 *
 * The message must be understood completely: every clause is either a sale in a
 * known form, with what was sold in its place, or a harmless remark. Looking for
 * sale words and a ticker separately sold the wrong trade far too easily, and a
 * list of warning words always misses some. A wrong sale can't be undone, while
 * an unclear one only asks the User to look, so widen these forms with care.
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
import { readNamedTrade, type ExitTarget } from './readTarget.js';

/** Remarks that may follow what was sold, by how sure the wording is that the sale happened. */
type Tense =
  /** "Trimmed XYZ at 2.50 from 1.25" */
  | 'past'
  /** "Out of XYZ at +30%". "Out at 105" may be a plan. */
  | 'state'
  /** "Trimming XYZ here". With a level it may be a plan. */
  | 'present';

interface SaleForm {
  readonly kind: 'trim' | 'full_exit';
  readonly tense: Tense;
  /** Matches one whole clause. `sold` holds what was sold and any remark after it. */
  readonly pattern: RegExp;
  /** How much of the contract the clause must name, where a ticker alone would leave the wording open to doubt. */
  readonly mustName?: 'strike' | 'contract';
}

interface Sale {
  readonly kind: 'trim' | 'full_exit';
  readonly target: ExitTarget;
  readonly soldTotal: SoldTotal | null;
}

const PRICE = String.raw`\$?(?:\d+(?:\.\d+)?|\.\d+)`;
const SPEAKER = String.raw`(?:(?:ok(?:ay)?|alright|just|now|finally|i|we|i'?ve|we'?ve|i'?m|we'?re|i am|we are|have|got|was)\s+)*`;
const SHARE = String.raw`(?:half|some|most|part|a (?:few|bit|little|third|quarter)|(?:\d\/\d|\d{1,2}%)(?=\s+of\b))`;
/** "Sold some XYZ puts" may open a short position; "sold some of my XYZ puts" can't. */
const SHARE_SOLD = String.raw`(?!(?:some|a few) (?!(?:of|my|our) ).*(?:\bcalls?|\bputs?|\d ?[cp])\b)${SHARE}`;
const EVERYTHING = String.raw`(?:all|everything|100%|(?:the|my) (?:rest|remaining|remainder|last))`;

const form = (kind: SaleForm['kind'], tense: Tense, pattern: string, mustName?: SaleForm['mustName']): SaleForm => ({
  kind,
  tense,
  pattern: new RegExp(`^${pattern}$`, 'i'),
  ...(mustName && { mustName }),
});

/** The first form that matches decides, so the narrower ones come first. */
const SALE_FORMS: readonly SaleForm[] = [
  form('trim', 'past', String.raw`${SPEAKER}trimmed(?: ${SHARE})?(?: off)? (?<sold>.+)`),
  form('trim', 'present', String.raw`${SPEAKER}trimming(?: ${SHARE})?(?: off)? (?<sold>.+)`),
  form(
    'trim',
    'present',
    String.raw`(?:${PRICE} ?[-–] ?)?(?:(?:1st|2nd|3rd|first|second|third|another) )?trim(?: ${SHARE})?(?: off| on)? (?<sold>.+)`
  ),
  form('trim', 'past', String.raw`(?<sold>.+) trimmed (?:@|at) ?${PRICE}`, 'strike'),
  form('trim', 'past', String.raw`${SPEAKER}(?:sold|closed) ${SHARE_SOLD} (?<sold>.+)`),
  form('trim', 'present', String.raw`${SPEAKER}(?:selling|sell) ${SHARE_SOLD} (?<sold>.+)`),
  form(
    'trim',
    'past',
    String.raw`${SPEAKER}took (?:${SHARE}|partials) (?:off(?: the table)?|profits?)(?: on| of| in)? (?<sold>.+)`
  ),
  form('trim', 'present', String.raw`(?<sold>.+) runners? only`),
  form('trim', 'present', String.raw`runners? only (?:on|for|in) (?<sold>.+)`),
  form('full_exit', 'past', String.raw`sold all exit \d+% (?<sold>.+)`),
  // "Closed XYZ 100C 1/16 at 50%" may mean half of it. "My last" says that nothing is left.
  form('full_exit', 'past', String.raw`${SPEAKER}closed my last (?<sold>.+) at \d+(?:\.\d+)?%`, 'contract'),
  form('full_exit', 'past', String.raw`${SPEAKER}stopped out of these (?<sold>.+)`, 'contract'),
  form('full_exit', 'past', String.raw`${SPEAKER}(?:sold|closed|exited|out of) ${EVERYTHING} (?<sold>.+)`),
  form('full_exit', 'past', String.raw`${SPEAKER}stopped out (?:of|on) (?<sold>.+)`),
  form('full_exit', 'past', String.raw`${SPEAKER}(?:closed|exited)(?: out)?(?: of)? (?<sold>.+)`),
  form('full_exit', 'present', String.raw`${SPEAKER}(?:closing|exiting|exit)(?: out)?(?: of)? (?<sold>.+)`),
  form('full_exit', 'state', String.raw`${SPEAKER}(?:(?:fully|completely|totally|all) out(?: of)?|out of) (?<sold>.+)`),
  form('full_exit', 'present', String.raw`(?<sold>.+?)(?: ?[-–—:])? (?:fully out|all out|stopped out|position closed)`),
];
const SOLD_TOTAL = new RegExp(String.raw`^${SPEAKER}sold (?<x>\d+) of (?:my )?(?<y>\d+)(?: of)? (?<sold>.+)$`, 'i');

const HERE = /(?<! for) (?:right )?(?:here|now)$/i;
const TODAY = / (?:for now|today)$/i;
/** A gain has its plus sign: "Closed XYZ 50%" may mean half of it. */
const GAIN = / (?:(?:at|for|up) )?\+\d+(?:\.\d+)?%$/i;
const LOSS = / (?:at|for|down) -\d+(?:\.\d+)?%$/i;
const OUTCOME =
  / (?:at (?:break ?even|b\/?e|even)|for (?:a )?(?:(?:small|tiny|quick|nice|solid|big) )?(?:loss|gain|profit|win))$/i;
const SOLD_AT = new RegExp(String.raw` (?:(?:at|@) ?|from )${PRICE}$`, 'i');
/** Beside a trim it hardly matters whether "50%" is the gain or the share. */
const TRIMMED_PERCENT = / (?:\d{1,2}%|(?:at|for) \d+%)$/i;

const REMARKS: Record<Tense, readonly RegExp[]> = {
  past: [HERE, TODAY, GAIN, LOSS, OUTCOME, SOLD_AT],
  state: [HERE, TODAY, GAIN, LOSS, OUTCOME],
  present: [HERE],
};

const DETERMINER = /^(?:(?:my|our|the|all|of) )+/i;
const POSITION_NOUN = / (?:position|contracts|cons|trade)$/i;

/** "1.00 - 1.40 ✅ 40%". Without the check mark, the range may be a plan. */
const TRIM_RESULT = new RegExp(
  String.raw`^[^\S\n]*${PRICE}(?: \(${PRICE}\))? ?[-–] ?${PRICE} ?✅ ?\+?\d[\d,]*(?:\.\d+)?%[^\S\n]*$`,
  'gm'
);
const DISCLAIMER = /^[^\S\n]*-# None of this is (?:financial|investment|investing) advice\.?[^\S\n]*$/gim;

const CLAUSE_END = /\n+|[,;]\s+|[.!…]+(?=\s|$)/;
const DECORATION = /[🔥🚀✅💰💵🤑🎉📈📉🏁💪👏🙌🟢🔴]\uFE0F?|[✂‼]\uFE0F?/gu;
const HARMLESS =
  /^(?:(?:nice|great|good|solid|easy|quick|clean|big|huge|trades?|wins?|winner|gains?|profits?|money|boom|gg|lfg|team|guys|fam|today|here|now|thanks|well done)(?: |$))+$|^\+\d+(?:\.\d+)?%$|^green is green$/i;
const KEEPS_REST =
  /^(?:still )?(?:holding|riding|letting|leaving|keeping) (?:the |my |some )?(?:rest|runners?|remaining|remainder)(?: run| ride)?$|^runners? only$|^(?:the )?rest (?:is )?(?:riding|running)$|^holding most$/i;
const TRIM_REMARK = new RegExp(
  String.raw`^\$\d[\d,]*(?:\.\d+)? gain \d[\d,]*(?:\.\d+)?%$|^holding runners ${PRICE} ?[-–] ?${PRICE} target$`,
  'i'
);
const KEEPS_NOTHING = /^(?:nothing left|none left|flat(?: now)?)$/i;

const UNKNOWN_FORM = 'may be a sale, but is not worded in a form we know';

export function readHandwritten(text: string, occurredAt: Date): ExitReading | UnclearReading {
  const ownWords = text.replace(DISCLAIMER, ' ');
  const besideResult = ownWords.replace(TRIM_RESULT, ' ');
  const clauses = besideResult
    .replace(DECORATION, ' ')
    .split(CLAUSE_END)
    .map((clause) => clause.replace(/\s+/g, ' ').trim())
    .filter((clause) => clause !== '');

  const sales: Sale[] = [];
  const remarks: string[] = [];
  for (const clause of clauses) {
    const sale = readSale(clause, occurredAt);
    if (sale === null) remarks.push(clause);
    else if ('problem' in sale) return sale;
    else sales.push(sale);
  }

  const [first] = sales;
  if (first === undefined) return unclear(UNKNOWN_FORM);
  if (sales.some(({ target }) => !isSameTarget(target, first.target))) return unclear('sells more than one trade');

  const kind = sales.some((sale) => sale.kind === 'full_exit') ? 'full_exit' : 'trim';
  if (kind === 'full_exit' && besideResult !== ownWords) return unclear(UNKNOWN_FORM);
  const known = kind === 'full_exit' ? [HARMLESS, KEEPS_NOTHING] : [HARMLESS, KEEPS_REST, TRIM_REMARK];
  if (!remarks.every((remark) => known.some((pattern) => pattern.test(remark)))) return unclear(UNKNOWN_FORM);

  return { kind, target: first.target, soldTotal: sales.find((sale) => sale.soldTotal)?.soldTotal ?? null };
}

/** The sale one clause states, or null when it states none in a form we know. */
function readSale(clause: string, occurredAt: Date): Sale | UnclearReading | null {
  const total = clause.match(SOLD_TOTAL)?.groups;
  if (total) {
    const soldTotal = { totalSoldSoFar: Number(total.x), totalSize: Number(total.y) };
    if (!isPossibleTotal(soldTotal)) return unclear(IMPOSSIBLE_TOTAL);
    const kind = isSoldOut(soldTotal) ? 'full_exit' : 'trim';
    return withTarget({ kind, tense: 'past' }, total.sold ?? '', soldTotal, occurredAt);
  }

  for (const { pattern, ...sale } of SALE_FORMS) {
    const sold = clause.match(pattern)?.groups?.sold;
    if (sold !== undefined) return withTarget(sale, sold, null, occurredAt);
  }
  return null;
}

function withTarget(
  { kind, tense, mustName }: Omit<SaleForm, 'pattern'>,
  sold: string,
  soldTotal: SoldTotal | null,
  occurredAt: Date
): Sale | UnclearReading {
  const remarks = kind === 'trim' && tense === 'past' ? [...REMARKS.past, TRIMMED_PERCENT] : REMARKS[tense];
  const named = withoutRemarks(sold, remarks).replace(DETERMINER, '').replace(POSITION_NOUN, '');
  const reading = readNamedTrade(named, occurredAt);
  if ('problem' in reading) return unclear(reading.problem);
  if (!namesEnough(reading.target, mustName)) return unclear(UNKNOWN_FORM);
  return { kind, target: reading.target, soldTotal };
}

function namesEnough(target: ExitTarget, mustName: SaleForm['mustName']): boolean {
  if (mustName === undefined || target.kind === 'contract') return true;
  return mustName === 'strike' && target.kind === 'partial_contract' && target.stated.strike !== undefined;
}

function withoutRemarks(sold: string, remarks: readonly RegExp[]): string {
  const shorter = remarks.reduce((text, remark) => text.replace(remark, ''), sold);
  return shorter === sold ? sold : withoutRemarks(shorter, remarks);
}

const isSameTarget = (a: ExitTarget, b: ExitTarget): boolean => JSON.stringify(a) === JSON.stringify(b);
