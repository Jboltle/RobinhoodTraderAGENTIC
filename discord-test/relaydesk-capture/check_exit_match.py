#!/usr/bin/env python3
"""Can an exit message be tied to one entry? Why do some entries have no contract? What marks risk?

Read-only, no network, writes nothing. Prints counts, signal names, field names and message outlines in which
every number, ticker and unlisted word is masked. Signal names identify paid sources, so keep the output private.
Needs check_management.py in the same folder.

usage: check_exit_match.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import bisect, collections, datetime, json, re, sys

sys.dont_write_bytecode = True
from check_management import CHOICE, HOW_MUCH, classify, clean, detail_level, family_word, load, parse_contract, read_trade, seconds

C, DD, I = collections.Counter, collections.defaultdict, re.I
NEW_YORK_OFFSET = -5 * 3600  # Every item falls in standard time.
NEAR_ENTRY = 60
NEAR_AVERAGE = 300
SAME_CLOSE = 120  # A close is often posted as two cards; a later message about it is a repeat.
MENTION = re.compile(r"<(?:@|#|a?:)[^>]*>|@(?:everyone|here)\b")

# The bot cards the repository's parser already knows (FORMAT_TEMPLATES in parseCallout.ts).
SOLD_OF = re.compile(r"\bsold\s+(\d+)\s+of\s+(\d+)\b", I)
POSITION_CLOSED = re.compile(r"\bposition\s+closed\b", I)
TRIM_HEAD = re.compile(r"^\W*TRIM\b")
SOLD_ALL_HEAD = re.compile(r"^\W*SOLD ALL\b")
AVERAGE_HEAD = re.compile(r"^\W*AVERAG(?:ING|ED)\s+(?:DOWN|UP)\b", I)
DIRECTIVE_LINE = re.compile(r"^\W*(?:TRIM(?:\s+TRIM)*|trim(?:ming)?\s+(?:some|most|half)|runners?\s+only)\W*$", I | re.M)
COPYABLE = ("exit", "trim")
TAGS = {"lotto": r"\blottos?\b", "risky": r"\brisky\b", "high risk": r"\bhigh[\s-]risk\b", "speculative": r"\bspeculative\b",
        "size word": r"\b(?:small|light|half|full|medium|starter|tiny|normal)\s+(?:size|position)\b|\bsize\s*:", "small or light": r"\b(?:small|light)\b"}
TAGS = {k: re.compile(v, I) for k, v in TAGS.items()}
OUTLINE_WORDS = set("trim trimming trimmed close closed closing or and set sl stop to be breakeven sold all of position still running left runners only open notes lotto trade risky avg average averaging down up added new exit exits exited entry target targets hit out stopped profit profits gain loss contract contracts per at from the for in on reached high alert update final remaining bought buy sell value now took take some most half full total p l pnl dte day expired live dashboard".split())


def message_kind(text):
    text = MENTION.sub(" ", text)
    head = next((line for line in text.split("\n") if line.strip()), "")
    sold = SOLD_OF.search(text)
    if AVERAGE_HEAD.search(head):
        return "average: card"
    if SOLD_ALL_HEAD.search(head):
        return "exit: SOLD ALL card"
    if TRIM_HEAD.search(head):
        if POSITION_CLOSED.search(text) or (sold and sold.group(1) == sold.group(2)):
            return "exit: TRIM card that closes the position"
        return "trim: TRIM card, sold X of Y" if sold else "trim: TRIM card, no count"
    if CHOICE.search(text):
        return "milestone: close or trim, plus a TRIM line" if DIRECTIVE_LINE.search(text) else "milestone: close or trim"
    if sold:
        return "exit: free text, sold X of X" if sold.group(1) == sold.group(2) else "trim: free text, sold X of Y"
    found = classify(text, C())
    return f"{found}: free text" if found in ("exit", "trim", "average") else found


def amount(text):
    sold = SOLD_OF.search(text)
    if sold:
        return "sold X of Y"
    if re.search(r"\bSOLD ALL\b", text) or POSITION_CLOSED.search(text):
        return "all"
    return next((name for name, pattern in HOW_MUCH.items() if pattern.search(text)), "not stated")


def outline(text):
    text = re.sub(r"<[^>]*>|@\w+", " ", text)
    lines = []
    for line in [l for l in text.split("\n") if l.strip()][:5]:
        parts = re.findall(r"\d[\d.,/:]*|[A-Za-z']+|[^\sA-Za-z\d]", line)
        masked = ["N" if p[0].isdigit() else (p.upper() if p.isupper() else p.lower()) if p.lower() in OUTLINE_WORDS else "w" if p[0].isalpha() else p for p in parts]
        lines.append(re.sub(r"\bw(?: w)+\b", "w..", " ".join(masked)))
    return " / ".join(lines)[:230]


def tier(name):
    return next((t for t in ("High Risk", "Speculative") if name.endswith(t)), "none")


def match_exit(text, when, own, known, closed):
    """How surely this message picks one of its Caller's unexpired entries."""
    tickers, strike, option, date = read_trade(text, known, when)
    level = detail_level(tickers, strike, option, date)
    live = {r["contract"]: r["trade"] for r in own if r["at"] <= when and r["trade"] and r["trade"]["expires"] >= when}
    last_entry = {r["contract"]: r["at"] for r in own if r["at"] <= when}
    done = {c for c in live if last_entry[c] < closed.get(c, 0) < when - SAME_CLOSE}
    ticker = next(iter(tickers)) if len(tickers) == 1 else None
    fits = [c for c, t in live.items() if (ticker is None or t["ticker"] == ticker) and (strike is None or t["strike"] == strike)
            and (option is None or t["kind"] == option) and (date is None or t["date"] == date)]
    if level == "full contract" and fits and fits[0] in done:
        return "repeat: names the whole contract, but the Caller already closed it", level, fits, live
    if level != "full contract":
        fits = [c for c in fits if c not in done]
        live = {c: t for c, t in live.items() if c not in done}
    if level == "full contract":
        if fits:
            return "certain: names the whole contract, one entry has it", level, fits, live
        later = any(r["trade"] and r["at"] > when and r["trade"]["ticker"] == ticker and r["trade"]["strike"] == strike and r["trade"]["kind"] == option for r in own)
        same = [t for t in live.values() if t["ticker"] == ticker]
        close = [t for t in same if t["strike"] == strike and t["kind"] == option]
        why = "only the date differs" if close else "Caller has other entries in the ticker" if same else "the entry comes later" if later else "no entry in the ticker"
        return f"no match: whole contract named, {why}", level, fits, live
    if level == "several tickers":
        return "ambiguous: several tickers", level, fits, live
    said = "names the ticker" if tickers else "names no ticker"
    if not fits:
        return f"no match: {said}, no entry fits", level, fits, live
    return (f"likely: {said}, one entry fits" if len(fits) == 1 else f"ambiguous: {said}, several entries fit"), level, fits, live


