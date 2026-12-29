/**
 * Synthetic activity items for transport tests. They are not evidence of
 * RelayDesk's payload shape; captured payloads belong in ../__fixtures__.
 */
export const NOW = new Date('2026-12-29T15:00:00.000Z');
const MINUTE_MS = 60_000;

export const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * MINUTE_MS).toISOString();

export const activityItem = (id: string, ageMinutes: number): Record<string, unknown> => ({
  id,
  occurredAt: minutesAgo(ageMinutes),
  signalId: 'signal-1',
  signalName: 'Demon',
  contract: 'CRWV 2027-01-15 60 CALL',
});
