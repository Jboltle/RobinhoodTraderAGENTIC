#!/usr/bin/env python3
"""For how many callouts can a result be worked out from what the Caller posted, and what stops the rest?

Read-only, no network, writes nothing. Prints counts only; never names, contracts, prices, ids or message text.
Callers are shown as "Caller 1", "Caller 2" and so on. Needs check_management.py, check_exit_match.py and
check_feed_names.py in the same folder.

A callout is one Caller's trade in one contract. A second entry while it is open belongs to it.

usage: check_results.py [--closes FILE] [--write-needed FILE] <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>

--write-needed saves which stocks need a closing price on which day ("ticker,date" lines). Keep that file private.
--closes reads those prices back ("ticker,date,close" lines, not adjusted for splits) and values unsold contracts.
"""
import argparse, collections, csv, datetime, json, re, sys

sys.dont_write_bytecode = True
from check_exit_match import SAME_CLOSE, SOLD_OF, match_exit, message_kind
from check_feed_names import TEST_WORD, group_key
from check_management import STRIKE, clean, load, parse_contract, read_trade, seconds

C, DD, I = collections.Counter, collections.defaultdict, re.I
NUMBER = r"(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+)"
ARROW = rf"\$?{NUMBER}\s*(?:\u2192|-{{1,2}}>|=>)\s*\$?{NUMBER}"
# The first form that fits is used. The price is the last number each one captures.
PRICE_FORMS = {
    "entry and average exit": re.compile(rf"avg\.?\s+exit\s*{ARROW}", I),
    "average of everything sold": re.compile(rf"\bsold\s+\d+\s+of\s+\d+\b[^\n]*?\bavg\.?\s*\$?{NUMBER}", I),
    "sold X of Y at a price": re.compile(rf"\bsold\s+\d+\s+of\s+\d+\s*@\s*\$?{NUMBER}", I),
    "value line": re.compile(rf"\bvalue\s*:\s*@?\s*\$?{NUMBER}", I),
    "from one price to another": re.compile(rf"{ARROW}|\$?{NUMBER}\s*[-\u2013]\s*\$?{NUMBER}\s*\S{{0,3}}\s*\+?\d+(?:\.\d+)?\s?%", I),
    "sold at a price": re.compile(rf"\b(?:closed|sold|out|exit\w*|trimm\w*|sell\w*)\b[^\n]{{0,40}}?(?:@|\bat\b)\s*\$?{NUMBER}(?![\d.,]*\d|\s?%|\s?[cp]\b|\s?(?:call|put)|\s?[ap]m\b|:|/)", I),
}
WHOLE_TRADE = ("entry and average exit", "average of everything sold")
CARD_ENTRY = re.compile(rf"avg\.?\s+exit\s*\$?{NUMBER}", I)
SOLD_LINE = re.compile(rf"^\W*(\d+)\s*[\u00d7x]\s*\$?{NUMBER}\b", I | re.M)
PERCENT = re.compile(r"([+-])\s?(\d[\d,]*(?:\.\d+)?)\s?%")
ANY_PERCENT = re.compile(r"\d\s?%")
NEW_AVERAGE = re.compile(rf"\baverage\s*{ARROW}|\bnew\s+(?:avg|average)\s*[:@]?\s*\$?{NUMBER}", I)
RECAP_WORDS = "peak peaked highest hod max top reached hit high low close closed settled worthless expired final last entry win loss itm otm held".split()
RECENT = 5 * 86400
GAIN_WORDS = re.compile(r"\b(?:up|gains?|profits?|green|winner|win)\b", I)
LOSS_WORDS = re.compile(r"\b(?:down|loss|lost|red|loser|stopped)\b", I)
PLAIN_PERCENT = re.compile(r"([+-]?)\s?(\d[\d,]*(?:\.\d+)?)\s?%")
# Settled in cash. The standard monthly contract of the first group settles on an opening value.
MORNING_INDEXES = {"SPX", "NDX", "RUT", "VIX", "DJX"}
INDEXES = MORNING_INDEXES | {"SPXW", "NDXP", "RUTW", "VIXW", "XSP", "XND", "MRUT", "OEX", "XEO"}
RETURN_STEPS = (-75, -25, 0, 25, 75, 200)


def number(value):
    try:
        return float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return None


def stated_price(text):
    for form, pattern in PRICE_FORMS.items():
        found = pattern.search(text)
        if found:
            price = number([g for g in found.groups() if g is not None][-1])
            if price is not None and price >= 0:
                return form, price
    return ("a percentage only" if ANY_PERCENT.search(text) else "no price"), None


