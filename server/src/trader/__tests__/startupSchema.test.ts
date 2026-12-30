import { readFileSync } from 'node:fs';

import type postgres from 'postgres';
import { expect, it, vi } from 'vitest';

import { applyStartupSchema } from '../db/startupSchema.js';

const statementOnly = (sql: string): string =>
  sql.replace(/--.*$/gm, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();

const bootMatchesMigrationFile = async (migration: string) => {
  const unsafe = vi.fn().mockResolvedValue([]);
  await applyStartupSchema({ unsafe } as unknown as postgres.Sql);

  const file = readFileSync(
    new URL(`../../../../supabase/migrations/${migration}.sql`, import.meta.url),
    'utf8'
  );
  expect(unsafe.mock.calls.map(([sql]) => statementOnly(sql as string))).toContain(statementOnly(file));
};

it('boot adds the same columns as the unpriced callouts migration, so either may run first', async () => {
  await bootMatchesMigrationFile('20261229210000_unpriced_callouts');
});

it('boot adds credentials_key_version like the migration, so either may run first', async () => {
  await bootMatchesMigrationFile('20261229230000_credentials_key_version');
});

it('boot adds the account-and-message key like the migration, so either may run first', async () => {
  await bootMatchesMigrationFile('20261230021500_trades_account_message');
});
