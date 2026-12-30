import { expect, test } from 'vitest'

import type { Decision, SubmittedOrder } from './api'
import { latestDecision } from './decisions'

const ORDER: SubmittedOrder = {
  symbol: 'NVDA',
  side: 'buy',
  assetType: 'equity',
  quantity: 4,
  orderType: 'market',
  limitPrice: null,
  option: null,
  orderId: 'o1',
  status: 'queued',
}
const decision = (kind: Decision['kind'], order: Partial<SubmittedOrder> = {}, code: Decision['code'] = null): Decision => ({
  at: '2026-12-29T15:00:00.000Z',
  messageId: 'm1',
  kind,
  code,
  reason: '',
  ticker: 'NVDA',
  action: 'buy',
  order: { ...ORDER, ...order },
})

const waiting = decision('pending_approval', { status: null })
const unknown = decision('execution_failed', {}, 'order_unknown')
const sending = decision('sending', { orderId: null, status: null })
const unanswered = decision('sending', { orderId: null, status: null }, 'order_unknown')
const working = decision('submitted')
const partlyFilled = decision('submitted', { status: 'partially_filled', filledQuantity: 1 })
const moreFilled = decision('submitted', { status: 'partially_filled', filledQuantity: 3 })
const filled = decision('submitted', { status: 'filled', filledQuantity: 4 })

test.each([
  ['waiting, then sent', waiting, sending],
  ['sent, then unknown', sending, unanswered],
  ['sent, then working', sending, working],
  ['unanswered, then found', unanswered, working],
  ['sent, then refused', sending, decision('execution_failed', { status: 'failed' })],
  ['waiting, then unknown', waiting, unknown],
  ['unknown, then working', unknown, working],
  ['working, then partly filled', working, partlyFilled],
  ['partly filled, then more', partlyFilled, moreFilled],
  ['partly filled, then filled', moreFilled, filled],
  ['working, then cancelled', working, decision('submitted', { status: 'Cancelled' })],
  ['an exit working, then filled', decision('max_loss_exit'), decision('max_loss_exit', { status: 'filled' })],
  ['waiting, then rejected', waiting, decision('rejected', { status: null })],
])('%s: the later one wins whichever source has it', (_, earlier, later) => {
  expect(latestDecision(earlier, later)).toBe(later)
  expect(latestDecision(later, earlier)).toBe(later)
})

test('between equals the live one wins, and one copy is enough', () => {
  const live = { ...working }
  expect(latestDecision(live, working)).toBe(live)
  expect(latestDecision(undefined, working)).toBe(working)
  expect(latestDecision(null, null)).toBeUndefined()
})