def quantiles(values):
    values = sorted(values)
    return [round(values[int(q * (len(values) - 1))], 2) for q in (0, .25, .5, .75, 1)] if values else []


def main():
    items, trades = load(sys.argv[1:])
    name = lambda i: str(i.get("signalName") or i.get("title"))
    entries = sorted((i for i in items if i.get("eventType") == "entry" and seconds(i.get("occurredAt"))), key=lambda i: i["occurredAt"])
    posts = sorted((i for i in items if i.get("kind") == "source_observation" and seconds(i.get("occurredAt"))), key=lambda i: i["occurredAt"])
    known = {str(i.get("symbol")).upper() for i in entries + trades if i.get("symbol")}
    rows = [{"at": seconds(e["occurredAt"]), "contract": e.get("contract"), "trade": parse_contract(e), "signal": e.get("signalId"), "item": e} for e in entries]
    by_signal, by_family = DD(list), DD(list)
    family_of = {r["signal"]: family_word(name(r["item"])) for r in rows}
    for r in rows:
        by_signal[r["signal"]].append(r)
        by_family[family_of[r["signal"]]].append(r)
    start = rows[0]["at"]

    # 1. Exits ------------------------------------------------------------------
    kinds, outlines, results, by_caller, amounts, tie = DD(C), DD(C), DD(C), DD(C), DD(C), C()
    guess, repeats, tags_by_tier, tags_by_caller, average_near = C(), DD(int), DD(C), DD(C), C()
    first_week, link, closed, close_cards = C(), DD(C), DD(dict), DD(list)
    unmatched, matched_contracts = DD(set), DD(set)
    everyone = {(r["trade"]["ticker"], r["trade"]["strike"], r["trade"]["kind"], r["trade"]["date"]) for r in rows if r["trade"]}
    for p in posts:
        text, when, reason = clean(p.get("messagePreview")), seconds(p["occurredAt"]), str(p.get("reasonCode"))
        kind = message_kind(text)
        kinds["management" if reason == "management" else "other reason codes"][kind] += 1
        if reason != "management":
            continue
        outlines[kind][outline(text)] += 1
        family = family_of.get(p.get("signalId"))
        own = by_family.get(family, [])
        result, level, fits, live = match_exit(text, when, own, known, closed[family])
        group = kind.split(":")[0]
        if level == "full contract":
            tickers, *rest = read_trade(text, known, when)
            (matched_contracts if fits else unmatched)[name(p)].add((next(iter(tickers)), *rest))
        if group == "exit" and level == "full contract" and fits:
            before = closed[family].get(fits[0], 0)
            close_cards["gap"].append(when - before) if before else None
            closed[family][fits[0]] = when
        if group in COPYABLE or group == "milestone":
            results[group][result] += 1
            results[f"{group} | by kind: {kind}"][result.split(":")[0]] += 1
            by_caller[name(p)][f"{group}: {result.split(':')[0]}"] += 1
            amounts[group][amount(text)] += 1
            amounts[f"{group} | {name(p)}"][amount(text)] += 1
            if result.startswith("no match") and when - start < 7 * 86400:
                first_week[f"{group}: within 7 days of the first captured entry"] += 1
        if level == "full contract" and fits:
            repeats[(family, fits[0], group)] += 1
            matched = [r for r in own if r["contract"] == fits[0] and r["at"] <= when]
            ids = {r["signal"] for r in matched}
            link[group]["an entry has the message's own signalId" if p.get("signalId") in ids else "entries only under the Caller's other signalIds"] += 1
            tie["entries behind a certain match: " + ("one" if len(matched) == 1 else "more than one")] += 1
            found = [t for t, pattern in TAGS.items() if pattern.search(text)] or ["no tag"]
            for t in found:
                tags_by_tier[" and ".join(sorted({tier(name(r["item"])) for r in matched}))][t] += 1
                tags_by_caller[name(p)][t] += 1
            if group in COPYABLE:
                ticker = live[fits[0]]["ticker"]
                same = [c for c, t in live.items() if t["ticker"] == ticker]
                newest = next(r["contract"] for r in reversed(own) if r["at"] <= when and r["contract"] in live)
                guess["certain matches used as the test"] += 1
                guess["Caller had one live entry in that ticker"] += len(same) == 1
                guess["Caller had several live entries in that ticker"] += len(same) > 1
                guess["Caller had one live entry in total"] += len(live) == 1
                guess["Caller's newest entry is the right one"] += newest == fits[0]
        if group == "average":
            average_near["messages"] += 1
            average_near["whole contract named"] += level == "full contract"
            average_near["an entry in the same contract exists before it"] += bool(fits) and level == "full contract"
            average_near["an entry in the same contract within 5 min of it"] += any(abs(r["at"] - when) <= NEAR_AVERAGE and r["contract"] in fits for r in own)
    per_contract = DD(list)
    for (_, _, group), n in repeats.items():
        per_contract[group].append(n)

    # Does a repeat entry line up with an Average message for the same contract?
    average_posts = DD(list)
    for p in posts:
        text = clean(p.get("messagePreview"))
        if message_kind(text).startswith("average"):
            tickers, strike, option, _ = read_trade(text, known, seconds(p["occurredAt"]))
            average_posts[family_of.get(p.get("signalId"))].append((seconds(p["occurredAt"]), tickers, strike, option))
    repeat_entries, seen = C(), {}
    for r in rows:
        if not r["trade"]:
            continue
        key = (family_of[r["signal"]], r["contract"])
        if key in seen:
            t, near = r["trade"], [a for a in average_posts[family_of[r["signal"]]] if abs(a[0] - r["at"]) <= NEAR_AVERAGE]
            repeat_entries["repeat entries"] += 1
            repeat_entries["within 60 s of the last one"] += r["at"] - seen[key][0] <= NEAR_ENTRY
            repeat_entries["from the same signalId"] += seen[key][1] == r["signal"]
            repeat_entries["after the Caller had closed it"] += seen[key][0] < closed[key[0]].get(r["contract"], 0) < r["at"]
            repeat_entries["an Average message from the Caller within 5 min"] += bool(near)
            repeat_entries["an Average message for the same contract within 5 min"] += any(t["ticker"] in a[1] and a[2] in (None, t["strike"]) for a in near)
        seen[key] = (r["at"], r["signal"])

    # 2. Entries without a contract or price ------------------------------------
    bare_signals = {r["signal"] for r in rows if not r["contract"]}
    posts_by_signal = C(p.get("signalId") for p in posts)
    priced_times = sorted(r["at"] for r in rows if r["contract"])
    near_priced = lambda t: bisect.bisect_right(priced_times, t + NEAR_ENTRY) > bisect.bisect_left(priced_times, t - NEAR_ENTRY)
    bare = {}
    mask_ui = lambda s: re.sub(r"\b[A-Z]{2,6}\b", "<T>", re.sub(r"\d[\d.,:]*", "N", str(s)))[:120]
    trades_by_signal = DD(C)
    for t in trades:
        signal = t.get("alertSignal")
        signal = signal.get("name") if isinstance(signal, dict) else signal
        trades_by_signal[str(signal)[:60]][f"assetType={t.get('assetType')} contract={bool(t.get('optionSymbol') or t.get('strike'))}"] += 1
    for signal in bare_signals:
        own = by_signal[signal]
        at = [r["at"] for r in own]
        bare[name(own[0]["item"])] = {
            "entries": len(own), "with a contract": sum(bool(r["contract"]) for r in own), "messages from the same signal": posts_by_signal[signal],
            "states": dict(C(r["item"].get("state") for r in own)), "bots listed": sum(bool(r["item"].get("bots")) for r in own),
            "a contract entry from anyone within 60s": sum(map(near_priced, at)), "same 60s, times shifted one hour": sum(near_priced(t + 3600) for t in at),
            "under 60s after its own last entry": sum(b - a < 60 for a, b in zip(at, at[1:])), "bot reason codes": dict(C(str(b.get("reasonCode")) for r in own for b in r["item"].get("bots") or [])), "bots that traded": sum(bool(b.get("tradeId")) for r in own for b in r["item"].get("bots") or []),
            "days active": len({int((t + NEW_YORK_OFFSET) // 86400) for t in at}),
            "New York hour": dict(sorted(C(int((t + NEW_YORK_OFFSET) % 86400 // 3600) for t in at).items())),
            "summary text": dict(C(mask_ui(r["item"].get("summary")) for r in own).most_common(3)),
            "trades in /api/trades naming the signal": dict(trades_by_signal.get(name(own[0]["item"]), {})),
        }
    bot_fields = DD(C)
    def walk(value, path, into):
        if isinstance(value, dict):
            for k, v in value.items():
                walk(v, f"{path}.{k}" if path else k, into)
        else:
            into[f"{path}:{type(value).__name__}"] += 1
    for r in rows:
        for bot in r["item"].get("bots") or []:
            walk(bot, "", bot_fields["entries with a contract" if r["contract"] else "entries without a contract"])

    # 3. Risk -------------------------------------------------------------------
    names_of, signals_of, tier_facts = DD(set), DD(set), DD(lambda: DD(list))
    for r in rows:
        names_of[r["signal"]].add(name(r["item"]))
        signals_of[name(r["item"])].add(r["signal"])
        if r["trade"]:
            facts = tier_facts[tier(name(r["item"]))]
            facts["days to expiry"].append(max(0, (r["trade"]["expires"] - r["at"]) // 86400))
            if r["item"].get("alertPrice"):
                facts["price"].append(float(r["item"]["alertPrice"]))
    contracts_by_tier = DD(set)
    for r in rows:
        if r["contract"]:
            contracts_by_tier[(re.split(r" \u2014 ", name(r["item"]))[0], r["contract"], int(r["at"] // 86400))].add(tier(name(r["item"])))

    table = lambda t: {k: dict(v.most_common()) for k, v in sorted(t.items(), key=lambda p: (-sum(p[1].values()), p[0]))}
    print(json.dumps({
        "management_kinds": dict(kinds["management"].most_common()),
        "same_kinds_under_other_reason_codes": dict(kinds["other reason codes"].most_common()),
        "match": table(results), "match_by_caller": table(by_caller), "amount": table(amounts),
        "how_a_certain_match_is_linked": table(link), "seconds_between_close_messages_for_one_contract": quantiles(close_cards["gap"]),
        "close_messages_within_120s_of_another": sum(g <= SAME_CLOSE for g in close_cards["gap"]),
        "distinct_contracts_in_messages": {k: {"with an entry": len(matched_contracts[k]), "without": len(unmatched[k] - matched_contracts[k]), "without, but another Caller has an entry": len((unmatched[k] - matched_contracts[k]) & everyone)} for k in set(matched_contracts) | set(unmatched)},
        "no_match_early_in_the_capture": dict(first_week), "certain_match_detail": dict(tie),
        "messages_per_matched_contract_quantiles": {k: quantiles(v) for k, v in per_contract.items()},
        "if_the_contract_had_been_missing": dict(guess),
        "average_messages": dict(average_near), "repeat_entries": dict(repeat_entries),
        "contractless_signals": bare, "contract_but_no_price": dict(C(name(r["item"]) for r in rows if r["contract"] and not r["item"].get("alertPrice"))),
        "bot_fields": table(bot_fields), "trades_by_signal": table(trades_by_signal),
        "signal_ids_with_several_names": sum(len(v) > 1 for v in names_of.values()), "names_with_several_signal_ids": sum(len(v) > 1 for v in signals_of.values()),
        "names_sharing_a_signal_id": sorted(sorted(v) for v in names_of.values() if len(v) > 1),
        "tier_facts": {k: {f: {"n": len(v), "quantiles": quantiles(v)} for f, v in facts.items()} for k, facts in tier_facts.items()},
        "same_day_same_contract_in_several_tiers": sum(len(v) > 1 for v in contracts_by_tier.values()),
        "message_tags_by_tier_of_matched_entry": table(tags_by_tier), "message_tags_by_caller": table(tags_by_caller),
        "outlines": {k: dict(v.most_common(3)) for k, v in sorted(outlines.items(), key=lambda p: -sum(p[1].values()))},
    }, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