def close_to(a, b, share=0.02):
    return abs(a - b) <= max(0.011, abs(b) * share)


def outcome(trade, end):
    """What we could say about this callout, using only what was posted."""
    if trade["price"] is None:
        return "no entry price"
    if trade["closed"]:
        if trade["exit"] is None:
            return "closed, no price stated"
        if trade["trims"] and trade["form"] not in WHOLE_TRADE:
            return "closed at a price, but earlier trims have no usable size and price"
        return "counted"
    if trade["expires"] >= end:
        return "still open"
    sold = trade["sold"]
    return "expired, partly sold before" if sold or trade["trims"] else "expired, no sale posted"


def stated_percent(text):
    """A gain or loss in %, only when the message states exactly one and says which way it went."""
    found = PLAIN_PERCENT.findall(text)
    if len(found) != 1:
        return None
    sign, digits = found[0]
    up, down = bool(GAIN_WORDS.search(text)), bool(LOSS_WORDS.search(text))
    if not sign and up == down:
        return None
    return float(digits.replace(",", "")) * (-1 if sign == "-" or (not sign and down) else 1)


def add_sale(trade, form, price, sold):
    """Keep the running total and what it brought in, or note that a sale can't be used."""
    if not sold or price is None:
        trade["bad_sale"] = True
        return
    total, size = map(int, sold)
    before, money = trade["total"], trade["money"]
    if total < before:
        return
    trade["money"] = total * price if form == "average of everything sold" else money + (total - before) * price
    trade["total"], trade["size"] = total, size


def return_with_rest(trade, rest):
    """The whole callout's return when its unsold contracts are worth `rest` each. None when it can't be known."""
    if not trade["cost"] or trade["bad_sale"]:
        return None
    if not trade["trims"]:
        return (rest / trade["cost"] - 1) * 100
    if not trade["size"] or trade["total"] > trade["size"]:
        return None
    return ((trade["money"] + (trade["size"] - trade["total"]) * rest) / trade["size"] / trade["cost"] - 1) * 100


def is_third_friday(date):
    return date.weekday() == 4 and 15 <= date.day <= 21


def expiry_date(trade):
    return datetime.datetime.fromtimestamp(trade["expires"], datetime.timezone.utc).date()


def value_at_expiration(trade, closes):
    t, date = trade["trade"], expiry_date(trade)
    if t["ticker"] in MORNING_INDEXES and is_third_friday(date):
        return None
    close = closes.get((t["ticker"], date.isoformat()))
    if close is None:
        return None
    strike = float(t["strike"])
    return max(0.0, close - strike if str(t["kind"]).lower().startswith("c") else strike - close)


def spread(returns):
    """Win, loss and a rough shape, as counts."""
    shape = C(sum(value > step for step in RETURN_STEPS) for value in returns)
    names = ["-100 to -75%", "-75 to -25%", "-25 to 0%", "0 to 25%", "25 to 75%", "75 to 200%", "over 200%"]
    return {"callouts": len(returns), "win": sum(v > 0.01 for v in returns), "loss": sum(v < -0.01 for v in returns),
            "shape": {names[n]: shape[n] for n in range(len(names)) if shape[n]}}


def methods(trades, end, closes):
    posted, zero, valued, missed = [], [], [], C()
    for trade in trades:
        found = outcome(trade, end)
        if found == "counted":
            change = (trade["exit"] / trade["cost"] - 1) * 100 if trade["cost"] else None
            for rows in (posted, zero, valued):
                rows.append(change)
        elif found == "closed, no price stated" and trade["percent"] is not None and not trade["trims"]:
            missed["closed with a usable % (added to all three)"] += 1
            for rows in (posted, zero, valued):
                rows.append(trade["percent"])
        elif found.startswith("expired"):
            if trade["unclear"]:
                missed["expired, but an unclear exit may be theirs"] += 1
                continue
            worst = return_with_rest(trade, 0.0)
            if worst is None:
                missed["expired, sold amount or price unknown"] += 1
                continue
            zero.append(worst)
            value = value_at_expiration(trade, closes)
            if value is None:
                missed["expired, no closing price"] += 1
            else:
                valued.append(return_with_rest(trade, value))
        else:
            missed[found] += 1
    finished = [t for t in trades if outcome(t, end) not in ("still open", "no entry price")]
    return {"finished": len(finished), "finished with a sale or close posted": sum(bool(t["trims"] or t["closed"]) for t in finished),
            "unsold left out": spread([v for v in posted if v is not None]), "unsold counts as zero": spread([v for v in zero if v is not None]),
            "unsold valued at expiration": spread([v for v in valued if v is not None]) if closes else "needs --closes", "not counted": dict(missed)}


