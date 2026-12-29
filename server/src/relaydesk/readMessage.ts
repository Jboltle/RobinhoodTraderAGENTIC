/**
 * What a Caller's message does to a position they already hold, by fixed rules.
 *
 * RelayDesk sends no structured exits: every trim and exit is message text.
 * Only wording we know is read as a sale. A sale that is conditional, negated,
 * planned or contradicted anywhere in the message is `unclear` and sells nothing.
 */
import { readTarget, readTickers, type ExitTarget } from './readTarget.js';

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

export type MessageReading =
  | ExitReading
  | { readonly kind: 'average' }
  | { readonly kind: 'no_action' }
  /** `problem` completes "message ..." and never quotes the Caller. */
  | { readonly kind: 'unclear'; readonly problem: string };

export interface Message {
  readonly text: string;
  readonly occurredAt: Date;
  /** RelayDesk cut the text short, so a condition may be missing. */
  readonly isTruncated: boolean;
  /** RelayDesk calls it a recap of trades already over. */
  readonly isRecap: boolean;
}

const CARD_FOOTER = /^\s*@.*(?:LIVE DASHBOARD|\d{1,2}:\d{2}\s*[AP]M).*$/gim;
const QUOTED_LINE = /^\s*>.*$/gm;
const LINK_MENTION_OR_EMOJI = /https?:\/\/\S+|<(?:[@#][!&]?|a?:\w+:)\d+>|@[A-Za-z]\w*/g;
const MARKDOWN = /\*+|`+|~~|__|\|\|/g;

const CLOSE_OR_TRIM_CARD =
  /(?:^[^\w\n]*close or trim\b|\bclose or trim(?=\s*(?:&|and)\s*set\b))(?:\s*(?:&|and)\s*set (?:your )?(?:sl|stop) to (?:be|break\s?even)\b)?/gim;

const SOLD_TOTAL = /\bsold\s+(\d+)\s+of\s+(?:my\s+)?(\d+)\b(?!\/)/gi;
const STILL_RUNNING = /\b(\d+)\s+still\s+running\b/gi;

const SHARE = String.raw`(?:half|some|most|part(?:ial)?s?|a (?:few|third|quarter)|\d\/\d (?=of\b)|(?!100%)\d+% (?=of\b))`;
const TRIM = new RegExp(
  [
    String.raw`\btrimm(?:ed|ing)\b(?:\s+${SHARE})?`,
    String.raw`\btrim\b(?!\s*targets?\b)(?:\s+${SHARE})?`,
    String.raw`\b(?:sold|selling|sell|closed)\s+${SHARE}`,
    String.raw`\b(?:took|taking)\s+${SHARE}\s+(?:off|profits?)\b`,
    String.raw`\bscal(?:ed|ing) out\b`,
    String.raw`\b(?:runners? only|only runners?|(?:leaving|left) (?:a |my )?runners?)\b`,
  ].join('|'),
  'gi'
);

const EVERYTHING = String.raw`(?:(?:the|my) (?:rest|remaining|remainder|last)|everything|all(?!\s+(?:but|day|week|time)\b)|100%)`;
const FULL_EXIT_WORDING = [
  String.raw`\b(?:fully|completely)\s+out\b`,
  String.raw`(?<!\b(?:go|going|went)\s)\ball\s+out\b`,
  String.raw`\b(?:i'?m|i am)\s+out\b(?=\s*(?:$|[.,!]|of\b|here\b|at\s+[-+$\d]))`,
  String.raw`\b(?:sold|closed|out of)\s+${EVERYTHING}`,
  String.raw`\bstopped\s+out\b`,
  String.raw`\bposition\s+closed\b`,
  String.raw`\bclosed\s+(?:out\s+)?(?:my|the|this)\s+position\b`,
];

const AVERAGE =
  /\b(?:averag(?:ed|ing)\s+(?:down|up|in)|add(?:ed|ing)\s+(?:some\s+)?(?:more|to|again)|doubl(?:ed|ing)\s+down|new\s+(?:avg|average)|dca(?:'?d)?)\b/i;

/** Talk of selling that states no amount, or that we have no pattern for. */
const SALE_TALK =
  /\b(?:sold(?!\s?-?off)|sell(?!\s?-?off)|dump(?:ed|ing)|selling(?!\s+pressure)|exit(?:ed|ing)?|closing\s+(?:my|the|out)|tak(?:e|ing)\s+(?:\w+\s+)?profits?|took\s+(?:\w+\s+)?profits?)\b|^[^\w\n]*closed\b/im;

/** A sale in the message happened only if nothing in it says otherwise. */
const DOUBTS: readonly (readonly [problem: string, pattern: RegExp])[] = [
  ['is conditional', /\b(?:if|unless|once|when|wen|until|till|in case|depending|assuming)\b/i],
  [
    'is a plan or a suggestion',
    /\b(?:might|may(?!\s*\d)|maybe|can|could|would|should|will|shall|possibly|probably|likely|let'?s)\b|\w'll\b/i,
  ],
  [
    'is a plan or a suggestion',
    /\b(?:gonna|wanna|going to|plan(?:s|ning)?|look(?:ing)? to|want|consider(?:ing)?|think(?:ing)?|about to|try(?:ing)?)\b/i,
  ],
  [
    'is a plan or a suggestion',
    /\b(?:ready|soon|later|next|wait(?:ing)?|hop(?:e|ed|ing)|to (?:trim|sell|close|exit|take|get out))\b/i,
  ],
  ['is negated', /\b(?:not|no|never|without|nor|neither|yet|cannot|(?:do|did|does|is|was|have|has|wo|ca)nt)\b|n't\b/i],
  ['offers a choice', /\bor\b|\b(?:close|trim|sell|exit|hold)\s*\/\s*(?:close|trim|sell|exit|hold)\b/i],
  ['asks a question', /\?/],
  ["may be about someone else's trade", /\b(?:anyone|everyone|everybody|someone|those|who|you guys|he|she|they)\b/i],
  ['looks back at an earlier day', /\b(?:yesterday|last (?:week|month|time|year)|recap)\b/i],
  [
    'names a level for a sale that may not have happened',
    /\b(?:trim|sell|exit|close)(?:\s+\S+){0,3}?\s*(?:\bat|@|\baround|\bnear)\s*[-+$]?\d/i,
  ],
  [
    'also opens a position',
    /\b(?:bought|buying|bto|re-?ent(?:er|ry)\w*|enter(?:ed|ing)|new entry|roll(?:ed|ing)|back in)\b/i,
  ],
  ['is about a spread', /\b(?:spreads?|condors?|butterfl(?:y|ies)|strangles?|straddles?|legs?)\b/i],
];

/** Signs that a "full exit" left something open. */
const KEEPS_SOME =
  /\b(?:still|hold(?:ing)?|keep(?:ing)?|kept|runners?|(?<!(?:nothing|none)\s)left|leaving|half|partials?|some|most|except|besides|but|minus|swinging|riding)\b/i;

export function readMessage(message: Message): MessageReading {
  const text = clean(message.text);
  const words = text.replace(CLOSE_OR_TRIM_CARD, ' ');
  const isCloseOrTrim = words !== text;

  const totals = [...words.matchAll(SOLD_TOTAL)].map(([, sold, size]) => ({
    totalSoldSoFar: Number(sold),
    totalSize: Number(size),
  }));
  const soldTotal = totals[0] ?? null;
  const isSoldOut = soldTotal !== null && soldTotal.totalSoldSoFar === soldTotal.totalSize;

  const tickers = readTickers(words);
  const fullExit = fullExitPattern(tickers);
  const saysFullExit = words.search(fullExit) >= 0;
  const isFullExit = saysFullExit || isSoldOut;
  const isTrim = soldTotal !== null || words.search(TRIM) >= 0;
  const isAverage = AVERAGE.test(words);
  const isSale = isFullExit || isTrim || isCloseOrTrim;

  if (!isSale && !SALE_TALK.test(words) && !mayLeave(tickers, words))
    return { kind: isAverage ? 'average' : 'no_action' };

  if (message.isTruncated) return unclear('may be a sale, but is cut off');
  if (message.isRecap) return unclear('looks back at an earlier day');
  const doubt = DOUBTS.find(([, pattern]) => pattern.test(words));
  if (doubt) return unclear(doubt[0]);
  if (isAverage) return unclear('both adds and sells');
  if (!isSale) return unclear('speaks of a sale without saying how much');
  if (totals.some((total) => !isSameTotal(total, totals[0]) || !isPossibleTotal(total))) {
    return unclear('states sold totals that make no sense');
  }

  if (isFullExit) {
    const isPartlySold = soldTotal !== null && !isSoldOut;
    if (isPartlySold || keepsSome(words, fullExit)) return unclear('says fully out, but also that some is left');
  }

  const reading = readTarget(words, message.occurredAt);
  if ('problem' in reading) return unclear(reading.problem);
  return { kind: exitKind({ isFullExit, isCloseOrTrim }), target: reading.target, soldTotal };
}

const unclear = (problem: string): MessageReading => ({ kind: 'unclear', problem });

function exitKind({ isFullExit, isCloseOrTrim }: { isFullExit: boolean; isCloseOrTrim: boolean }): ExitKind {
  if (isFullExit) return 'full_exit';
  return isCloseOrTrim ? 'close_or_trim' : 'trim';
}

const clean = (text: string): string =>
  text
    .replace(/[‘’]/g, "'")
    .replace(MARKDOWN, '')
    .replace(QUOTED_LINE, '')
    .replace(CARD_FOOTER, '')
    .replace(LINK_MENTION_OR_EMOJI, ' ');

/** "closed XYZ" sells, but "XYZ closed ATH" is news, so these need a ticker the message really names. */
function fullExitPattern(tickers: ReadonlySet<string>): RegExp {
  const named = String.raw`(?:(?:my|the|all|of)\s+)*\$?(?:${[...tickers].join('|')})\b(?!\s+gap\b)`;
  const aboutTicker = [
    String.raw`(?:^|[^\w\s]\s*|\b(?:i'?m|am|now|got|getting|sold|and|officially)\s+)out\s+of\s+${named}`,
    String.raw`\b(?:closed|closing|exit|exited|exiting)\s+(?:out\s+)?${named}`,
  ];
  return new RegExp([...FULL_EXIT_WORDING, ...(tickers.size > 0 ? aboutTicker : [])].join('|'), 'gim');
}

/** "Stay out of XYZ", "Cutting XYZ": too close to an exit to call it chatter. */
const mayLeave = (tickers: ReadonlySet<string>, words: string): boolean =>
  [...tickers].some((ticker) =>
    new RegExp(
      String.raw`(?:\bout\s+of|(?<!\b(?:check|watch|look|break|breaking)\s)\bout|\bcut(?:ting)?)\s+(?:(?:my|the|all)\s+)*\$?${ticker}\b`,
      'i'
    ).test(words)
  );

const isSameTotal = (a: SoldTotal, b: SoldTotal | undefined): boolean =>
  a.totalSoldSoFar === b?.totalSoldSoFar && a.totalSize === b.totalSize;

const isPossibleTotal = ({ totalSoldSoFar, totalSize }: SoldTotal): boolean =>
  totalSoldSoFar > 0 && totalSoldSoFar <= totalSize;

function keepsSome(words: string, fullExit: RegExp): boolean {
  const isStillRunning = [...words.matchAll(STILL_RUNNING)].some(([, count]) => Number(count) > 0);
  // The sales themselves say "half" and "the rest"; only what is said beside them counts.
  const beside = words.replace(STILL_RUNNING, ' ').replace(fullExit, ' ').replace(TRIM, ' ');
  return isStillRunning || KEEPS_SOME.test(beside);
}
