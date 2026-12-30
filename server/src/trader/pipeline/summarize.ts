import { optionLabel, type SubmittedOrder } from '../../shared/types.js';

/** Cents, and the hundredths of a cent only where the price has them ($0.525). */
export const dollars = (price: number): string => `$${price.toFixed(4).replace(/0{1,2}$/, '')}`;

function priceText(order: SubmittedOrder): string {
  if (order.orderType !== 'limit' || order.limitPrice === null) return 'market';
  const limit = order.limitFromQuote ? dollars(order.limitPrice) : `$${order.limitPrice.toFixed(2)}`;
  return order.assetType === 'option' ? `limit ${limit}/contract` : `limit ${limit}`;
}

/** Quantity, symbol, contract, and price — the shared body of both receipts. */
function describeOrder(order: SubmittedOrder): string {
  const body =
    order.assetType === 'option' && order.option
      ? `${order.quantity}x ${order.symbol} ${optionLabel(order.option)}`
      : `${order.quantity} ${order.symbol}`;
  return `${body} (${priceText(order)})`;
}

/**
 * Receipt text for a sized-but-unsubmitted order awaiting approval. Takes the
 * sized order rather than the callout so it can state the quantity the user is
 * actually being asked to approve.
 */
export function summarizePendingApproval(order: SubmittedOrder): string {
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
export function summarize(order: SubmittedOrder, authorName: string | null): string {
  const verb = order.side === 'buy' ? 'Bought' : 'Sold';
  const orderRef = order.orderId ? `, order ${order.orderId}` : '';
  const from = authorName === null ? '' : ` From @${authorName}.`;
  return `${verb} ${describeOrder(order)}. Status: ${order.status ?? 'submitted'}${orderRef}.${from}${uncheckedNote(order)}`;
}

const uncheckedNote = (order: SubmittedOrder): string =>
  order.isUnchecked ? ' Not checked: your broker gave no price.' : '';

/**
 * What an approved buy sent differently from the trade the user looked at, for
 * its receipt. Empty when it went out as shown.
 */
export function summarizeApprovalChanges(shown: SubmittedOrder, sent: SubmittedOrder): string {
  const price = (order: SubmittedOrder): string => (order.limitPrice === null ? 'market' : dollars(order.limitPrice));
  const changes = [
    price(shown) === price(sent) ? null : `limit changed from ${price(shown)} to ${price(sent)}`,
    shown.quantity === sent.quantity
      ? null
      : `quantity cut from ${shown.quantity} to ${sent.quantity} to stay within your size limits`,
  ].filter((change) => change !== null);
  return changes.length === 0 ? '' : ` Not as shown when you approved it: ${changes.join(', ')}.`;
}
