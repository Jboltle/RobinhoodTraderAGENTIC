import type postgres from 'postgres';

/** How long the startup probe gets to come back before notifications are written off. */
const LISTEN_PROBE_TIMEOUT_MS = 5000;

/**
 * Call `onWake` on every notification on `channel`, and again after the
 * listening connection reconnects, since what was sent during the gap reached
 * nobody. Resolves whether a probe sent through the pool came back:
 * transaction-mode pooling accepts LISTEN but never delivers.
 */
export async function listenOn(client: postgres.Sql, channel: string, onWake: () => void): Promise<boolean> {
  let heard = (): void => {};
  const delivered = new Promise<boolean>((resolve) => {
    heard = () => resolve(true);
  });
  await client.listen(
    channel,
    () => {
      heard();
      onWake();
    },
    onWake
  );
  await client.notify(channel, 'probe');
  const timedOut = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), LISTEN_PROBE_TIMEOUT_MS).unref();
  });
  return Promise.race([delivered, timedOut]);
}
