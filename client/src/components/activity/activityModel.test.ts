import { expect, test } from 'vitest'

import type { CalloutItem, Decision, DecisionKind, SubmittedOrder } from '../../lib/api'
import {
  REASON_LABELS,
  activityState,
  buildActivity,
  categorize,
  explainActivity,
  isInScope,
  matchesSearch,
  type ActivityCategory,
} from './activityModel'

const callout = (overrides: Partial<CalloutItem> = {}): CalloutItem => ({
  messageId: 'm1',
  channelId: 'c1',
  channelName: 'alerts',
  authorId: 'demon',
  authorName: 'Demon',
  timestamp: '2026-12-29T15:00:00.000Z',
  content: 'SPY 600c @ 2.40',
  embeds: [],
  parseStatus: 'parsed',
  parse: { action: 'buy', limitPrice: 2.4 },
  decision: null,
  ...overrides,
})

const decision = (overrides: Partial<Decision> = {}): Decision => ({
  at: '2026-12-29T15:00:01.000Z',
  messageId: 'm1',
  kind: 'submitted',
  code: null,
  reason: 'bought 1 SPY',
  ticker: 'SPY',
  action: 'buy',
  order: null,
  ...overrides,
})

const order = (status: string): SubmittedOrder => ({
  symbol: 'SPY',
  side: 'buy',
  assetType: 'option',
  quantity: 1,
  orderType: 'limit',
  limitPrice: 2.4,
  option: { optionType: 'call', strike: 600, expiration: '2027-01-15' },
  orderId: 'o1',
  status,
})

test('each kind of decision falls under one tab', () => {
  const expected: Record<DecisionKind, ActivityCategory> = {
    sending: 'trades',
    submitted: 'trades',
    max_loss_exit: 'trades',
    pending_approval: 'attention',
    execution_failed: 'not_traded',
    parser_error: 'attention',
    risk_rejected: 'not_traded',
    rejected: 'not_traded',
    missed: 'not_traded',
    not_callout: 'other',
  }
  for (const [kind, category] of Object.entries(expected)) {
    expect(categorize(callout(), decision({ kind: kind as DecisionKind })), kind).toBe(category)
  }
})

test('an order that ended unfilled did not trade; one part filled did', () => {
  expect(categorize(callout(), decision({ order: order('filled') }))).toBe('trades')
  expect(categorize(callout(), decision({ order: order('rejected') }))).toBe('not_traded')
  const partFilled = { ...order('cancelled'), filledQuantity: 1 }
  expect(categorize(callout(), decision({ order: partFilled }))).toBe('trades')
})

test('with no decision the shared verdict places the callout', () => {
  expect(categorize(callout({ parseStatus: 'not_callout' }), null)).toBe('other')
  expect(categorize(callout({ parseStatus: 'failed' }), null)).toBe('attention')
  expect(categorize(callout(), null)).toBe('not_traded')
})

test('a callout with nothing recorded says so without claiming one cause', () => {
  const [item] = buildActivity([callout()], new Map(), new Map())
  expect(explainActivity(item!)).toContain('did not follow the Caller, or was not connected')
})

test('Following hides unfollowed Callers and keeps rows with no author', () => {
  const [demon, bishop, legacy] = buildActivity(
    [callout(), callout({ authorId: 'bishop' }), callout({ authorId: null })],
    new Map(),
    new Map(),
  )
  const shown = (followed: string[] | null) =>
    [demon!, bishop!, legacy!].map((item) => isInScope(item, 'following', followed))
  expect(shown(['demon'])).toEqual([true, false, true])
  expect(shown([])).toEqual([false, false, true])
  expect(shown(null)).toEqual([true, true, true])
  // One Caller chosen by name shows whether or not they are followed.
  expect(isInScope(bishop!, { authorId: 'bishop' }, ['demon'])).toBe(true)
  expect(isInScope(legacy!, { authorId: 'bishop' }, ['demon'])).toBe(false)
  expect(isInScope(bishop!, 'all', [])).toBe(true)
})

test('search covers what the row and the drawer show', () => {
  const skipped = decision({
    kind: 'risk_rejected',
    code: 'daily_cap_reached',
    reason: 'three trades already',
    order: order('new'),
  })
  const roster = new Map([['demon', { id: 'caller-demon', authorId: 'demon', displayName: 'Renamed', avatarUrl: null, lastSeenAt: '' }]])
  const [item] = buildActivity([callout()], new Map([['m1', skipped]]), roster)
  for (const hit of ['', ' demon ', 'renamed', 'spy $600', '@ 2.40', 'THREE', 'trade cap', 'skipped']) {
    expect(matchesSearch(item!, hit), hit).toBe(true)
  }
  expect(matchesSearch(item!, 'TSLA')).toBe(false)
})

test('a trade not placed is never blamed on the user', () => {
  const sold = decision({ kind: 'rejected', reason: 'the contracts were already closed' })
  const [item] = buildActivity([callout()], new Map([['m1', sold]]), new Map())
  expect(activityState(item!).text).toBe('not placed')
})

test.each([
  ['entry_size_required', 'No entry amount'],
  ['trading_off', 'Trading off'],
  ['risky_blocked', 'Risky'],
  ['risky_over_limit', 'Over your risky limit'],
  ['unfollowed', 'Not followed'],
  ['renamed_to_test', 'Test feed'],
  ['max_loss_required', 'No Max Loss'],
  ['close_or_trim_required', 'No trim size'],
] as const)('a callout skipped as %s reads "%s"', (code, label) => {
  const skipped = decision({ kind: 'risk_rejected', code, reason: 'why, in full' })
  const [item] = buildActivity([callout()], new Map([['m1', skipped]]), new Map())
  expect(REASON_LABELS[code]).toBe(label)
  expect(matchesSearch(item!, label)).toBe(true)
})
