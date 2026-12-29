#!/usr/bin/env python3
"""On trim cards, is "Sold X of Y" a running total or the size of the latest sale?

Read-only, no network, writes nothing. Prints counts only; never names, contracts, prices, ids or message text.
Needs check_management.py and check_exit_match.py in the same folder.

usage: check_trim_counts.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import collections, json, re, sys

sys.dont_write_bytecode = True
from check_exit_match import SOLD_OF, message_kind
from check_management import clean, family_word, load, read_trade, seconds

STILL_RUNNING = re.compile(r"\b(\d+)\s+still\s+running\b", re.I)
CARDS = ("trim: TRIM card, sold X of Y", "exit: TRIM card that closes the position")


def main():
    items, trades = load(sys.argv[1:])
    known = {str(i.get("symbol")).upper() for i in items + trades if i.get("symbol")}
    posts = sorted((i for i in items if i.get("kind") == "source_observation" and i.get("reasonCode") == "management"), key=lambda i: i["occurredAt"])
    one_card, next_card, last = collections.Counter(), collections.Counter(), {}
    for post in posts:
        text = clean(post.get("messagePreview"))
        if message_kind(text) not in CARDS:
            continue
        sold, size = map(int, SOLD_OF.search(text).groups()) if SOLD_OF.search(text) else (None, None)
        left = STILL_RUNNING.search(text)
        left = int(left.group(1)) if left else None
        if sold is None:
            continue
        one_card["no 'still running' count" if left is None else "still running = Y - X" if left == size - sold else "still running is something else"] += 1
        tickers, *rest = read_trade(text, known, seconds(post["occurredAt"]))
        if len(tickers) != 1 or None in rest:
            continue
        key = (family_word(str(post.get("signalName") or post.get("title"))), next(iter(tickers)), *rest)
        if key in last:
            before_sold, before_size, before_left = last[key]
            if size == before_size:
                next_card["same Y, X went up: running total" if sold > before_sold else "same Y, X unchanged" if sold == before_sold else "same Y, X went down"] += 1
            elif before_left is not None and size == before_left:
                next_card["Y = what was left last time: size of the latest sale"] += 1
            else:
                next_card["Y grew: more was bought" if size > before_size else "Y shrank to something else"] += 1
        last[key] = (sold, size, left)
    print(json.dumps({"within_one_card": dict(one_card.most_common()), "against_the_last_card_for_the_contract": dict(next_card.most_common())}, indent=1))


if __name__ == "__main__":
    main()
