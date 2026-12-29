/** The Healthchecks.io ping protocol (healthchecks.io/docs/http_api). */

const PING_TIMEOUT_MS = 10_000;
const CREATED_STATUS = 201;
/** An unknown check or a rate-limited ping also answers 200, with a longer body. */
const ACCEPTED_BODY = 'OK';

export type PingOutcome = 'success' | 'fail';

/** Throws unless Healthchecks recorded the ping. `body` is what the notification shows. */
export async function pingHealthchecks(pingUrl: string, outcome: PingOutcome, body: string): Promise<void> {
  const url = new URL(pingUrl);
  if (outcome === 'fail') url.pathname = `${url.pathname.replace(/\/$/, '')}/fail`;

  const response = await fetch(url, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(PING_TIMEOUT_MS),
  });
  const reply = (await response.text()).trim();
  const isRecorded = response.status === CREATED_STATUS || (response.ok && reply === ACCEPTED_BODY);
  if (!isRecorded) throw new Error(`Healthchecks did not accept the ping: ${response.status} ${reply}`);
}
