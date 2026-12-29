#!/usr/bin/env python3
"""Which RelayDesk responses carry performance metrics, how full are they, and which feeds do they cover?

Read-only, no network, writes nothing. Prints counts, field names and RelayDesk enum values (mode, status).
Never prints names, ids, contracts, prices, amounts or message text.

usage: check_metrics.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import collections, json, re, sys

C, DD = collections.Counter, collections.defaultdict
METRIC = re.compile(r"pnl|profit|loss|win|gain|return|percent|pct|peak|high|low|excursion|stat|perform|roi|rate|score|trades|streak|avg|average|duration|drawdown", re.I)
SAFE_KEY = re.compile(r"^[A-Za-z_][A-Za-z_]*\d{0,3}[A-Za-z_]*$")
TIER = re.compile(r" \u2014 (?:High Risk|Speculative)$")
TRADE_FIELDS = "realizedPnl realizedPnlPercent maxFavorableExcursion maxAdverseExcursion durationMinutes entryPrice exitPrice exitReason executions alertId strategy strategySnapshot bot".split()
BOT_FIELDS = "todayPnl todayTrades todayLosses todayReturnOnCapitalPercent realizedPnl30d totalPnl totalTrades winningTrades totalReturnOnCapitalPercent".split()
TEXT = {
    "signed percent": re.compile(r"[+-]\s?\d[\d,]*(?:\.\d+)?\s?%"),
    "any percent": re.compile(r"\d\s?%"),
    "price to price arrow": re.compile(r"\d\s*(?:\u2192|->|-->|=>)\s*\$?\d"),
    "peak or high": re.compile(r"\b(?:peak(?:ed)?|high(?:est)?|hod)\b", re.I),
    "win rate": re.compile(r"\bwin\s*rate\b", re.I),
    "daily recap": re.compile(r"\bdaily\s+recap\b", re.I),
    "signed dollars": re.compile(r"[+-]\s?\$\s?\d"),
}
ERROR_WORDS = re.compile(r"\b(?:mode|botIds?|ids?|from|to|start|end|date|day|days|range|period|timezone|tz|window|limit|signalIds?|paper|live|required|invalid|missing|query|parameter|today)\b", re.I)


def number(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def filled(value):
    return value not in (None, "", [], {})


def walk(value, path, found, depth=0):
    if depth > 6:
        return
    if isinstance(value, dict):
        for key, inner in value.items():
            here = f"{path}.{key if SAFE_KEY.match(key) else '<key>'}"
            if METRIC.search(here.rsplit(".", 1)[-1]):
                found[here][("empty" if not filled(inner) else type(inner).__name__)] += 1
            walk(inner, here, found, depth + 1)
    elif isinstance(value, list):
        for inner in value[:2000]:
            walk(inner, path + "[]", found, depth + 1)


def near(a, b):
    return a is not None and b is not None and abs(a - b) <= max(0.011, abs(b) * 0.01)


def show(title, value):
    print(f"\n## {title}")
    print(json.dumps(value, indent=1, default=str))


def main():
    items, trades, first_status, bots, endpoints = {}, {}, {}, {}, DD(C)
    errors, found, changed, changed_after_close, socket = DD(C), DD(C), C(), C(), C()

    def add_trade(trade):
        if not isinstance(trade, dict) or not trade.get("id"):
            return
        old = trades.get(trade["id"])
        if old:
            for key in set(old) | set(trade):
                if old.get(key) != trade.get(key):
                    changed[key] += 1
                    if old.get("status") == "closed":
                        changed_after_close[key] += 1
        trades[trade["id"]] = trade

    def add_items(rows):
        items.update({i["id"]: i for i in rows or [] if isinstance(i, dict) and i.get("id")})

    for path in sys.argv[1:]:
        if path.endswith(".jsonl"):
            for line in open(path, encoding="utf-8"):
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                body = row.get("body")
                add_items([row.get("item")])
                if row.get("record") == "event" and row.get("source") == "rest":
                    add_items([row.get("raw")])
                if row.get("kind") == "trades_poll" and isinstance(body, list):
                    for trade in body:
                        add_trade(trade)
                elif isinstance(body, dict):
                    add_items(body.get("items"))
                if row.get("source") == "ws":
                    socket[str(row.get("kind") or row.get("status"))] += 1
            continue
        rest = json.load(open(path, encoding="utf-8")).get("rest", {})
        for name, reply in rest.get("endpoints", {}).items():
            status, body = reply.get("status"), reply.get("body")
            endpoints[name][str(status)] += 1
            if status == 200:
                if name == "/api/activity":
                    add_items(body.get("items"))
                elif name.startswith("/api/trades"):
                    for trade in body if isinstance(body, list) else []:
                        add_trade(trade)
                elif name == "/api/bots":
                    bots.update({b["id"]: b for b in body if isinstance(b, dict) and b.get("id")})
                else:
                    walk(body, name, found)
            elif status == 400:
                errors[name].update(w.lower() for w in ERROR_WORDS.findall(json.dumps(body)))

    signals = [i for i in items.values() if i.get("kind") == "signal"]
    posts = [i for i in items.values() if i.get("kind") == "source_observation"]
    for label, rows in (("signal item", signals), ("message item", posts), ("trade", trades.values()), ("bot", bots.values())):
        for row in rows:
            walk(row, label, found)
    show("Endpoints by status", endpoints)
    show("Known words in the 400 replies", errors)
    show("Metric-like field names and how often filled", {k: dict(v) for k, v in sorted(found.items())})
    show("Socket rows saved", socket)

    entries = [i for i in signals if i.get("eventType") == "entry"]
    feed_name = {e["signalId"]: str(e.get("signalName")) for e in entries if e.get("signalId")}
    names_contract = {e["signalId"] for e in entries if e.get("contract")}
    real = {f for f in names_contract if "testing" not in feed_name[f].lower()}
    caller = lambda feed: TIER.sub("", feed_name[feed])
    by_alert = {e["alertId"]: e for e in entries if e.get("alertId")}

    def coverage(feeds):
        feeds = set(feeds)
        return {"feeds": f"{len(feeds & set(feed_name))} of {len(feed_name)}",
                "feeds that name contracts, not test": f"{len(feeds & real)} of {len(real)}",
                "Callers behind those": f"{len({caller(f) for f in feeds & real})} of {len({caller(f) for f in real})}"}

    rows = list(trades.values())
    closed = [t for t in rows if t.get("status") == "closed"]
    strategy_id = lambda t: (t.get("strategy") or {}).get("id") if isinstance(t.get("strategy"), dict) else None
    linked = [t for t in rows if t.get("alertId") in by_alert]
    show("Trades", {
        "trades": len(rows), "closed": len(closed),
        "mode": C(str(t.get("mode")) for t in rows),
        "filled on closed trades": {f: sum(filled(t.get(f)) for t in closed) for f in TRADE_FIELDS},
        "alertId equals a captured entry": len(linked),
        "strategy.id equals a captured feed": sum(strategy_id(t) in feed_name for t in rows),
        "strategy keys": C(k for t in rows if isinstance(t.get("strategy"), dict) for k in t["strategy"] if SAFE_KEY.match(k)),
        "coverage by linked alert": coverage(by_alert[t["alertId"]]["signalId"] for t in linked),
        "coverage by strategy.id": coverage(strategy_id(t) for t in rows),
        "fields changed between polls": changed.most_common(40),
        "fields changed after status was closed": changed_after_close.most_common(40),
    })

    by_entry = DD(list)
    for t in linked:
        if t.get("status") == "closed" and number(t.get("realizedPnl")) is not None:
            by_entry[t["alertId"]].append(number(t["realizedPnl"]))
    several = [v for v in by_entry.values() if len(v) > 1]
    show("One callout, several bots", {
        "entries": len(entries), "entries with a contract": sum(bool(e.get("contract")) for e in entries),
        "entries with a closed trade": len(by_entry), "with two or more": len(several),
        "of those, both a win and a loss": sum(min(v) < 0 < max(v) for v in several),
        "entries with linkedTrade": sum(any(filled(b.get("linkedTrade")) for b in e.get("bots") or []) for e in entries),
        "closed trades": len(closed),
        "exitReason": C(str(t.get("exitReason")) for t in closed),
    })

    tests, tested = C(), 0
    for t in closed:
        entry, out, quantity = (number(t.get(k)) for k in ("entryPrice", "exitPrice", "quantity"))
        pnl, percent, best, worst = (number(t.get(k)) for k in ("realizedPnl", "realizedPnlPercent", "maxFavorableExcursion", "maxAdverseExcursion"))
        if not entry or out is None or not quantity:
            continue
        tested += 1
        units = {"percent": (out - entry) / entry * 100, "price change": out - entry, "dollars": (out - entry) * quantity * 100, "price": out}
        tests["realizedPnl = (exit - entry) x quantity x 100"] += near(pnl, units["dollars"])
        tests["realizedPnlPercent = (exit - entry) / entry"] += near(percent, units["percent"])
        for unit, value in units.items():
            if best is not None:
                tests[f"best >= exit, as {unit}"] += best >= value - max(0.011, abs(value) * 0.01)
                tests[f"best equals exit, as {unit}"] += near(best, value)
            if worst is not None:
                tests[f"worst <= exit, as {unit}"] += worst <= value + max(0.011, abs(value) * 0.01)
                tests[f"worst size <= exit loss is possible, as {unit}"] += abs(worst) <= {"percent": 100, "price change": entry, "dollars": entry * quantity * 100, "price": entry}[unit] * 1.01
        if best is not None:
            tests["best present"] += 1
            tests["best is zero"] += best == 0
            tests["best is negative"] += best < 0
        if worst is not None:
            tests["worst present"] += 1
            tests["worst is zero"] += worst == 0
            tests["worst is positive"] += worst > 0
    show("What the numbers mean, closed trades with entry, exit and quantity", {"tested": tested, **tests})

    of_bot = DD(list)
    for t in closed:
        of_bot[t.get("botId")].append(number(t.get("realizedPnl")) or 0)
    rows = list(bots.values())
    bot_feed = lambda b: (b.get("strategy") or {}).get("id") if isinstance(b.get("strategy"), dict) else b.get("strategyId")
    traded = [b for b in rows if number(b.get("totalTrades"))]
    show("Bots", {
        "bots": len(rows), "mode": C(str(b.get("mode")) for b in rows), "status": C(str(b.get("status")) for b in rows),
        "filled": {f: sum(filled(b.get(f)) for b in rows) for f in BOT_FIELDS},
        "not zero": {f: sum(bool(number(b.get(f))) for b in rows) for f in BOT_FIELDS},
        "strategy keys": C(k for b in rows if isinstance(b.get("strategy"), dict) for k in b["strategy"] if SAFE_KEY.match(k)),
        "coverage, any bot": coverage(bot_feed(b) for b in rows),
        "coverage, bots with a trade": coverage(bot_feed(b) for b in traded),
        "bots with a trade": len(traded),
        "totalTrades equals its closed trades here": sum(near(number(b["totalTrades"]), len(of_bot[b["id"]])) for b in traded),
        "winningTrades equals its closed trades above zero": sum(near(number(b.get("winningTrades")), sum(p > 0 for p in of_bot[b["id"]])) for b in traded),
        "totalPnl equals the sum of its closed trades": sum(near(number(b.get("totalPnl")), sum(of_bot[b["id"]])) for b in traded),
    })

    text = {}
    for label, pattern in TEXT.items():
        hits = [p for p in posts if pattern.search(str(p.get("messagePreview") or ""))]
        text[label] = {"messages": len(hits), "feeds": len({p.get("signalId") for p in hits}), "by reasonCode": C(str(p.get("reasonCode")) for p in hits)}
    show("Numbers in message text", {"messages": len(posts), "feeds that post": len({p.get("signalId") for p in posts}), **text})


main()
