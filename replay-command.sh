bash <<'PR21_REPLAY'
set -eu
REPO=${REPO:-/workspace}
OUT=${OUT:-$REPO/discord-test/relaydesk-capture/out}
SHA=${SHA:-143e9b33d5f82f71c75fa7b2eb4376d6cd9c81d5}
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

git_ cat-file -e "$SHA^{commit}" 2>/dev/null ||
  git_ fetch -q --no-tags --no-write-fetch-head origin "$SHA" 2>"$T/log" || fail "could not fetch the PR commit from GitHub"
git_ worktree add -q --detach "$T/wt" "$SHA" 2>"$T/log" || fail "could not add the worktree"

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
    const reasonCode = known(item.reasonCode ?? 'none', REASON_CODES);
    if (verdict.disposition === 'failed') {
      const code = knownToMapper(verdict.code, FAILURE_CODES);
      add(`code|${code}`);
      if (code === 'exit_unmatched') add(`unclear|${knownToMapper(verdict.reason.replace(/^message /, '').replace(/; possible exit, not traded$/, ''), UNCLEAR_PROBLEMS)}`);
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
  print('EXIT TARGETS AGAINST CAPTURED ENTRIES (any feed)', 'match');
  print('TRIMS AND FULL EXITS: WHO WROTE THEM', 'style');
  print('HAND-WRITTEN TRIMS AND FULL EXITS THAT NEED A LOOK (one message can count twice)', 'suspect');
  print('WHY exit_unmatched', 'unclear');
  print('INVALID ALERTS', 'invalid');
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
const folder = "src/relaydesk/";
const source = readdirSync(folder).filter((name) => name.endsWith(".ts")).map((name) => readFileSync(folder + name, "utf8")).join("\n");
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
