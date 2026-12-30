/**
 * What a failed query becomes before the rest of the trader sees it: tried
 * again when only the connection failed, and never carrying SQL or values.
 */
import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { DatabaseError, databaseErrorReason, guardDatabase } from '../db/errors.js';

const ENCRYPTED_LOGIN = 'v1:encrypted-broker-login';

const queryFailure = (code: string, message = 'connection closed'): DrizzleQueryError =>
  new DrizzleQueryError(
    'update "accounts" set "credentials" = $1',
    [ENCRYPTED_LOGIN],
    Object.assign(new Error(message), { code })
  );

const CONNECTION_LOST = queryFailure('CONNECTION_CLOSED');
const REFUSED = queryFailure('23514', 'violates check constraint');

const guarded = (save: () => Promise<unknown>, once: readonly 'save'[] = []) =>
  guardDatabase({ save }, { once, retryDelaysMs: [0, 0] });

describe('a query on a dropped connection', () => {
  it('is tried again and answers as if nothing happened', async () => {
    const save = vi.fn().mockRejectedValueOnce(CONNECTION_LOST).mockResolvedValue('saved');

    await expect(guarded(save).save()).resolves.toBe('saved');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('ends in a plain message once the tries are used up', async () => {
    const save = vi.fn().mockRejectedValue(CONNECTION_LOST);

    const err = await guarded(save).save().catch((e: unknown) => e);

    expect(save).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(DatabaseError);
    expect(err).toMatchObject({ isPassing: true, message: 'The database did not answer. Try again in a moment.' });
  });

  it('is not tried again for a method that holds on to something', async () => {
    const save = vi.fn().mockRejectedValue(CONNECTION_LOST);

    await expect(guarded(save, ['save']).save()).rejects.toBeInstanceOf(DatabaseError);
    expect(save).toHaveBeenCalledOnce();
  });
});

describe('a query the database refuses', () => {
  it('is not tried again, and its message holds no SQL and no value', async () => {
    const save = vi.fn().mockRejectedValue(REFUSED);

    const err = (await guarded(save).save().catch((e: unknown) => e)) as DatabaseError;

    expect(save).toHaveBeenCalledOnce();
    expect(err).toMatchObject({ isPassing: false });
    expect(err.message).not.toMatch(/update|accounts|\$1/);
    expect(err.message).not.toContain(ENCRYPTED_LOGIN);
  });

  it('is logged with what the database said, without the query', () => {
    expect(databaseErrorReason(REFUSED)).toBe('violates check constraint');
  });
});

it('an error a method raises itself passes through', async () => {
  const own = new TypeError('not a query');
  await expect(guarded(async () => Promise.reject(own)).save()).rejects.toBe(own);
});
