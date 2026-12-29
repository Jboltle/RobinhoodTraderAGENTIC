bash <<'PR21_REPLAY'
set -eu
REPO=${REPO:-/workspace}
OUT=${OUT:-$REPO/discord-test/relaydesk-capture/out}
SHA=${SHA:-143e9b33d5f82f71c75fa7b2eb4376d6cd9c81d5}
BASE=${BASE:-976e1bc477f45d7f85261bfeb075d2c6754548fd}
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
 * Replays captured RelayDesk messages through PR #21's mapper and prints counts only.
 * No network, no writes. Every printed label is a constant in this file or a string in the mapper's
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

const FAILURE_CODES = ['invalid_alert', 'missing_contract', 'unrecognized_entry', 'unsupported_event', 'exit_unmatched', 'management_message'];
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

function printCardCheck(): void {
  const count = (key: string): number => counts.get(`cardTotal|${key}`) ?? 0;
  const columns = ['on cards', 'before', 'after', 'lost', 'gained', 'sold as something else', 'other contract'];
  console.log('\nBOT CARD CHECK: before is the BASE commit, after is the SHA commit');
  for (const kind of EXIT_KINDS) console.log(`  ${kind}: ${columns.map((column) => `${column} ${count(`${kind}, ${column}`)}`).join(' | ')}`);
  const isWorse = EXIT_KINDS.some((kind) => count(`${kind}, lost`) + count(`${kind}, sold as something else`) + count(`${kind}, other contract`) > 0);
  console.log(`  RESULT: ${isWorse ? 'NEEDS A LOOK' : 'PASS, no card lost, changed kind or changed contract'}`);
}

// ---- Contracts without an earlier captured entry: the mapper, the capture's start, or a missing entry?

interface CapturedEntry { readonly key: string; readonly at: number; readonly caller: string | null }
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MONTH_NAMES = 'JanFebMarAprMayJunJulAugSepOctNovDec';
const callerOf = (name: unknown): string | null => (typeof name === 'string' ? (name.match(/[A-Za-z0-9]+/)?.[0].toLowerCase() ?? null) : null);
const newYorkDay = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(ms);

/** Every entry that names a contract, read without the mapper, so one the mapper refused still counts. */
function readEntries(items: readonly Item[]): CapturedEntry[] {
  return items.flatMap((item) => {
    const parts = item.eventType === 'entry' && typeof item.contract === 'string' ? item.contract.trim().toUpperCase().match(/^([A-Z0-9]+)\s+(\d{4}-\d\d-\d\d)\s+([\d.]+)\s+(CALL|PUT)$/) : null;
    const at = Date.parse(String(item.occurredAt));
    if (!parts || Number.isNaN(at)) return [];
    const [, ticker = '', expiration = '', strike = '', type = ''] = parts;
    return [{ key: contractKey(ticker, { expiration, strike: Number(strike), optionType: type.toLowerCase() }), at, caller: callerOf(item.signalName) }];
  });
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

const bucketOf = (value: number, limits: readonly (readonly [number, string])[], beyond: string): string => limits.find(([limit]) => value <= limit)?.[1] ?? beyond;
const quantile = (values: readonly number[], q: number): number => [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? 0;

function explainMissingEntries(items: readonly Item[], verdicts: readonly (readonly [Item, Verdict])[]): void {
  const entries = readEntries(items);
  const byContract = Map.groupBy(entries, ({ key }) => key);
  const callerOfFeed = new Map(items.filter((item) => item.eventType === 'entry').map((item) => [item.signalId, callerOf(item.signalName)]));
  const callersWithContracts = new Set(entries.map(({ caller }) => caller));
  const itemTimes = items.map((item) => Date.parse(String(item.occurredAt))).filter((at) => !Number.isNaN(at)).sort((a, b) => a - b);
  const start = Math.min(...entries.map(({ at }) => at));

  const missing: { group: string; key: string; at: number }[] = [];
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
    add(`age|${age}: all`);
    if (own.length > 0) holds.push(at - Math.max(...own.map((entry) => entry.at)));
    if (earlier.length > 0) continue;

    missing.push({ group, key, at });
    add(`age|${age}: ${group}`);
    const named = contractsInText(textOf(item), at);
    add(`missing|${group}: ${named.length === 0 ? 'layout unknown to this check' : named.every((contract) => contract === key) ? "mapper's contract equals the card's own text" : "MAPPER'S CONTRACT DIFFERS FROM THE CARD'S TEXT"}`);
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

  console.log(`PR #21 replay, counts only. Files: ${process.argv.length - 2}. Distinct items: ${items.length}. Unreadable lines: ${unreadable}.`);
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
  print('FULL-EXIT CARDS REFUSED NOW: SALE WORDING BELOW THE FIRST LINE (one card can count twice)', 'cardBody');
  print('HAND-WRITTEN MESSAGES THAT CHANGED', 'handChange');
  explainMissingEntries(items, verdicts);
  print('  By kind', 'entered');
  print('  By time since the first captured entry', 'age');
  print('  Those without an earlier entry', 'missing');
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
