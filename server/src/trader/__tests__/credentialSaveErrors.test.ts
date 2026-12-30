/** Saving credentials while the database cannot be reached. Nothing listens on the port, so no database is needed. */
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { createTraderDb } from '../db.js';
import { DatabaseError } from '../db/errors.js';

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      supabaseDbUrl: 'postgresql://postgres@127.0.0.1:1/none',
      rhTokensVaultKey: '01234567890123456789012345678901',
    },
  };
});

describe('a credentials save the database refuses', () => {
  const db = createTraderDb();

  it.each([
    ['Robinhood', () => db.saveBrokerTokens(randomUUID(), {})],
    [
      'Alpaca',
      () =>
        db.ensureAlpacaPaperAccount(
          randomUUID(),
          { externalAccountId: 'alpaca-1', accountNumber: 'PA1' },
          { apiKey: 'PKTEST', apiSecret: 'secret', paper: true }
        ),
    ],
  ])('gives only the reason (%s)', async (_broker, save) => {
    const error: unknown = await save().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as Error).message).toBe('The database did not answer. Try again in a moment.');
    // Down to the cause, which is what a log would print.
    expect(inspect(error)).toContain('ECONNREFUSED');
    expect(inspect(error)).not.toMatch(/Failed query|params:|PKTEST|secret/);
  });
});
