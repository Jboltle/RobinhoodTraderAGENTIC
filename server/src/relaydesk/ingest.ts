/**
 * Runs the poller and the socket together, and decides what a dead login means.
 *
 * Once Google refuses the credentials, only an operator can help, so the
 * process stops contacting RelayDesk but stays up. Exiting would make the
 * platform restart it into the same refusal, and since worker health counts a
 * boot as contact, a restart loop could look healthy.
 */
import { createLogger } from '../shared/logger.js';
import type { RelayDeskAuthError } from './auth.js';
import { pause } from './pause.js';
import type { SignalSocket } from './signalSocket.js';
import { isRejectedLogin, type IngestWorker } from './worker.js';

const log = createLogger('relaydesk');

export const LOGIN_REMINDER_INTERVAL_MS = 60 * 60_000;

interface IngestDeps {
  readonly worker: Pick<IngestWorker, 'run'>;
  readonly socket: Pick<SignalSocket, 'run'>;
}

/** Resolves once `signal` aborts. Rejects only on a bug, never on a login or network problem. */
export async function runIngest({ worker, socket }: IngestDeps, signal: AbortSignal): Promise<void> {
  const ingest = new AbortController();
  void socket.run(AbortSignal.any([signal, ingest.signal]));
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
