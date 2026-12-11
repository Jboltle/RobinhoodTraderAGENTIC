/**
 * The order fence of a paper_only deployment: which account rows count as
 * paper, and what the deployment mode becomes for one account.
 */
import { describe, expect, it } from 'vitest';

import { TRADE_EXECUTION_MODES } from '../../../shared/types.js';
import { executionModeFor, isPaperAccount } from '../paperAccount.js';
import type { AccountRow } from '../types.js';

const ALPACA_PAPER: AccountRow = {
  id: 'account-paper',
  userId: 'user-1',
  adapter: 'alpaca',
  institution: 'alpaca-paper',
  externalAccountId: 'alpaca-account-1',
  label: 'Alpaca Paper',
  isPaper: true,
  needsReconnect: false,
  adapterData: {},
  expansion: 'options',
};

const ROBINHOOD: AccountRow = {
  id: 'account-robinhood',
  userId: 'user-1',
  adapter: 'robinhood',
  institution: 'robinhood',
  externalAccountId: null,
  label: 'Robinhood',
  isPaper: false,
  needsReconnect: false,
  adapterData: {},
  expansion: 'options',
};

/** A row as the database could hand it over if its shape check were ever bypassed. */
const row = (fields: Record<string, unknown>): AccountRow => ({ ...ALPACA_PAPER, ...fields }) as AccountRow;

describe('isPaperAccount', () => {
  it('a direct Alpaca account flagged paper is paper', () => {
    expect(isPaperAccount(ALPACA_PAPER)).toBe(true);
  });

  it.each([
    ['an Alpaca account not flagged paper', row({ isPaper: false })],
    ['a Robinhood account', ROBINHOOD],
    ['a Robinhood account flagged paper', { ...ROBINHOOD, isPaper: true }],
    ['a legacy SnapTrade row flagged paper', row({ adapter: 'snaptrade' })],
    ['an adapter this code has never heard of', row({ adapter: 'schwab' })],
    ['paper flag the string "true"', row({ isPaper: 'true' })],
    ['paper flag 1', row({ isPaper: 1 })],
    ['paper flag missing', row({ isPaper: undefined })],
  ])('is never paper: %s', (_name, account) => {
    expect(isPaperAccount(account)).toBe(false);
  });
});

describe('executionModeFor', () => {
  it.each(['immediate', 'approval', 'read_only'] as const)(
    '%s applies to every account as it is',
    (deployment) => {
      expect(executionModeFor(deployment, ALPACA_PAPER)).toBe(deployment);
      expect(executionModeFor(deployment, ROBINHOOD)).toBe(deployment);
    }
  );

  it('paper_only is immediate for a paper account: its own settings decide', () => {
    expect(executionModeFor('paper_only', ALPACA_PAPER)).toBe('immediate');
  });

  it.each([
    ['a Robinhood account', ROBINHOOD],
    ['an Alpaca account not flagged paper', row({ isPaper: false })],
    ['a legacy SnapTrade row', row({ adapter: 'snaptrade' })],
  ])('paper_only is read_only for %s', (_name, account) => {
    expect(executionModeFor('paper_only', account)).toBe('read_only');
  });

  it('no mode is ever handed on as paper_only', () => {
    for (const deployment of TRADE_EXECUTION_MODES) {
      for (const account of [ALPACA_PAPER, ROBINHOOD]) {
        expect(executionModeFor(deployment, account)).not.toBe('paper_only');
      }
    }
  });
});
