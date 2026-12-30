import type { Logger } from '../shared/logger.js';
import { errorFields } from '../shared/logger.js';

export const POLL_INTERVAL_MS = 1000;
/**
 * Idle cadence once notifications are confirmed. They do the waking, so this
 * only bounds how late a row is seen if one is ever lost.
 */
export const NOTIFIED_POLL_INTERVAL_MS = 5000;

export interface DrainLoop {
  /** Handles one batch of a queue and resolves how many rows that was. */
  readonly drain: () => Promise<number>;
  /** A batch this large means there is probably more. */
  readonly batchSize: number;
  /** Subscribes to the queue's notifications; resolves whether they arrive. Without it the queue is polled every second. */
  readonly listen?: (wake: () => void) => Promise<boolean>;
  readonly log: Logger;
}

export interface RunningLoop {
  /** Drain now, or right after the batch that is running. */
  readonly wake: () => void;
  readonly stop: () => void;
}

/**
 * Drain a queue until stopped: at once, which is the catch-up after a restart,
 * then on every notification and on a timer. Polls every second until a probe
 * proves notifications arrive, then idles at NOTIFIED_POLL_INTERVAL_MS.
 */
export function startDrainLoop({ drain, batchSize, listen, log }: DrainLoop): RunningLoop {
  let draining = false;
  let drainAgain = false;
  let stopped = false;
  let idleIntervalMs = POLL_INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (ms: number): void => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref();
  };

  const tick = (): void => {
    if (stopped) return;
    // A batch must not overlap another, and a wake-up during one must not be
    // lost: it re-drains as soon as the batch finishes.
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    drainAgain = false;
    // A failed or full batch comes back on the fast cadence.
    let retrySoon = true;
    void drain()
      .then((handled) => {
        if (handled > 0) log.info('drained messages', { handled });
        retrySoon = handled === batchSize;
      })
      .catch((err: unknown) => log.error('drain failed', errorFields(err)))
      .finally(() => {
        draining = false;
        if (drainAgain) tick();
        else schedule(retrySoon ? POLL_INTERVAL_MS : idleIntervalMs);
      });
  };

  void listen?.(tick)
    .then((delivered) => {
      if (delivered) {
        idleIntervalMs = NOTIFIED_POLL_INTERVAL_MS;
        log.info('waking on database notifications', { fallbackPollMs: idleIntervalMs });
      } else {
        log.warn('database notifications are not arriving; polling every second', {
          hint: 'a transaction-mode pooler (port 6543) accepts LISTEN but never delivers',
        });
      }
    })
    .catch((err: unknown) =>
      log.warn('could not listen for database notifications; polling every second', errorFields(err))
    );

  tick();
  return {
    wake: tick,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
