# -*- coding: utf-8 -*-
"""ANALYSIS_MARKETS filters the watchlist by market; the daily workflow splits TW / US runs."""

import os
import re
import sys
import tomllib
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import yaml

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import main
from src.config import Config

ROOT_DIR = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = ROOT_DIR / ".github/workflows/00-daily-analysis.yml"
WORKER_DIR = ROOT_DIR / "scripts/cloudflare-dispatch-worker"
TW_CRON = "23 9 * * 1-5"
US_CRON = "23 22 * * 1-5"
# Cloudflare cron counts 1 = Sunday, so the Worker uses day names instead of 1-5.
CF_TW_CRON = "23 9 * * MON-FRI"
CF_US_CRON = "23 22 * * MON-FRI"


class ParseAnalysisMarketsTestCase(unittest.TestCase):
    def test_parses_valid_tokens_and_ignores_invalid(self) -> None:
        self.assertEqual(Config._parse_analysis_markets(" TW, us ,tw,xx"), ["tw", "us"])
        self.assertEqual(Config._parse_analysis_markets(""), [])
        self.assertEqual(Config._parse_analysis_markets(None), [])


class FilterCodesByMarketsTestCase(unittest.TestCase):
    CODES = ["2330.TW", "AAPL", "3105.TWO", "NVDA"]

    def test_keeps_matching_codes_and_aligned_targets(self) -> None:
        codes, targets = main._filter_codes_by_markets(self.CODES, ["t1", "t2", "t3", "t4"], ["tw"])
        self.assertEqual(codes, ["2330.TW", "3105.TWO"])
        self.assertEqual(targets, ["t1", "t3"])

    def test_none_targets_stay_none(self) -> None:
        codes, targets = main._filter_codes_by_markets(self.CODES, None, ["us"])
        self.assertEqual(codes, ["AAPL", "NVDA"])
        self.assertIsNone(targets)

    def test_misaligned_targets_raise(self) -> None:
        with self.assertRaises(ValueError):
            main._filter_codes_by_markets(self.CODES, ["t1"], ["us"])

    def test_run_skips_when_no_stock_matches_and_no_market_review(self) -> None:
        config = SimpleNamespace(
            analysis_markets=["us"],
            stock_list=["2330.TW"],
            market_review_enabled=False,
            backtest_enabled=False,
        )
        args = SimpleNamespace(portfolio=None, no_market_review=True, dry_run=False)
        with patch.object(main, "_refresh_stock_index_cache_for_analysis"), patch.object(
            main, "_compute_trading_day_filter", side_effect=AssertionError("must not reach trading-day filter")
        ):
            self.assertTrue(main.run_full_analysis(config, args, ["2330.TW"], refresh_watchlist=False))


class DailyWorkflowMarketSplitTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.workflow = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))
        steps = self.workflow["jobs"]["analyze"]["steps"]
        self.env = next(step for step in steps if step.get("name") == "执行股票分析")["env"]

    def test_schedule_has_tw_and_us_crons(self) -> None:
        triggers = self.workflow.get("on", self.workflow.get(True))
        crons = [item["cron"] for item in triggers["schedule"]]
        self.assertEqual(crons, [TW_CRON, US_CRON])

    def test_each_cron_maps_to_its_market(self) -> None:
        for key in ("ANALYSIS_MARKETS", "MARKET_REVIEW_REGION"):
            expr = self.env[key]
            self.assertIn(f"github.event.schedule == '{TW_CRON}' && 'tw'", expr, key)
            self.assertIn(f"github.event.schedule == '{US_CRON}' && 'us'", expr, key)

    def test_dispatch_input_markets_overrides_schedule(self) -> None:
        triggers = self.workflow.get("on", self.workflow.get(True))
        markets_input = triggers["workflow_dispatch"]["inputs"]["markets"]
        self.assertEqual(markets_input["options"], ["all", "tw", "us"])
        self.assertEqual(markets_input["default"], "all")
        for key in ("ANALYSIS_MARKETS", "MARKET_REVIEW_REGION"):
            expr = self.env[key]
            self.assertTrue(
                expr.startswith(
                    "${{ (github.event.inputs.markets == 'tw' || github.event.inputs.markets == 'us')"
                    " && github.event.inputs.markets ||"
                ),
                key,
            )


class DispatchWorkerContractTestCase(unittest.TestCase):
    def test_worker_crons_match_wrangler_and_workflow_markets(self) -> None:
        wrangler = tomllib.loads((WORKER_DIR / "wrangler.toml").read_text(encoding="utf-8"))
        worker_js = (WORKER_DIR / "worker.js").read_text(encoding="utf-8")
        cron_markets = dict(re.findall(r'"([^"]+)":\s*"(tw|us)"', worker_js))

        self.assertEqual(wrangler["triggers"]["crons"], [CF_TW_CRON, CF_US_CRON])
        self.assertEqual(cron_markets, {CF_TW_CRON.lower(): "tw", CF_US_CRON.lower(): "us"})
        # Same UTC minute/hour as the GitHub schedule it replaces.
        self.assertEqual(CF_TW_CRON.split()[:2], TW_CRON.split()[:2])
        self.assertEqual(CF_US_CRON.split()[:2], US_CRON.split()[:2])
        self.assertNotRegex(" ".join(wrangler["triggers"]["crons"]), r"\* \d-\d")
        self.assertEqual(wrangler["vars"]["GITHUB_WORKFLOW"], WORKFLOW_PATH.name)
        self.assertIn('inputs: { mode: "full", markets: market }', worker_js)


if __name__ == "__main__":
    unittest.main()
