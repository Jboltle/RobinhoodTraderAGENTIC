import postgres from 'postgres';

import { config } from './config.js';

/** Open a connection pool using config.supabaseDbUrl (DATABASE_URL or legacy SUPABASE_DB_URL). */
export function connectPostgres(options: { max?: number; connection?: { options: string } } = {}): postgres.Sql {
  const { hostname } = new URL(config.supabaseDbUrl);
  const plaintext =
    /^(localhost|127\.0\.0\.1|host\.docker\.internal)$/i.test(hostname) ||
    hostname.endsWith('.railway.internal');
  return postgres(config.supabaseDbUrl, {
    prepare: false,
    ssl: plaintext ? false : 'require',
    // Pooler startups can omit public; unqualified "accounts" then
    // fails as relation-not-exist and Drizzle reports only the SQL.
    connection: { options: '-c search_path=public' },
    ...options,
  });
}
