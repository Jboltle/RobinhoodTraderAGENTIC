bash <<'PR21_REPLAY'
set -eu
REPO=${REPO:-/workspace}
OUT=${OUT:-$REPO/discord-test/relaydesk-capture/out}
SHA=${SHA:-6355ec5ed421ef1f898ad78c05de061766ca6466}
BASE=${BASE:-2d453985e0bc574f609a93e25ab627a8941007f1}
fail() { echo "STOPPED: $1"; exit 1; }

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' </dev/null || fail "needs Node 22 or newer"
OUT=$(realpath "$OUT") || fail "capture folder not found"
FILES=(); READS=()
for f in "$OUT"/*.jsonl "$OUT"/relaydesk-api-*.json; do
  [ -f "$f" ] || continue
  f=$(realpath "$f"); FILES+=("$f"); READS+=("--allow-fs-read=$f")
done
[ ${#FILES[@]} -gt 0 ] || fail "no capture files in the folder"

T=$(mktemp -d "${TMPDIR:-/tmp}/pr21-replay.XXXXXX"); T=$(realpath "$T")
git_() { git -C "$REPO" -c gc.auto=0 -c maintenance.auto=false -c core.hooksPath=/dev/null "$@" </dev/null; }
cleanup() { cd /; git_ worktree remove --force "$T/wt" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

for commit in "$SHA" "$BASE"; do
  git_ cat-file -e "$commit^{commit}" 2>/dev/null ||
    git_ fetch -q --no-tags --no-write-fetch-head origin "$commit" 2>"$T/log" || fail "could not fetch a PR commit from GitHub"
done
git_ worktree add -q --detach "$T/wt" "$SHA" 2>"$T/log" || fail "could not add the worktree"
mkdir "$T/wt/server/base"
git_ archive -o "$T/base.tar" "$BASE" server/src 2>"$T/log" && tar -xf "$T/base.tar" -C "$T/wt/server/base" --strip-components=1 || fail "could not read the base commit"

cat > "$T/wt/server/replay.ts" <<'REPLAY_TS'
/**
 * Replays captured RelayDesk messages through PR #21's mapper and prints counts and masked shapes only.
 * No network, no writes. Every printed label or word is a constant in this file or a string in the mapper's
 * own source (labels.json, written by the command). A value from the capture is only compared with
 * them, and anything unknown is counted as "other".
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import MAPPER_STRINGS from './labels.json' with { type: 'json' };
import { mapRelayDeskAlertToCallout as mapBefore } from './base/src/relaydesk/mapAlertToCallout.js';
import { mapRelayDeskAlertToCallout as map } from './src/relaydesk/mapAlertToCallout.js';

type Item = Record<string, unknown>;
type Verdict = ReturnType<typeof map>;
type Exit = Extract<Verdict, { kind: 'trim' | 'full_exit' | 'close_or_trim' }>;

const FAILURE_CODES = ['invalid_alert', 'needs_correction', 'missing_caller', 'missing_contract', 'unrecognized_entry', 'unsupported_event', 'exit_unmatched', 'management_message'];
const REASON_CODES = ['management', 'expiration_recap', 'market_commentary', 'no_entry_recognized', 'none'];
const EXIT_KINDS = ['trim', 'full_exit', 'close_or_trim'];
const TARGET_KINDS = ['contract', 'partial_contract', 'ticker'];
const UNCLEAR_PROBLEMS = [
  'may be a sale, but is cut off', 'looks back at an earlier day', 'is conditional', 'is a plan or a suggestion', 'is negated', 'offers a choice', 'asks a question',
  "may be about someone else's trade", 'names a level for a sale that may not have happened', 'also opens a position', 'is about a spread', 'both adds and sells',
  'speaks of a sale without saying how much', 'states sold totals that make no sense', 'says fully out, but also that some is left', 'gives a date in words',
  'names a date that does not exist', 'names more than one expiration', 'names more than one strike', 'names both calls and puts', 'names no ticker', 'names more than one ticker',
];

/** Layouts written by bots. Everything else counts as written by hand. */
const BOT_CARD = /^[^\w\n]*(?:TRIM|SOLD ALL)\b[^\n]*\b\d+(?:\.\d+)?[CP]\b|^\W*Trimming \$?[A-Z]{1,6} \d+(?:\.\d+)? [CP] \d/m;

/** Wording that made the mapper sell wrongly in invented messages. A hit needs a look; it is not proof of a mistake. */
const SUSPECT_WORDING: Record<string, RegExp> = {
  'a level or a time (below, above, by close, SL, target)': /\b(?:below|above|under|over|break(?:s|ing)?|loses|eod|(?:by|before|into|at) (?:the )?close|after|entry|sl|stop(?: is)?|tp\d?|targets?|levels?)\b|[<>]\s*\$?\d/i,
  'almost, avoid, instead, typo, struck out': /\b(?:almost|nearly|barely|avoid\w*|none|instead|typo|correction|ignore|scratch|disregard|hold off|stop trimming|regret)\b|~~/i,
  'someone else (you, congrats, a mention, CEO, fund)': /(?:^|\n)\s*(?:<@[!&]?\d+>|@[A-Za-z])|\b(?:you|your|congrats|nice job|members?|buddy|analysts?|ceo|insiders?|funds?|guidance)\b/i,
  'shares or stock': /\b(?:shares?|stocks?|common)\b/i,
  'a new position (grabbed, opened, starter, long)': /\b(?:grabb?ed|opened|starter|long|new position|added)\b/i,
};
const PART_WORDING = /\d\s?%\s*(?:here|of|$)|\b\d\/\d\b|\b\d+ of \d+\b|\b(?:remaining|partial\w*|mostly|lots?|tranches?|to go|open|third|quarter|first)\b/im;

const counts = new Map<string, number>();
const add = (key: string): void => void counts.set(key, (counts.get(key) ?? 0) + 1);
const known = (value: unknown, allowed: readonly string[]): string => (allowed.includes(value as string) ? (value as string) : 'other');
/** For values the mapper made, so that codes and reasons added in a later commit get their own row. */
const knownToMapper = (value: unknown, allowed: readonly string[]): string => known(value, [...allowed, ...MAPPER_STRINGS]);
const isObject = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const textOf = (item: Item): string => (typeof item.messagePreview === 'string' ? item.messagePreview : '');
const isExit = (verdict: Verdict): verdict is Exit => EXIT_KINDS.includes((verdict as { kind?: string }).kind ?? '');

function itemsInRow(row: unknown): unknown[] {
  if (!isObject(row)) return [];
  if (row.record === 'event' && row.source === 'rest') return [row.raw];
  if (row.kind === 'signal_candidate' || row.kind === 'activity_item') return [row.item];
  if (row.kind === 'activity_snapshot' && isObject(row.body)) return list(row.body.items);
  return [];
}

function itemsInSweep(sweep: unknown): unknown[] {
  const at = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);
  return list(at(at(at(at(at(sweep, 'rest'), 'endpoints'), '/api/activity'), 'body'), 'items'));
}

