#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Refresh ``scripts/stock_index_seeds/stock_list_tw.csv`` from TWSE / TPEx open data.

The seed feeds the Web stock autocomplete (``generate_index_from_csv.py --tw-only``)
so typing ``2330`` or ``台積電`` suggests ``2330.TW``. Only common stocks (4-digit
codes) and ETFs (``00xx``) are kept; warrants and bonds are dropped.

Usage:
    python scripts/fetch_tw_stock_list.py
    python scripts/generate_index_from_csv.py --tw-only
"""

from __future__ import annotations

import csv
import re
import sys
from pathlib import Path
from typing import Dict, List

import requests

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from data_provider.tw_stock_names import _TPEX_URL, _TWSE_URL, _UA, parse_name_rows  # noqa: E402

SEED_PATH = REPO_ROOT / "scripts" / "stock_index_seeds" / "stock_list_tw.csv"
_TRADABLE_CODE = re.compile(r"^(\d{4}|00\d{2,4}[A-Z]?)$")


def fetch_board(url: str) -> Dict[str, str]:
    response = requests.get(url, headers={"User-Agent": _UA, "Accept": "application/json"}, timeout=30)
    response.raise_for_status()
    return parse_name_rows(response.json())


def build_rows(twse: Dict[str, str], tpex: Dict[str, str]) -> List[Dict[str, str]]:
    rows: List[Dict[str, str]] = []
    for suffix, table in (("TW", twse), ("TWO", tpex)):
        for code, name in sorted(table.items()):
            if not _TRADABLE_CODE.match(code):
                continue
            symbol = f"{code}.{suffix}"
            rows.append({"ts_code": symbol, "symbol": symbol, "name": name, "enname": "", "aliases": code})
    return rows


def main() -> int:
    twse = fetch_board(_TWSE_URL)
    tpex = fetch_board(_TPEX_URL)
    if not twse or not tpex:
        print("TWSE or TPEx list is empty; seed not updated", file=sys.stderr)
        return 1
    rows = build_rows(twse, tpex)
    with open(SEED_PATH, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=["ts_code", "symbol", "name", "enname", "aliases"])
        writer.writeheader()
        writer.writerows(rows)
    print(f"Wrote {len(rows)} TW rows to {SEED_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
