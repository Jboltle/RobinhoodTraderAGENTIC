/**
 * Local sandbox for the dashboard: the real trader HTTP app (buildServer, real
 * auth hook, real approval routes) wired to the in-memory db the tests use and
 * a stubbed Robinhood session.
 *
 *   npx tsx src/scripts/devServer.ts
 *
 * That means no database, no Docker and no broker credentials are needed to
 * click through the UI, and no order can ever reach a real account. Sign in
 * with the email and password logged at startup. Never import this from the deployed
 * entrypoints — it is dev-only.
 */
import { createLogger } from '../shared/logger.js';
import type { Decision, TradeOrder } from '../shared/types.js';
import { hashPassword } from '../trader/credentials.js';
import { createFakeDb, fakeTokens } from '../trader/__tests__/fakeDb.js';
import { TraderEvents } from '../trader/events.js';
import { STOCK_MIN_TICKS } from '../trader/broker/instrument.js';
import type { McpRegistry } from '../trader/broker/registry.js';
import type { UserBroker } from '../trader/broker/types.js';
import type { RobinhoodMcpClient } from '../trader/robinhood/mcpClient.js';
import { summarizePendingApproval } from '../trader/pipeline/summarize.js';
import { buildServer } from '../trader/server.js';

const log = createLogger('dev-server');

const PORT = 3000;
const USER = { id: 'dev-user', email: 'dev@example.com' };
const DEV_PASSWORD = 'dev-password';
const ACCOUNT_ID = 'dev-account';
const BUYING_POWER_USD = 25_000;
const PORTFOLIO_VALUE_USD = 31_480;
const EQUITY_PRICE = 172.5;
/** What the trader sets for an unpriced stock buy at EQUITY_PRICE. */
const EQUITY_QUOTE_LIMIT = 181.12;
const OPTION_MARK = 2.4;

const db = createFakeDb();

// The account the seeded decisions below belong to; sign in with its email.
db.addUser(USER, 'dev-token', ACCOUNT_ID);
await db.setPassword(USER.id, await hashPassword(DEV_PASSWORD));
// Broker data now serves only with a stored connection of record; without
// this the sandbox portfolio/performance would answer 409 "not connected".
db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('dev-access-token', 'dev-refresh-token'));
// Approve refuses a buy while trading is off, and the seeded ones that state no price, without buyUnpricedCallouts.
db.seedSettings(ACCOUNT_ID, { tradingEnabled: true, buyUnpricedCallouts: true, entryPct: 2, closeOrTrimPct: 25, maxLossPct: 20 });

// A roster to exercise the Following picker. Deliberately more than a handful:
// the bug this sandbox exists to check is a fresh account copying everyone.
const ROSTER = [
  ['700000000000000001', 'Demon Alerts'],
  ['700000000000000002', 'Bull Flag Bob'],
  ['700000000000000003', 'Cathie Woods Jr'],
  ['700000000000000004', 'Delta Neutral Dan'],
  ['700000000000000005', 'Gamma Gary'],
  ['700000000000000006', 'Theta Queen'],
] as const;

for (const [authorId, displayName] of ROSTER) {
  await db.upsertCaller({
    authorId,
    displayName,
    avatarUrl: null,
    lastSeenAt: new Date().toISOString(),
  });
}

const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();

/** A parked trade plus the callout it came from, so the Trades row renders a Caller. */
function seedPending(
  messageId: string,
  minutes: number,
  callerIndex: number,
  content: string,
  order: TradeOrder,
  reason: string = summarizePendingApproval(order)
): void {
  const [authorId, authorName] = ROSTER[callerIndex]!;
  const at = minutesAgo(minutes);
  db.seedCallout({
    messageId,
    channelId: 'dev-channel',
    channelName: 'alerts',
    authorId,
    authorName,
    content,
    timestamp: at,
    embeds: [],
    parse: null,
    parseStatus: 'parsed',
  });
  const decision: Decision = {
    at,
    messageId,
    kind: 'pending_approval',
    code: null,
    reason,
    ticker: order.symbol,
    action: order.side,
    order,
  };
  db.seedDecision(ACCOUNT_ID, decision);
}

seedPending(
  'dev-msg-1',
  4,
  0,
  'Buying NVDA here, medium size',
  {
    symbol: 'NVDA',
    side: 'buy',
    assetType: 'equity',
    quantity: 4,
    orderType: 'limit',
    limitPrice: EQUITY_QUOTE_LIMIT,
    limitFromQuote: true,
    option: null,
    orderId: null,
    status: null,
  }
);

