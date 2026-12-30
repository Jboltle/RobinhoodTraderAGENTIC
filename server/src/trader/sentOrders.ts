/**
 * Saving what became of an order the broker already has. The order cannot be
 * taken back, so a database that is away for a moment must not lose its row,
 * and must never lead to the order being sent again.
 */
import { createLogger } from '../shared/logger.js';
import { DatabaseError } from './db/errors.js';

const log = createLogger('trader:orders');

/** Waits between tries once the first save failed; the last one repeats. */
const SAVE_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 60_000];

/** Tries again only help when the database was away, not when it refused the row. */
const canSucceedLater = (err: unknown): boolean => !(err instanceof DatabaseError) || err.isPassing;

/**
 * Resolves true once saved. Resolves false when the save failed: it then goes
 * on in the background until it works (`onSaved`), unless the database refused
 * the row itself. Never rejects.
 */
export async function saveSentOrder(
  save: () => Promise<void>,
  context: { readonly accountId: string; readonly messageId: string; readonly orderId: string | null | undefined },
  onSaved: () => void = () => undefined
): Promise<boolean> {
  const failed = await attempt(save, context);
  if (failed === null) return true;
  if (canSucceedLater(failed)) void saveInBackground(save, context, onSaved);
  return false;
}

async function saveInBackground(
  save: () => Promise<void>,
  context: Record<string, unknown>,
  onSaved: () => void
): Promise<void> {
  for (let retry = 0; ; retry += 1) {
    const delayMs = SAVE_RETRY_DELAYS_MS[Math.min(retry, SAVE_RETRY_DELAYS_MS.length - 1)];
    await new Promise((resolve) => setTimeout(resolve, delayMs).unref());
    const failed = await attempt(save, context);
    if (failed === null) {
      log.info('a sent order was saved after all', context);
      return onSaved();
    }
    if (!canSucceedLater(failed)) return;
  }
}

async function attempt(save: () => Promise<void>, context: Record<string, unknown>): Promise<unknown | null> {
  try {
    await save();
    return null;
  } catch (err) {
    log.error('an order was sent but its row could not be saved', { ...context, error: (err as Error).message });
    return err ?? new Error('the save failed');
  }
}
