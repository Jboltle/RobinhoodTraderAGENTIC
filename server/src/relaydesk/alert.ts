/**
 * The RelayDesk wire shape: one `GET /api/activity` item.
 *
 * Field types follow the Dec 29, 2026 capture described in
 * docs/research/relaydesk-signal-shape.md. Everything here fails closed: a
 * trade field that reads differently than expected is a validation error, never
 * a guess.
 *
 * `signalId` is left out on purpose. It names a feed, and one Caller has several,
 * so the Caller comes from the stored event.
 */
import { z } from 'zod';

import { OPTION_TYPES, OptionContractSchema } from '../shared/types.js';
import { newYorkDate } from '../trader/lots.js';

const ExternalIdSchema = z.string().trim().min(1);

/** The smallest premium an option trades at. Sizing divides by the price, so less buys a huge count. */
const MIN_PREMIUM = 0.01;

/** "1.25": RelayDesk sends prices as decimal strings. No sign, symbol, separator or exponent. */
const PriceTextSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/, { error: 'price must be a plain decimal string' })
  .transform(Number)
  .pipe(z.number().min(MIN_PREMIUM));

/** What every activity item must carry before it can be judged at all. */
export const RelayDeskActivityItemSchema = z.object({
  id: ExternalIdSchema,
  kind: z.string().nullish(),
  eventType: z.string().nullish(),
  reasonCode: z.string().nullish(),
  state: z.string().nullish(),
  signalName: z.unknown().optional(),
  symbol: z.unknown().optional(),
  contract: z.unknown().optional(),
});

export type RelayDeskActivityItem = z.output<typeof RelayDeskActivityItemSchema>;

/** RelayDesk's own mark on an item it could not read properly. Every other state is about its bots. */
export const RELAYDESK_NEEDS_CORRECTION_STATE = 'needs_correction';

/** The event type RelayDesk gives an item it could not classify. */
export const RELAYDESK_UNKNOWN_EVENT = 'unknown';

/** RelayDesk's label for a message about a position the Caller already holds. */
export const RELAYDESK_MANAGEMENT_REASON = 'management';

/** "XYZ 2027-03-19 100 CALL" */
const CONTRACT_TEXT =
  /^(?<ticker>[A-Z][A-Z0-9]{0,5})\s+(?<expiration>\d{4}-\d{2}-\d{2})\s+(?<strike>\d+(?:\.\d+)?)\s+(?<optionType>CALL|PUT)$/;

const ContractTextSchema = z
  .string()
  .transform((text, ctx) => {
    const groups = text.trim().toUpperCase().match(CONTRACT_TEXT)?.groups;
    if (!groups) {
      ctx.addIssue({ code: 'custom', message: `unreadable contract "${text}"` });
      return z.NEVER;
    }
    return {
      ticker: groups.ticker,
      option: {
        optionType: groups.optionType?.toLowerCase(),
        strike: Number(groups.strike),
        expiration: groups.expiration,
      },
    };
  })
  .pipe(
    z.object({
      ticker: z.string(),
      // The shared schema checks only the date's shape; "2027-02-30" must not reach a broker.
      option: OptionContractSchema.extend({ expiration: z.iso.date() }),
    })
  );

export const RELAYDESK_ENTRY_EVENT = 'entry';
export const RELAYDESK_ENTRY_KIND = 'signal';
/** The Caller's own post, in which RelayDesk found no entry. Trims and exits arrive this way. */
export const RELAYDESK_MESSAGE_EVENT = 'source_message';
export const RELAYDESK_MESSAGE_KIND = 'source_observation';
/** RelayDesk's label for a recap of contracts that expired. */
export const RELAYDESK_RECAP_REASON = 'expiration_recap';

export const RelayDeskMessageSchema = z.object({
  occurredAt: z.iso.datetime(),
  messagePreview: z.string(),
  messagePreviewTruncated: z.boolean(),
});

/** An activity item announcing a new options position. */
export const RelayDeskAlertSchema = z
  .object({
    id: ExternalIdSchema,
    eventType: z.literal(RELAYDESK_ENTRY_EVENT),
    signalName: z.string().trim().min(1),
    // Aborts, so the expiration check below never sees an unreadable date.
    occurredAt: z.iso.datetime({ abort: true }),
    symbol: z.string().trim().toUpperCase(),
    contract: ContractTextSchema,
    direction: z.string().trim().toLowerCase().pipe(z.enum(OPTION_TYPES)).nullish(),
    /** Per-contract premium when the alert fired. Null when the Caller stated none. */
    alertPrice: PriceTextSchema.nullish(),
  })
  .superRefine((alert, ctx) => {
    const { ticker, option } = alert.contract;
    if (alert.symbol !== ticker) {
      ctx.addIssue({
        code: 'custom',
        path: ['symbol'],
        message: `symbol ${alert.symbol} contradicts contract ticker ${ticker}`,
      });
    }
    if (alert.direction && alert.direction !== option.optionType) {
      ctx.addIssue({
        code: 'custom',
        path: ['direction'],
        message: `direction ${alert.direction} contradicts contract type ${option.optionType}`,
      });
    }
    const alertDate = newYorkDate(new Date(alert.occurredAt));
    if (option.expiration < alertDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['contract'],
        message: `contract expired before the alert: ${option.expiration} is earlier than ${alertDate}`,
      });
    }
  });

export type RelayDeskAlert = z.output<typeof RelayDeskAlertSchema>;

/** The contract an item names, or null when it can't be read. */
export function readContractText(contract: unknown): RelayDeskAlert['contract'] | null {
  return ContractTextSchema.safeParse(contract).data ?? null;
}
