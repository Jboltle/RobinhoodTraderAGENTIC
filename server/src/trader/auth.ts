/**
 * Sign-in, and the session check in front of every /api route.
 *
 * Sign-in is an email and its password. An operator sets the password
 * (scripts/setPassword.ts); a user without one cannot sign in, and nothing a
 * request sends can create a user or choose a password. The browser keeps the
 * returned bearer token and sends it on every request; the token is resolved
 * to a user, and that user's selected account is the only scope the route may
 * read or write (see db.ts).
 *
 * An unknown email, a user with no password and a wrong password get the same
 * reply after the same work, so the reply does not say who has an account.
 */
import { isIP } from 'node:net';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { createLogger } from '../shared/logger.js';
import { MAX_PASSWORD_LENGTH, newSessionToken, verifyPassword } from './credentials.js';
import type { AccountRow } from './broker/types.js';
import type { AuthUser, TraderDb } from './db.js';
import { databaseErrorReason } from './db/errors.js';
import { createSignInLimiter } from './signInLimiter.js';

const log = createLogger('trader:auth');

/** How long a sign-in lasts before the browser has to sign in again. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_EMAIL_LENGTH = 254;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;

const SignInBodySchema = z.object({
  email: z.email().max(MAX_EMAIL_LENGTH),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

/** Also what a dashboard from before passwords shows, until its own deploy lands. */
const SIGN_IN_BODY_ERROR =
  'Sign-in needs your email and password. No password field here? Reload this page in a few minutes.';
const SIGN_IN_REFUSED_ERROR = 'Wrong email or password.';
const SIGN_IN_UNAVAILABLE_ERROR = 'Sign-in is unavailable right now. Try again in a moment.';

/**
 * Railway's edge sets this to the visitor's address and replaces whatever the
 * visitor sent. X-Forwarded-For carries the visitor's own claims along.
 */
const VISITOR_ADDRESS_HEADER = 'x-real-ip';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook on every route it guards. */
    authUser?: AuthUser;
    /** The user's selected account, set with authUser; null for a user with none. */
    authAccount?: AccountRow | null;
  }
}

/**
 * Routes that must stay reachable without a user session:
 *   /health          uptime pings (an external cron keeps the box awake)
 *   /api/auth/login  exchanging an email and password for the token
 */
const PUBLIC_ROUTES = new Set(['/health', '/api/auth/login']);

/**
 * The dashboard names the account its screens are showing on every request.
 * The account a route acts on still comes from the session alone; this header
 * can only get a request refused. It is refused when the selection has moved
 * since that page last loaded it (a switch made in another tab), so an Approve
 * or a settings save never lands on an account the user is not looking at.
 * A read without the header (curl, the scripts) is not checked; a request
 * that changes something must carry it (ACCOUNT_NOT_NAMED_CODE below).
 */
export const VIEWED_ACCOUNT_HEADER = 'x-viewed-account';
/** `code` on the 409 above, so the dashboard can tell it from every other 409. */
export const ACCOUNT_CHANGED_CODE = 'account_changed';
const ACCOUNT_CHANGED_ERROR =
  'The selected account changed since this page loaded it. Nothing was done.';

/**
 * `code` on the 409 a request that changes something gets when it names no
 * account. A page that never learned which account it shows (its account list
 * failed to load, or its bundle predates the header) would otherwise act on
 * whichever account is selected now: an Approve clicked on one account's card
 * placing the other account's order.
 */
export const ACCOUNT_NOT_NAMED_CODE = 'account_not_named';
const ACCOUNT_NOT_NAMED_ERROR = 'This page is out of date. Reload it and try again. Nothing was done.';

/** How a stale tab finds out what is selected now, and signs out: never refused as stale. */
const SELECTION_ROUTES = new Set(['/api/accounts', '/api/accounts/select', '/api/auth/logout']);

/**
 * The Robinhood login acts on the user's Robinhood account whichever account
 * is selected, so it need not name one.
 */
const ROBINHOOD_LOGIN_ROUTES = new Set(['/api/broker/connect', '/api/broker/callback']);

const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Whether a request must name the account it believes it acts on. Every route
 * that is not a read does, unless it is listed above: a route added later is
 * covered without anyone remembering to list it.
 */
