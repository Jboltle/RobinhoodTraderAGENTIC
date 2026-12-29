/** A number the Caller states never sizes an entry. Contracts and prices are invented. */
import { describe, expect, it, vi } from 'vitest';

import type { Callout, SubmittedOrder } from '../../../shared/types.js';
import { createQuoteSource } from '../../broker/quotes.js';
import { TraderEvents } from '../../events.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { createFakeDb, fakeTokens } from '../../__tests__/fakeDb.js';
import {
  equityPosition,
  makeFakeBroker,
  makeFakeRegistry,
  optionPosition,
} from '../../__tests__/harness.js';
import { createMessageProcessor } from '../index.js';

const ACCOUNT = 'account-1';
const CALLER = 'caller-1';
const EXPIRATION = '2030-03-15';

const STOCK: Callout = {
  isCallout: true,
  assetType: 'equity',
  action: 'buy',
  isAddition: false,
  ticker: 'XYZ',
  orderType: 'limit',
  limitPrice: 20,
  sizeHint: null,
  positionSize: null,
  option: null,
  confidence: 0.95,
  rationale: 'test',
};
const OPTION: Callout = {
  ...STOCK,
  assetType: 'option',
  limitPrice: 0.2,
  option: { optionType: 'call', strike: 100, expiration: EXPIRATION },
};
const unpriced = (callout: Callout): Callout => ({ ...callout, orderType: 'market', limitPrice: null });

/** The order that goes out for this callout on an account with $10,000 and the default sizes. */
async function orderFor(callout: Callout): Promise<SubmittedOrder | null> {
  const isOption = callout.assetType === 'option';
  const broker = makeFakeBroker({
    buyingPowerUsd: 10_000,
    equityMark: isOption ? 100 : 20,
    optionMark: 0.2,
    positions: [equityPosition('XYZ', 40), optionPosition('XYZ', 'call', 100, EXPIRATION, 40)],
  });
  const db = createFakeDb();
  db.seedBrokerTokens(ACCOUNT, fakeTokens('token'));
  db.seedSettings(ACCOUNT, {
    executionMode: 'immediate',
    allowedTickers: [],
    regularHoursOnly: false,
    followedCallerIds: [CALLER],
    buyUnpricedCallouts: true,
  });
  const brokers = makeFakeRegistry(() => ({
    session: {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient,
    broker,
  }));
  await createMessageProcessor({
    parser: { parse: vi.fn().mockResolvedValue(callout) },
    db,
    events: new TraderEvents(),
    brokers,
    quotes: createQuoteSource({ db, brokers }),
    executionMode: 'immediate',
  }).process({
    messageId: 'message-1',
    channelId: 'channel-1',
    guildId: null,
    authorId: CALLER,
    authorName: 'Caller One',
    authorAvatarUrl: null,
    content: 'XYZ',
    timestamp: '2030-03-11T15:00:00.000Z',
  });
  const [decision] = await db.listDecisions(ACCOUNT, 1);
  return decision?.kind === 'submitted' ? decision.order : null;
}

describe('an entry stating a number', () => {
  it.each([
    { name: 'priced stock, shares', callout: STOCK, sizeHint: { kind: 'shares', value: 1_000 } },
    { name: 'priced stock, one share', callout: STOCK, sizeHint: { kind: 'shares', value: 1 } },
    { name: 'priced stock, dollars', callout: STOCK, sizeHint: { kind: 'usd', value: 5_000 } },
    { name: 'unpriced stock, shares', callout: unpriced(STOCK), sizeHint: { kind: 'shares', value: 1_000 } },
    { name: 'unpriced stock, dollars', callout: unpriced(STOCK), sizeHint: { kind: 'usd', value: 40 } },
    { name: 'priced option, contracts', callout: OPTION, sizeHint: { kind: 'contracts', value: 50 } },
    { name: 'priced option, one contract', callout: OPTION, sizeHint: { kind: 'contracts', value: 1 } },
    { name: 'unpriced option, contracts', callout: unpriced(OPTION), sizeHint: { kind: 'contracts', value: 50 } },
    { name: 'an add to a held option', callout: { ...OPTION, isAddition: true }, sizeHint: { kind: 'contracts', value: 50 } },
  ] as const)('is sized as if it stated none: $name', async ({ callout, sizeHint }) => {
    const withoutNumber = await orderFor(callout);

    expect(withoutNumber!.quantity).toBeGreaterThan(1);
    expect((await orderFor({ ...callout, sizeHint }))!.quantity).toBe(withoutNumber!.quantity);
  });

  it('still takes its configured size from a size word beside the number', async () => {
    // Options Medium is 1% of $10,000: five contracts at $0.20.
    const order = await orderFor({ ...OPTION, positionSize: 'medium', sizeHint: { kind: 'contracts', value: 50 } });

    expect(order!.quantity).toBe(5);
  });
});

it.each([
  { name: 'shares', callout: STOCK, sizeHint: { kind: 'shares', value: 7 } },
  { name: 'contracts', callout: OPTION, sizeHint: { kind: 'contracts', value: 7 } },
] as const)('an exit still sells the stated number of $name', async ({ callout, sizeHint }) => {
  expect((await orderFor({ ...callout, action: 'sell', sizeHint }))!.quantity).toBe(7);
});
