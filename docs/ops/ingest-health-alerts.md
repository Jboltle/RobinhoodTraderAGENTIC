# Ingest health alerts

Ingest can stop without anything looking broken: the dashboard loads, `/health` answers `{"ok":true}`, and no callouts arrive. Three [Healthchecks.io](https://healthchecks.io) checks cover that.

| Check | Question it answers | Reported by | Alerts when |
| --- | --- | --- | --- |
| `worker-contact` | Is the ingest worker alive and reaching its upstream? | The ingest worker | No successful upstream read for 5 minutes, at any hour, or the worker stops reporting |
| `ingest-freshness` | Are rows landing in our database? | The trader | No new row for 60 minutes of market hours, or the trader stops reporting |
| `ingest-notices` | Did something happen that needs a person? | Both | Each time: a gap that was never read, a RelayDesk feed with a new name, or ingest still stale after another 60 market minutes |

**Status.** The code is not switched on anywhere. `ingest-freshness` works in the trader today and reads `messages`. `worker-contact` and gap alerts need the RelayDesk worker to call them. See [Moving to callout-trader](#moving-to-callout-trader).

## Design

**Why Healthchecks and not log alerts.** A crashed process logs nothing. Healthchecks alerts when we send a failure and also when we stop sending, so it covers a crash, a failed deploy and a Railway outage. Changes of state are also logged, under scope `ops:health`.

**Why Railway's healthcheck is not enough.** Railway requests `/health` and restarts a replica that stops answering. The trader still answers `ok` when its database is unreachable or ingest has died.

**Why both a worker and a database check.** A quiet room and a dead worker look the same in the database. `worker-contact` tells them apart, and it alerts within minutes at any hour. `ingest-freshness` is slower, but it catches a worker that looks healthy and stores nothing.

| Failure | `worker-contact` | `ingest-freshness` |
| --- | --- | --- |
| Worker crashed, crash-looping or not deployed | Alerts | Alerts |
| RelayDesk login expired | Alerts | Alerts |
| Worker connected, but events are dropped or their shape changed | Quiet | Alerts |
| Trader crashed, or its database is down | Quiet | Alerts, because pings stop |
| Quiet room | Quiet | Alerts if it outlasts the threshold |

How the checks decide:

- **Booting proves nothing.** The worker sends no ping until its first successful read, and every process waits a minute before its first ping. A crash loop therefore goes silent and alerts.
- **Freshness depends only on the newest row and the clock.** It counts the market-open time since that row. A restart, the closing bell or a second trader cannot turn an outage green; only a new row can.
- **Silence carries over the close.** With the default threshold, ingest that dies before 15:00 ET alerts by the close. If it dies at 15:05 the alert comes at about 09:35 the next session, and if it dies at 15:59, at about 10:30. Rows cannot show an outage before the open, because none are expected then. Only `worker-contact` can.
- **A long outage alerts more than once.** Healthchecks notifies when a check changes state and is then quiet while it stays down. A false alarm on a quiet afternoon would hide an outage the next morning, so the trader also sends a notice for each further 60 market minutes of silence.
- **An unreadable database sends nothing.** A short blip stays inside the grace time, and a longer one alerts.
- **The calendar ends in 2029.** [`marketCalendar.ts`](../../server/src/ops/marketCalendar.ts) lists NYSE holidays and early closes for 2027 to 2029. A missing date causes a false alert.

## Environment variables

| Variable | Set on | Default | Meaning |
| --- | --- | --- | --- |
| `HEALTHCHECKS_INGEST_URL` | Trader, production only | Unset: alert off | Ping URL of `ingest-freshness` |
| `HEALTHCHECKS_WORKER_URL` | Ingest worker, production only | Unset: alert off | Ping URL of `worker-contact` |
| `HEALTHCHECKS_NOTICE_URL` | Both, production only | Unset: one-off alerts off | Ping URL of `ingest-notices` |
| `INGEST_STALE_AFTER_MINUTES` | Trader | `60` | Market-hours silence that counts as stale |

A malformed URL turns that one alert off and logs `ALERT IS OFF`. A malformed threshold logs an error and uses 60. Neither stops the process.

Treat the URLs as secrets: anyone who has one can keep the check green. For the same reason, never put a production URL in a local `.env` or on staging.

## Setup

1. In Healthchecks, create the three checks with a Simple schedule:

| Check | Period | Grace | When paused |
| --- | --- | --- | --- |
| `worker-contact`, `ingest-freshness` | 1 minute | 5 minutes | Ignore pings (under **Filtering Rules**), or the next ping un-pauses it during maintenance |
| `ingest-notices` | 1 minute | 1 minute | Accept pings, which is the default, or a paused check drops the next notice |

2. Add a notification channel to all three. SMS and phone calls need a paid Healthchecks plan. Each notice re-arms its check first, so turn off "up" notifications for `ingest-notices` if the channel allows it.
3. In Railway, add the variables to the production services in the table above. Do not add them on Staging, which ingests nothing and sleeps when idle.
4. If the service is managed by `.railway/railway.ts`, set the values in Railway first and then add them there, for production only:

```ts
...(isProd ? { HEALTHCHECKS_INGEST_URL: preserve(), HEALTHCHECKS_NOTICE_URL: preserve() } : {}),
```

Then confirm that `railway config plan --environment production` reports no changes.

5. Deploy, and **confirm that `worker-contact` and `ingest-freshness` receive pings**. A check that has never been pinged never alerts. `Healthchecks did not accept the ping: 200 OK (not found)` in the log means the URL is wrong.
6. Test the notifications with `curl -X POST "<ping URL>/fail"`. The next healthy ping clears the first two checks.

`ingest-notices` stays down after a notice. That is normal, and pausing it in Healthchecks acknowledges it. The next notice still gets through.

## Choosing the threshold

The default comes from Discord data: from 1 to 13 October 2026, the longest market-hours silence was 43 minutes across 14 channels ([report](../reports/2026-10-13-trading-forensics.md)). That counted every message. RelayDesk sends only trade alerts, so expect longer gaps and some false alarms at first. After about a week of RelayDesk data, run this and set the threshold above the longest normal gap:

```sql
with session as (
  select captured_at at time zone 'America/New_York' as at from ingest_events
), marks as (
  select at from session where at::time between '09:30' and '16:00' and extract(isodow from at) < 6
  union all
  select distinct at::date + time '16:00' from session where extract(isodow from at) < 6
), gaps as (
  select at::date as day,
         at - lag(at, 1, at::date + time '09:30') over (partition by at::date order by at) as silence
    from marks
)
select day, max(silence) as longest_silence from gaps group by day order by longest_silence desc;
```

A day with no rows at all does not appear in the result. The check also adds the end of one session to the start of the next, which this query does not.

## Moving to callout-trader

Everything in `server/src/ops/` depends only on `shared/logger.ts`, so the folder can be copied as it is. What changes around it:

**1. The trader reads the newest row from `ingest_events`.** `startIngestMonitor` takes a function that returns the time, so only that function changes:

```ts
startIngestMonitor({
  ...ingestAlertSettings(),
  latestRowAt: () => db.latestIngestAt(), // newest ingest_events.captured_at
  oneOffAlerts: createOneOffAlerts(noticePingUrl()),
});
```

The query is `select captured_at from ingest_events order by captured_at desc limit 1`, which the index on `captured_at` in [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) serves. Do not use `occurred_at`: it is RelayDesk's time, and it can be null.

**2. The RelayDesk worker reports its own health and its gaps.** In `relaydesk/index.ts` from [#31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31):

```ts
const { markContact } = startWorkerHealth(isDryRun ? null : workerPingUrl());
const oneOffAlerts = createOneOffAlerts(isDryRun ? null : noticePingUrl());

// In reportGap, after the INGEST GAP log line. It never rejects, so there is nothing to await.
void oneOffAlerts.send(`INGEST GAP (${reason}): events from ${from.toISOString()} to ${to.toISOString()} were never read.`);
```

Mark contact only after a read that succeeded, and for socket traffic only while reads are working. The worker already does this.

**3. Set the variables on the new Railway services.** Set `HEALTHCHECKS_INGEST_URL` after the first event is stored, because an empty table counts as stale. Remove any of these variables from the old services first: two deployments pinging one check hide each other's outages.

## When an alert fires

| Alert | Look at |
| --- | --- |
| `worker-contact` reported a failure | Worker logs for `INGEST STOPPED` (login expired: replace the refresh token), 429s or connection errors. Check that RelayDesk itself loads. |
| `worker-contact` stopped pinging | Whether the worker's Railway deployment is running or crash-looping, and its last log lines. |
| `ingest-freshness` reported a failure | `worker-contact` first. If that is healthy, compare RelayDesk's Activity page with our newest rows. New items there and none here means the worker is dropping them. Nothing new there means a quiet room. |
| `ingest-freshness` stopped pinging | Whether the trader is running, and its log for `health ping not delivered`, which gives the cause. |
| `ingest-notices`: `INGEST GAP` | RelayDesk's Activity page for the period named, for calls and exits we never read. |
| `ingest-notices`: `FEED RENAMED` | The signal's row in `caller_signals`, and the worker log for the old and new name. Set `caller_id` if the signal now belongs to someone else. If it is no test feed, clear `is_test` and set `caller_id` together. |
| `ingest-notices`: `Still stale` | As for `ingest-freshness`. The outage or quiet spell has not ended. |

While ingest is down, new callouts and exits do not arrive. Check open positions by hand.
