/**
 * Set or replace one user's dashboard password.
 *
 *   npm run password:set -- <email>            in server/, on SUPABASE_DB_URL
 *   node dist/scripts/setPassword.js <email>   in the deployed image
 *
 * The password is typed at a hidden prompt, never taken as an argument or
 * from a pipe, so it stays out of shell history and process listings. Setting
 * one signs the user out everywhere. An invited email with no user yet gets
 * one, with its Robinhood account.
 */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { z } from 'zod';

import { hashPassword, passwordProblem } from '../trader/credentials.js';
import { createTraderDb } from '../trader/db.js';
import { databaseErrorReason } from '../trader/db/errors.js';

const USAGE = 'usage: npm run password:set -- <email>   (the password is asked for, never passed here)';

/** Asks each question in turn without showing what is typed. Null when cancelled. */
async function askHidden(questions: readonly string[]): Promise<string[] | null> {
  const nothing = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({ input: process.stdin, output: nothing, terminal: true, historySize: 0 });
  const cancelled = new AbortController();
  terminal.on('close', () => cancelled.abort());

  const answers: string[] = [];
  try {
    for (const question of questions) {
      process.stdout.write(question);
      answers.push(await terminal.question('', { signal: cancelled.signal }));
      process.stdout.write('\n');
    }
    return answers;
  } catch (err) {
    if (!cancelled.signal.aborted) throw err;
    process.stdout.write('\n');
    return null;
  } finally {
    terminal.close();
  }
}

/** The error to show, or null when the password was set. */
async function setPassword(): Promise<string | null> {
  const [email, ...rest] = process.argv.slice(2);
  if (!z.email().safeParse(email).success || rest.length > 0) return USAGE;
  if (!process.stdin.isTTY) return 'run this in a terminal: the password is typed at a prompt';

  console.log(`Setting the dashboard password for ${email}. This signs them out everywhere.`);
  const answers = await askHidden(['New password (not shown): ', 'Same password again: ']);
  if (!answers) return 'Cancelled. Nothing was changed.';
  const [password = '', repeated] = answers;
  const problem = passwordProblem(password) ?? (password === repeated ? null : 'the two did not match');
  if (problem) return `Nothing was changed: ${problem}.`;

  const passwordHash = await hashPassword(password);
  const db = createTraderDb();
  const user = await db.userForSignIn(email!);
  if (!user) return 'Nothing was changed: this email has no account and is not on the invite list.';
  await db.setPassword(user.id, passwordHash);
  console.log('Password set. They can sign in with it now.');
  return null;
}

const failure = await setPassword().catch((err: unknown) => `The password was not set: ${databaseErrorReason(err)}`);
if (failure) console.error(failure);
// The database pool would otherwise keep the process open.
process.exit(failure ? 1 : 0);
