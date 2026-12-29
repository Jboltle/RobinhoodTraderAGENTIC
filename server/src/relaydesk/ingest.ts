/**
 * Runs the worker and its triggers together, and decides what a dead login means.
 *
 * Once Google refuses the credentials, only an operator can help, so the
 * process stops contacting RelayDesk but stays up. Exiting would make the
 * platform restart it into the same refusal, over and over.
 */
import { createLogger } from '../shared/logger.js';
import type { RelayDeskAuthError } from './auth.js';
import type { FetchTrigger } from './fetchRequests.js';
import { pause } from './pause.js';
import { isRejectedLogin, type IngestWorker } from './worker.js';

const log = createLogger('relaydesk');

export const LOGIN_REMINDER_INTERVAL_MS = 60 * 60_000;

interface IngestDeps {
  readonly worker: Pick<IngestWorker, 'run'>;
  readonly triggers: readonly FetchTrigger[];
}

/** Resolves once `signal` aborts. Rejects only on a bug, never on a login or network problem. */
export async function runIngest({ worker, triggers }: IngestDeps, signal: AbortSignal): Promise<void> {
  const ingest = new AbortController();
  const ingestSignal = AbortSignal.any([signal, ingest.signal]);
  for (const trigger of triggers) void trigger.run(ingestSignal);
  try {
    await worker.run(signal);
  } catch (err) {
    if (!isRejectedLogin(err)) throw err;
    ingest.abort();
    await waitForNewCredentials(err, signal);
  }
}

/** The pause also keeps the process alive: nothing else does once ingest has stopped. */
async function waitForNewCredentials(rejection: RelayDeskAuthError, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    log.error(
      'INGEST STOPPED: Google rejected the RelayDesk login. Set a new RELAYDESK_FIREBASE_REFRESH_TOKEN and restart.',
      { error: rejection.message }
    );
    await pause(LOGIN_REMINDER_INTERVAL_MS, signal);
  }
}
