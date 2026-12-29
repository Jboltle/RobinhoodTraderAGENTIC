#!/usr/bin/env python3
"""Check captured entries against the PR #21 mapper rules. Read-only, no network.

Prints counts and enum values only; never message text, names, contracts or ids.
Every saved version of an item counts, so a reasonCode filled in later is not missed.

usage: check_entries.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import collections, json, re, sys

C = collections.Counter
CONTRACT = re.compile(r"^([A-Z][A-Z0-9]{0,5})\s+(\d{4}-\d\d-\d\d)\s+\d+(?:\.\d+)?\s+(CALL|PUT)$")
PRICE = re.compile(r"^\d+(?:\.\d+)?$")
MIN_PREMIUM = 0.01


def observations(paths, cursors, notes):
    for path in paths:
        if not path.endswith(".jsonl"):
            body = json.load(open(path, encoding="utf-8")).get("rest", {}).get("endpoints", {}).get("/api/activity", {}).get("body")
            if isinstance(body, dict) and isinstance(body.get("items"), list):
                yield from page(body, cursors)
            else:
                notes["sweeps without activity items"] += 1
            continue
        for line in open(path, encoding="utf-8"):
            try:
                row = json.loads(line)
            except ValueError:
                notes["unparseable rows"] += 1
                continue
            if row.get("record") == "event" and row.get("source") == "rest":
                yield row.get("raw")
            elif row.get("kind") in ("signal_candidate", "activity_item"):
                yield row.get("item")
            elif row.get("kind") == "activity_snapshot" and isinstance(row.get("body"), dict):
                yield from page(row["body"], cursors)


def page(body, cursors):
    cursor = body.get("nextCursor")
    cursors[f"{type(cursor).__name__} length={len(cursor) if isinstance(cursor, str) else '-'}"] += 1
    yield from body.get("items") or []


def mapper_problems(item):
    problems = []
    match = CONTRACT.match(str(item.get("contract") or "").strip().upper())
    if not item.get("contract"):
        problems.append("no contract")
    elif not match:
        problems.append("contract text not in the expected form")
    else:
        if str(item.get("symbol") or "").strip().upper() != match.group(1):
            problems.append("symbol differs from contract")
        if item.get("direction") and str(item["direction"]).strip().lower() != match.group(3).lower():
            problems.append("direction differs from contract")
        if match.group(2) < str(item.get("occurredAt"))[:10]:
            problems.append("expired before the alert (UTC date)")
    price = item.get("alertPrice")
    if price is None:
        problems.append("no alertPrice")
    elif not isinstance(price, str) or not PRICE.match(price) or float(price) < MIN_PREMIUM:
        problems.append("alertPrice unusable")
    if not item.get("signalId"):
        problems.append("no signalId")
    return problems or ["none"]


def table(ids_by_key):
    return {k: len(v) for k, v in sorted(ids_by_key.items(), key=lambda p: -len(p[1]))[:40]}


def main():
    cursors, notes = C(), C()
    groups = {name: collections.defaultdict(set) for name in ("entry", "exceptions", "problems", "other", "price", "management")}
    entry_ids = set()
    for item in observations(sys.argv[1:], cursors, notes):
        if not isinstance(item, dict) or not item.get("id"):
            continue
        iid, kind, reason = item["id"], item.get("kind"), item.get("reasonCode")
        shape = f"contract={bool(item.get('contract'))} price={item.get('alertPrice') is not None}"
        if reason == "management":
            groups["management"][f"kind={kind} eventType={item.get('eventType')} {shape}"].add(iid)
        if item.get("eventType") != "entry":
            if item.get("contract") or item.get("alertPrice") is not None:
                groups["other"][f"eventType={item.get('eventType')} kind={kind} reasonCode={reason} {shape}"].add(iid)
            continue
        entry_ids.add(iid)
        has_bots = bool(item.get("bots")) or bool((item.get("counts") or {}).get("expected"))
        key = f"kind={kind} reasonCode={reason} state={item.get('state')} bots_involved={has_bots}"
        groups["entry"][key].add(iid)
        if kind != "signal" or reason is not None:
            groups["exceptions"][f"{key} reasonCategory={item.get('reasonCategory')} {shape}"].add(iid)
        for problem in mapper_problems(item):
            groups["problems"][problem].add(iid)
        groups["price"][f"source={item.get('alertPriceSource')} missing_reason={item.get('alertPriceMissingReason')} high={item.get('alertPriceHigh') is not None}"].add(iid)
    exceptions = set().union(*groups["exceptions"].values()) if groups["exceptions"] else set()
    print(json.dumps({
        "input_notes": dict(notes),
        "distinct_entries": len(entry_ids),
        "entries_breaking_kind_signal_and_null_reasonCode": len(exceptions),
        "exceptions": table(groups["exceptions"]),
        "entries_by_kind_reason_state": table(groups["entry"]),
        "entries_by_mapper_problem": table(groups["problems"]),
        "entries_by_price_source": table(groups["price"]),
        "non_entries_with_contract_or_price": table(groups["other"]),
        "management_items": table(groups["management"]),
        "nextCursor_values": dict(cursors.most_common(10)),
    }, indent=1))


main()
