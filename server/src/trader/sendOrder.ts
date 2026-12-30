/**
 * The one way an order leaves for the broker, Max Loss apart: its trade is
 * saved as `sending` first, under the id the broker is given, and the answer is
 * added afterwards. So a callout or an approval is never sent twice, and an
 * order whose answer was lost can still be found.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '../shared/logger.js';
import type { Decision, SubmittedOrder } from '../shared/types.js';
import { OrderUnconfirmedError } from './broker/errors.js';
import type { Broker } from './broker/types.js';
import { SENDING_REASON, type SendingAnswer, type TraderDb } from './db.js';
import { databaseErrorReason, saveFailure } from './db/errors.js';
import type { TraderEvents } from './events.js';
import { brokerErrorCode, submitOrder } from './pipeline/execute.js';
import { saveSentOrder } from './sentOrders.js';

const log = createLogger('trader:orders');

/** How the ledger and the dashboard read an order the broker did not take. */
const FAILED_STATUS = 'failed';

const ANSWER_NOT_SAVED =
  "The broker's answer could not be saved yet, so this order may have been placed. " +
  'We keep checking. Look at your broker account before you trade it again.';

export interface SendDeps {
  readonly db: TraderDb;
  readonly events: TraderEvents;
}

/** A trade that was to be sent: who, what for, and the sized order. */
export interface OutgoingTrade {
  readonly accountId: string;
  readonly decision: Pick<Decision, 'at' | 'messageId' | 'ticker' | 'action'>;
  readonly order: SubmittedOrder;
  /** The receipt, once the broker has the order. */
  readonly describe: (placed: SubmittedOrder) => string;
}

const asSending = ({ decision, order }: Pick<OutgoingTrade, 'decision' | 'order'>): Decision => ({
  ...decision,
  kind: 'sending',
  code: null,
  reason: SENDING_REASON,
  order,
});

/**
 * Save the trade, then send its order. A trade that cannot be saved is not
 * sent, and says why. Null when the account already has a trade for this
 * message: whoever saved that one sends it. Never rejects.
 */
export async function sendOrder(deps: SendDeps, broker: Broker, trade: OutgoingTrade): Promise<Decision | null> {
  const { accountId } = trade;
  const sending = asSending(trade);
  const clientOrderId = randomUUID();
  let isOurs: boolean;
  try {
    isOurs = await deps.db.saveSending(accountId, sending, clientOrderId);
  } catch (err) {
    return showNotSent(deps, accountId, sending, err);
  }
  return isOurs ? sendSaved(deps, broker, trade, clientOrderId) : null;
}

/** Show a trade as failed because it could not be saved, and keep that if the database lets us. */
export async function showNotSent(deps: SendDeps, accountId: string, trade: Decision, err: unknown): Promise<Decision> {
  const context = { accountId, messageId: trade.messageId };
  log.error('a trade could not be saved, so nothing was sent', { ...context, reason: databaseErrorReason(err) });
  const decision: Decision = {
    ...trade,
    kind: 'execution_failed',
    code: 'execution_error',
    reason: `${saveFailure(err)} No order was sent.`,
    order: trade.order && { ...trade.order, status: FAILED_STATUS },
  };
  await deps.db.recordDecision(accountId, decision).catch((failure: unknown) =>
    log.error('could not record the failed trade either', { ...context, reason: databaseErrorReason(failure) })
  );
  deps.events.emitDecision(accountId, decision);
  return decision;
}

/** Send the order of a trade that is already saved as `sending`, and save the answer. Never rejects. */
export async function sendSaved(
  deps: SendDeps,
  broker: Broker,
  trade: OutgoingTrade,
  clientOrderId: string
): Promise<Decision> {
  const { accountId } = trade;
  const sending = asSending(trade);
  deps.events.emitDecision(accountId, sending);

  const answer = await place(broker, trade, clientOrderId);
  const answered = withAnswer(sending, answer);
  const isSaved = await saveSentOrder(
    async () => void (await deps.db.settleSending(accountId, sending.messageId, answer)),
    { accountId, messageId: sending.messageId, orderId: answer.order.orderId },
    () => deps.events.emitDecision(accountId, answered)
  );
  // Until it is saved the row says that the answer is not known, and so does the page.
  const shown: Decision = isSaved ? answered : { ...sending, code: 'order_unknown', reason: ANSWER_NOT_SAVED };
  deps.events.emitDecision(accountId, shown);
  return shown;
}

export const withAnswer = (sending: Decision, { kind, code, reason, order }: SendingAnswer): Decision => ({
  ...sending,
  kind,
  code,
  reason,
  order: sending.order && { ...sending.order, ...order },
});

async function place(broker: Broker, { order, describe }: OutgoingTrade, clientOrderId: string): Promise<SendingAnswer> {
  try {
    const placed = await submitOrder(order, broker, clientOrderId);
    const answer = { orderId: placed.orderId, status: placed.status ?? 'submitted' };
    return { kind: 'submitted', code: null, reason: describe({ ...order, ...answer }), order: answer };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof OrderUnconfirmedError) {
      return { kind: 'sending', code: 'order_unknown', reason, order: { orderId: null, status: null } };
    }
    return { kind: 'execution_failed', code: brokerErrorCode(err), reason, order: { orderId: null, status: FAILED_STATUS } };
  }
}
