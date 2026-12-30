/**
 * Limits on password guesses, counted in memory: per address, and per email
 * across addresses. All counts end together with a fixed window, so a limit
 * is never longer than WINDOW_MS and nothing has to be unlocked by hand.
 *
 * Someone else's guesses must not keep a user out. One address runs out of
 * its own attempts long before an email's, and an address the user has
 * already signed in from is not held to the email's limit.
 *
 * ponytail: counts are lost on a restart and not shared between processes.
 * The trader runs as one instance; upgrade path is a table.
 */
import { isIP } from 'node:net';

export const WINDOW_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS_PER_ADDRESS = 10;
export const MAX_ATTEMPTS_PER_EMAIL = 30;
/** Bounds the memory a flood of addresses can take from the trader. */
const MAX_COUNTED_KEYS = 20_000;

const IPV6_GROUPS = 8;
/** One customer usually holds a whole /64, so its addresses count as one. */
const IPV6_NETWORK_GROUPS = 4;
const IPV4_IN_IPV6 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

export interface SignInLimiter {
  /** Counts an attempt. Null when it may go ahead, else the milliseconds until it may. */
  begin(address: string, email: string): number | null;
  /** The attempt was the user: it no longer counts, and the address is known as theirs. */
  succeeded(address: string, email: string): void;
}

export function createSignInLimiter(now: () => number = Date.now): SignInLimiter {
  const attempts = new Map<string, number>();
  const knownAddresses = new Set<string>();
  let windowEndsAt = 0;

  const countOf = (key: string): number => attempts.get(key) ?? 0;
  const keysFor = (address: string, email: string) => {
    const network = networkOf(address);
    return { byAddress: `address ${network}`, byEmail: `email ${email}`, known: `${network} ${email}` };
  };

  return {
    begin(address, email) {
      if (now() >= windowEndsAt) {
        attempts.clear();
        windowEndsAt = now() + WINDOW_MS;
      }
      const { byAddress, byEmail, known } = keysFor(address, email);
      const isKnown = knownAddresses.has(known);
      const isRefused =
        countOf(byAddress) >= MAX_ATTEMPTS_PER_ADDRESS ||
        (!isKnown && (countOf(byEmail) >= MAX_ATTEMPTS_PER_EMAIL || attempts.size >= MAX_COUNTED_KEYS));
      if (isRefused) return windowEndsAt - now();

      attempts.set(byAddress, countOf(byAddress) + 1);
      if (!isKnown) attempts.set(byEmail, countOf(byEmail) + 1);
      return null;
    },
    succeeded(address, email) {
      const { byAddress, byEmail, known } = keysFor(address, email);
      attempts.set(byAddress, Math.max(0, countOf(byAddress) - 1));
      if (!knownAddresses.has(known)) attempts.set(byEmail, Math.max(0, countOf(byEmail) - 1));
      knownAddresses.add(known);
    },
  };
}

function networkOf(address: string): string {
  const ipv4 = IPV4_IN_IPV6.exec(address)?.[1];
  if (ipv4) return ipv4;
  if (isIP(address) !== 6) return address;

  const [head = '', tail = ''] = address.toLowerCase().split('::');
  const leading = head.split(':').filter(Boolean);
  const trailing = tail.split(':').filter(Boolean);
  const zeros = Array<string>(Math.max(0, IPV6_GROUPS - leading.length - trailing.length)).fill('0');
  return [...leading, ...zeros, ...trailing]
    .slice(0, IPV6_NETWORK_GROUPS)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':');
}
