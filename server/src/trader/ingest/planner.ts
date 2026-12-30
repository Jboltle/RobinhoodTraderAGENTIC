import { createLogger, errorFields } from '../../shared/logger.js';
import { DatabaseError } from '../db/errors.js';
import { startDrainLoop } from '../drainLoop.js';
import { judge, type StoredEvent } from './judge.js';
import type { IngestQueue, PlanOutcome } from './queue.js';

const log = createLogger('trader:ingest');

export const PLAN_BATCH_SIZE = 50;
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 5 * 60_000;
/** A feed that changes its Caller again and again within milliseconds waits for the next round. */
const MAX_JUDGEMENTS = 3;

export interface PlannerDeps {
  readonly queue: IngestQueue;
  readonly now?: () => Date;
}

interface Failure {
  readonly tries: number;
  readonly retryAt: number;
}

export interface Planner {
  /** Plans every event that is due and resolves how many it planned. */
  drain(): Promise<number>;
}

/**
 * Judges stored events, oldest first, and leaves each account its work. An
 * event that keeps failing is tried again ever later and stays unplanned, so
 * nothing trades on it; it never stops the events after it.
 */
export function createPlanner({ queue, now = () => new Date() }: PlannerDeps): Planner {
  const failures = new Map<string, Failure>();

  const waitingToRetry = (): string[] =>
    [...failures].filter(([, { retryAt }]) => retryAt > now().getTime()).map(([eventId]) => eventId);

  const recordFailure = (eventId: string, err: unknown): void => {
    const tries = (failures.get(eventId)?.tries ?? 0) + 1;
    const retryInMs = Math.min(FIRST_RETRY_MS * 2 ** (tries - 1), LONGEST_RETRY_MS);
    failures.set(eventId, { tries, retryAt: now().getTime() + retryInMs });
    log.error('event could not be planned; nothing trades on it yet', { eventId, tries, retryInMs, ...errorFields(err) });
  };

  return {
    async drain() {
      let planned = 0;
      for (;;) {
        const eventIds = await queue.listPending(waitingToRetry(), PLAN_BATCH_SIZE);
        for (const eventId of eventIds) {
          try {
            if (await planOne(queue, eventId, now)) planned += 1;
            failures.delete(eventId);
          } catch (err) {
            recordFailure(eventId, err);
            // The rest would wait for the same dead connection. The next round starts without this event.
            if (err instanceof DatabaseError && err.isPassing) return planned;
          }
        }
        if (eventIds.length < PLAN_BATCH_SIZE) return planned;
      }
    },
  };
}

/** False when another trader has the event. */
async function planOne(queue: IngestQueue, eventId: string, now: () => Date): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_JUDGEMENTS; attempt += 1) {
    const event = await queue.claim(eventId);
    if (!event) return false;
    const outcome = await judgeAndSave(queue, event, now());
    if (outcome.kind !== 'caller_changed') return outcome.kind === 'planned';
  }
  throw new Error('the Caller of this event kept changing while it was judged');
}

async function judgeAndSave(queue: IngestQueue, event: StoredEvent, at: Date): Promise<PlanOutcome> {
  const judgement = judge(event, at);
  const outcome = await queue.plan(event, judgement);
  if (outcome.kind === 'planned') {
    const { verdict } = judgement;
    log.info('event planned', {
      eventId: event.id,
      disposition: verdict.disposition,
      ...(verdict.disposition === 'failed' && { code: verdict.code }),
    });
  }
  return outcome;
}

/** Not started anywhere yet: buying from RelayDesk is switched on once the whole move is done. */
export function startPlanner(deps: PlannerDeps): () => void {
  const planner = createPlanner(deps);
  return startDrainLoop({
    drain: () => planner.drain(),
    batchSize: PLAN_BATCH_SIZE,
    listen: (wake) => deps.queue.listen(wake),
    log,
  });
}
