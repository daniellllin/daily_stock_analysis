# -*- coding: utf-8 -*-
"""Multi-market reports group stocks by market (STOCK_LIST order), score high first inside."""

import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

for optional_module in ("litellm", "json_repair"):
    try:
        __import__(optional_module)
    except ModuleNotFoundError:
        sys.modules[optional_module] = mock.MagicMock()

from src.analyzer import AnalysisResult
from src.config import Config
from src.notification import NotificationService, sort_results_by_market


def _result(code: str, score: int) -> AnalysisResult:
    return AnalysisResult(
        code=code,
        name=code,
        sentiment_score=score,
        trend_prediction="震荡",
        operation_advice="观望",
        analysis_summary=f"{code} summary",
        report_language="zh",
    )


MIXED = [_result("NVDA", 80), _result("2330.TW", 60), _result("AAPL", 40), _result("3105.TWO", 70)]


class SortResultsByMarketTestCase(unittest.TestCase):
    def test_groups_by_stock_list_market_order_then_score(self) -> None:
        ordered = sort_results_by_market(MIXED, ["2330.TW", "AAPL", "3105.TWO", "NVDA"])
        self.assertEqual([r.code for r in ordered], ["3105.TWO", "2330.TW", "NVDA", "AAPL"])

    def test_stock_list_order_decides_market_order(self) -> None:
        ordered = sort_results_by_market(MIXED, ["AAPL", "2330.TW"])
        self.assertEqual([r.code for r in ordered], ["NVDA", "AAPL", "3105.TWO", "2330.TW"])

    def test_single_market_keeps_score_order(self) -> None:
        results = [_result("AAPL", 10), _result("NVDA", 90), _result("V", 50)]
        self.assertEqual([r.code for r in sort_results_by_market(results, None)], ["NVDA", "V", "AAPL"])


class DashboardMarketHeadingsTestCase(unittest.TestCase):
    @mock.patch("src.notification.get_config")
    def test_dashboard_adds_market_headings_for_mixed_markets(self, mock_get_config) -> None:
        mock_get_config.return_value = Config(stock_list=["2330.TW", "3105.TWO", "NVDA", "AAPL"])
        report = NotificationService().generate_dashboard_report(MIXED)

        tw_summary = report.index("**🇹🇼 台股**")
        us_summary = report.index("**🇺🇸 美股**")
        self.assertLess(tw_summary, report.index("(3105.TWO)**"))
        self.assertLess(report.index("(2330.TW)**"), us_summary)
        self.assertLess(us_summary, report.index("(NVDA)**"))
        self.assertIn("# 🇹🇼 台股", report)
        self.assertIn("# 🇺🇸 美股", report)

    @mock.patch("src.notification.get_config")
    def test_dashboard_has_no_market_headings_for_single_market(self, mock_get_config) -> None:
        mock_get_config.return_value = Config(stock_list=["AAPL", "NVDA"])
        report = NotificationService().generate_dashboard_report([_result("AAPL", 10), _result("NVDA", 90)])

        self.assertNotIn("🇺🇸", report)
        self.assertLess(report.index("(NVDA)**"), report.index("(AAPL)**"))


if __name__ == "__main__":
    unittest.main()
