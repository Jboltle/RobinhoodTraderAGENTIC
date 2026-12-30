import { hasSize, optionLabel, type SubmittedOrder, type TradeOrder } from '../../shared/types.js';

/** Cents, and the hundredths of a cent only where the price has them ($0.525). */
export const dollars = (price: number): string => `$${price.toFixed(4).replace(/0{1,2}$/, '')}`;

function priceText(order: TradeOrder): string {
  if (order.orderType !== 'limit' || order.limitPrice === null) return 'market';
  const limit = order.limitFromQuote ? dollars(order.limitPrice) : `$${order.limitPrice.toFixed(2)}`;
  return order.assetType === 'option' ? `limit ${limit}/contract` : `limit ${limit}`;
}

const describeInstrument = ({ assetType, symbol, option }: TradeOrder): string =>
  assetType === 'option' && option ? `${symbol} ${optionLabel(option)}` : symbol;

/** Quantity, symbol, contract, and price — the shared body of both receipts. */
function describeOrder(order: TradeOrder): string {
  const units = order.assetType === 'option' && order.option ? `${order.quantity}x` : order.quantity;
  const body = `${units} ${describeInstrument(order)}`;
  return `${body} (${priceText(order)})`;
}

/**
 * Receipt text for an unsubmitted order awaiting approval. Takes the order
 * rather than the callout so it can state the quantity the user is actually
 * being asked to approve, or that a live price has to set it first.
 */
export function summarizePendingApproval(order: TradeOrder): string {
  if (!hasSize(order)) {
    return (
      `Approval required: ${order.side.toUpperCase()} ${describeInstrument(order)}. The callout stated no price, and your ` +
      'broker had no live price when it came in. You can approve it once there is one. No order submitted.'
    );
  }
  const requote = order.limitFromQuote
    ? ' The callout stated no price, so this limit is the live price plus your slippage, and is set from a new quote when you approve.'
    : '';
  return `Approval required: ${order.side.toUpperCase()} ${describeOrder(order)}.${requote}${uncheckedNote(order)} No order submitted.`;
}

/**
 * Receipt text for a submitted order. `authorName` is null when the submit did
 * not come straight off a Discord message — an approved trade is attributed to
 * the user who approved it, not re-attributed to the Caller.
 */
export function summarize(order: TradeOrder, authorName: string | null): string {
  const verb = order.side === 'buy' ? 'Bought' : 'Sold';
  const orderRef = order.orderId ? `, order ${order.orderId}` : '';
  const from = authorName === null ? '' : ` From @${authorName}.`;
  return `${verb} ${describeOrder(order)}. Status: ${order.status ?? 'submitted'}${orderRef}.${from}${uncheckedNote(order)}`;
}

const uncheckedNote = (order: TradeOrder): string =>
  order.isUnchecked ? ' Not checked: your broker gave no price.' : '';

/**
 * What an approved buy sent differently from the trade the user looked at, for
 * its receipt. Empty when it went out as shown.
 */
export function summarizeApprovalChanges(shown: SubmittedOrder, sent: SubmittedOrder): string {
  const price = (order: SubmittedOrder): string => (order.limitPrice === null ? 'market' : dollars(order.limitPrice));
  // A buy that waited without a price had no limit on record to differ from.
  const hadNoLimit = shown.orderType === 'limit' && shown.limitPrice === null;
  const changes = [
    hadNoLimit || price(shown) === price(sent) ? null : `limit changed from ${price(shown)} to ${price(sent)}`,
    shown.quantity === sent.quantity
      ? null
      : `quantity cut from ${shown.quantity} to ${sent.quantity} to stay within your size limits`,
  ].filter((change) => change !== null);
  return changes.length === 0 ? '' : ` Not as shown when you approved it: ${changes.join(', ')}.`;
}
