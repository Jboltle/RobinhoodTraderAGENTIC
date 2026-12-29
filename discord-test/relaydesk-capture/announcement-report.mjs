/**
 * Works out what a listening-only session heard, from its saved records alone, so
 * a restart loses nothing. The day's Activity history is the reference: each
 * callout in it was either announced on the socket or not.
 *
 * Results are counts, shares and delays. They never hold a name, id, ticker or
 * message text.
 */
import { alertIdentities, eventTime } from "./listen-signals.mjs";

/** How far a signal frame may be from a callout's own time and still belong to it. */
const FRAME_WINDOW_MS = { before: 10_000, after: 120_000 };
/** The socket must have been up this long after a callout before silence counts against it. */
const SETTLE_MS = 60_000;
const INACTIVE_BOT = "bot_inactive";
const POSITION_MESSAGE = "management";

/** Automatic price updates that suggest an exit but do not report one. */
const PRICE_UPDATE = /\bclose\s+or\s+trim\b/i;
const EXIT_WORDING =
  /\b(?:trim(?:med|ming)?|sold|stc|exit(?:ed|ing)?|all out|(?:i'?m|we'?re) out|out of|clos(?:ed|ing)|stopped out)\b/i;

const share = (part, whole) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);
const timeOf = (item) => eventTime(item)?.ms ?? null;
const botsOf = (item) => (Array.isArray(item.bots) ? item.bots.filter(Boolean) : []);
const listsBot = (item, botId) => botId != null && botsOf(item).some((bot) => bot.botId === botId);

function delaySummary(delaysMs) {
  if (delaysMs.length === 0) return null;
  const sorted = [...delaysMs].sort((a, b) => a - b);
  const at = (fraction) => Math.round(sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] / 100) / 10;
  return { count: sorted.length, fastest: at(0), median: at(0.5), slowestTenth: at(0.9), slowest: at(1) };
}

/** Best first. */
const MATCH_LEVELS = ["bot", "symbolOnly"];

/** Null when the frame cannot belong to the entry. */
function matchLevel(frame, entry) {
  const { symbol } = frame.raw.data ?? {};
  const isSameSymbol = symbol != null && symbol === entry.symbol;
  const mayBeSameSymbol = symbol == null || entry.symbol == null || isSameSymbol;
  if (listsBot(entry, frame.raw.bot_id)) return mayBeSameSymbol ? "bot" : null;
  return isSameSymbol ? "symbolOnly" : null;
}

/** The entry a frame announces. A listed bot is better evidence than a shared ticker. */
export function findEntryFor(frame, entries) {
  const rank = ({ level }) => MATCH_LEVELS.indexOf(level);
  const candidates = entries
    .map((entry) => ({ entry, level: matchLevel(frame, entry), offsetMs: frame.atMs - timeOf(entry) }))
    .filter(({ entry, level, offsetMs }) => {
      const isNear = offsetMs >= -FRAME_WINDOW_MS.before && offsetMs <= FRAME_WINDOW_MS.after;
      return level && timeOf(entry) != null && isNear;
    })
    .sort((a, b) => rank(a) - rank(b) || Math.abs(a.offsetMs) - Math.abs(b.offsetMs));
  return candidates[0] ?? null;
}

/** When the socket was logged in. A run that died has no `closed` record, so its last sign of life ends it. */
export function socketSpans(records) {
  const spans = [];
  const openByRun = new Map();
  for (const record of records) {
    const { runId, kind, source } = record;
    const open = openByRun.get(runId);
    if (kind === "authenticated") {
      const span = { from: Date.parse(record.at), to: Date.parse(record.at) };
      spans.push(span);
      openByRun.set(runId, span);
    } else if (open && kind === "closed") {
      open.to = Math.max(open.from, Date.parse(record.upUntil));
      openByRun.delete(runId);
    } else if (open && kind === "socket_alive") {
      open.to = Date.parse(record.lastFrameAt);
    } else if (open && source === "ws") {
      open.to = Math.max(open.to, Date.parse(record.at));
    }
  }
  return spans;
}

/** The latest version of each item, and when listening (not the closing read) first showed it. */
function collectItems(records, { from, until }) {
  const items = new Map();
  let isClosingRead = false;
  for (const record of records) {
    if (record.kind === "history_read_started") isClosingRead = true;
    if (record.record !== "event" || record.source !== "rest" || record.raw.id == null) continue;
    const known = items.get(record.raw.id);
    const seenAt = isClosingRead ? null : Date.parse(record.at);
    items.set(record.raw.id, { raw: record.raw, seenAt: known?.seenAt ?? seenAt });
  }
  return [...items.values()].filter(({ raw }) => {
    const occurredAt = timeOf(raw);
    return occurredAt != null && occurredAt >= from && occurredAt < until;
  });
}

function collectFrames(records, { from, until }) {
  const frames = records
    .filter((record) => record.record === "event" && record.source === "ws")
    .map(({ at, raw }) => ({ atMs: Date.parse(at), raw }));
  return frames.filter(({ atMs }) => atMs >= from && atMs < until + FRAME_WINDOW_MS.after);
}

