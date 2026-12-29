#!/usr/bin/env python3
"""Lists the live run's new entries and signal frames in time order, to show which entries the socket announced.

Read-only, no network, writes nothing. Symbols are replaced by letters; no contracts, prices, ids or names are printed.

usage: check_live_frames.py <relaydesk-signals-research-*.jsonl>
"""
import json, sys


def main():
    letters, bots, found, last = {}, {}, [], ""
    label = lambda table, value, names: table.setdefault(value, names[len(table) % len(names)]) if value else "none"
    for path in sys.argv[1:]:
        for line in open(path, encoding="utf-8"):
            row = json.loads(line)
            last = max(last, str(row.get("at")))
            raw = row.get("raw")
            if row.get("record") != "event" or not isinstance(raw, dict):
                continue
            if raw.get("eventType") == "entry" and not row.get("backlog"):
                listed = raw.get("bots") or []
                found.append((raw["occurredAt"], "entry", raw.get("symbol"), f"seen {row['at']} state={raw.get('state')} contract={bool(raw.get('contract'))} bots={len(listed)} traded={sum(bool(b.get('tradeId')) for b in listed)}"))
            elif raw.get("event") in ("signal_received", "signal_rejected"):
                symbol = (raw.get("data") or {}).get("symbol")
                found.append((raw.get("ts") or row["at"], raw["event"], symbol, f"bot={label(bots, raw.get('bot_id'), '123456789')}"))
    for when, what, symbol, detail in sorted(found, key=lambda f: f[0][:23]):
        print(when[:23], what, f"symbol={label(letters, symbol, 'ABCDEFGHIJ')}", detail)
    print("last row in the file", last)


if __name__ == "__main__":
    main()