async function load(paths: readonly string[]): Promise<{ items: Item[]; unreadable: number }> {
  const byId = new Map<string, Item>();
  let unreadable = 0;
  const keep = (found: unknown[]): void => {
    for (const item of found) if (isObject(item) && typeof item.id === 'string') byId.set(item.id, item);
  };
  for (const path of paths) {
    if (!path.endsWith('.jsonl')) {
      keep(itemsInSweep(JSON.parse(readFileSync(path, 'utf8'))));
      continue;
    }
    for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      try {
        keep(itemsInRow(JSON.parse(line)));
      } catch {
        unreadable++;
      }
    }
  }
  return { items: [...byId.values()], unreadable };
}

// ---- Bot cards before and after: which ones changed, message by message.

const withoutMarkup = (text: string): string => text.replace(/[*_`~]/g, '');
const CARD_HEAD = String.raw`\b[^\n]*\b\d+(?:\.\d+)?[CP]\b`;
const SOLD_OUT = /\bposition\s+closed\b|\bsold\s+(\d+)\s+of\s+\1\b/i;
/** What a card says it is, read from its layout alone and not by the mapper. The first layout that fits counts. */
const CARD_LAYOUTS: readonly { name: string; says: string; fits: (text: string) => boolean }[] = [
  { name: 'SOLD ALL card', says: 'full_exit', fits: (text) => new RegExp(String.raw`^[^\w\n]*SOLD ALL${CARD_HEAD}`, 'm').test(text) },
  { name: 'TRIM card that closes', says: 'full_exit', fits: (text) => new RegExp(String.raw`^[^\w\n]*TRIM${CARD_HEAD}`, 'm').test(text) && SOLD_OUT.test(text) },
  { name: 'TRIM card', says: 'trim', fits: (text) => new RegExp(String.raw`^[^\w\n]*TRIM${CARD_HEAD}`, 'm').test(text) },
  { name: 'Trimming card', says: 'trim', fits: (text) => /^\W*Trimming \$?[A-Z]{1,6} \d+(?:\.\d+)? ?[CP] \d/m.test(text) },
  { name: 'update card', says: 'close_or_trim', fits: (text) => /\bclose or trim\b/i.test(text) && /\b\d+(?:\.\d+)?[CP]\b/.test(text) },
];

/** Sale wording that a refused full-exit card holds below its first line. */
const CARD_BODY_WORDING: Record<string, RegExp> = {
  'fully / completely / all / stopped out': /\b(?:fully|completely|all|stopped)\s+out\b/i,
  'out of': /\bout\s+of\b/i,
  "I'm out": /\bi'?m\s+out\b/i,
  'sold all / everything / the rest': /\bsold\s+(?:all|everything|the\s+rest)\b/i,
  'closed + position / trade': /\bclosed\s+(?:out\s+)?(?:(?:the|my|this)\s+)?(?:position|trade)\b/i,
  'closed + rest / remaining / final / last': /\bclosed\s+(?:out\s+)?(?:(?:the|my)\s+)?(?:rest|remaining|remainder|final|last)\b/i,
  'closed + at / for / with / on / by / in': /\bclosed\s+(?:out\s+)?(?:at|for|with|on|by|in)\b/i,
  'closed + a number': /\bclosed\s+(?:out\s+)?\$?\d/i,
  'closed + any other word': /\bclosed\s+(?:out\s+)?(?!(?:the|my|this|position|trade|rest|remaining|remainder|final|last|at|for|with|on|by|in|out|all|everything)\b)[a-z]/i,
  'exited / exiting / closing': /\b(?:exited|exiting|closing)\b/i,
};

const problemOf = (reason: string): string => knownToMapper(reason.replace(/^message /, '').replace(/; possible exit, not traded$/, ''), UNCLEAR_PROBLEMS);

function outcomeOf(verdict: Verdict): string {
  if (verdict.disposition !== 'failed') return knownToMapper(verdict.kind, ['entry']);
  return verdict.code === 'exit_unmatched' ? `exit_unmatched (${problemOf(verdict.reason)})` : knownToMapper(verdict.code, FAILURE_CODES);
}

function compareWithBase(item: Item, after: Verdict): void {
  if (item.kind !== 'source_observation') return;
  const before = mapBefore(item) as Verdict;
  const text = withoutMarkup(textOf(item));
  const layout = CARD_LAYOUTS.find(({ fits }) => fits(text));
  const from = outcomeOf(before);
  const to = outcomeOf(after);
  const isOtherContract = isExit(before) && isExit(after) && JSON.stringify(before.target) !== JSON.stringify(after.target);
  if (!layout) {
    if (from !== to && (isExit(before) || isExit(after))) add(`handChange|${from} -> ${to}`);
    if (isOtherContract) add('handChange|SELLS ANOTHER CONTRACT THAN BEFORE');
    return;
  }

  const { name, says } = layout;
  add(`card|${name}: ${from === to ? `${from}, unchanged` : `${from} -> ${to}`}`);
  add(`cardTotal|${says}, on cards`);
  if (isExit(after)) add(`cardContract|${name}: ${contractAgainstText(after, text, Date.parse(String(item.occurredAt)))}`);
  if (isExit(before)) add(`cardTotal|${before.kind}, before`);
  if (isExit(after)) add(`cardTotal|${after.kind}, after`);
  if (isExit(before) && before.kind === says && !(isExit(after) && after.kind === says)) add(`cardTotal|${says}, lost`);
  if (isExit(after) && after.kind === says && !(isExit(before) && before.kind === says)) add(`cardTotal|${says}, gained`);
  if (isExit(after) && after.kind !== says) add(`cardTotal|${says}, sold as something else`);
  if (isOtherContract) add(`cardTotal|${says}, other contract`);
  if (says === 'full_exit' && !isExit(after)) {
    const body = text.replace(new RegExp(String.raw`^[^\w\n]*(?:SOLD ALL|TRIM)${CARD_HEAD}`, 'm'), ' ');
    const wording = Object.entries(CARD_BODY_WORDING).filter(([, pattern]) => pattern.test(body)).map(([label]) => label);
    for (const label of wording.length > 0 ? wording : ['none of these']) add(`cardBody|${name}: ${label}`);
  }
}

/** Is the contract the mapper read the one that plain patterns find on the card? Says which part differs, never the value. */
function contractAgainstText(exit: Exit, text: string, at: number): string {
  const { target } = exit;
  if (target.kind !== 'contract') return 'no full contract read';
  const read = contractKey(target.ticker, target.option).split(' ');
  const named = [...new Set(contractsInText(text, at))].map((contract) => contract.split(' '));
  if (named.length === 0) return 'layout unknown to this check';
  const partsApart = named.map((contract) => ['ticker', 'date', 'strike', 'call/put'].filter((_, index) => contract[index] !== read[index]));
  if (partsApart.every((parts) => parts.length === 0)) return 'same contract';
  const nearest = [...partsApart].sort((a, b) => a.length - b.length)[0] ?? [];
  const days = Math.abs(Date.parse(read[1] ?? '') - Date.parse(named[0]?.[1] ?? '')) / DAY_MS;
  const gap = nearest.includes('date') ? ` by ${bucketOf(days, [[1, '1 day'], [7, '2 to 7 days'], [62, '8 to 62 days']], 'more than 62 days')}` : '';
  const count = named.length === 1 ? 'text names one contract' : 'text names several contracts';
  return `DIFFERENT, ${count}, ${nearest.length === 0 ? 'one of them the same' : `nearest differs in ${nearest.join(' and ')}${gap}`}`;
}

function printCardCheck(): void {
  const count = (key: string): number => counts.get(`cardTotal|${key}`) ?? 0;
  const columns = ['on cards', 'before', 'after', 'lost', 'gained', 'sold as something else', 'other contract'];
  console.log('\nBOT CARD CHECK: before is the BASE commit, after is the SHA commit');
  for (const kind of EXIT_KINDS) console.log(`  ${kind}: ${columns.map((column) => `${column} ${count(`${kind}, ${column}`)}`).join(' | ')}`);
  const isWorse = EXIT_KINDS.some((kind) => count(`${kind}, lost`) + count(`${kind}, sold as something else`) + count(`${kind}, other contract`) > 0);
  console.log(`  RESULT: ${isWorse ? 'NEEDS A LOOK' : 'PASS, no card lost, changed kind or changed contract'}`);
}

// ---- Contracts without an earlier captured entry: the mapper, the capture's start, or a missing entry?

interface CapturedEntry { readonly key: string; readonly at: number; readonly caller: string | null; readonly feed: unknown; readonly price: number }
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MONTH_NAMES = 'JanFebMarAprMayJunJulAugSepOctNovDec';
const callerOf = (name: unknown): string | null => (typeof name === 'string' ? (name.match(/[A-Za-z0-9]+/)?.[0].toLowerCase() ?? null) : null);
const newYorkDay = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(ms);

/** Every entry that names a contract, read without the mapper, so one the mapper refused still counts. */
function readEntries(items: readonly Item[]): CapturedEntry[] {
  const entries = items.flatMap((item) => {
    const parts = item.eventType === 'entry' && typeof item.contract === 'string' ? item.contract.trim().toUpperCase().match(/^([A-Z0-9]+)\s+(\d{4}-\d\d-\d\d)\s+([\d.]+)\s+(CALL|PUT)$/) : null;
    const at = Date.parse(String(item.occurredAt));
    if (!parts || Number.isNaN(at)) return [];
    const [, ticker = '', expiration = '', strike = '', type = ''] = parts;
    return [{ key: contractKey(ticker, { expiration, strike: Number(strike), optionType: type.toLowerCase() }), at, caller: callerOf(item.signalName), feed: item.signalId, price: Number(item.alertPrice ?? NaN) }];
  });
  return entries.sort((a, b) => a.at - b.at);
}

/** The contracts a card's fixed layout names, read by plain patterns that share nothing with the mapper. */
function contractsInText(text: string, at: number): string[] {
  const near = (month: number, day: number): string => {
    const year = new Date(at).getUTCFullYear();
    const dates = [year - 1, year, year + 1].map((y) => Date.UTC(y, month - 1, day)).sort((a, b) => Math.abs(a - at) - Math.abs(b - at));
    return new Date(dates[0] ?? at).toISOString().slice(0, 10);
  };
  const key = (ticker = '', strike = '', type = '', expiration = ''): string => contractKey(ticker, { expiration, strike: Number(strike), optionType: type === 'C' ? 'call' : 'put' });
  const plain = withoutMarkup(text);
  return [
    ...[...plain.matchAll(/\b([A-Z]{1,6})\s+(\d+(?:\.\d+)?)([CP])\s*·\s*(?:(0DTE)|([A-Z][a-z]{2})[a-z]*\s+(\d{1,2}))/g)].map(([, ticker, strike, type, sameDay, month, day]) =>
      key(ticker, strike, type, sameDay ? newYorkDay(at) : near(MONTH_NAMES.indexOf(month ?? '') / 3 + 1, Number(day)))),
    ...[...plain.matchAll(/\b([A-Z]{1,6})\s+(\d+(?:\.\d+)?)([CP])\s+(\d{4}-\d\d-\d\d)\b/g)].map(([, ticker, strike, type, date]) => key(ticker, strike, type, date)),
    ...[...plain.matchAll(/\bTrimming\s+\$?([A-Z]{1,6})\s+(\d+(?:\.\d+)?)\s?([CP])\s+(\d{1,2})[./](\d{1,2})\b/g)].map(([, ticker, strike, type, month, day]) => key(ticker, strike, type, near(Number(month), Number(day)))),
  ];
}

/** The card leaves the year out. This check takes the nearest one, the mapper next year's once the date is over 30 days old. */
const isSameButYear = (key: string) => (contract: string): boolean => contract.replace(/ \d{4}-/, ' ') === key.replace(/ \d{4}-/, ' ');

const bucketOf = (value: number, limits: readonly (readonly [number, string])[], beyond: string): string => limits.find(([limit]) => value <= limit)?.[1] ?? beyond;
const quantile = (values: readonly number[], q: number): number => [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? 0;

/** The Caller's own entry price and the price after it, as the card states them. */
function pricesOnCard(text: string): { readonly bought: number; readonly now: number } {
  const plain = withoutMarkup(text);
  const [, bought, now] = plain.match(/\$?(\d*\.?\d+)\s*→\s*\$?(\d*\.?\d+)/) ?? [];
  const [, listed] = plain.match(/\bEntry\s*\n\s*\$?(\d*\.?\d+)/) ?? [];
  return { bought: Number(bought ?? listed ?? NaN), now: Number(now ?? NaN) };
}

const isSamePrice = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(0.011, 0.02 * a);

function comparePrice(entry: number, card: { readonly bought: number; readonly now: number }): string {
  if (Number.isNaN(entry) || Number.isNaN(card.bought)) return 'a price is missing';
  const isBought = isSamePrice(entry, card.bought);
  const isNow = isSamePrice(entry, card.now);
  if (isBought && isNow) return "entry price fits both the card's entry price and its current price";
  if (isBought) return "entry price is the card's ENTRY price";
  if (isNow) return "entry price is the card's CURRENT price";
  return entry > Math.min(card.bought, card.now) && entry < Math.max(card.bought, card.now) ? 'entry price is between the two prices on the card' : 'entry price is another price';
}

const secondsApart = (ms: number): string => bucketOf(ms / 1000, [[0, 'same moment'], [1, 'up to 1 s'], [5, '1 to 5 s'], [15, '5 to 15 s'], [60, '15 to 60 s']], 'more than 60 s');

/** The first "Close or trim" update of each contract, beside the entry nearest in time from the same Caller. */
function countFirstUpdates(updates: readonly { key: string; at: number; caller: string | null; feed: unknown; text: string }[], byContract: ReadonlyMap<string, CapturedEntry[]>): void {
  const first = new Map<string, (typeof updates)[number]>();
  for (const update of [...updates].sort((a, b) => a.at - b.at)) {
    const id = `${update.caller} ${update.key}`;
    if (!first.has(id)) first.set(id, update);
  }
  for (const { key, at, caller, feed, text } of first.values()) {
    const own = (byContract.get(key) ?? []).filter((entry) => entry.caller === caller);
    if (own.length === 0) {
      add('first|no entry from the Caller');
      continue;
    }
    const near = own.reduce((a, b) => (Math.abs(a.at - at) <= Math.abs(b.at - at) ? a : b));
    const side = near.at > at ? 'BEFORE its entry' : near.at === at ? 'WITH its entry' : 'after its entry';
    add(`first|update ${side}: ${secondsApart(Math.abs(near.at - at))}`);
    if (Math.abs(near.at - at) > 60_000) continue;
    const card = pricesOnCard(text);
    add(`firstPrice|${side}: ${comparePrice(near.price, card)}`);
    add(`firstPrice|${side}: ${near.feed === feed ? 'same feed' : 'another feed of the Caller'}`);
    const gain = card.now / card.bought - 1;
    add(`firstPrice|${side}: ${Number.isNaN(gain) ? 'gain not stated' : `gain on the card ${bucketOf(gain * 100, [[0, 'zero or less'], [15, 'up to 15%'], [35, '15 to 35%']], 'over 35%')}`}`);
  }
}

/** For a contract nobody entered: is an entry that differs in one part the same trade, written differently? */
function describeNearMiss(key: string, at: number, caller: string | null, text: string, entries: readonly CapturedEntry[], period: string): string {
  const parts = key.split(' ');
  const differing = (entry: CapturedEntry): number[] => entry.key.split(' ').flatMap((part, index) => (part === parts[index] ? [] : [index]));
  const { bought } = pricesOnCard(text);
  // Several entries can be one part away, so the one at the card's own entry price comes first, then the newest.
  const near = entries
    .filter((entry) => entry.at <= at && entry.caller === caller && entry.key.startsWith(`${parts[0]} `))
    .map((entry) => ({ entry, differs: differing(entry), isOwnPrice: isSamePrice(entry.price, bought) }))
    .sort((a, b) => a.differs.length - b.differs.length || Number(b.isOwnPrice) - Number(a.isOwnPrice) || b.entry.at - a.entry.at)[0];
  const PART_NAMES = ['ticker', 'DATE', 'STRIKE', 'CALL/PUT'];
  if (!near) return 'the Caller entered nothing in the ticker';
  const [part] = near.differs;
  if (near.differs.length !== 1 || part === undefined) return "the Caller's entries in the ticker differ in two or more parts";
  const only = `the Caller's entry differs only in ${PART_NAMES[part]}`;
  add(`near|${only}: ${comparePrice(near.entry.price, pricesOnCard(text))}`);
  add(`near|${only}: entered ${bucketOf((at - near.entry.at) / HOUR_MS, [[1, 'up to 1 hour'], [24, '1 to 24 hours'], [168, '1 to 7 days']], 'more than 7 days')} before`);
  add(`near|${only}: ${period}`);
  if (part === 1) {
    const [entryDate = '', cardDate = ''] = [near.entry.key.split(' ')[1], parts[1]];
    const days = Math.round((Date.parse(cardDate) - Date.parse(entryDate)) / DAY_MS);
    const size = entryDate.slice(5) === cardDate.slice(5) ? 'by whole years' : `by ${bucketOf(Math.abs(days), [[1, '1 day'], [4, '2 to 4 days'], [7, '5 to 7 days'], [31, '8 to 31 days']], 'more than 31 days')}`;
    add(`near|${only}: card's date is ${days > 0 ? 'later' : 'earlier'} ${size}`);
  }
  return only;
}

function explainMissingEntries(items: readonly Item[], verdicts: readonly (readonly [Item, Verdict])[]): void {
  const entries = readEntries(items);
  const byContract = Map.groupBy(entries, ({ key }) => key);
  const callerOfFeed = new Map(items.filter((item) => item.eventType === 'entry').map((item) => [item.signalId, callerOf(item.signalName)]));
  const callersWithContracts = new Set(entries.map(({ caller }) => caller));
  const itemTimes = items.map((item) => Date.parse(String(item.occurredAt))).filter((at) => !Number.isNaN(at)).sort((a, b) => a - b);
  const start = Math.min(...entries.map(({ at }) => at));

  const missing: { group: string; key: string; at: number; caller: string | null; text: string }[] = [];
  const updates: { key: string; at: number; caller: string | null; feed: unknown; text: string }[] = [];
  const holds: number[] = [];
  for (const [item, verdict] of verdicts) {
    if (!isExit(verdict) || verdict.target.kind !== 'contract') continue;
    const { ticker, option } = verdict.target;
    const key = contractKey(ticker, option);
    const at = Date.parse(String(item.occurredAt));
    const caller = callerOfFeed.get(item.signalId) ?? null;
    const same = byContract.get(key) ?? [];
    const earlier = same.filter((entry) => entry.at <= at);
    const own = earlier.filter((entry) => entry.caller === caller);
    const age = bucketOf((at - start) / DAY_MS, [[1, 'day 1'], [3, 'days 2 to 3'], [7, 'days 4 to 7'], [14, 'days 8 to 14']], 'after day 14');
    const group = earlier.length > 0 ? (own.length > 0 ? 'entered earlier by the same Caller' : 'entered earlier, but only by another Caller') : same.length > 0 ? 'ONLY LATER' : 'NO ENTRY';
    add(`entered|${verdict.kind}: ${group}`);
    if (verdict.kind === 'close_or_trim') updates.push({ key, at, caller, feed: item.signalId, text: textOf(item) });
    if (own.length > 0) add(`calibrate|${comparePrice((own.at(-1) as CapturedEntry).price, pricesOnCard(textOf(item)))}`);
    add(`age|${age}: all`);
    if (own.length > 0) holds.push(at - Math.max(...own.map((entry) => entry.at)));
    if (earlier.length > 0) continue;

    missing.push({ group, key, at, caller, text: textOf(item) });
    add(`age|${age}: ${group}`);
    const named = contractsInText(textOf(item), at);
    add(`missing|${group}: ${named.length === 0 ? 'layout unknown to this check' : named.every((contract) => contract === key) ? "mapper's contract equals the card's own text" : `MAPPER'S CONTRACT DIFFERS FROM THE CARD'S TEXT, ${named.every(isSameButYear(key)) ? 'only in the year' : 'in more than the year'}`}`);
    add(`missing|${group}: Caller ${callersWithContracts.has(caller) ? 'has' : 'has no'} captured contract entries`);
    if (same.length > 0) {
      const next = same.reduce((a, b) => (a.at <= b.at ? a : b));
      const wait = bucketOf((next.at - at) / 60_000, [[1, 'within 1 minute'], [60, 'within 1 hour'], [1440, 'within 1 day']], 'after more than 1 day');
      add(`missing|${group}: the entry came ${wait}, ${same.some((entry) => entry.caller === caller) ? 'same' : 'another'} Caller`);
    } else {
      const live = entries.filter((entry) => entry.at <= at && entry.key.startsWith(`${ticker} `)).map((entry) => entry.key.split(' '));
      const [, expiration, strike, type] = key.split(' ');
      const differs = (e?: string, s?: string, t?: string): string[] => [...(e === expiration ? [] : ['date']), ...(s === strike ? [] : ['strike']), ...(t === type ? [] : ['call/put'])];
      const closest = live.map(([, e, s, t]) => differs(e, s, t)).sort((a, b) => a.length - b.length)[0];
      add(`missing|${group}: ${closest === undefined ? 'no earlier entry in the ticker' : closest.length === 1 ? `an earlier entry differs only in ${closest[0]}` : 'earlier entries in the ticker differ in two or more parts'}`);
    }
  }

  for (const group of ['ONLY LATER', 'NO ENTRY']) {
    const found = missing.filter((one) => one.group === group);
    const within = (hold: number): number => found.filter(({ at }) => at - start <= hold).length;
    counts.set(`missing|${group}: messages`, found.length);
    counts.set(`missing|${group}: distinct contracts`, new Set(found.map(({ key }) => key)).size);
    counts.set(`missing|${group}: START DATE COULD EXPLAIN, at most (within the longest hold seen)`, within(quantile(holds, 1)));
    counts.set(`missing|${group}: START DATE COULD EXPLAIN, likely (within 95% of holds)`, within(quantile(holds, 0.95)));
  }

  const LONGEST = quantile(holds, 1);
  const LIKELY = quantile(holds, 0.95);
  const seen = new Set<string>();
  for (const { group, key, at, caller, text } of missing) {
    if (group !== 'NO ENTRY') continue;
    const period = at - start <= LIKELY ? 'start date can explain it' : at - start <= LONGEST ? 'start date could just explain it' : 'TOO LATE for the start date';
    const why = describeNearMiss(key, at, caller, text, entries, period);
    add(`why|${period}: ${why}`);
    const id = `${caller} ${key}`;
    if (!seen.has(id)) add(`whyContracts|${period}: ${why}`);
    seen.add(id);
  }
  countFirstUpdates(updates, byContract);

  const hours = (q: number): string => (quantile(holds, q) / HOUR_MS).toFixed(1);
  const days = new Set(itemTimes.map(newYorkDay));
  let emptyWeekdays = 0;
  for (let day = (itemTimes[0] ?? 0) + DAY_MS; day < (itemTimes.at(-1) ?? 0); day += DAY_MS) {
    if (!days.has(newYorkDay(day)) && ![0, 6].includes(new Date(`${newYorkDay(day)}T12:00:00Z`).getUTCDay())) emptyWeekdays++;
  }
  console.log('\nCONTRACTS WITHOUT AN EARLIER CAPTURED ENTRY');
  console.log(`  First entry with a contract: ${Number.isFinite(start) ? newYorkDay(start) : 'none'}. Weekdays without any item: ${emptyWeekdays}.`);
  console.log(`  Hours from the Caller's last entry to a sale or update of it: half within ${hours(0.5)}, 95% within ${hours(0.95)}, longest ${hours(1)}.`);
}

const contractKey = (ticker: string, option: { strike: number; optionType: string; expiration: string }): string =>
  [ticker, option.expiration, option.strike, option.optionType].join(' ');

// ---- Masked shapes: line breaks, punctuation, emoji and listed words stay. Everything else is a placeholder.

/** Trading and everyday words that identify nobody. A word that is not here is never printed. */
const WORDS = new Set((
  'a about above account action active add added adding after again ago alert alerts all almost already also am an and another any anyone are area around as at average averaged averaging avg away ' +
  'back bag bags balance be because been before being below best better between big bit bought both bounce break breakeven breaking buy buyers buying by call called calls came can cant careful cash caution chart check ' +
  'close closed closes closing completely congrats contract contracts con cons could cut cutting daily dashboard date day days did didnt do does doing done dont double down drop dte dump due during each early easy either else end ended enter entered entry ' +
  'eod even everyone everything ex except exit exited exiting exits exp expiration expire expired expires extra fast few fill filled final finally first flat flow for free from full fully further gain gained gains gap get getting give given go going gone gonna good got great green ' +
  'had half halfway hard has have havent he held here high higher hit hits hold holding hope hot hour hours how huge i if im in initial instead into is isnt it its ive just keep keeping kept know last late later lead leave leaving left less let lets letting level levels like limit little live ll lock locked locking long look looking looks loss losses lot lots lotto low lower luck ' +
  'made make making management many mark market max maybe me mental might min mins minute minutes missed moment money more morning most move moved moving much must my near need nearly never new next nice no none not note notes nothing now of off officially ok okay on once one only open opened or order our out over overnight own ' +
  'p part partial partials pay paid per percent pl plan play plays please pnl point points position positions possible premium pretty price prices profit profitable profits pt pts pull pullback put puts quarter quick quickly re ready realized reached really reason recap red reduce reduced reenter remainder remaining remains remove resistance rest result return riding right risk risking risky roi roll rolled rolling room run runner runners running ' +
  'safe safety same saw say scale scaled scaling secure secured securing see sell sellers selling set setup shares she short should side since size sized sl slight slightly slow small so sold solid some someone soon speculative spot spread spreads stay staying still stock stop stopped stopping stops strike strong super support sure swing swinging ' +
  'table take taken takes taking target targets team test than thank thanks that thats the their them then there these they thing think third this those three through tight till time to today together tomorrow tonight too took top total touch tp trade traded trades trading trail trailing trim trimmed trimming trims try trying two u under unless until up update updated us value very ' +
  'financial investment investing advice financially none linked paired matched hedged joined tied legs leg sides halves pair joint combined shared same strangle straddle follows runs keeps uses has rules exits retains follow its ' +
  'wait waiting want wanted was watch watching way we weak week weekend weeks well were what when where which while who whole will win winner winners winning wins with without wont job jobs congratulations trimmer weekly weeklies filled fills sells sale sales locked nah yep bags hopefully work worked working would wow yes yesterday yet you your youre zero'
).split(' '));
const MONTH = String.raw`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*`;
const TOKEN = new RegExp([
  String.raw`(?<link>https?:\/\/\S+|\b(?:www\.|discord\.gg\/)\S+)`,
  String.raw`(?<mention><[^<>\s]*\d{5,}[^<>\s]*>|@[\p{L}\p{N}_]+)`,
  String.raw`(?<date>\b\d{4}-\d{2}-\d{2}\b|(?<![\d.$])\d{1,2}[\/]\d{1,2}(?:[\/]\d{2,4})?(?![\d.%])|\b${MONTH}\.?\s?\d{1,2}(?:st|nd|rd|th)?\b(?:,?\s*20\d\d)?|\b0\s?DTE\b)`,
  String.raw`(?<time>\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?\b)`,
  String.raw`(?<contractTicker>\$?\b[A-Za-z]{1,6}\b)(?<gap>\s+\$?)(?<strike>\d+(?:\.\d+)?)(?<type>\s?(?:[CPcp]|[Cc]alls?|[Pp]uts?)\b)`,
  String.raw`(?<bareStrike>\$?(?<![\d.])\d+(?:\.\d+)?(?=\s?[CPcp]\b))`,
  String.raw`(?<cashtag>\$[A-Za-z]{1,6}\b)`,
  String.raw`(?<number>\d[\d,]*(?:\.\d+)?|\.\d+)`,
  String.raw`(?<word>[\p{L}][\p{L}\p{N}\p{M}'’]*)`,
  String.raw`(?<space>[^\S\n]+)`,
  String.raw`(?<other>[\s\S])`,
].join('|'), 'gu');
const PRINTABLE = /[\p{P}\p{S}\p{Emoji_Presentation}\uFE0F\u200D]/u;
const MAX_LENGTH = 900;
function numbering(prefix: string): (value: string) => string {
  const seen = new Map<string, string>();
  return (value) => {
    if (!seen.has(value)) seen.set(value, `${prefix}${seen.size + 1}`);
    return seen.get(value)!;
  };
}

function shapeOf(text: string, symbols: ReadonlySet<string>, soldTicker?: string): string {
  const [ticker, strike, date] = [numbering('T'), numbering('S'), numbering('D')];
  const isListed = (word: string): boolean => WORDS.has(word.toLowerCase().replace(/['’]/g, ''));
  const wordShape = (word: string): string => {
    if (word.toUpperCase() === soldTicker && word !== word.toLowerCase()) return ticker(soldTicker);
    if (isListed(word)) return word;
    if (symbols.has(word)) return ticker(word);
    return /^[A-Z][A-Z\d]*$/.test(word) ? '<CAPS>' : /^\p{Lu}/u.test(word) ? '<Name>' : '<word>';
  };
  const mentionShape = (mention: string): string =>
    /^@(?:everyone|here)$/.test(mention) ? mention : mention.startsWith('<@&') ? '<role>' : mention.startsWith('<@') ? '<user>' : mention.startsWith('<#') ? '<channel>' : mention.startsWith('<t:') ? '<time>' : mention.startsWith('<') ? '<custom emoji>' : '<@name>';

  const shape = text.replace(/\r/g, '').replace(TOKEN, (...args) => {
    const g = args.at(-1) as Record<string, string | undefined>;
    if (g.link) return '<link>';
    if (g.mention) return mentionShape(g.mention);
    if (g.date) return date(g.date.toLowerCase());
    if (g.time) return '<time>';
    if (g.strike) {
      const name = g.contractTicker!;
      const plain = name.replace('$', '');
      const isTicker = name.startsWith('$') || symbols.has(plain.toUpperCase()) || (plain === plain.toUpperCase() && !isListed(plain));
      const amount = `${isTicker ? strike(g.strike) : 'N'}`;
      return `${name.startsWith('$') ? '$' : ''}${isTicker ? ticker(plain.toUpperCase()) : wordShape(plain)}${g.gap}${amount}${g.type}`;
    }
    if (g.bareStrike) return `${g.bareStrike.startsWith('$') ? '$' : ''}${strike(g.bareStrike.replace('$', ''))}`;
    if (g.cashtag) return `$${ticker(g.cashtag.slice(1).toUpperCase())}`;
    if (g.number) return 'N';
    if (g.word) return wordShape(g.word);
    if (g.space) return ' ';
    return g.other === '\n' ? '\n' : PRINTABLE.test(g.other ?? '') ? g.other! : '?';
  });
  const merged = shape.replace(/<(word|Name|CAPS)>(?: <(?:word|Name|CAPS)>)+/g, '<words>');
  const lines = merged.split('\n').map((line) => line.trim());
  const joined = lines.join(' ⏎ ');
  return `${lines.length} line${lines.length === 1 ? '' : 's'}: ${joined.length > MAX_LENGTH ? `${joined.slice(0, MAX_LENGTH)} …cut` : joined}`;
}


const DISCLAIMER_LINE = /^[^\S\n]*-# ?(.*?)[^\S\n]*$/gm;
const DISCLAIMERS = ['None of this is financial advice', 'None of this is investment advice', 'None of this is investing advice', 'Not financial advice'];
const PAIR_LINE = /^[^\n]*🔗[^\n]*$/gmu;

const tally = (rows: Map<string, number>, key: string): void => void rows.set(key, (rows.get(key) ?? 0) + 1);

function printShapes(title: string, rows: ReadonlyMap<string, number>): void {
  const total = [...rows.values()].reduce((sum, n) => sum + n, 0);
  console.log(`\n${title}: ${total} messages, ${rows.size} groups`);
  for (const [key, n] of [...rows].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(7)}  ${key}`);
}

/** How many contracts the Caller entered in the sold ticker before this message that had not expired. Two or more leave a ticker-only sale open. */
function openContracts(exit: Exit, at: number, caller: string | null, entries: readonly CapturedEntry[]): string {
  const { target } = exit;
  const live = entries.filter((entry) => entry.caller === caller && entry.at <= at && entry.key.startsWith(`${target.ticker} `) && (entry.key.split(' ')[1] ?? '') >= newYorkDay(at));
  const fits = target.kind === 'contract' ? live.filter(({ key }) => key === contractKey(target.ticker, target.option)) : live;
  const n = new Set(fits.map(({ key }) => key)).size;
  return `${target.kind}; ${target.kind === 'contract' ? 'this contract' : "the Caller's unexpired contracts in the ticker"} entered before: ${n > 2 ? '3 or more' : n}`;
}

const NEARBY_MS = 7 * DAY_MS;
const SECTIONS = ['WEEKLY RECAP', 'LOSSES', 'STILL WORKING'];
const SAYS_HELD = /\b(?:still (?:have|in|holding)|holding|runners?)\b/i;
/** Under which heading of a recap a later message lists the trade. Prints only these fixed headings. */
function sectionOf(text: string, names: RegExp): string {
  if (!SECTIONS.some((heading) => text.toUpperCase().includes(heading))) return `not a recap${SAYS_HELD.test(text) ? ', says something is still held' : ''}`;
  let heading = 'above every heading';
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    heading = SECTIONS.find((name) => line.trim().toUpperCase().startsWith(name)) ?? heading;
    if (names.test(line)) found.add(heading);
  }
  return `recap, listed under ${[...found].join(' and ')}`;
}

/** "Closed my last XYZ" hints that an earlier "Closed XYZ" was only part of it. So: what else did the Caller say about the trade, up to a week before and after, and in which order? */
function aroundFullExit(item: Item, exit: Exit, verdicts: readonly (readonly [Item, Verdict])[], callerOfFeed: ReadonlyMap<unknown, string | null>, seenUnsold: (side: string, text: string, reason: string) => void): string {
  const { target } = exit;
  const at = Date.parse(String(item.occurredAt));
  const caller = callerOfFeed.get(item.signalId) ?? null;
  const strike = target.kind === 'contract' ? target.option.strike : target.kind === 'partial_contract' ? target.stated.strike : undefined;
  const names = new RegExp(String.raw`(?<![A-Za-z])${target.ticker}${strike === undefined ? String.raw`(?![A-Za-z])` : String.raw`\s+\$?${String(strike).replace('.', '\\.')}\s?[cp]\b`}`, 'i');
  const events = verdicts.flatMap(([other, verdict]) => {
    const when = Date.parse(String(other.occurredAt));
    if (other === item || !(Math.abs(when - at) <= NEARBY_MS) || (callerOfFeed.get(other.signalId) ?? null) !== caller) return [];
    const isEntry = verdict.disposition === 'callout' && verdict.kind === 'entry';
    const isSame = isEntry ? verdict.callout.ticker === target.ticker && (strike === undefined || verdict.callout.option?.strike === strike) : names.test(withoutMarkup(textOf(other)));
    if (!isSame) return [];
    const by = isEntry ? '' : BOT_CARD.test(textOf(other)) ? ' (bot)' : isExit(verdict) && verdict.kind === 'close_or_trim' ? '' : ' (by hand)';
    if (!isEntry && !isExit(verdict) && by === ' (by hand)') seenUnsold(when <= at ? 'BEFORE' : 'AFTER', textOf(other), outcomeOf(verdict));
    return [{ when, label: isEntry ? 'entry' : isExit(verdict) ? `${verdict.kind}${by}` : `not sold${by}` }];
  });
  const nextEntry = Math.min(...events.filter(({ when, label }) => when > at && label === 'entry').map(({ when }) => when));
  for (const [other] of verdicts) {
    const when = Date.parse(String(other.occurredAt));
    if (when > at && when < nextEntry && when - at <= NEARBY_MS && other.eventType !== 'entry' && (callerOfFeed.get(other.signalId) ?? null) === caller && names.test(withoutMarkup(textOf(other)))) add(`section|full exit of a ${target.kind}: ${sectionOf(withoutMarkup(textOf(other)), names)}`);
  }
  const inOrder = (side: typeof events): string => {
    const runs: [string, number][] = [];
    for (const { label } of side.sort((a, b) => a.when - b.when)) {
      const last = runs.at(-1);
      if (last?.[0] === label) last[1]++;
      else runs.push([label, 1]);
    }
    return runs.map(([label, n]) => (n > 1 ? `${label} x${n}` : label)).join(', ') || 'nothing';
  };
  return `before: ${inOrder(events.filter(({ when }) => when <= at))} | after: ${inOrder(events.filter(({ when }) => when > at))}`;
}

function reportShapes(items: readonly Item[], verdicts: readonly (readonly [Item, Verdict])[]): void {
  const symbols = new Set(items.flatMap(({ symbol }) => (typeof symbol === 'string' && /^[A-Z]{1,6}$/.test(symbol) ? [symbol] : [])));
  const entries = readEntries(items);
  const callerOfFeed = new Map(items.filter((item) => item.eventType === 'entry').map((item) => [item.signalId, callerOf(item.signalName)]));
  const around = new Map<string, number>();
  const unsold = new Map<string, number>();
  const [sold, flagged, pairLines, disclaimers] = [new Map<string, number>(), new Map<string, number>(), new Map<string, number>(), new Map<string, number>()];
  for (const [item, verdict] of verdicts) {
    if (item.kind !== 'source_observation') continue;
    const text = textOf(item);
    const result = outcomeOf(verdict);
    if (isExit(verdict) && verdict.kind !== 'close_or_trim' && !BOT_CARD.test(text)) {
      const facts = openContracts(verdict, Date.parse(String(item.occurredAt)), callerOfFeed.get(item.signalId) ?? null, entries);
      tally(sold, `${outcomeOf(mapBefore(item) as Verdict)} -> ${result} [${facts}]\n           ${shapeOf(text, symbols, verdict.target.ticker)}`);
      if (verdict.kind === 'full_exit') tally(around, `${shapeOf(text, symbols, verdict.target.ticker)}\n           ${aroundFullExit(item, verdict, verdicts, callerOfFeed, (side, other, reason) => tally(unsold, `${side} a full exit of a ${verdict.target.kind}: ${reason}\n           ${shapeOf(other, symbols, verdict.target.ticker)}`))}`);
      for (const [, line = ''] of text.matchAll(DISCLAIMER_LINE)) tally(disclaimers, known(line.replace(/\.$/, ''), DISCLAIMERS));
    }
    const isUpdate = /\bclose or trim\b/i.test(text);
    if (isUpdate && !isExit(verdict)) tally(flagged, `${result}\n           ${shapeOf(text, symbols)}`);
    const pairLine = isUpdate ? text.match(PAIR_LINE) : null;
    if (pairLine) {
      const heading = withoutMarkup(text).match(/\b\d+(?:\.\d+)?([CP])\b/);
      const named = [...new Set([...pairLine.join(' ').matchAll(/\b\d+(?:\.\d+)?([CP])\b/g)].map(([contract]) => contract))];
      const other = named.length !== 1 ? `${named.length} contracts in the line` : named[0]?.at(-1) === heading?.[1] ? 'the other contract is of the SAME type' : 'the other contract is of the opposite type';
      tally(pairLines, `${result}; ${other}${isExit(verdict) && verdict.target.kind === 'contract' && `${verdict.target.option.strike}${verdict.target.option.optionType === 'call' ? 'C' : 'P'}` === heading?.[0] ? '; sells the contract in its heading' : ''}\n           ${shapeOf(pairLine.join('\n'), symbols)}`);
    }
  }
  console.log('\nSHAPES. T, S and D stand for a ticker, a strike and a date, N for any other number. <word>, <Name> and <CAPS> are words not on the list.');
  printShapes('EVERY HAND-WRITTEN MESSAGE THAT SELLS, before -> after', sold);
  printShapes('EVERY HAND-WRITTEN FULL EXIT: what the same Caller posted about the trade within 7 days, in order', around);
  print('LATER MESSAGES ABOUT THE TRADE, BEFORE ANY NEW ENTRY', 'section');
  printShapes('THE HAND-WRITTEN MESSAGES IN THAT LIST THAT DID NOT SELL', unsold);
  printShapes('THE SMALL PRINT ON THEM ("other" is none of the known disclaimers)', disclaimers);
  printShapes('UPDATE CARDS STILL FLAGGED', flagged);
  printShapes('THE 🔗 LINE ON UPDATE CARDS, sold or not', pairLines);
}

/** True when one sentence or clause alone gives the same sale of the same ticker. */
function saysItInOneClause(item: Item, sale: Exit): boolean {
  return textOf(item).split(/[\n,;]+|[.!?](?=\s|$)|\s[-–—]\s/).some((messagePreview) => {
    const part = map({ ...item, messagePreview });
    return isExit(part) && part.kind === sale.kind && part.target.ticker === sale.target.ticker;
  });
}

function countExit(item: Item, exit: Exit, entered: ReadonlyMap<string, number>, tickers: ReadonlySet<string>): void {
  const { target, kind } = exit;
  add(`target|${kind}, ${known(target.kind, TARGET_KINDS)}`);
  if (target.kind === 'contract') {
    const first = entered.get(contractKey(target.ticker, target.option));
    const when = first === undefined ? 'no captured entry' : first <= Date.parse(String(item.occurredAt)) ? 'entered earlier' : 'entered only later';
    add(`match|full contract: ${when}`);
  } else {
    add(`match|no full contract: ticker ${tickers.has(target.ticker) ? 'was' : 'was never'} in a captured entry`);
  }
  if (kind === 'close_or_trim') return;

  const text = textOf(item);
  const isCard = BOT_CARD.test(text);
  add(`style|${kind}, ${isCard ? 'bot card' : 'written by hand'}`);
  if (isCard) return;
  const suspicions = Object.entries(SUSPECT_WORDING).filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
  if (kind === 'full_exit' && PART_WORDING.test(text)) suspicions.push('full exit that mentions a part');
  if (!saysItInOneClause(item, exit)) suspicions.push('sale and ticker are not in the same clause');
  for (const suspicion of suspicions) add(`suspect|${suspicion}`);
  add(`suspect|${suspicions.length > 0 ? 'ANY of these' : 'none of these'}`);
}

function print(title: string, prefix: string, labels?: readonly string[]): void {
  const found = [...counts].filter(([key]) => key.startsWith(`${prefix}|`)).map(([key, n]) => [key.slice(prefix.length + 1), n] as const);
  const always = (labels ?? []).map((label) => [label, counts.get(`${prefix}|${label}`) ?? 0] as const);
  const rows = [...always, ...found.filter(([label]) => !labels?.includes(label)).sort((a, b) => b[1] - a[1])];
  console.log(`\n${title}`);
  for (const [label, n] of rows) console.log(`${String(n).padStart(7)}  ${label}`);
}

async function main(): Promise<void> {
  const { items, unreadable } = await load(process.argv.slice(2));
  const verdicts: (readonly [Item, Verdict])[] = [];
  for (const item of items) {
    try {
      verdicts.push([item, map(item)]);
    } catch {
      add('verdict|MAPPER THREW');
    }
  }

  const entered = new Map<string, number>();
  const tickers = new Set<string>();
  for (const [, verdict] of verdicts) {
    if (verdict.disposition !== 'callout' || verdict.kind !== 'entry' || !verdict.callout.ticker || !verdict.callout.option) continue;
    const key = contractKey(verdict.callout.ticker, verdict.callout.option);
    entered.set(key, Math.min(entered.get(key) ?? Infinity, Date.parse(verdict.alert.occurredAt)));
    tickers.add(verdict.callout.ticker);
  }

  for (const [item, verdict] of verdicts) {
    compareWithBase(item, verdict);
    const reasonCode = known(item.reasonCode ?? 'none', REASON_CODES);
    if (verdict.disposition === 'failed') {
      const code = knownToMapper(verdict.code, FAILURE_CODES);
      add(`code|${code}`);
      if (code === 'exit_unmatched') add(`unclear|${problemOf(verdict.reason)}`);
      if (code === 'invalid_alert') add(`invalid|${item.eventType === 'entry' ? 'entry' : 'message or other'}`);
      if (reasonCode === 'management') add(`management|${code}`);
    } else if (isExit(verdict)) {
      add(`exit|${verdict.kind}`);
      add(`exitReason|${verdict.kind}, reasonCode ${reasonCode}`);
      if (reasonCode === 'management') add(`management|${verdict.kind}`);
      countExit(item, verdict, entered, tickers);
    } else if (verdict.kind === 'entry') {
      add(`entry|${verdict.callout.unpriced ? 'no price' : 'priced'}${verdict.callout.isRisky ? ', risky' : ''}`);
      if (verdict.callout.orderType !== 'limit') add('entry|NOT A LIMIT ORDER');
    } else {
      const kind = knownToMapper(verdict.kind, []);
      add(`other|${kind}`);
      if (reasonCode === 'management') add(`management|${kind}`);
    }
  }

  console.log(`PR #21 replay, counts and masked shapes only. Files: ${process.argv.length - 2}. Distinct items: ${items.length}. Unreadable lines: ${unreadable}.`);
  const total = (prefix: string): number => [...counts].reduce((sum, [key, n]) => (key.startsWith(`${prefix}|`) ? sum + n : sum), 0);
  console.log(`Check: ${total('exit')} exits + ${total('entry')} entries + ${total('other')} no trade + ${total('code')} failed + ${total('verdict')} threw = ${total('exit') + total('entry') + total('other') + total('code') + total('verdict')}`);
  print('TRIMS, FULL EXITS, UPDATES (close_or_trim)', 'exit', EXIT_KINDS);
  print('FAILURE CODES', 'code', FAILURE_CODES);
  console.log(`\nMANAGEMENT MESSAGES WITH NO ACTION FOUND\n${String(counts.get('management|management_message') ?? 0).padStart(7)}`);
  print('ALL MANAGEMENT MESSAGES, BY RESULT', 'management');
  print('ENTRIES', 'entry');
  print('NO TRADE', 'other');
  print('EXITS BY REASON CODE', 'exitReason');
  print('EXIT TARGETS', 'target');
  print('TARGETS OF TRIMS, FULL EXITS AND UPDATES, AGAINST CAPTURED ENTRIES (any feed)', 'match');
  print('TRIMS AND FULL EXITS: WHO WROTE THEM', 'style');
  print('HAND-WRITTEN TRIMS AND FULL EXITS THAT NEED A LOOK (one message can count twice)', 'suspect');
  print('WHY exit_unmatched', 'unclear');
  print('INVALID ALERTS', 'invalid');
  printCardCheck();
  print('EVERY BOT CARD, BEFORE AND AFTER', 'card');
  print('CONTRACT READ, AGAINST THE TEXT OF THE CARD', 'cardContract');
  print('FULL-EXIT CARDS REFUSED NOW: SALE WORDING BELOW THE FIRST LINE (one card can count twice)', 'cardBody');
  print('HAND-WRITTEN MESSAGES THAT CHANGED', 'handChange');
  reportShapes(items, verdicts);
  explainMissingEntries(items, verdicts);
  print('  By kind', 'entered');
  print('  By time since the first captured entry', 'age');
  print('  Those without an earlier entry', 'missing');
  print('  NO ENTRY, by reason, in messages', 'why');
  print('  NO ENTRY, by reason, in contracts (at the first message)', 'whyContracts');
  print("  NO ENTRY, the Caller's nearest entry", 'near');
  print("  Check on matched messages: the Caller's last entry price beside the card", 'calibrate');
  print('  First update of each contract, and the nearest entry in it', 'first');
  print('  First updates within 60 s of the entry', 'firstPrice');
}

// Error text can quote the capture, so only the error's type is printed.
main().catch((error: unknown) => {
  console.log(`REPLAY FAILED: ${error instanceof SyntaxError ? 'a file is not valid JSON' : error instanceof Error ? 'read or mapping error' : 'unknown error'}`);
  process.exitCode = 1;
});
REPLAY_TS

cd "$T/wt/server"
node -e '
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const source = ["src/relaydesk/", "base/src/relaydesk/"].flatMap((folder) => readdirSync(folder).filter((name) => name.endsWith(".ts")).map((name) => readFileSync(folder + name, "utf8"))).join("\n");
const strings = [...source.matchAll(/\x27([^\x27\n]{3,120})\x27|"([^"\n]{3,120})"/g)].map(([, single, double]) => (single ?? double).replace(/; possible exit, not traded$/, ""));
writeFileSync("labels.json", JSON.stringify([...new Set(strings)]));
' 2>"$T/log" </dev/null || fail "could not read the mapper source"
npm_config_cache="$T/npm" nice -n 19 npm ci --ignore-scripts --no-audit --no-fund >"$T/log" 2>&1 </dev/null || fail "npm ci failed"
node_modules/.bin/esbuild replay.ts --bundle --platform=node --format=esm --log-level=error --outfile="$T/replay.mjs" >"$T/log" 2>&1 </dev/null || fail "could not build the script"

PERMISSION=--permission
node $PERMISSION -e 0 >/dev/null 2>&1 </dev/null || PERMISSION=--experimental-permission
NO_NETWORK=()
if unshare -rn true 2>/dev/null; then NO_NETWORK=(unshare -rn); fi
cd /
env -i PATH="$PATH" nice -n 19 "${NO_NETWORK[@]}" node --no-warnings $PERMISSION "--allow-fs-read=$T/replay.mjs" "${READS[@]}" "$T/replay.mjs" "${FILES[@]}" </dev/null
PR21_REPLAY
