/**
 * An option entry against the market, before the account buys it: the contract
 * exists, its strike is near the stock, its stated price is near the live one.
 *
 * Every price comes from the buying account's own broker. Another user's login
 * is never asked, and the result is never shared, so one callout can be bought
 * on one account and wait on another.
 */
import { createLogger } from '../../shared/logger.js';
import { optionLabel, type OptionContract } from '../../shared/types.js';
import { SymbolNotFoundError } from '../broker/errors.js';
import { instrumentOf } from '../broker/instrument.js';
import type { Broker, Instrument } from '../broker/types.js';
import { entryMismatch } from '../lots.js';

const log = createLogger('trader:pipeline');

export interface OptionEntry {
  readonly ticker: string;
  readonly option: OptionContract;
  /** The price the Caller stated; null when the callout has none. */
  readonly statedPrice: number | null;
}

export type EntryCheck =
  | { readonly kind: 'unknown_contract'; readonly reason: string }
  | { readonly kind: 'too_far'; readonly reason: string }
  /** `isUnchecked`: there was a stated price and the broker gave none to compare it with. */
  | { readonly kind: 'ok'; readonly isUnchecked: boolean };

/** Never rejects: a broker that cannot answer costs the comparison, not the buy. */
export async function checkEntry(broker: Broker, entry: OptionEntry): Promise<EntryCheck> {
  const { ticker, option, statedPrice } = entry;
  const contract = instrumentOf({ symbol: ticker, assetType: 'option', option });
  const [spot, exists] = await Promise.all([
    // An index (SPX, XSP) has no stock price; its strike is then not compared.
    priceOf(broker, { kind: 'equity', symbol: ticker }),
    contractExists(broker, contract),
  ]);
  if (!exists) return { kind: 'unknown_contract', reason: `no such contract: ${ticker} ${optionLabel(option)}` };

  const mark = statedPrice === null ? null : await priceOf(broker, contract);
  const reason = entryMismatch({ ticker, strike: option.strike, spot, callerPremium: statedPrice, mark });
  if (reason !== null) return { kind: 'too_far', reason };
  return { kind: 'ok', isUnchecked: statedPrice !== null && mark === null };
}

/** The broker's price; null when the read fails or what came back is no price. */
async function priceOf(broker: Broker, instrument: Instrument): Promise<number | null> {
  try {
    const price = await broker.getMark(instrument);
    return price !== null && Number.isFinite(price) && price > 0 ? price : null;
  } catch (err) {
    log.info('no price for an entry check', { symbol: instrument.symbol, error: errorText(err) });
    return null;
  }
}

/** False only when the broker says so: a lookup that failed proves nothing. */
async function contractExists(broker: Broker, contract: Instrument): Promise<boolean> {
  try {
    await broker.confirmInstrument(contract);
  } catch (err) {
    if (err instanceof SymbolNotFoundError) return false;
    log.warn('could not look up the contract of an entry', { symbol: contract.symbol, error: errorText(err) });
  }
  return true;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
