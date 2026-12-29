/**
 * Synthetic activity items for transport tests. Every value is invented and must
 * stay so: this repo is public. They are not evidence of RelayDesk's payload shape.
 */
export const CALLER_NAME = 'Example Caller';
export const CONTRACT_TEXT = 'XYZ 2030-03-15 100 CALL';
export const NOW = new Date('2026-12-29T15:00:00.000Z');
const MINUTE_MS = 60_000;

export const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * MINUTE_MS).toISOString();

export const activityItem = (id: string, ageMinutes: number): Record<string, unknown> => ({
  id,
  occurredAt: minutesAgo(ageMinutes),
  signalId: 'signal-1',
  signalName: CALLER_NAME,
  contract: CONTRACT_TEXT,
});
