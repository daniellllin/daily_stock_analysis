# -*- coding: utf-8 -*-
"""TW Chinese stock names from TWSE/TPEx open data replace Yahoo English names."""

import unittest
from unittest.mock import MagicMock, patch

from data_provider import tw_stock_names
from data_provider.yfinance_fetcher import YfinanceFetcher

# Captured at import, before the autouse conftest fixture swaps these out.
_REAL_LOAD = tw_stock_names._load
_REAL_INDEX_NAME = tw_stock_names._index_chinese_name


class ParseNameRowsTestCase(unittest.TestCase):
    def test_reads_twse_and_tpex_key_shapes(self) -> None:
        rows = [
            {"Code": "2330", "Name": "台積電"},
            {"SecuritiesCompanyCode": "3105", "CompanyName": "穩懋"},
            {"Code": "", "Name": "skip"},
            "not-a-row",
        ]
        self.assertEqual(tw_stock_names.parse_name_rows(rows), {"2330": "台積電", "3105": "穩懋"})
        self.assertEqual(tw_stock_names.parse_name_rows({"stat": "error"}), {})


class GetTwChineseNameTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tw_stock_names._reset_cache_for_tests()
        self.loads = []

        def fake_load(board):
            self.loads.append(board)
            return {"TW": {"1609": "大亞"}, "TWO": {"3105": "穩懋"}}[board]

        patcher = patch.object(tw_stock_names, "_load", side_effect=fake_load)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(tw_stock_names._reset_cache_for_tests)

    def test_resolves_by_board_and_loads_each_board_once(self) -> None:
        self.assertEqual(tw_stock_names.get_tw_chinese_name("1609.tw"), "大亞")
        self.assertEqual(tw_stock_names.get_tw_chinese_name("1609.TW"), "大亞")
        self.assertEqual(tw_stock_names.get_tw_chinese_name("3105.TWO"), "穩懋")
        self.assertIsNone(tw_stock_names.get_tw_chinese_name("9999.TW"))
        self.assertEqual(self.loads, ["TW", "TWO"])

    def test_non_tw_codes_never_load(self) -> None:
        for code in ("AAPL", "600519", "7203.T", "0700.HK", ""):
            self.assertIsNone(tw_stock_names.get_tw_chinese_name(code))
        self.assertEqual(self.loads, [])


class StockIndexFallbackTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tw_stock_names._reset_cache_for_tests()
        self.addCleanup(tw_stock_names._reset_cache_for_tests)

    def test_uses_stock_index_when_live_feed_is_unavailable(self) -> None:
        # TPEx timed out (empty table): the bundled index still gives 穩懋, not Yahoo English.
        with patch.object(tw_stock_names, "_load", return_value={}), patch.object(
            tw_stock_names, "_index_chinese_name", side_effect=_REAL_INDEX_NAME
        ), patch(
            "src.data.stock_index_loader.get_index_stock_name",
            side_effect=lambda code: {"3105.TWO": "穩懋"}.get(code),
        ):
            self.assertEqual(tw_stock_names.get_tw_chinese_name("3105.TWO"), "穩懋")
            self.assertIsNone(tw_stock_names.get_tw_chinese_name("9999.TWO"))

    def test_live_feed_wins_over_stock_index(self) -> None:
        with patch.object(tw_stock_names, "_load", return_value={"3105": "穩懋半導體"}), patch.object(
            tw_stock_names, "_index_chinese_name", side_effect=_REAL_INDEX_NAME
        ), patch("src.data.stock_index_loader.get_index_stock_name", return_value="穩懋") as index:
            self.assertEqual(tw_stock_names.get_tw_chinese_name("3105.TWO"), "穩懋半導體")
        index.assert_not_called()

    def test_ignores_non_chinese_index_names_and_index_errors(self) -> None:
        with patch(
            "src.data.stock_index_loader.get_index_stock_name", return_value="WIN SEMICONDUCTORS CORP"
        ):
            self.assertIsNone(_REAL_INDEX_NAME("3105.TWO"))
        with patch("src.data.stock_index_loader.get_index_stock_name", side_effect=ValueError("bad index")):
            self.assertIsNone(_REAL_INDEX_NAME("3105.TWO"))

    def test_bundled_index_carries_tpex_chinese_names(self) -> None:
        self.assertEqual(_REAL_INDEX_NAME("3105.TWO"), "穩懋")


class LoadFailOpenTestCase(unittest.TestCase):
    def test_network_error_returns_empty_table(self) -> None:
        with patch.object(tw_stock_names.requests, "get", side_effect=OSError("blocked")):
            self.assertEqual(_REAL_LOAD("TW"), {})

    def test_parses_live_shaped_payload(self) -> None:
        response = MagicMock()
        response.json.return_value = [{"Code": "2330", "Name": "台積電"}]
        with patch.object(tw_stock_names.requests, "get", return_value=response) as get:
            self.assertEqual(_REAL_LOAD("TW"), {"2330": "台積電"})
        self.assertIn("openapi.twse.com.tw", get.call_args.args[0])


class YfinanceTwNameTestCase(unittest.TestCase):
    def test_get_stock_name_prefers_chinese_for_tw_and_keeps_us_english(self) -> None:
        fetcher = YfinanceFetcher()
        with patch.object(tw_stock_names, "_load", return_value={"1609": "大亞"}), patch(
            "yfinance.Ticker"
        ) as ticker:
            ticker.return_value = MagicMock(info={"shortName": "Apple Inc.", "longName": "Apple Inc."})
            self.assertEqual(fetcher.get_stock_name("1609.TW"), "大亞")
            self.assertEqual(fetcher.get_stock_name("AAPL"), "Apple Inc.")

    def test_get_stock_name_falls_back_to_yahoo_when_lookup_misses(self) -> None:
        fetcher = YfinanceFetcher()
        with patch("yfinance.Ticker") as ticker:
            ticker.return_value = MagicMock(info={"shortName": "TA YA ELECTRONIC WIRE & CABLE"})
            self.assertEqual(fetcher.get_stock_name("1609.TW"), "TA YA ELECTRONIC WIRE & CABLE")

    def test_realtime_quote_uses_chinese_name_for_tw_only(self) -> None:
        import pandas as pd
        from types import SimpleNamespace

        def make_ticker(english):
            ticker = MagicMock()
            ticker.fast_info = SimpleNamespace(
                last_price=60.0, previous_close=59.0, open=59.5, day_high=61.0, day_low=58.5,
                last_volume=1000, market_cap=1e9,
            )
            ticker.info = {"shortName": english, "longName": english}
            ticker.history.return_value = pd.DataFrame(
                {"Open": [59, 59.5], "High": [60, 61], "Low": [58, 58.5], "Close": [59, 60], "Volume": [900, 1000]},
                index=pd.to_datetime(["2026-12-21", "2026-12-22"]),
            )
            return ticker

        with patch.object(tw_stock_names, "_load", return_value={"1609": "大亞"}):
            with patch("yfinance.Ticker", return_value=make_ticker("TA YA ELECTRONIC WIRE & CABLE")):
                self.assertEqual(YfinanceFetcher().get_realtime_quote("1609.TW").name, "大亞")
            with patch("yfinance.Ticker", return_value=make_ticker("NVIDIA Corporation")):
                self.assertEqual(YfinanceFetcher().get_realtime_quote("NVDA").name, "NVIDIA Corporation")


if __name__ == "__main__":
    unittest.main()
