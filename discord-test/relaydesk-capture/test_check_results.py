"""Invented Callers, contracts and prices only."""
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
FEED, RISKY, QUIET, TEST = "feed-1", "feed-2", "feed-3", "feed-4"
NAMES = {FEED: "Invented Alpha", RISKY: "Invented Alpha \u2014 High Risk", QUIET: "Madeup Beta", TEST: "Invented Alpha (Testing)"}


def entry(n, day, contract, price, feed=FEED, time="15:00:00"):
    return {"id": f"e{n}", "alertId": f"a{n}", "kind": "signal", "eventType": "entry", "signalId": feed, "signalName": NAMES[feed],
            "occurredAt": f"2026-12-{day:02}T{time}.000Z", "symbol": contract.split()[0] if contract else None, "contract": contract, "alertPrice": price}


def post(n, day, text, feed=FEED, time="16:00:00", reason="management"):
    return {"id": f"p{n}", "kind": "source_observation", "eventType": "source_message", "signalId": feed, "title": "Existing position message",
            "occurredAt": f"2026-12-{day:02}T{time}.000Z", "reasonCode": reason, "messagePreview": text}


ITEMS = [
    # Closed by a trim card and a sold-all card seconds apart: counted once, a win.
    entry(1, 1, "SPY 2026-12-04 500 CALL", "1.00"),
    post(1, 1, "\u2702\ufe0f TRIM +25% \u2014 SPY 500C \u00b7 Dec 4\nSold 2 of 10 \u00b7 avg $1.25 \u00b7 8 still running\n2 \u00d7 $1.25 +25%"),
    post(2, 2, "\u2702\ufe0f TRIM +45% \u2014 SPY 500C \u00b7 Dec 4\nSold 10 of 10 \u00b7 avg $1.45 \u00b7 position closed\n2 \u00d7 $1.25 +25%\n8 \u00d7 $1.50 +50%"),
    post(3, 2, "\U0001f3c1 SOLD ALL +45% \u2014 SPY 500C \u00b7 Dec 4\nFully out of SPY Dec 4 '26 500 C.\nEntry \u2192 Avg exit\n$1.00 \u2192 $1.45", time="16:00:10"),
    # The risky feed's callout, averaged, then sold at a loss on the main feed.
    entry(2, 3, "QQQ 2026-12-11 400 PUT", "2.00", RISKY),
    post(4, 3, "\u2795 AVERAGING DOWN \u2014 QQQ 400P \u00b7 Dec 11\nAveraging down on QQQ Dec 11 '26 400 P\nAdded 5 @ $1.00\nAverage $2.00 \u2192 $1.50 \u00b7 5 \u2192 10 contracts"),
    post(5, 4, "\U0001f3c1 SOLD ALL -20% \u2014 QQQ 400P \u00b7 Dec 11\nFully out of QQQ Dec 11 '26 400 P.\nEntry \u2192 Avg exit\n$1.50 \u2192 $1.20"),
    # Expired after one trim, and expired with nothing posted but a recap.
    entry(3, 7, "TSLA 2026-12-08 300 CALL", "1.00"),
    post(6, 7, "\u2702\ufe0f TRIM +25% \u2014 TSLA 300C \u00b7 Dec 8\nSold 1 of 5 @ $1.25 \u00b7 4 still running."),
    entry(4, 7, "AMD 2026-12-08 200 CALL", "0.50"),
    post(7, 8, "AMD 200C expired\nPeak +30%", reason="expiration_recap", time="21:30:00"),
    # A second entry while open, no entry price, and one still open.
    entry(5, 9, "META 2027-02-19 700 CALL", "3.00"),
    entry(6, 9, "META 2027-02-19 700 CALL", "2.50", time="15:30:00"),
    entry(7, 9, "NVDA 2026-12-10 150 CALL", None),
    # Another Caller, closed in their own words without a price.
    entry(8, 9, "IWM 2026-12-18 220 PUT", "1.10", QUIET),
    post(8, 10, "Closed IWM", QUIET),
    entry(9, 9, "SPY 2026-12-10 500 CALL", "1.00", TEST),
    entry(10, 9, None, None, QUIET),
]


class ResultsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as file:
            for item in ITEMS:
                file.write(json.dumps({"kind": "activity_item", "item": item}) + "\n")
        with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as closes:
            closes.write("TSLA,2026-12-08,301.50\nAMD,2026-12-08,150\n")
        try:
            run = subprocess.run([sys.executable, os.path.join(HERE, "check_results.py"), "--closes", closes.name, file.name], capture_output=True, text=True)
        finally:
            os.unlink(file.name)
            os.unlink(closes.name)
        if run.returncode:
            raise AssertionError(run.stderr)
        cls.output, cls.report = run.stdout, json.loads(run.stdout)

    def test_every_callout_has_one_outcome(self):
        self.assertEqual(self.report["all_callouts"], {
            "callouts": 7, "counted": 2, "expired, partly sold before": 1, "expired, no sale posted": 1, "still open": 1,
            "no entry price": 1, "closed, no price stated": 1, "counted ones": {"win": 1, "loss": 1}})

    def test_test_feeds_and_entries_without_a_contract_are_left_out(self):
        self.assertEqual(self.report["left_out"], {"entries from a test feed": 1, "entries with no contract": 1})

    def test_the_card_arithmetic_is_checked(self):
        checks = self.report["do_the_cards_add_up"]
        self.assertEqual(checks["trim card: its average is the average of those sales"], 2)
        self.assertEqual(checks["sold-all card: % fits entry and exit"], 2)
        self.assertEqual(checks["sold-all card after a closing trim card: same average"], 1)
        self.assertEqual(checks["sold-all card: entry differs, and there was an average"], 1)

    def test_a_second_entry_while_open_is_not_a_new_callout(self):
        self.assertEqual(self.report["repeats"]["second entry while open"], 1)
        self.assertEqual(self.report["repeats"]["second entry while open, other price"], 1)

    def test_a_recap_is_tied_to_its_callout(self):
        self.assertEqual(self.report["expiration_recaps"]["callout named in a recap: expired, no sale posted"], 1)
        self.assertEqual(self.report["expiration_recaps"]["says 'peak'"], 1)

    def test_a_percentage_a_strike_or_a_time_is_not_a_price(self):
        sys.path.insert(0, HERE)
        from check_results import stated_price
        for text in ("sold half at 50%", "closed at 500C", "out at 10:30", "closed at 3pm", "sold 1/2 at 12/18"):
            self.assertIsNone(stated_price(text)[1], text)
        for text, price in (("sold half at 1.5", 1.5), ("closed @ $2,450.50", 2450.5), ("Value: .85", 0.85), ("1.20 - 1.80 50%", 1.8)):
            self.assertEqual(stated_price(text)[1], price, text)

    def test_the_three_ways_to_count_unsold_contracts(self):
        found = self.report["methods"]["everyone"]
        self.assertEqual((found["unsold left out"]["win"], found["unsold left out"]["loss"]), (1, 1))
        # TSLA: 1 of 5 sold at 1.25, the rest worthless is -75%. AMD was never sold.
        self.assertEqual((found["unsold counts as zero"]["win"], found["unsold counts as zero"]["loss"]), (1, 3))
        # TSLA closed 1.50 above the strike: (1.25 + 4 * 1.50) / 5 is +45%.
        self.assertEqual((found["unsold valued at expiration"]["win"], found["unsold valued at expiration"]["loss"]), (2, 2))
        self.assertEqual(self.report["expiry"]["closing prices needed (stock and day)"], 2)

    def test_index_callouts_are_counted_per_caller(self):
        sys.path.insert(0, HERE)
        from check_results import expiry_counts
        from check_management import seconds
        def expired(ticker, date):
            return {"price": 1.0, "closed": None, "sold": None, "trims": 0, "trade": {"ticker": ticker}, "expires": seconds(f"{date}T23:59:59Z")}
        found = expiry_counts([expired("SPXW", "2026-12-08"), expired("SPX", "2026-12-18"), expired("TSLA", "2026-12-08"), expired("TSLA", "2026-12-08")], seconds("2026-12-29T00:00:00Z"))
        self.assertEqual((found["expired callouts"], found["closing prices needed (stock and day)"], found["on an index"]), (4, 3, 2))
        self.assertEqual(found["on an index, monthly date, could settle on the opening value"], 1)
        self.assertEqual(self.report["expiry_by_caller"]["Caller 1"], self.report["expiry"])
        self.assertEqual(self.report["expiry_by_caller"]["Caller 2"]["expired callouts"], 0)

    def test_the_value_at_expiration(self):
        sys.path.insert(0, HERE)
        from check_results import value_at_expiration
        from check_management import seconds
        value = lambda ticker, kind, date, close: value_at_expiration({"trade": {"ticker": ticker, "kind": kind, "strike": 100.0}, "expires": seconds(f"{date}T23:59:59Z")}, {(ticker, date): close})
        self.assertEqual(value("XYZ", "C", "2026-12-08", 103), 3)
        self.assertEqual(value("XYZ", "P", "2026-12-08", 103), 0)
        self.assertEqual(value("XYZ", "P", "2026-12-08", 97.5), 2.5)
        self.assertIsNone(value("SPX", "C", "2026-12-18", 103), "a monthly index contract can settle on the opening value")
        self.assertEqual(value("SPX", "C", "2026-12-16", 103), 3)

    def test_a_percentage_counts_only_when_its_direction_is_clear(self):
        sys.path.insert(0, HERE)
        from check_results import stated_percent
        for text, percent in (("closed +40%", 40), ("out, down 20%", -20), ("closed up 35%", 35), ("closed for -15%", -15), ("closed 50%", None), ("+40%, sold 50%", None)):
            self.assertEqual(stated_percent(text), percent, text)

    def test_nothing_private_is_printed(self):
        for secret in ("Alpha", "Beta", "alpha", "beta", "feed-", "SPY", "QQQ", "IWM", "1.45"):
            self.assertNotIn(secret, self.output)


if __name__ == "__main__":
    unittest.main()
