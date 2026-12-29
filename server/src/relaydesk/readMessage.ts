/**
 * What a Caller's message does to a position they already hold, by fixed rules.
 *
 * RelayDesk sends no structured exits: every trim and exit is message text.
 * A bot's card is read by its layout, and anything typed by hand must match a
 * known form exactly. A message that hints at a sale but fits neither, or that
 * is conditional, negated or planned, is `unclear` and sells nothing.
 */
import { unclear, type MessageReading } from './messageReading.js';
import { isCard, readCard, withoutCloseOrTrim } from './readCard.js';
import { readHandwritten } from './readHandwritten.js';
import { isTickerWord } from './readTarget.js';

export interface Message {
  readonly text: string;
  readonly occurredAt: Date;
  /** RelayDesk cut the text short, so a condition may be missing. */
  readonly isTruncated: boolean;
  /** RelayDesk calls it a recap of trades already over. */
  readonly isRecap: boolean;
}

const BLOCK_QUOTE = /^[^\S\n]*>>>[\s\S]*/gm;
const QUOTED_LINE = /^[^\S\n]*>.*$/gm;
const STRUCK_TEXT = /~~[\s\S]*?~~/g;
const CARD_FOOTER = /^[^\S\n]*@.*(?:LIVE DASHBOARD|\d{1,2}:\d{2}\s*[AP]M).*$/gim;
const MARKDOWN = /\*+|`+|~~|__|\|\|/g;
const LINK = /https?:\/\/\S+/g;
const GROUP_PING = /<@&\d+>|@(?:everyone|here)\b/gi;
const PERSON_OR_EMOJI = /<(?:[@#]!?|a?:\w+:)\d+>|@[A-Za-z]\w*/g;
const PERSON = /<@!?\d+>|@[A-Za-z]/;

const AVERAGE =
  /\b(?:averag(?:ed|ing)\s+(?:down|up|in)|add(?:ed|ing)\s+(?:some\s+)?(?:more|to|again)|doubl(?:ed|ing)\s+down|new\s+(?:avg|average)|dca(?:'?d)?)\b/i;

/** Any talk of selling. Too much is fine here: it decides only what is flagged, never what is sold. */
const SALE_HINT = new RegExp(
  [
    String.raw`\btrim(?:med|ming|s)?\b(?!\s*targets?\b)`,
    String.raw`\b(?:sold|sell|selling)\b(?!\s?-?off|\s+pressure)`,
    String.raw`\b(?:exit(?:ed|ing|s)?|dump(?:ed|ing)|unload(?:ed|ing)|liquidat(?:ed|ing)|partials?|runners?)\b`,
    String.raw`\b(?:offload|flatten|peel|bail|ditch)(?:ed|ing)?\b`,
    String.raw`\b(?:scal(?:ed|ing)|cash(?:ed|ing)|g[eo]t(?:ting)?|we'?re|we are)\s+out\b`,
    String.raw`\b(?:lock(?:ed|ing)\s+in|(?:secur|book|bank)(?:ed|ing)\s+(?:\w+\s+){0,2}(?:profits?|gains?))\b`,
    String.raw`\bout\s*(?:(?:at|@)\s*\$?\.?\d|here\b|now\b)`,
    String.raw`(?<!\bthe\s)\b(?:clos(?:e|ing)|cut(?:ting)?)\s+(?:it|this|that|these|them|em|my|half|some|most|all|everything|here|now|out|the\s+(?:rest|position|trade))\b`,
    String.raw`\bt(?:ook|ake|aking)\s+(?:the|my|a)\s+(?:\w+\s+)?(?:l|loss)\b`,
    // "XYZ - out", or a line that says only "Out"
    String.raw`(?:^|\n|[-–—:]\s)[^\w\n]*out[^\w\n]*(?:$|\n)`,
    String.raw`\bstopped\b|\b(?:stop|sl)\s+(?:(?:was|got)\s+)?hit\b|\bhit\s+(?:(?:my|our|the)\s+)?(?:stop|sl)\b`,
    // "Closed at 2.50" is a sale when it is the Caller or a position that closed, and news when it is a ticker.
    String.raw`(?:^|\n|[.,!]\s+|\b(?:i|we|i'?ve|we'?ve|just|have|position|trade|contracts|calls|puts|all)\s+)closed\b`,
    String.raw`\b(?:took|take|taking)\s+(?:\w+\s+){0,2}(?:off|profits?)\b`,
    String.raw`\b(?:fully|completely|totally|all|stopped|i'?m|i am)\s+out\b(?!\s+of\s+the\s+money)`,
    String.raw`(?<!\b(?:way|far|deep)\s)\bout\s+of\b(?!\s+(?:the\s+money|town|nowhere))`,
    String.raw`(?<!\bmarkets?\s)\bclosed\b(?!\s+(?:above|below|over|under|near|at|ath|green|red|flat|strong|weak|up|down|higher|lower|the\s+(?:gap|day|week|month))\b)`,
  ].join('|'),
  'i'
);
/** "Cutting XYZ", "Closing my XYZ", "im out XYZ": a sale only if a ticker follows. */
const TICKER_SALE_HINT =
  /(?<!\b(?:[Cc]heck|[Ww]atch|[Ll]ook|[Bb]reak|[Bb]reaking)\s)\b(?:[Oo]ut|OUT|[Cc]ut(?:ting)?|CUT(?:TING)?|[Cc]los(?:e|ing)|CLOS(?:E|ING))\s+(?:(?:out|my|the|all|of)\s+)*(?:\$[A-Za-z]{1,6}|([A-Z]{1,5}))\b/g;

/** Wording that says the sale did not happen, or not yet, or was not the Caller's. */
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

export function readMessage(message: Message): MessageReading {
  const ownWords = withoutMarkup(message.text);
  const text = ownWords.replace(PERSON_OR_EMOJI, ' ');

  const isAverage = AVERAGE.test(text);
  if (!hintsAtSale(text)) return { kind: isAverage ? 'average' : 'no_action' };

  if (message.isTruncated) return unclear('may be a sale, but is cut off');
  if (message.isRecap) return unclear('looks back at an earlier day');
  const words = withoutCloseOrTrim(text);
  const doubt = DOUBTS.find(([, pattern]) => pattern.test(words));
  if (doubt) return unclear(doubt[0]);
  if (isAverage) return unclear('both adds and sells');

  if (isCard(text)) return readCard(text, message.occurredAt);
  if (PERSON.test(ownWords)) return unclear("may be about someone else's trade");
  // Custom emoji stay in, so a message with one matches no form: we can't tell what it means.
  return readHandwritten(ownWords, message.occurredAt);
}

/** The Caller's own words. What they quoted or struck out, they are not saying. */
const withoutMarkup = (text: string): string =>
  text
    .replace(/[‘’]/g, "'")
    .replace(STRUCK_TEXT, ' ')
    .replace(MARKDOWN, '')
    .replace(BLOCK_QUOTE, '')
    .replace(QUOTED_LINE, '')
    .replace(CARD_FOOTER, '')
    .replace(LINK, ' ')
    .replace(GROUP_PING, ' ');

const hintsAtSale = (text: string): boolean =>
  SALE_HINT.test(text) ||
  [...text.matchAll(TICKER_SALE_HINT)].some(([, bareTicker]) => bareTicker === undefined || isTickerWord(bareTicker));
