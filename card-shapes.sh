bash <<'PR21_SHAPES'
set -eu
REPO=${REPO:-/workspace}
OUT=${OUT:-$REPO/discord-test/relaydesk-capture/out}
SHA=11db0c3f58d011ff1832a020f13882b289efcf38
BASE=976e1bc477f45d7f85261bfeb075d2c6754548fd
STRICT=b4d05ada143ee31ee45dfc54765fded69d81e079
fail() { echo "STOPPED: $1"; exit 1; }

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' </dev/null || fail "needs Node 22 or newer"
OUT=$(realpath "$OUT") || fail "capture folder not found"
FILES=(); READS=()
for f in "$OUT"/*.jsonl "$OUT"/relaydesk-api-*.json; do
  [ -f "$f" ] || continue
  f=$(realpath "$f"); FILES+=("$f"); READS+=("--allow-fs-read=$f")
done
[ ${#FILES[@]} -gt 0 ] || fail "no capture files in the folder"

T=$(mktemp -d "${TMPDIR:-/tmp}/pr21-shapes.XXXXXX"); T=$(realpath "$T")
git_() { git -C "$REPO" -c gc.auto=0 -c maintenance.auto=false -c core.hooksPath=/dev/null "$@" </dev/null; }
cleanup() { cd /; git_ worktree remove --force "$T/wt" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

for commit in "$SHA" "$BASE" "$STRICT"; do
  git_ cat-file -e "$commit^{commit}" 2>/dev/null ||
    git_ fetch -q --no-tags --no-write-fetch-head origin "$commit" 2>"$T/log" || fail "could not fetch a PR commit from GitHub"
done
git_ worktree add -q --detach "$T/wt" "$SHA" 2>"$T/log" || fail "could not add the worktree"
for copy in "base $BASE" "strict $STRICT"; do
  name=${copy% *}
  mkdir "$T/wt/server/$name"
  git_ archive -o "$T/$name.tar" "${copy#* }" server/src 2>"$T/log" && tar -xf "$T/$name.tar" -C "$T/wt/server/$name" --strip-components=1 || fail "could not read an earlier commit"
done

cat > "$T/wt/server/shapes.ts" <<'SHAPES_TS'
/**
 * Prints the SHAPE of captured RelayDesk messages, grouped with counts. No network, no writes.
 *
 * A shape keeps line breaks, punctuation, emoji and words from the fixed list below. Everything else is a
 * placeholder: <word> <Name> <CAPS> for words not on the list, T1 T2 for tickers, S1 for strikes, D1 for dates,
 * N for numbers, and <link>, <user>, <time> and so on. The same T, S or D number means the same value within one message.
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { mapRelayDeskAlertToCallout as mapBase } from './base/src/relaydesk/mapAlertToCallout.js';
import { mapRelayDeskAlertToCallout as mapStrict } from './strict/src/relaydesk/mapAlertToCallout.js';
import { mapRelayDeskAlertToCallout as mapFixed } from './src/relaydesk/mapAlertToCallout.js';

type Item = Record<string, unknown>;
interface Verdict { readonly disposition: string; readonly kind?: string; readonly code?: string; readonly reason?: string }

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
const SOLD_OF = /\bsold\s+\W*(\d+)\s+of\s+(\d+)\b/i;
const PRINTABLE = /[\p{P}\p{S}\p{Emoji_Presentation}\uFE0F\u200D]/u;
/** Layouts written by bots. Everything else counts as written by hand. As in the replay script. */
const BOT_CARD = /^[^\w\n]*(?:TRIM|SOLD ALL)\b[^\n]*\b\d+(?:\.\d+)?[CP]\b|^\W*Trimming \$?[A-Z]{1,6} \d+(?:\.\d+)? [CP] \d/m;
const MAX_SHAPES = 120;
const MAX_LENGTH = 900;

const isObject = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const textOf = (item: Item): string => (typeof item.messagePreview === 'string' ? item.messagePreview : '');

function numbering(prefix: string): (value: string) => string {
  const seen = new Map<string, string>();
  return (value) => {
    if (!seen.has(value)) seen.set(value, `${prefix}${seen.size + 1}`);
    return seen.get(value)!;
  };
}

