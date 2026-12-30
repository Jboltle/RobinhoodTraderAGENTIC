/**
 * Book monitor: a process-lifetime loop that settles tracked callouts whose
 * contract has expired. Same shape as the Max Loss loop (maxLoss.ts).
 *
 * It reads no prices. The book is shared by every user, and a price may only
 * come from the login of the user it is shown to, so there is no login this
 * loop could ask.
 */
import { createLogger, errorFields } from '../../shared/logger.js';
import type { TraderDb } from '../db.js';
import type { TraderEvents } from '../events.js';
import { isExpired, isoDateEt, marketCloseIso, settle } from './ladder.js';

const log = createLogger('trader:book-monitor');

export const BOOK_INTERVAL_MS = 15_000;

export interface BookMonitorDeps {
  readonly db: Pick<TraderDb, 'listTrackedOpen' | 'saveTrackedCallout'>;
  readonly events: TraderEvents;
  readonly now?: () => Date;
}

/** Boot + interval. Returns a stop function for tests. */
export function startBookMonitor(deps: BookMonitorDeps): () => void {
  const tick = (): void => {
    void sweepBook(deps).catch((err: unknown) =>
      log.error('book sweep failed', errorFields(err))
    );
  };
  tick();
  const timer = setInterval(tick, BOOK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** One pass, at any hour. Returns how many entries it settled, with one book event if any. */
export async function sweepBook(deps: BookMonitorDeps): Promise<number> {
  const today = isoDateEt(deps.now?.() ?? new Date());
  const expired = (await deps.db.listTrackedOpen()).filter((position) => isExpired(position, today));
  for (const position of expired) {
    await deps.db.saveTrackedCallout(settle(position, marketCloseIso(position.option.expiration)));
  }
  if (expired.length > 0) deps.events.emitBook();
  return expired.length;
}
