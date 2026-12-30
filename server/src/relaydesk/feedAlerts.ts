/** Tells the operator about changes to feeds that only a person can judge. */
import type { OneOffAlerts } from '../ops/oneOffAlert.js';
import { createLogger } from '../shared/logger.js';
import type { FeedChange, RenameEffect } from './callerDirectory.js';

const log = createLogger('relaydesk-feeds');

const WHAT_TO_DO = 'What to do: docs/ops/relaydesk-feeds.md.';

const RENAME_EFFECTS: Readonly<Record<RenameEffect, string>> = {
  kept_caller: 'It kept its Caller. Check that they still post it.',
  buys_blocked: 'That is a test name, so nothing is bought from it now. Exits from its Caller still count.',
  buys_restored: 'It is no longer a test name, so its entries can be bought again.',
  still_blocked: 'It is still blocked for buys. Exits from its Caller still count.',
  still_without_caller: 'It was a test feed from the start, so it still has no Caller and nobody can follow it.',
};

function describeAdded({ signalName, signalId, callerName, isLabelInCallerName }: FeedChange & { kind: 'added' }): string {
  const feed = `FEED ADDED: "${signalName}" (${signalId})`;
  if (callerName === null) return `${feed} is a test feed, so it has no Caller.`;
  const doubt = isLabelInCallerName ? ' That name still holds a risk label, so it may belong to another Caller.' : '';
  return `${feed} belongs to the Caller "${callerName}".${doubt}`;
}

function describe(change: FeedChange): string {
  switch (change.kind) {
    case 'added':
      return describeAdded(change);
    case 'renamed':
      return `FEED RENAMED: "${change.oldName}" is now "${change.newName}" (${change.signalId}). ${RENAME_EFFECTS[change.effect]}`;
    case 'message_from_unknown':
      return `UNKNOWN FEED: a message that may be an exit came from ${change.signalId ?? 'an item without a signalId'}, which no entry has named. It reaches nobody's trades. Check RelayDesk.`;
  }
}

/** One alert for all of them: a first run finds many feeds at once. */
export function reportFeedChanges(changes: readonly FeedChange[], alerts: OneOffAlerts): void {
  const descriptions = changes.map(describe);
  descriptions.forEach((description, index) => log.warn(description, { ...changes[index] }));
  // Retries in the background and never rejects.
  void alerts.send([...descriptions, WHAT_TO_DO].join('\n'));
}