function shapeOf(text: string, symbols: ReadonlySet<string>): string {
  const [ticker, strike, date] = [numbering('T'), numbering('S'), numbering('D')];
  const isListed = (word: string): boolean => WORDS.has(word.toLowerCase().replace(/['’]/g, ''));
  const wordShape = (word: string): string => {
    if (isListed(word)) return word;
    if (symbols.has(word)) return ticker(word);
    return /^[A-Z][A-Z\d]*$/.test(word) ? '<CAPS>' : /^\p{Lu}/u.test(word) ? '<Name>' : '<word>';
  };
  const mentionShape = (mention: string): string =>
    /^@(?:everyone|here)$/.test(mention) ? mention : mention.startsWith('<@&') ? '<role>' : mention.startsWith('<@') ? '<user>' : mention.startsWith('<#') ? '<channel>' : mention.startsWith('<t:') ? '<time>' : mention.startsWith('<') ? '<custom emoji>' : '<@name>';

  const total = text.replace(/[*_`]/g, '').match(SOLD_OF);
  const facts = total ? ` [X ${Number(total[1]) === Number(total[2]) ? 'equals' : Number(total[1]) < Number(total[2]) ? 'below' : 'above'} Y]` : '';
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
  return `${lines.length} line${lines.length === 1 ? '' : 's'}${facts}: ${joined.length > MAX_LENGTH ? `${joined.slice(0, MAX_LENGTH)} …cut` : joined}`;
}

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

/** Only an exit_unmatched reason is printed: the mapper builds it from its own fixed texts. Other reasons can quote the payload. */
function resultOf(map: (raw: unknown) => unknown, item: Item): string {
  try {
    const verdict = map(item) as Verdict;
    if (verdict.disposition !== 'failed') return verdict.kind ?? 'unknown';
    return verdict.code === 'exit_unmatched' ? `flagged: ${verdict.reason?.replace(/^message /, '').replace(/; possible exit, not traded$/, '')}` : `failed: ${verdict.code}`;
  } catch {
    return 'MAPPER THREW';
  }
}

const isSale = (result: string): boolean => ['trim', 'full_exit', 'close_or_trim'].includes(result);

function printGroups(title: string, keys: readonly string[], limit = Infinity): void {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const rows = [...counts].sort((a, b) => b[1] - a[1]);
  console.log(`\n${title}: ${keys.length} messages, ${rows.length} groups`);
  for (const [key, count] of rows.slice(0, limit)) console.log(`${String(count).padStart(6)}  ${key}`);
  const left = rows.slice(limit);
  if (left.length > 0) console.log(`        ... and ${left.length} more groups with ${left.reduce((sum, [, count]) => sum + count, 0)} messages`);
}

async function main(): Promise<void> {
  const { items, unreadable } = await load(process.argv.slice(2));
  const symbols = new Set(items.flatMap(({ symbol }) => (typeof symbol === 'string' && /^[A-Z]{1,6}$/.test(symbol) ? [symbol] : [])));
  const judged = items
    .filter(({ kind }) => kind === 'source_observation')
    .map((item) => ({ item, isCard: BOT_CARD.test(textOf(item)), base: resultOf(mapBase, item), strict: resultOf(mapStrict, item), fixed: resultOf(mapFixed, item) }));
  const cards = judged.filter(({ isCard }) => isCard);
  const shape = (item: Item): string => shapeOf(textOf(item), symbols);

  console.log(`Shapes only. Files: ${process.argv.length - 2}. Messages: ${judged.length}. Unreadable lines: ${unreadable}. Order in every group: 976e1bc -> b4d05ad -> the fix.`);
  printGroups('A. ALL BOT CARDS, BY RESULT', cards.map(({ base, strict, fixed }) => `${base} -> ${strict} -> ${fixed}`));
  printGroups(
    'B. BOT CARDS SOLD AT 976e1bc AND BLOCKED AT b4d05ad',
    cards.filter(({ base, strict }) => isSale(base) && !isSale(strict)).map(({ item, base, strict, fixed }) => `${base} -> ${strict} -> ${fixed}\n          ${shape(item)}`),
    MAX_SHAPES
  );
  printGroups(
    'C. BOT CARDS THE FIX DOES NOT SELL, OR SELLS IN ANOTHER WAY THAN 976e1bc',
    cards.filter(({ base, fixed }) => !isSale(fixed) || (isSale(base) && base !== fixed)).map(({ item, base, fixed }) => `${base} -> ${fixed}\n          ${shape(item)}`),
    MAX_SHAPES
  );
  printGroups(
    'D. HAND-WRITTEN TRIMS AND FULL EXITS AT 976e1bc',
    judged.filter(({ isCard, base }) => !isCard && (base === 'trim' || base === 'full_exit')).map(({ item, base, fixed }) => `${base} -> ${fixed}\n          ${shape(item)}`),
    MAX_SHAPES
  );
}

// Error text can quote the capture, so only the error's type is printed.
main().catch((error: unknown) => {
  console.log(`SHAPES FAILED: ${error instanceof SyntaxError ? 'a file is not valid JSON' : error instanceof Error ? 'read or mapping error' : 'unknown error'}`);
  process.exitCode = 1;
});
SHAPES_TS

cd "$T/wt/server"
npm_config_cache="$T/npm" nice -n 19 npm ci --ignore-scripts --no-audit --no-fund >"$T/log" 2>&1 </dev/null || fail "npm ci failed"
node_modules/.bin/esbuild shapes.ts --bundle --platform=node --format=esm --log-level=error --outfile="$T/shapes.mjs" >"$T/log" 2>&1 </dev/null || fail "could not build the script"

PERMISSION=--permission
node $PERMISSION -e 0 >/dev/null 2>&1 </dev/null || PERMISSION=--experimental-permission
NO_NETWORK=()
if unshare -rn true 2>/dev/null; then NO_NETWORK=(unshare -rn); fi
cd /
env -i PATH="$PATH" nice -n 19 "${NO_NETWORK[@]}" node --no-warnings $PERMISSION "--allow-fs-read=$T/shapes.mjs" "${READS[@]}" "$T/shapes.mjs" "${FILES[@]}" </dev/null
PR21_SHAPES
