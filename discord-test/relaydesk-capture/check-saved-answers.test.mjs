/** Invented feeds and alerts only. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { compareFeedLinks, identifyByName } from "./check-feed-links.mjs";
import { describeAlerts } from "./check-story-alerts.mjs";

const feed = (id, name, links = null, overrides = {}) => ({
  id,
  name,
  totalSignals: 5,
  ...(links && {
    creatorName: "Invented",
    creatorFeedKind: ["standard", "high_risk", "speculative"][links.indexOf(id)],
    creatorPrimaryStrategyId: links[0],
    creatorHighRiskStrategyId: links[1],
    creatorSpeculativeStrategyId: links[2] ?? null,
  }),
  ...overrides,
});

const ALPHA = ["a1", "a2", "a3"];
const alphaFeeds = [
  feed("a1", "Invented Alpha", ALPHA),
  feed("a2", "Invented Alpha — High Risk", ALPHA),
  feed("a3", "Invented-Alpha - Speculative", ALPHA),
];

test("counts a Caller grouped the same way by link and by name", () => {
  const { allLinkedFeeds, riskKind, links } = compareFeedLinks(alphaFeeds);
  assert.equal(allLinkedFeeds.sameInBoth, 1);
  assert.equal(allLinkedFeeds.groupsByLink, 1);
  assert.equal(allLinkedFeeds.groupsByName, 1);
  assert.deepEqual([riskKind.agree, riskKind.disagree], [3, 0]);
  assert.equal(links.pointersToAFeedNotInTheList, 0);
  assert.equal(links.pointersToAFeedOfAnotherGroup, 0);
});

test("counts a renamed feed as a split, and a shared name as a merge", () => {
  const renamed = compareFeedLinks([feed("a1", "Invented Alpha", ALPHA), feed("a2", "Invented Other — High Risk", ALPHA)]);
  assert.equal(renamed.allLinkedFeeds.oneLinkSplitByName, 1);
  assert.equal(renamed.allLinkedFeeds.sameInBoth, 0);
  assert.equal(renamed.links.pointersToAFeedNotInTheList, 2);

  const shared = compareFeedLinks([feed("a1", "Invented Alpha", ["a1", "a2"]), feed("b1", "invented alpha", ["b1", "b2"])]);
  assert.equal(shared.allLinkedFeeds.oneNameSplitByLink, 1);
  assert.equal(shared.allLinkedFeeds.sameInBoth, 0);
});

test("leaves test feeds and feeds without signals out of the second comparison", () => {
  const { linkedFeedsWithSignalsAndNotTest, links, feedsWithoutALink } = compareFeedLinks([
    ...alphaFeeds,
    feed("t1", "Invented Beta (Testing)", ["t1", "t2"]),
    feed("q1", "Invented Quiet", ["q1", "q2"], { totalSignals: 0 }),
    feed("u1", "INVENTED ALPHA"),
    feed("u2", "Invented Gamma (Testing)"),
    feed("u3", null),
  ]);
  assert.equal(linkedFeedsWithSignalsAndNotTest.feeds, 3);
  assert.equal(links.linkedTestFeeds, 1);
  assert.deepEqual(feedsWithoutALink, {
    all: 3,
    withSignals: 3,
    test: 1,
    withSignalsAndNotTest: 2,
    nameMatchesALinkedGroup: 1,
    groupsByName: 2,
  });
});

test("reads names as PR #44 does", () => {
  assert.deepEqual(identifyByName("Example Alerts — High Risk"), { nameKey: "examplealerts", isTest: false, kind: "high_risk" });
  assert.equal(identifyByName("Example Contest").isTest, false);
  assert.equal(identifyByName(" "), null);
});

const alert = (minute, overrides = {}) => ({
  alertId: `invented-${minute}`,
  statedEntryPrice: "1.00",
  sourceMessageAt: `2020-01-02T15:${minute}:10.000Z`,
  receivedAt: `2020-01-02T15:${minute}:12.000Z`,
  nbboObservedAt: `2020-01-02T15:${minute}:11.000Z`,
  nbboBid: "0.95",
  nbboAsk: "1.05",
  matchingTradeAt: `2020-01-02T15:${minute}:07.000Z`,
  matchingTradePrice: "1.0000",
  estimatedCallerPriceAgeMs: 3_000,
  liveAverageFill: null,
  liveFillCount: 0,
  paperAverageFill: "1.10",
  paperFillCount: 4,
  riskLevel: "standard",
  status: "processed",
  evidenceStatus: "complete",
  ...overrides,
});
const story = {
  signals30d: 9,
  creatorFeeds: [{ signals30d: 9 }, { signals30d: 3 }],
  recentAlerts: [alert("10"), alert("20", { nbboBid: null, nbboAsk: null, matchingTradePrice: null, status: "Invented Status" })],
};

test("describes the quote, the matching trade and the fills", () => {
  const report = describeAlerts(story);
  assert.equal(report.quote.statedPriceWithin, 1);
  assert.equal(report.quote.secondsFromMessage.median, 1);
  assert.equal(report.matchingTrade.secondsFromMessage.median, -3);
  assert.equal(report.matchingTrade.priceEqualsStatedPrice, 1);
  assert.equal(report.matchingTrade.ageIsMessageMinusTrade, 1);
  assert.equal(report.matchingTrade.ageIsReceivedMinusTrade, 0);
  assert.equal(report.fills.paperFills, 8);
  assert.equal(report.fills.paperPercentFromStated.median, 10);
  assert.equal(report.signals30dOnAllItsRiskFeeds, 12);
  assert.deepEqual(report.status, { processed: 1, other: 1 });
});

test("neither script prints a name or an id", () => {
  const dir = mkdtempSync(join(tmpdir(), "saved-answers-"));
  const save = (name, value) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const run = (script, ...files) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...files], {
      encoding: "utf8",
    });
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stdout + stderr, /invented|"a[123]"/i);
    return JSON.parse(stdout);
  };
  run("check-feed-links.mjs", save("strategies.json", { body: alphaFeeds }));
  const capture = save("capture.jsonl", { item: { alertId: "invented-10" } });
  const report = run("check-story-alerts.mjs", save("story.json", { body: story }), capture);
  assert.deepEqual(report.alertId, { distinctAlertIds: 2, foundInTheCaptures: 1 });
});