seedPending(
  'dev-msg-2',
  9,
  3,
  'SPY 600c 2026-10-16 @ 2.40, small',
  {
    symbol: 'SPY',
    side: 'buy',
    assetType: 'option',
    quantity: 1,
    orderType: 'limit',
    limitPrice: 2.4,
    option: { optionType: 'call', strike: 600, expiration: '2026-10-16' },
    orderId: null,
    status: null,
  },
  'awaiting approval: buy 1 SPY 600C 2026-10-16 at 2.40 limit'
);

seedPending(
  'dev-msg-3',
  15,
  5,
  'Full size AMD',
  {
    symbol: 'AMD',
    side: 'buy',
    assetType: 'equity',
    quantity: 7,
    orderType: 'limit',
    // Held when the stock was cheaper, so approving it shows a changed limit.
    limitPrice: 171.15,
    limitFromQuote: true,
    option: null,
    orderId: null,
    status: null,
  }
);

// No price from the Caller or the broker when it came in. The page reads one while it waits.
seedPending('dev-msg-4', 2, 4, 'QQQ 500c 2026-10-16, small', {
  symbol: 'QQQ',
  side: 'buy',
  assetType: 'option',
  quantity: null,
  orderType: 'limit',
  limitPrice: null,
  limitFromQuote: true,
  budgetUsd: 500,
  option: { optionType: 'call', strike: 500, expiration: '2026-10-16' },
  orderId: null,
  status: null,
});

// One settled row so the table shows pending trades sorting above history.
db.seedCallout({
  messageId: 'dev-msg-0',
  channelId: 'dev-channel',
  channelName: 'alerts',
  authorId: ROSTER[1][0],
  authorName: ROSTER[1][1],
  content: 'TSLA looks heavy, taking a starter',
  timestamp: minutesAgo(90),
  embeds: [],
  parse: null,
  parseStatus: 'parsed',
});
db.seedDecision(ACCOUNT_ID, {
  at: minutesAgo(90),
  messageId: 'dev-msg-0',
  kind: 'risk_rejected',
  code: 'cooldown_active',
  reason: 'TSLA traded 12 minutes ago; per-ticker cooldown still running',
  ticker: 'TSLA',
  action: 'buy',
  order: null,
});

const broker: UserBroker = {
  session: {
    isConnected: () => true,
    getPendingAuthUrl: () => null,
    isAuthPending: () => false,
    submitAuthCode: () => {},
    ensureConnected: async () => {},
    ensureReady: async () => {},
    getTokenStatus: async () => ({ state: 'valid', hasRefreshToken: true }),
    getToolNames: () => [],
  } as unknown as RobinhoodMcpClient,
  broker: {
    getAccount: async () => ({
      buyingPowerUsd: BUYING_POWER_USD,
      portfolioValueUsd: PORTFOLIO_VALUE_USD,
    }),
    getMark: async (instrument) => (instrument.kind === 'equity' ? EQUITY_PRICE : OPTION_MARK),
    getBuyQuote: async (instrument) =>
      instrument.kind === 'equity'
        ? { price: EQUITY_PRICE, minTicks: STOCK_MIN_TICKS }
        : { price: OPTION_MARK, minTicks: null },
    confirmInstrument: async () => {},
    getPositions: async () => [],
    getOrders: async () => null,
    placeOrder: async ({ instrument }) => ({
      orderId: `dev-${instrument.kind === 'equity' ? 'eq' : 'opt'}-${Date.now()}`,
      status: 'queued',
    }),
    findOrder: async () => ({ kind: 'not_found' }),
    cancelOrder: async () => {},
  },
};

const brokers: McpRegistry = {
  for: () => broker,
  supports: () => true,
  existing: () => broker,
  drop: () => {},
};

// The dev broker above is a stub, so letting Approve "submit" is harmless.
const fastify = buildServer({ db, events: new TraderEvents(), brokers, executionMode: 'immediate', alpaca: null });

await fastify.listen({ port: PORT, host: '127.0.0.1' });
log.info('dev trader listening', {
  url: `http://127.0.0.1:${PORT}`,
  signIn: USER.email,
  password: DEV_PASSWORD,
});
