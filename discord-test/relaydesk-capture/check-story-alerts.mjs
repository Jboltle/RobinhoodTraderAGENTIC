#!/usr/bin/env node
/**
 * What do the price and fill fields on a feed page's `recentAlerts` mean, and how long do 200 of them last?
 *
 * Read-only: opens saved files, makes no request and writes nothing. Prints counts, durations and shares only, never
 * names, ids, contracts or prices.
 *
 * usage: node check-story-alerts.mjs <relaydesk-metric-source-story.json> [capture .jsonl or .json files]
 */
import { createReadStream, readFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SECOND_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * SECOND_MS;
const SAME_TIME_MS = SECOND_MS;
const KNOWN_VALUES = {
  riskLevel: ["standard", "high_risk", "speculative"],
  status: ["processing", "processed", "rejected"],
  evidenceStatus: ["pending", "processing", "complete", "no_data", "retry", "failed"],
};

const toMs = (time) => (time == null ? NaN : Date.parse(time));
const toNumber = (value) => (value == null ? NaN : Number(value));
const countWhere = (items, test) => items.filter(test).length;
const round = (value) => Math.round(value * 100) / 100;

function spread(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0 };
  const at = (share) => round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]);
  return { count: sorted.length, min: at(0), median: at(0.5), p90: at(0.9), max: at(1) };
}

const secondsBetween = (alerts, from, to) =>
  spread(alerts.map((alert) => (toMs(alert[to]) - toMs(alert[from])) / SECOND_MS));

function countKnown(alerts, field) {
  const counts = {};
  for (const alert of alerts) {
    const value = KNOWN_VALUES[field].includes(alert[field]) ? alert[field] : "other";
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

const countAgeMatches = (alerts, field) =>
  countWhere(
    alerts,
    (alert) => Math.abs(toMs(alert[field]) - toMs(alert.matchingTradeAt) - toNumber(alert.estimatedCallerPriceAgeMs)) <= SAME_TIME_MS,
  );

const sumOf = (alerts, field) => alerts.reduce((sum, alert) => sum + (alert[field] ?? 0), 0);

export function describeAlerts({ recentAlerts: alerts, creatorFeeds, signals30d }) {
  const times = alerts.map(({ receivedAt }) => toMs(receivedAt)).filter(Number.isFinite);
  const perDay = {};
  for (const time of times) {
    const day = new Date(time).toISOString().slice(0, 10);
    perDay[day] = (perDay[day] ?? 0) + 1;
  }
  const quoted = alerts.filter(({ nbboBid, nbboAsk }) => nbboBid != null && nbboAsk != null);
  const matched = alerts.filter(({ matchingTradePrice }) => matchingTradePrice != null);
  const gapToStated = (field) =>
    spread(alerts.map((alert) => (toNumber(alert[field]) / toNumber(alert.statedEntryPrice) - 1) * 100));

  return {
    alerts: alerts.length,
    spanDays: round((Math.max(...times) - Math.min(...times)) / DAY_MS),
    daysWithAlerts: Object.keys(perDay).length,
    alertsPerDayWithAlerts: spread(Object.values(perDay)),
    signals30dOnThisFeed: signals30d,
    signals30dOnAllItsRiskFeeds: sumOf(creatorFeeds ?? [], "signals30d"),
    riskLevel: countKnown(alerts, "riskLevel"),
    status: countKnown(alerts, "status"),
    evidenceStatus: countKnown(alerts, "evidenceStatus"),
    secondsFromMessageToReceived: secondsBetween(alerts, "sourceMessageAt", "receivedAt"),
    quote: {
      secondsFromMessage: secondsBetween(quoted, "sourceMessageAt", "nbboObservedAt"),
      statedPriceBelowBid: countWhere(quoted, (alert) => toNumber(alert.statedEntryPrice) < toNumber(alert.nbboBid)),
      statedPriceWithin: countWhere(
        quoted,
        (alert) =>
          toNumber(alert.statedEntryPrice) >= toNumber(alert.nbboBid) &&
          toNumber(alert.statedEntryPrice) <= toNumber(alert.nbboAsk),
      ),
      statedPriceAboveAsk: countWhere(quoted, (alert) => toNumber(alert.statedEntryPrice) > toNumber(alert.nbboAsk)),
    },
    matchingTrade: {
      secondsFromMessage: secondsBetween(matched, "sourceMessageAt", "matchingTradeAt"),
      priceEqualsStatedPrice: countWhere(
        matched,
        (alert) => toNumber(alert.matchingTradePrice) === toNumber(alert.statedEntryPrice),
      ),
      ageSeconds: spread(matched.map((alert) => toNumber(alert.estimatedCallerPriceAgeMs) / SECOND_MS)),
      ageIsMessageMinusTrade: countAgeMatches(matched, "sourceMessageAt"),
      ageIsReceivedMinusTrade: countAgeMatches(matched, "receivedAt"),
      ageIsQuoteMinusTrade: countAgeMatches(matched, "nbboObservedAt"),
    },
    fills: {
      paperAlerts: countWhere(alerts, ({ paperFillCount }) => paperFillCount > 0),
      paperFills: sumOf(alerts, "paperFillCount"),
      liveAlerts: countWhere(alerts, ({ liveFillCount }) => liveFillCount > 0),
      liveFills: sumOf(alerts, "liveFillCount"),
      mostPaperFillsOnOneAlert: Math.max(...alerts.map(({ paperFillCount }) => paperFillCount ?? 0)),
      mostLiveFillsOnOneAlert: Math.max(...alerts.map(({ liveFillCount }) => liveFillCount ?? 0)),
      paperPercentFromStated: gapToStated("paperAverageFill"),
      livePercentFromStated: gapToStated("liveAverageFill"),
    },
  };
}

/** How many of the page's alerts we could attach to a callout we captured. */
async function countInCaptures(alerts, files) {
  const missing = new Set(alerts.map(({ alertId }) => alertId));
  const all = missing.size;
  for (const file of files) {
    for await (const line of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
      for (const alertId of missing) if (line.includes(`"${alertId}"`)) missing.delete(alertId);
    }
  }
  return { distinctAlertIds: all, foundInTheCaptures: all - missing.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [storyFile, ...captureFiles] = process.argv.slice(2);
  const { body } = JSON.parse(readFileSync(storyFile, "utf8"));
  if (!Array.isArray(body?.recentAlerts)) throw new Error("Expected a saved feed page, with `recentAlerts` in `body`.");
  const report = describeAlerts(body);
  if (captureFiles.length > 0) report.alertId = await countInCaptures(body.recentAlerts, captureFiles);
  console.log(JSON.stringify(report, null, 2));
}
