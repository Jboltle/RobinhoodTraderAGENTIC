/**
 * The RelayDesk wire shape: one `GET /api/activity` item.
 *
 * Field names come from the capture tooling and migration plan, not from a
 * committed capture, so everything here fails closed: a field that is missing
 * or reads differently than expected is a validation error, never a guess.
 */
import { z } from 'zod';

import { OPTION_TYPES, OptionContractSchema } from '../shared/types.js';

const ExternalIdSchema = z.union([z.string().trim().min(1), z.number()]).transform(String);

/** What every activity item must carry before it can be judged at all. */
export const RelayDeskActivityItemSchema = z.object({
  id: ExternalIdSchema,
  eventType: z.string().nullish(),
  contract: z.unknown(),
});

/** "CRWV 2027-01-15 60 CALL" */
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

/** An activity item announcing a new options position. */
export const RelayDeskAlertSchema = z
  .object({
    id: ExternalIdSchema,
    eventType: z.literal(RELAYDESK_ENTRY_EVENT),
    /** The Caller. Required: Following cannot gate an entry nobody called. */
    signalId: ExternalIdSchema,
    signalName: z.string().nullish(),
    symbol: z.string().trim().toUpperCase(),
    contract: ContractTextSchema,
    direction: z.string().trim().toLowerCase().pipe(z.enum(OPTION_TYPES)).nullish(),
    /** Per-contract premium when the alert fired. */
    alertPrice: z.number().positive().nullish(),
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
  });

export type RelayDeskAlert = z.output<typeof RelayDeskAlertSchema>;
