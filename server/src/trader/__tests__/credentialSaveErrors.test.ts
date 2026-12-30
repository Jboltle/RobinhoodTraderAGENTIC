/** Saving credentials while the database cannot be reached. Nothing listens on the port, so no database is needed. */
import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { createTraderDb } from '../db.js';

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

  it('gives only the connection reason for Robinhood token save', async () => {
    const error: unknown = await db
      .saveBrokerTokens(randomUUID(), { tokens: { access_token: 'x', token_type: 'Bearer' } })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('ECONNREFUSED');
    expect((error as Error).message).not.toMatch(/Failed query|params:/);
    expect((error as Error).cause).toBeUndefined();
  });
});