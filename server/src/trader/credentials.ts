/**
 * Passwords and session tokens for the trader's own sign-in.
 *
 * A password is stored as a salted scrypt hash. The browser holds a random
 * 256-bit token; the database stores only its SHA-256, so a copy of the
 * sessions table cannot be replayed as a login.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const SESSION_TOKEN_BYTES = 32;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

const SCRYPT_COST = 2 ** 15;
const SCRYPT_BLOCK_SIZE = 8;
const SCRYPT_PARALLELISM = 3;
/** Twice what the cost above needs; Node's own ceiling is just under it. */
const SCRYPT_MAX_MEMORY_BYTES = 64 * 1024 * 1024;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
/** Checks allowed to wait their turn; past this the caller is told to try again. */
const MAX_WAITING_DERIVATIONS = 20;

export const newSessionToken = (): string => randomBytes(SESSION_TOKEN_BYTES).toString('base64url');

export const hashSessionToken = (token: string): string =>
  createHash('sha256').update(token).digest('base64url');

/** Why `password` cannot be used, or null when it can. */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `use at least ${MIN_PASSWORD_LENGTH} characters`;
  if (password.length > MAX_PASSWORD_LENGTH) return `use at most ${MAX_PASSWORD_LENGTH} characters`;
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt);
  return `${salt.toString('base64url')}.${key.toString('base64url')}`;
}

/**
 * Whether `password` is the one `storedHash` was made from. With no stored
 * hash the same work is done for a false answer, so the time taken does not
 * say whether there is one. Throws when too many checks are already waiting.
 */
export async function verifyPassword(password: string, storedHash: string | null): Promise<boolean> {
  const [salt, expected] = storedHash === null
    ? [randomBytes(SALT_BYTES), randomBytes(KEY_BYTES)]
    : storedHash.split('.').map((part) => Buffer.from(part, 'base64url'));
  if (!salt || expected?.length !== KEY_BYTES) throw new Error('the stored password hash is not readable');
  const matches = timingSafeEqual(await deriveKey(password, salt), expected);
  return matches && storedHash !== null;
}

let waitingDerivations = 0;
let lastDerivation: Promise<unknown> = Promise.resolve();

/**
 * One at a time: each takes a thread-pool thread and 32 MB, and trading in the
 * same process must not wait behind a burst of sign-ins.
 */
async function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  if (waitingDerivations >= MAX_WAITING_DERIVATIONS) throw new Error('too many sign-ins at once');
  waitingDerivations += 1;
  const derivation = lastDerivation.then(() => runScrypt(password, salt));
  lastDerivation = derivation.catch(() => undefined);
  try {
    return await derivation;
  } finally {
    waitingDerivations -= 1;
  }
}

const runScrypt = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(
      // One keyboard sends an accented letter as one code point, another as two.
      password.normalize('NFKC'),
      salt,
      KEY_BYTES,
      { N: SCRYPT_COST, r: SCRYPT_BLOCK_SIZE, p: SCRYPT_PARALLELISM, maxmem: SCRYPT_MAX_MEMORY_BYTES },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
