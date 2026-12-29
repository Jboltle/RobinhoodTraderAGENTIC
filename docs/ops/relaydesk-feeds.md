# RelayDesk feeds and Callers

RelayDesk splits one Caller into up to three feeds, such as "Name", "Name — High Risk" and "Name — Speculative", and may post their exits under only one of them. The table `caller_signals` says which Caller each feed (`signal_id`) belongs to. The ingest worker adds a feed when it reads the feed's first entry, because messages can carry other names.

**Why this needs a person now and then:** a feed that is missing or belongs to the wrong Caller means that exits don't reach the people who hold the trade.

Real feed names and ids are private. Never put them in this public repo, also not in an issue or a pull request.

## Before going live

Fill `caller_signals` while nobody follows a Caller yet. Otherwise an exit can come from a feed that we don't know.

1. Create the tables, but don't start the worker or the trader. Leave `HEALTHCHECKS_NOTICE_URL` unset on the worker, or this run sends an alert for every feed it finds.
2. Set how far back the first run reads. Without this step it reads 24 hours.

```sql
update ingest_status set catch_up_from = now() - interval '45 days';
```

3. Start the worker. It reads the history from new to old, with the requests it always makes, and stops at that time, at the end of the history or after 300 requests, whichever comes first. It is done when this returns null:

```sql
select catch_up_from, catch_up_reached from ingest_status;
```

4. Check the grouping. Each Caller should have at most one feed per risk label, and no two Callers should be the same person:

```sql
select c.display_name, s.signal_name, s.risk_label, s.is_test, s.signal_id
from caller_signals s left join callers c on c.id = s.caller_id
order by c.name_key nulls last, s.risk_label nulls first;
```

5. Compare it with the feed list in the private capture answers, and [add each missing feed](#add-a-feed). Then look for feeds that have only posted messages. RelayDesk shows whose they are:

```sql
select signal_id, count(*), max(occurred_at) from ingest_events e
where not exists (select from caller_signals s where s.signal_id = e.signal_id)
group by signal_id;
```

6. Set `HEALTHCHECKS_NOTICE_URL`, restart the worker, and only then start the trader.

## When an alert names a feed

The worker sends these once, through `worker-notices`. One alert can hold several.

| Alert | What happened | What to do |
| --- | --- | --- |
| `FEED ADDED` | A feed posted its first entry and got the Caller in the alert, or none if its name says "test" | If that Caller is really one we already have, [move the feed](#move-a-feed-to-another-caller). If it is a test feed under another name, [block its buys](#block-or-allow-a-feeds-buys) |
| `FEED RENAMED` | The name changed by more than its risk label. The feed kept its Caller | Check in RelayDesk that the same person still posts there. If not, move the feed |
| `FEED RENAMED`, with a test name | The feed kept its Caller and its exits still count, but nothing is bought from it | Nothing if the name is right for now: buys start again when it is renamed back. Check whether the Caller opened a trade meanwhile that we didn't copy |
| `UNKNOWN FEED` | A message, maybe an exit, came from a feed that has posted no entry yet. It sold nothing | **Look at it at once.** Find the message and its Caller in RelayDesk. Then [add the feed](#add-a-feed). If the trader has judged the message as a possible exit, that also opens a missed-exit notice for everyone who holds that trade and copies the Caller's exits. The exit itself still sells nothing |

`UNKNOWN FEED` comes once per feed until the worker restarts, so a second message from the same feed gives no second alert. Add the feed instead of waiting for its first entry.

## Changes by hand

The worker never changes the Caller of a feed that has a row, so a correction stays. Stored events and trades follow the feed to its Caller. None of these changes starts a trade, and an exit that was already judged is not judged again. Only a feed's **first** Caller opens missed-exit notices. After moving a feed from one Caller to another, check by hand whether the right Caller's holders missed an exit.

### Add a feed

Write `name_key` in lower case, without the risk label, spaces and dashes. That is how the worker finds the same Caller again.

```sql
begin;
insert into callers (name_key, display_name) values ('examplealerts', 'Example Alerts') on conflict (name_key) do nothing;
insert into caller_signals (signal_id, signal_name, risk_label, caller_id, last_seen_at)
select 'the-signal-id', 'Example Alerts — High Risk', 'High Risk', id, now() from callers where name_key = 'examplealerts';
commit;
```

`risk_label` is `High Risk`, `Speculative` or null.

### Move a feed to another Caller

```sql
update caller_signals set caller_id = (select id from callers where name_key = 'examplealerts')
where signal_id = 'the-signal-id';
```

If anyone follows the old Caller or holds a trade from them, first follow "Correcting the grouping" in `sql/greenfield/README.md`. Settings don't move by themselves.

### Block or allow a feed's buys

`is_test` blocks buys, also those waiting for approval, and keeps exits. If you set it on a feed whose name doesn't say "test", it stays on until you clear it, whatever the feed is called later.

```sql
update caller_signals set is_test = true where signal_id = 'the-signal-id';
```

To clear a feed that was wrongly taken for a test feed, give it a Caller in the same update. A feed without a Caller is always a test feed. If its name still says "test", a later change of that name blocks it again and alerts.

```sql
update caller_signals set is_test = false, caller_id = (select id from callers where name_key = 'examplealerts')
where signal_id = 'the-signal-id';
```
