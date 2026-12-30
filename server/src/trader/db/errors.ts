/**
 * What the rest of the trader sees when a query fails. Drizzle's own message
 * repeats the SQL and every value it was given, encrypted broker logins and
 * password hashes among them, so it stops here: the message below is safe to
 * show on the page and to store on a trade.
 */
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';

import { createLogger } from '../../shared/logger.js';

const log = createLogger('trader:db');

const NO_ANSWER = 'The database did not answer. Try again in a moment.';
const REFUSED = 'The database could not do that. The reason is in the server log.';

/** Waits between tries when the connection drops: long enough for a restart of the connection, not of the server. */
const RETRY_DELAYS_MS: readonly number[] = [100, 500, 2_000];

/** From postgres.js and from Node's sockets. */
const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
]);
/** SQLSTATEs that say nothing about the query: shutting down or starting up, no free connection, deadlock. */
const PASSING_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300', '40P01', '40001']);
const CONNECTION_SQLSTATE_CLASS = '08';
const UNDEFINED_TABLE = '42P01';

export class DatabaseError extends Error {
  override readonly name = 'DatabaseError';

  constructor(
    message: string,
    /** True when the same call may well work in a moment. */
    readonly isPassing: boolean,
    cause: unknown
  ) {
    super(message, { cause });
  }
}

/** The driver's error behind a failed query; Drizzle and DatabaseError both carry it as their cause. */
function driverError(err: unknown): unknown {
  return err instanceof DrizzleQueryError || err instanceof DatabaseError ? err.cause : err;
}

function driverCode(err: unknown): string | null {
  const driver = driverError(err);
  if (!(driver instanceof Error) || !('code' in driver)) return null;
  return typeof driver.code === 'string' ? driver.code : null;
}

/** What the database said went wrong, for the log. Never the query or its values. */
export function databaseErrorReason(err: unknown): string {
  const reason = driverError(err);
  return reason instanceof Error ? reason.message : 'the query failed';
}

/** The table constraint a write broke; null for any other failure. */
export function brokenConstraint(err: unknown): string | null {
  const driver = driverError(err);
  return driver instanceof postgres.PostgresError ? (driver.constraint_name ?? null) : null;
}

/** What the user reads when the database refuses a sale, by the rule it broke. */
const SALE_REFUSALS: Readonly<Record<string, string>> = {
  trades_sale_covered:
    "This sale doesn't match a purchase made through this app. Sell it in your broker's app if you still want to.",
  trades_sale_not_oversold: 'These are already being sold, or the broker has not confirmed yet that they were bought.',
};

/** The database refused a sale because its purchases do not account for it. */
export const isSaleRefusal = (err: unknown): boolean => (brokenConstraint(err) ?? '') in SALE_REFUSALS;

/** Why a trade could not be saved. Safe to show. */
export function saveFailure(err: unknown): string {
  if (err instanceof DatabaseError && err.isPassing) return err.message;
  return SALE_REFUSALS[brokenConstraint(err) ?? ''] ?? 'This trade could not be saved.';
}

export const isMissingTable = (err: unknown): boolean => driverCode(err) === UNDEFINED_TABLE;

function isPassing(code: string | null): boolean {
  return (
    code !== null &&
    (CONNECTION_CODES.has(code) || PASSING_SQLSTATES.has(code) || code.startsWith(CONNECTION_SQLSTATE_CLASS))
  );
}

const cameFromDatabase = (err: unknown): boolean =>
  err instanceof DrizzleQueryError || err instanceof postgres.PostgresError || isPassing(driverCode(err));

/**
 * The same object, with every async method's failed query turned into a
 * DatabaseError, and tried again when only the connection failed. An error the
 * method raised itself passes through.
 *
 * Trying again is safe because every write in db.ts can run twice: it is keyed
 * and either repeats itself or does nothing the second time. A write whose
 * answer was lost must keep that property. `once` names the methods that hold
 * on to something and are left alone.
 */
export function guardDatabase<Db extends object>(
  db: Db,
  { once = [], retryDelaysMs = RETRY_DELAYS_MS }: { once?: readonly (keyof Db)[]; retryDelaysMs?: readonly number[] } = {}
): Db {
  const untried = new Set<PropertyKey>(once);
  return new Proxy(db, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      const delays = untried.has(name) ? [] : retryDelaysMs;
      return (...args: unknown[]) => runGuarded(String(name), () => member.apply(target, args), delays);
    },
  });
}

async function runGuarded(
  method: string,
  run: () => Promise<unknown>,
  delaysMs: readonly number[]
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      if (!cameFromDatabase(err)) throw err;
      const passing = isPassing(driverCode(err));
      const delayMs = passing ? delaysMs[attempt] : undefined;
      log.warn('query failed', { method, reason: databaseErrorReason(err), retryInMs: delayMs ?? null });
      if (delayMs === undefined) throw new DatabaseError(passing ? NO_ANSWER : REFUSED, passing, driverError(err));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