const mustNameAccount = (method: string, route: string): boolean =>
  !READ_METHODS.has(method) && !SELECTION_ROUTES.has(route) && !ROBINHOOD_LOGIN_ROUTES.has(route);

/** The acting user. Throws rather than returning null so a route cannot forget the check. */
export function requireUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) {
    throw new Error('route reached without an authenticated user — check the auth hook');
  }
  return request.authUser;
}

/**
 * The acting user's selected account: what every per-account route reads and
 * writes. Resolved from the session by the auth hook, never from anything the
 * client sends, so a route cannot be pointed at another user's account.
 */
export function requireAccount(request: FastifyRequest): AccountRow {
  const user = requireUser(request);
  if (!request.authAccount) throw new Error(`user ${user.id} has no account`);
  return request.authAccount;
}

export function registerAuth(fastify: FastifyInstance, db: TraderDb): void {
  fastify.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url ?? request.url;
    if (PUBLIC_ROUTES.has(route)) return;
    // CORS preflight carries no Authorization header by design.
    if (request.method === 'OPTIONS') return;

    const token = bearerToken(request);
    if (!token) {
      return reply.status(401).send({ error: 'missing bearer token' });
    }

    // A database that did not answer says nothing about the session. It must
    // not become a 401: the page would sign the user out.
    const session = await db.verifyAccessToken(token);
    if (!session) {
      return reply.status(401).send({ error: 'invalid or expired token' });
    }

    const viewed = request.headers[VIEWED_ACCOUNT_HEADER];
    if (viewed === undefined) {
      if (mustNameAccount(request.method, route)) {
        return reply.status(409).send({ error: ACCOUNT_NOT_NAMED_ERROR, code: ACCOUNT_NOT_NAMED_CODE });
      }
    } else if (viewed !== session.account?.id && !SELECTION_ROUTES.has(route)) {
      return reply.status(409).send({ error: ACCOUNT_CHANGED_ERROR, code: ACCOUNT_CHANGED_CODE });
    }

    request.authUser = session.user;
    request.authAccount = session.account;
  });

  const limiter = createSignInLimiter();

  fastify.post('/api/auth/login', async (request, reply) => {
    const parsed = SignInBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: SIGN_IN_BODY_ERROR });
    }
    const email = parsed.data.email.toLowerCase();
    const address = visitorAddress(request);

    const waitMs = limiter.begin(address, email);
    if (waitMs !== null) {
      log.warn('sign-in refused: too many attempts', { email, address });
      return reply
        .status(429)
        .header('retry-after', Math.ceil(waitMs / MS_PER_SECOND))
        .send({ error: `Too many sign-in attempts. Try again in ${Math.ceil(waitMs / MS_PER_MINUTE)} min.` });
    }

    try {
      const password = await db.findPassword(email);
      const matches = await verifyPassword(parsed.data.password, password?.hash ?? null);
      if (!password || !matches) {
        log.warn('sign-in refused', { email, address });
        return reply.status(401).send({ error: SIGN_IN_REFUSED_ERROR });
      }
      const token = newSessionToken();
      await db.createSession(password, token, new Date(Date.now() + SESSION_TTL_MS));
      limiter.succeeded(address, email);
      log.info('signed in', { email });
      return reply.send({ token, email: password.user.email ?? email });
    } catch (err) {
      log.error('sign-in failed', { email, error: databaseErrorReason(err) });
      return reply.status(503).send({ error: SIGN_IN_UNAVAILABLE_ERROR });
    }
  });

  fastify.post('/api/auth/logout', async (request, reply) => {
    const token = bearerToken(request);
    if (token) await db.deleteSession(token);
    return reply.send({ ok: true });
  });
}

function visitorAddress(request: FastifyRequest): string {
  const forwarded = request.headers[VISITOR_ADDRESS_HEADER];
  return typeof forwarded === 'string' && isIP(forwarded) !== 0 ? forwarded : request.ip;
}

/**
 * Header only, including for /api/stream. EventSource cannot set headers, so
 * the dashboard reads that stream with fetch instead (client/src/lib/stream.ts)
 * rather than putting an access token in a URL where it lands in access logs.
 */
export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}