def closes_needed(trades, end):
    unsold = [t for t in trades if outcome(t, end).startswith("expired")]
    return unsold, sorted({(t["trade"]["ticker"], expiry_date(t).isoformat()) for t in unsold})


def expiry_counts(trades, end):
    unsold, needed = closes_needed(trades, end)
    index = [t for t in unsold if t["trade"]["ticker"] in INDEXES]
    return {"expired callouts": len(unsold), "closing prices needed (stock and day)": len(needed), "different stocks": len({t for t, _ in needed}),
            "days": len({d for _, d in needed}), "on an index": len(index),
            "on an index, monthly date, could settle on the opening value": sum(t["trade"]["ticker"] in MORNING_INDEXES and is_third_friday(expiry_date(t)) for t in index)}


def result_kind(trade):
    change = trade["exit"] - trade["cost"]
    return "win" if change > 0.0001 else "loss" if change < -0.0001 else "break-even"


def summary(trades, end):
    found = C(outcome(t, end) for t in trades)
    counted = [t for t in trades if outcome(t, end) == "counted"]
    return {"callouts": len(trades), **dict(found.most_common()), "counted ones": dict(C(map(result_kind, counted)))}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--closes")
    parser.add_argument("--write-needed")
    parser.add_argument("files", nargs="+")
    options = parser.parse_args()
    closes = {}
    if options.closes:
        with open(options.closes, newline="", encoding="utf-8") as file:
            closes = {(ticker.upper(), date): float(close) for ticker, date, close in csv.reader(file)}
    items, bot_trades = load(options.files)
    name = lambda i: str(i.get("signalName") or i.get("title"))
    timed = [i for i in items if seconds(i.get("occurredAt"))]
    end = max(seconds(i["occurredAt"]) for i in timed)
    entries = sorted((i for i in timed if i.get("eventType") == "entry"), key=lambda i: i["occurredAt"])
    posts = sorted((i for i in timed if i.get("kind") == "source_observation"), key=lambda i: i["occurredAt"])
    known = {str(i.get("symbol")).upper() for i in entries + bot_trades if i.get("symbol")}

    skipped, group_of, own = C(), {}, DD(list)
    events = []
    for entry in entries:
        contract = parse_contract(entry)
        if TEST_WORD.search(name(entry)):
            skipped["entries from a test feed"] += 1
            continue
        group_of[entry.get("signalId")] = group_key(name(entry))
        if not contract:
            skipped["entries with no contract"] += 1
            continue
        row = {"at": seconds(entry["occurredAt"]), "contract": entry["contract"], "trade": contract}
        own[group_of[entry["signalId"]]].append(row)
        label = "High Risk" if re.search(r"high\W*risk", name(entry), I) else "Speculative" if re.search("speculative", name(entry), I) else "no label"
        events.append((row["at"], 0, "entry", {**row, "group": group_of[entry["signalId"]], "price": number(entry.get("alertPrice")), "label": label}))
    events += [(seconds(p["occurredAt"]), 1, "post", p) for p in posts]
    events.sort(key=lambda e: e[:2])

    open_trades, trades, closed = {}, [], DD(dict)
    prices, by_caller, unmatched, checks, average, repeat, recap = DD(C), DD(C), C(), C(), C(), C(), C()
    recaps = []

    for at, _, kind, item in events:
        if kind == "entry":
            key = (item["group"], item["contract"])
            trade = open_trades.get(key)
            if trade and not trade["closed"]:
                repeat["second entry while open"] += 1
                repeat["second entry while open, other price"] += bool(item["price"] and trade["price"] and not close_to(item["price"], trade["price"]))
                repeat["second entry while open, under another risk label"] += item["label"] != trade["label"]
                continue
            repeat["entry in a contract that was closed before"] += bool(trade)
            trade = {"group": item["group"], "contract": item["contract"], "label": item["label"], "price": item["price"], "cost": item["price"], "expires": item["trade"]["expires"],
                     "trade": item["trade"], "opened": at, "closed": None, "exit": None, "form": None, "trims": 0, "sold": None, "averaged": False,
                     "total": 0, "size": None, "money": 0.0, "bad_sale": False, "unclear": False, "percent": None, "best": None}
            open_trades[key] = trade
            trades.append(trade)
            continue

        text, group = clean(item.get("messagePreview")), group_of.get(item.get("signalId"))
        if item.get("reasonCode") == "expiration_recap":
            recaps.append((at, group, text))
            continue
        full_kind = message_kind(text)
        short = full_kind.split(":")[0]
        if short not in ("trim", "exit", "average"):
            continue
        result, _, fits, _ = match_exit(text, at, own.get(group, []), known, closed[group])
        match = result.split(":")[0]
        trade = open_trades.get((group, fits[0])) if match in ("certain", "likely", "repeat") and fits else None
        if short == "average":
            average["messages"] += 1
            average["matched to an open callout"] += bool(trade and not trade["closed"])
            stated = NEW_AVERAGE.search(text)
            average["states the new average price"] += bool(stated)
            if trade and not trade["closed"]:
                trade["averaged"] = True
                if stated:
                    trade["cost"] = number([g for g in stated.groups() if g][-1])
            continue

        form, price = stated_price(text)
        prices[full_kind][form] += 1
        by_caller[group][f"{short}: {'price stated' if price is not None else form}"] += 1
        if form == "average of everything sold":
            lines = [(int(n), float(p)) for n, p in SOLD_LINE.findall(text)]
            sold = SOLD_OF.search(text)
            if lines and sold and sum(n for n, _ in lines) == int(sold.group(1)):
                checks["trim card: sales on it add up to X"] += 1
                checks["trim card: its average is the average of those sales"] += close_to(price, sum(n * p for n, p in lines) / int(sold.group(1)))
            else:
                checks["trim card: sales on it don't add up to X, or are cut off"] += 1
        if match == "ambiguous":
            for contract in fits:
                if (group, contract) in open_trades:
                    open_trades[(group, contract)]["unclear"] = True
        if form in ("from one price to another", "entry and average exit") and price is not None and stated_percent(text) is not None:
            pair = [number(g) for g in PRICE_FORMS[form].search(text).groups() if g is not None]
            if len(pair) == 2 and pair[0]:
                checks["from-to prices with a %: it is the gain" if abs((pair[1] / pair[0] - 1) * 100 - stated_percent(text)) <= 3 else "from-to prices with a %: it is something else"] += 1
        if not trade:
            unmatched[f"{short}: {match}"] += 1
            by_caller[group][f"{short}: not matched to one callout"] += 1
            continue
        header = PERCENT.search(text.split("\n")[0])
        if form == "entry and average exit":
            card_entry = number(CARD_ENTRY.search(text).group(1))
            checks["sold-all card: has an entry price"] += 1
            if trade["price"]:
                checks["sold-all card: entry equals the alert's price"] += close_to(card_entry, trade["price"])
                checks["sold-all card: entry differs, and there was an average"] += not close_to(card_entry, trade["price"]) and trade["averaged"]
            if header and card_entry:
                said = float(header.group(2).replace(",", "")) * (-1 if header.group(1) == "-" else 1)
                checks["sold-all card: % fits entry and exit"] += abs((price / card_entry - 1) * 100 - said) <= 2.5
            if trade["closed"] and trade["exit"] is not None and trade["form"] in WHOLE_TRADE:
                checks["sold-all card after a closing trim card"] += 1
                checks["sold-all card after a closing trim card: same average"] += close_to(price, trade["exit"])
            trade["cost"] = card_entry or trade["cost"]
        if price is not None:
            trade["best"] = max(trade["best"] or 0, price)
        if short == "trim":
            if not trade["closed"]:
                trade["trims"] += 1
                sold = SOLD_OF.search(text)
                add_sale(trade, form, price, sold.groups() if sold else None)
                if form == "average of everything sold":
                    trade["sold"] = tuple(map(int, SOLD_OF.search(text).groups()))
            continue
        if trade["closed"] and at - trade["closed"] > SAME_CLOSE:
            repeat["later message about a closed callout"] += 1
            continue
        if price is not None and (trade["exit"] is None or form == "entry and average exit"):
            trade["exit"], trade["form"] = price, form
        if form == "a percentage only" and trade["percent"] is None:
            trade["percent"] = stated_percent(text)
            checks["exit with only a %: clear gain or loss" if trade["percent"] is not None else "exit with only a %: unclear"] += 1
        trade["closed"] = trade["closed"] or at
        closed[group][trade["contract"]] = trade["closed"]

    # Recaps: which callouts do they name, and is their percentage the result or the best point?
    recap_of, recaps_by = {}, C()
    for at, group, text in recaps:
        recap["messages"] += 1
        words = set(re.findall(r"[a-z]+", text.lower()))
        recaps_by[group] += 1
        found, shown = "win" if "win" in words else "loss" if "loss" in words else "neither", PERCENT.search(text)
        size = float(shown.group(2).replace(",", "")) if shown else None
        recap[f"{found}: " + ("no %" if size is None else "0%" if size == 0 else "above 0, up to 25%" if size <= 25 else "above 25%")] += 1
        for word in RECAP_WORDS:
            recap[f"says '{word}'"] += word in words
        parts = [text] if len(STRIKE.findall(text)) <= 1 else text.split("\n")
        recap["names one contract" if len(parts) == 1 and STRIKE.search(text) else "names several" if len(parts) > 1 else "names none"] += 1
        percent, price = PERCENT.search(text), re.search(ARROW, text)
        recap["has a minus %"] += bool(re.search(r"-\s?\d[\d,.]*\s?%", text))
        recap["has from-to prices"] += bool(price)
        for part in parts:
            tickers, strike, option, _ = read_trade(part, known, at)
            for trade in trades:
                t = trade["trade"]
                if trade["group"] == group and t["ticker"] in tickers and t["strike"] == strike and t["kind"] == option and trade["opened"] <= at and abs(at - trade["expires"]) <= RECENT:
                    shown = PERCENT.search(part) or percent if len(parts) == 1 else PERCENT.search(part)
                    recap_of[id(trade)] = float(shown.group(2).replace(",", "")) * (-1 if shown.group(1) == "-" else 1) if shown else None
    for trade in trades:
        if id(trade) not in recap_of:
            continue
        found, shown = outcome(trade, end), recap_of[id(trade)]
        recap[f"callout named in a recap: {found}"] += 1
        if shown is not None and trade["best"] and trade["price"]:
            best = (trade["best"] / trade["price"] - 1) * 100
            recap["recap % against the Caller's highest sale: " + ("the same" if abs(shown - best) <= 2.5 else "higher" if shown > best else "lower")] += 1
        if found == "counted" and shown is not None and trade["cost"]:
            ours = (trade["exit"] / trade["cost"] - 1) * 100
            recap["counted callout: recap % " + ("equals the result" if abs(shown - ours) <= 2.5 else "is above the result" if shown > ours else "is below the result")] += 1

    unsold, needed = closes_needed(trades, end)
    if options.write_needed:
        with open(options.write_needed, "w", newline="", encoding="utf-8") as file:
            csv.writer(file).writerows(needed)

    groups = sorted({t["group"] for t in trades} | {g for g in by_caller if g}, key=lambda g: (-sum(t["group"] == g for t in trades), g))
    alias = {g: f"Caller {n}" for n, g in enumerate(groups, 1)}
    days = (end - seconds(entries[0]["occurredAt"])) / 86400
    print(json.dumps({
        "days_covered": round(days, 1), "left_out": dict(skipped),
        "price_on_trims_and_exits": {k: dict(v.most_common()) for k, v in sorted(prices.items(), key=lambda p: -sum(p[1].values()))},
        "price_by_caller": {alias.get(g, "feed without entries"): dict(v.most_common()) for g, v in by_caller.items()},
        "trims_and_exits_not_tied_to_one_callout": dict(unmatched.most_common()),
        "do_the_cards_add_up": dict(checks), "averages": dict(average), "repeats": dict(repeat),
        "all_callouts": summary(trades, end),
        "by_risk_label": {l: summary([t for t in trades if t["label"] == l], end) for l in ("no label", "High Risk", "Speculative")},
        "by_caller": {alias[g]: summary([t for t in trades if t["group"] == g], end) for g in groups},
        "averaged_callouts": summary([t for t in trades if t["averaged"]], end),
        "expired_same_day_as_called": summary([t for t in trades if t["expires"] - t["opened"] < 86400], end),
        "expiration_recaps": dict(recap),
        "recaps_by_caller": {alias.get(g, "feed without entries"): n for g, n in recaps_by.most_common()},
        "expired_callouts_named_in_a_recap": dict(C(alias[t["group"]] for t in unsold if id(t) in recap_of)),
        "expiry": expiry_counts(trades, end), "expiry_by_caller": {alias[g]: expiry_counts([t for t in trades if t["group"] == g], end) for g in groups}, "methods": {"everyone": methods(trades, end, closes), **{alias[g]: methods([t for t in trades if t["group"] == g], end, closes) for g in groups}},
    }, indent=1))


if __name__ == "__main__":
    main()
