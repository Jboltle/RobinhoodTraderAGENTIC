import type { Broker } from './types.js';

/**
 * Per-ticker marks for open equities. SnapTrade implements this as one quote
 * read; other brokers fall back to one getMark per symbol.
 */
export async function readEquityMarks(
  broker: Broker,
  symbols: readonly string[]
): Promise<Map<string, number | null>> {
  const unique = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))];
  if (unique.length === 0) return new Map();
  if (broker.getEquityMarks !== undefined) {
    return new Map(await broker.getEquityMarks(unique));
  }
  const marks = new Map<string, number | null>();
  for (const symbol of unique) {
    marks.set(symbol, await broker.getMark({ kind: 'equity', symbol }));
  }
  return marks;
}