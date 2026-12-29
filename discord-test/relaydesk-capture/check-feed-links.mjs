#!/usr/bin/env node
/**
 * Do RelayDesk's own links between a Caller's feeds agree with PR #44's grouping by name?
 *
 * Read-only: opens one saved answer, makes no request and writes nothing. Prints counts only, never names or ids.
 *
 * usage: node check-feed-links.mjs <relaydesk-metric-source-strategies.json>
 */
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Copied from server/src/relaydesk/callerIdentity.ts on PR #44 (af5bd58), so both give the same answer.
const RISK_SUFFIX = /[\s\p{Pd}]+(?:high[\s\p{Pd}]*risk|speculative)$/iu;
const RISK_LABELS = [
  [/\bhigh[\s\p{Pd}]*risk\b/iu, "high_risk"],
  [/\bspeculative\b/iu, "speculative"],
];
const SPACES_AND_DASHES = /[\s\p{Pd}]+/gu;
const TEST_LABEL = /\btest(?:ing)?\b/iu;
const NAME_MAX_LENGTH = 200;

const FEED_KINDS = ["standard", "high_risk", "speculative"];

export function identifyByName(name) {
  const fullName = name?.normalize("NFKC").replace(/\s+/gu, " ").trim() ?? "";
  if (fullName === "" || fullName.length > NAME_MAX_LENGTH) return null;
  const nameKey = fullName.replace(RISK_SUFFIX, "").toLowerCase().replace(SPACES_AND_DASHES, "");
  if (nameKey === "") return null;
  return {
    nameKey,
    isTest: TEST_LABEL.test(fullName),
    kind: RISK_LABELS.find(([pattern]) => pattern.test(fullName))?.[1] ?? "standard",
  };
}

const groupBy = (items, keyOf) => {
  const groups = new Map();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
};
const distinct = (items, valueOf) => new Set(items.map(valueOf)).size;
const countWhere = (items, test) => items.filter(test).length;

function countSizes(groups) {
  const sizes = {};
  for (const members of groups.values()) sizes[members.length] = (sizes[members.length] ?? 0) + 1;
  return sizes;
}

/** Both ways of grouping the same feeds. */
function compareGroups(feeds) {
  const byLink = groupBy(feeds, ({ link }) => link);
  const byName = groupBy(feeds, ({ nameKey }) => nameKey);
  const linkGroups = [...byLink.values()];
  const nameGroups = [...byName.values()];
  return {
    feeds: feeds.length,
    groupsByLink: byLink.size,
    groupsByName: byName.size,
    linkGroupSizes: countSizes(byLink),
    nameGroupSizes: countSizes(byName),
    sameInBoth: countWhere(
      linkGroups,
      (members) => distinct(members, ({ nameKey }) => nameKey) === 1 && byName.get(members[0].nameKey).length === members.length,
    ),
    oneLinkSplitByName: countWhere(linkGroups, (members) => distinct(members, ({ nameKey }) => nameKey) > 1),
    oneNameSplitByLink: countWhere(nameGroups, (members) => distinct(members, ({ link }) => link) > 1),
  };
}

export function compareFeedLinks(strategies) {
  const feeds = strategies.map((strategy) => {
    const identity = identifyByName(strategy.name);
    return {
      id: strategy.id,
      link: strategy.creatorPrimaryStrategyId ?? null,
      linkedIds: [
        strategy.creatorPrimaryStrategyId,
        strategy.creatorHighRiskStrategyId,
        strategy.creatorSpeculativeStrategyId,
      ].filter(Boolean),
      feedKind: strategy.creatorFeedKind ?? null,
      creatorName: strategy.creatorName ?? null,
      hasSignals: strategy.totalSignals > 0,
      nameKey: identity?.nameKey ?? null,
      isTest: identity?.isTest ?? false,
      nameKind: identity?.kind ?? null,
    };
  });
  const feedById = new Map(feeds.map((feed) => [feed.id, feed]));
  const linked = feeds.filter(({ link }) => link !== null);
  const unlinked = feeds.filter(({ link }) => link === null);
  const comparable = linked.filter(({ nameKey }) => nameKey !== null);
  const linkedNameKeys = new Set(comparable.map(({ nameKey }) => nameKey));
  const kindPairs = {};
  for (const { feedKind, nameKind } of comparable) {
    const pair = `link ${FEED_KINDS.includes(feedKind) ? feedKind : "other"}, name ${nameKind}`;
    kindPairs[pair] = (kindPairs[pair] ?? 0) + 1;
  }
  const pointers = linked.flatMap(({ link, linkedIds }) => linkedIds.map((id) => ({ link, target: feedById.get(id) })));

  return {
    feeds: {
      all: feeds.length,
      withSignals: countWhere(feeds, ({ hasSignals }) => hasSignals),
      testByName: countWhere(feeds, ({ isTest }) => isTest),
      noUsableName: countWhere(feeds, ({ nameKey }) => nameKey === null),
    },
    links: {
      linkedFeeds: linked.length,
      linkedTestFeeds: countWhere(linked, ({ isTest }) => isTest),
      pointers: pointers.length,
      pointersToAFeedNotInTheList: countWhere(pointers, ({ target }) => !target),
      pointersToAFeedOfAnotherGroup: countWhere(pointers, ({ link, target }) => target && target.link !== link),
      groupsWhoseFeedsDisagreeOnTheLinks: countWhere(
        [...groupBy(linked, ({ link }) => link).values()],
        (members) => distinct(members, ({ linkedIds }) => linkedIds.join()) > 1,
      ),
      groupsMixingTestAndRealFeeds: countWhere(
        [...groupBy(linked, ({ link }) => link).values()],
        (members) => distinct(members, ({ isTest }) => isTest) > 1,
      ),
      groupsWithSeveralCreatorNames: countWhere(
        [...groupBy(linked, ({ link }) => link).values()],
        (members) => distinct(members, ({ creatorName }) => creatorName) > 1,
      ),
      creatorNamesWithSeveralGroups: countWhere(
        [...groupBy(linked.filter(({ creatorName }) => creatorName), ({ creatorName }) => creatorName).values()],
        (members) => distinct(members, ({ link }) => link) > 1,
      ),
    },
    allLinkedFeeds: compareGroups(comparable),
    linkedFeedsWithSignalsAndNotTest: compareGroups(comparable.filter(({ hasSignals, isTest }) => hasSignals && !isTest)),
    riskKind: {
      agree: countWhere(comparable, ({ feedKind, nameKind }) => feedKind === nameKind),
      disagree: countWhere(comparable, ({ feedKind, nameKind }) => feedKind !== nameKind),
      pairs: kindPairs,
    },
    feedsWithoutALink: {
      all: unlinked.length,
      withSignals: countWhere(unlinked, ({ hasSignals }) => hasSignals),
      test: countWhere(unlinked, ({ isTest }) => isTest),
      withSignalsAndNotTest: countWhere(unlinked, ({ hasSignals, isTest }) => hasSignals && !isTest),
      nameMatchesALinkedGroup: countWhere(unlinked, ({ nameKey }) => linkedNameKeys.has(nameKey)),
      groupsByName: new Set(unlinked.map(({ nameKey }) => nameKey).filter(Boolean)).size,
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { body } = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (!Array.isArray(body)) throw new Error("Expected the saved /api/strategies answer, with a list in `body`.");
  console.log(JSON.stringify(compareFeedLinks(body), null, 2));
}
