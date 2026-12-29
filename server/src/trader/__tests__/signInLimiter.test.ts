import { beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_ATTEMPTS_PER_ADDRESS,
  MAX_ATTEMPTS_PER_EMAIL,
  WINDOW_MS,
  createSignInLimiter,
  type SignInLimiter,
} from '../signInLimiter.js';

const EMAIL = 'user@example.com';
const HOME = '203.0.113.1';

let now: number;
let limiter: SignInLimiter;

beforeEach(() => {
  now = 1_000_000;
  limiter = createSignInLimiter(() => now);
});

/** Guesses at EMAIL from fresh addresses until the email's own limit is used up. */
const exhaustEmail = (): void => {
  for (let index = 0; index < MAX_ATTEMPTS_PER_EMAIL; index++) {
    expect(limiter.begin(`198.51.100.${index}`, EMAIL)).toBeNull();
  }
};

const exhaustAddress = (address: string): void => {
  for (let index = 0; index < MAX_ATTEMPTS_PER_ADDRESS; index++) {
    expect(limiter.begin(address, `guess-${index}@example.com`)).toBeNull();
  }
};

describe('sign-in limits', () => {
  it('hold one address to its attempts whichever emails it tries, until the window ends', () => {
    exhaustAddress(HOME);
    expect(limiter.begin(HOME, EMAIL)).toBe(WINDOW_MS);
    now += WINDOW_MS - 1;
    expect(limiter.begin(HOME, EMAIL)).toBe(1);
    now += 1;
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
  });

  it('hold guesses at one email from many addresses, until the window ends', () => {
    exhaustEmail();
    expect(limiter.begin(HOME, EMAIL)).toBe(WINDOW_MS);
    expect(limiter.begin(HOME, 'someone-else@example.com')).toBeNull();
    now += WINDOW_MS;
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
  });

  it('one stranger cannot use up an email for anyone else', () => {
    while (limiter.begin('198.51.100.1', EMAIL) === null);
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
  });

  it('guesses from elsewhere never stop an address the user has signed in from', () => {
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
    limiter.succeeded(HOME, EMAIL);
    for (let window = 0; window < 3; window++) {
      now += WINDOW_MS;
      exhaustEmail();
      expect(limiter.begin(HOME, EMAIL)).toBeNull();
    }
    // It is still held to its own attempts.
    while (limiter.begin(HOME, EMAIL) === null);
    expect(limiter.begin(HOME, EMAIL)).not.toBeNull();
  });

  it('a sign-in that worked does not count as a guess, nor forgive earlier ones', () => {
    for (let index = 0; index < MAX_ATTEMPTS_PER_ADDRESS * 2; index++) {
      expect(limiter.begin(HOME, EMAIL)).toBeNull();
      limiter.succeeded(HOME, EMAIL);
    }
    for (let index = 0; index < MAX_ATTEMPTS_PER_ADDRESS - 1; index++) limiter.begin(HOME, EMAIL);
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
    limiter.succeeded(HOME, EMAIL);
    expect(limiter.begin(HOME, EMAIL)).toBeNull();
    expect(limiter.begin(HOME, EMAIL)).not.toBeNull();
  });

  it('an IPv6 network is one address, however it is written', () => {
    exhaustAddress('2001:db8:0:1::1');
    expect(limiter.begin('2001:db8::1:aaaa:bbbb:cccc:dddd', EMAIL)).not.toBeNull();
    expect(limiter.begin('2001:db8:0:2::1', EMAIL)).toBeNull();
  });

  it('an IPv4 address is the same one when written as IPv6', () => {
    exhaustAddress('::ffff:203.0.113.1');
    expect(limiter.begin('203.0.113.1', EMAIL)).not.toBeNull();
    expect(limiter.begin('::ffff:203.0.113.2', EMAIL)).toBeNull();
  });
});