function linkFrames(frames, items) {
  const entries = items.filter(({ raw }) => raw.eventType === "entry");
  const itemByEntry = new Map(entries.map((item) => [item.raw, item]));
  const itemById = new Map(items.flatMap((item) => alertIdentities(item.raw).map((id) => [id, item])));
  const matchedBy = { id: 0, bot: 0, symbolOnly: 0 };
  const unmatched = [];
  for (const item of items) item.frames = [];
  for (const frame of frames) {
    const sameId = alertIdentities(frame.raw).map((id) => itemById.get(id)).find(Boolean);
    const match = sameId ? null : findEntryFor(frame, [...itemByEntry.keys()]);
    const item = sameId ?? itemByEntry.get(match?.entry);
    if (!item) {
      unmatched.push(frame);
      continue;
    }
    item.frames.push(frame);
    matchedBy[sameId ? "id" : match.level] += 1;
  }
  return { entries, matchedBy, unmatched };
}

/** Shares count only items the socket had a full chance to announce. */
function announcedShare(items) {
  const judged = items.filter((item) => item.isJudged);
  const announced = judged.filter((item) => item.frames.length > 0).length;
  return {
    total: items.length,
    socketNotUp: items.length - judged.length,
    judged: judged.length,
    announced,
    announcedPercent: share(announced, judged.length),
    received: judged.filter((item) => item.frames.some((frame) => frame.raw.event === "signal_received")).length,
  };
}

const everyBotInactive = (item) => botsOf(item.raw).every((bot) => bot.reasonCode === INACTIVE_BOT);

function describeEntries(entries) {
  const withBot = entries.filter((item) => botsOf(item.raw).length > 0);
  return {
    all: announcedShare(entries),
    withBot: announcedShare(withBot),
    withActiveBot: announcedShare(withBot.filter((item) => !everyBotInactive(item))),
    withInactiveBotsOnly: announcedShare(withBot.filter(everyBotInactive)),
    withoutBot: announcedShare(entries.filter((item) => botsOf(item.raw).length === 0)),
  };
}

/** Messages name no ticker or bot, so without an id only a nearby unexplained frame can hint at one. */
function describeMessages(messages, unmatchedFrames) {
  const hasFrameNearby = (item) =>
    unmatchedFrames.some(({ atMs }) => {
      const offsetMs = atMs - timeOf(item.raw);
      return offsetMs >= -FRAME_WINDOW_MS.before && offsetMs <= SETTLE_MS;
    });
  return {
    ...announcedShare(messages),
    possiblyAnnounced: messages.filter(
      (item) => item.isJudged && item.frames.length === 0 && hasFrameNearby(item),
    ).length,
    listingABot: messages.filter((item) => botsOf(item.raw).length > 0).length,
  };
}

const isExitWording = ({ raw }) => {
  const text = String(raw.messagePreview ?? "");
  return EXIT_WORDING.test(text) && !PRICE_UPDATE.test(text);
};

/** Shows which bot results come with a frame, such as whether an inactive bot ever gets one. */
function describeBotResults(entries) {
  const results = {};
  for (const item of entries.filter(({ isJudged }) => isJudged)) {
    const announcedBots = new Set(item.frames.map((frame) => frame.raw.bot_id));
    for (const bot of botsOf(item.raw)) {
      const name = String(bot.reasonCode ?? bot.state ?? "unknown");
      results[name] ??= { withFrame: 0, withoutFrame: 0 };
      results[name][announcedBots.has(bot.botId) ? "withFrame" : "withoutFrame"] += 1;
    }
  }
  return results;
}

function describeDelays(entries) {
  const announced = entries.filter((item) => item.frames.length > 0);
  const firstFrameAt = (item) => Math.min(...item.frames.map(({ atMs }) => atMs));
  const seen = announced.filter((item) => item.seenAt != null);
  return {
    announcementAfterCallout: delaySummary(announced.map((item) => firstFrameAt(item) - timeOf(item.raw))),
    detailsAfterAnnouncement: delaySummary(seen.map((item) => Math.max(0, item.seenAt - firstFrameAt(item)))),
    detailsAfterCallout: delaySummary(seen.map((item) => item.seenAt - timeOf(item.raw))),
  };
}

function describeSocket(records, { from, until }) {
  const spans = socketSpans(records)
    .map((span) => ({ from: Math.max(span.from, from), to: Math.min(span.to, until) }))
    .filter((span) => span.to > span.from);
  const edges = [from, ...spans.flatMap((span) => [span.from, span.to]), until];
  const gaps = edges.flatMap((edge, i) => (i % 2 === 0 ? [edges[i + 1] - edge] : []));
  const upMs = spans.reduce((sum, span) => sum + span.to - span.from, 0);
  return { upPercent: share(upMs, until - from), longestGapSeconds: Math.round(Math.max(0, ...gaps) / 1000) };
}

function describeFetches(records) {
  const byReason = {};
  const foundOnTry = {};
  for (const { reason, tries, isFound } of records.filter(({ kind }) => kind === "fetch_done")) {
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    if (reason !== "signal") continue;
    const name = isFound ? String(tries) : "never";
    foundOnTry[name] = (foundOnTry[name] ?? 0) + 1;
  }
  return { byReason, foundOnTry };
}

