/** Postgres error classes for a value it cannot hold: bad data, or over a size limit. */
const REFUSED_VALUE_CLASSES: ReadonlySet<string> = new Set(['22', '54']);
/** A broken constraint. */
const BROKEN_RULE_CLASS = '23';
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
    return this.errorClass !== null && REFUSED_VALUE_CLASSES.has(this.errorClass);
  }

  /** The rule may be the mistake, not the value, so the value must be kept and tried again. */
  get isBrokenRule(): boolean {
    return this.errorClass === BROKEN_RULE_CLASS;
  }

  private get errorClass(): string | null {
    return this.code !== null && SQLSTATE.test(this.code) ? this.code.slice(0, 2) : null;
  }
}

export const isBrokenRule = (err: unknown): err is StoreError => err instanceof StoreError && err.isBrokenRule;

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
