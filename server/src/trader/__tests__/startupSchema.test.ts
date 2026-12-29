import { readFileSync } from 'node:fs';

import type postgres from 'postgres';
import { expect, it, vi } from 'vitest';

import { applyStartupSchema } from '../db/startupSchema.js';

const MIGRATION = '20261229210000_unpriced_callouts';

const statementOnly = (sql: string): string =>
  sql.replace(/--.*$/gm, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();

it('boot adds the same columns as the unpriced callouts migration, so either may run first', async () => {
  const unsafe = vi.fn().mockResolvedValue([]);
  await applyStartupSchema({ unsafe } as unknown as postgres.Sql);

  const file = readFileSync(new URL(`../../../../supabase/migrations/${MIGRATION}.sql`, import.meta.url), 'utf8');
  expect(unsafe.mock.calls.map(([sql]) => statementOnly(sql as string))).toContain(statementOnly(file));
});