const countKind = (records, kind) => records.filter((record) => record.kind === kind).length;

export const isHistoryComplete = (records) =>
  records.some((record) => record.kind === "history_read" && record.isComplete);

/** `from` and `until` are the session's planned times, in epoch ms. */
export function buildReport(records, window) {
  const items = collectItems(records, window);
  const frames = collectFrames(records, window);
  const spans = socketSpans(records);
  for (const item of items) {
    const occurredAt = timeOf(item.raw);
    item.isJudged = spans.some(({ from, to }) => from <= occurredAt && to >= occurredAt + SETTLE_MS);
  }
  const { entries, matchedBy, unmatched } = linkFrames(frames, items);
  const messages = items.filter(({ raw }) => raw.eventType === "source_message");
  const silent = items.filter((item) => item.frames.length === 0);

  return {
    session: { from: new Date(window.from).toISOString(), until: new Date(window.until).toISOString() },
    isHistoryComplete: isHistoryComplete(records),
    items: items.length,
    entries: describeEntries(entries),
    messages: {
      all: describeMessages(messages, unmatched),
      positionMessages: describeMessages(
        messages.filter(({ raw }) => raw.reasonCode === POSITION_MESSAGE),
        unmatched,
      ),
      exitsAndTrims: describeMessages(messages.filter(isExitWording), unmatched),
    },
    otherItems: items.length - entries.length - messages.length,
    delaysInSeconds: describeDelays(entries),
    botResults: describeBotResults(entries),
    silentItems: {
      seenDuringTheDay: silent.filter((item) => item.seenAt != null).length,
      seenOnlyAfterTheClose: silent.filter((item) => item.seenAt == null).length,
    },
    signalFrames: { total: frames.length, matchedBy, unmatched: unmatched.length },
    fetches: describeFetches(records),
    activityRequests: {
      duringTheDay: countKind(records, "day_read"),
      closingRead: countKind(records, "closing_read"),
      refused: countKind(records, "http_error"),
      failed: countKind(records, "request_failed"),
      isDayLimitReached: countKind(records, "read_limit_reached") > 0,
    },
    socket: {
      ...describeSocket(records, window),
      logins: countKind(records, "authenticated"),
      renewedInPlace: countKind(records, "login_replaced"),
    },
    login: {
      renewals: countKind(records, "login_renewed"),
      failedRenewals: countKind(records, "login_renewal_failed"),
    },
    starts: countKind(records, "started"),
  };
}

const percent = (value) => (value == null ? "none to judge" : `${value}%`);
const shareLine = (name, group) =>
  `${name}: ${group.announced} of ${group.judged} announced (${percent(group.announcedPercent)})` +
  (group.socketNotUp > 0 ? `, ${group.socketNotUp} more not judged: the socket was not up for the minute after them` : "");
const messageLine = (name, group) =>
  shareLine(name, group) + (group.possiblyAnnounced > 0 ? `, ${group.possiblyAnnounced} possibly` : "");
const delayLine = (name, delay) =>
  delay
    ? `${name}: median ${delay.median} s, 9 in 10 within ${delay.slowestTenth} s, slowest ${delay.slowest} s (${delay.count})`
    : `${name}: nothing to measure`;

export function formatReport(report) {
  const { entries, messages, delaysInSeconds: delays, socket, activityRequests: requests } = report;
  return [
    `Listening-only session ${report.session.from} to ${report.session.until}`,
    report.isHistoryComplete ? null : "INCOMPLETE: the day's history was not read in full, so shares may be wrong.",
    "",
    shareLine("Entries", entries.all),
    shareLine("  with a bot", entries.withBot),
    shareLine("    at least one bot active", entries.withActiveBot),
    `    of those, with a signal_received frame: ${entries.withActiveBot.received} of ${entries.withActiveBot.judged}`,
    shareLine("    every bot inactive", entries.withInactiveBotsOnly),
    shareLine("  without a bot", entries.withoutBot),
    messageLine("Exits and trims, judged by wording", messages.exitsAndTrims),
    messageLine("All position messages", messages.positionMessages),
    messageLine("All text messages", messages.all),
    `Text messages that list a bot: ${messages.all.listingABot} of ${messages.all.total}`,
    "",
    delayLine("Announcement after the callout", delays.announcementAfterCallout),
    delayLine("Full details after the announcement", delays.detailsAfterAnnouncement),
    delayLine("Full details after the callout", delays.detailsAfterCallout),
    "",
    `Socket up ${socket.upPercent}% of the session, longest gap ${socket.longestGapSeconds} s, ${report.starts} start(s)`,
    `Login renewals: ${report.login.renewals}, failed: ${report.login.failedRenewals}`,
    `Activity requests: ${requests.duringTheDay} during the day, ${requests.closingRead} after the close`,
    requests.isDayLimitReached ? "The day's reads ran out, so later signals were saved without a read." : null,
  ]
    .filter((line) => line != null)
    .join("\n");
}
