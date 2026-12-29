/** Postgres error classes for a value it cannot hold: bad data, a broken constraint, or over a size limit. */
const REFUSED_VALUE_CLASSES: ReadonlySet<string> = new Set(['22', '23', '54']);
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * A database failure that is safe to log. Drizzle's own error quotes the whole
 * statement with its values, and Postgres can quote a value it refuses; either
 * would put Callers' messages in the log.
 */
export class StoreError extends Error {
  constructor(
    message: string,
    /** SQLSTATE or a network error code; null when there is none. */
    readonly code: string | null
  ) {
    super(code ? `${message} (${code})` : message);
    this.name = 'StoreError';
  }

  /** The database works but will never take this value, so retrying cannot help. */
  get isRefusedValue(): boolean {
    return this.code !== null && SQLSTATE.test(this.code) && REFUSED_VALUE_CLASSES.has(this.code.slice(0, 2));
  }
}

export function toStoreError(err: unknown): StoreError {
  if (err instanceof StoreError) return err;
  const driverError = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const code =
    driverError instanceof Error && 'code' in driverError && typeof driverError.code === 'string'
      ? driverError.code
      : null;
  const refused = new StoreError('the database refused a value', code);
  if (refused.isRefusedValue) return refused;
  // Without a code it may be Drizzle's, with the statement in its message.
  const detail = code && driverError instanceof Error ? `: ${driverError.message}` : '';
  return new StoreError(`database error${detail}`, code);
}
