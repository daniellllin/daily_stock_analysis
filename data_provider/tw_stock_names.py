# -*- coding: utf-8 -*-
"""Taiwan stock Chinese short names from TWSE / TPEx open data.

Yahoo Finance only returns English names for ``.TW`` / ``.TWO`` symbols (for
example ``TA YA ELECTRONIC WIRE & CABLE``). This module loads the official
Chinese short names (如「大亞」「台積電」) once per process:

  - 上市 TWSE: https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL
  - 上櫃 TPEx: https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes

Both are government open data (OGDL v1), need no key, and list every traded
security including ETFs. When a feed is unreachable (TPEx often times out from
CI runners) or lacks the code, the bundled stock index
(``stocks.index.json``, which carries TWSE/TPEx Chinese names) is used
instead. Fail-open: with neither source the caller keeps its existing name.
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Dict, Optional

import requests

logger = logging.getLogger(__name__)

_TWSE_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"
_TPEX_URL = "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes"
_TIMEOUT_SECONDS = 10
_UA = "Mozilla/5.0 (compatible; daily-stock-analysis)"

# Key names differ between the two feeds; read whichever is present.
_CODE_KEYS = ("Code", "SecuritiesCompanyCode", "證券代號", "公司代號")
_NAME_KEYS = ("Name", "CompanyName", "證券名稱", "公司簡稱")

_lock = threading.Lock()
_tables: Dict[str, Dict[str, str]] = {}


def _first_text(row: Dict[str, Any], keys: tuple) -> str:
    for key in keys:
        value = row.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def parse_name_rows(rows: Any) -> Dict[str, str]:
    """Build ``{base_code: chinese_name}`` from an open-data JSON array."""
    table: Dict[str, str] = {}
    if not isinstance(rows, list):
        return table
    for row in rows:
        if not isinstance(row, dict):
            continue
        code = _first_text(row, _CODE_KEYS)
        name = _first_text(row, _NAME_KEYS)
        if code and name:
            table[code.upper()] = name
    return table


def _load(board: str) -> Dict[str, str]:
    url = _TWSE_URL if board == "TW" else _TPEX_URL
    try:
        response = requests.get(
            url, headers={"User-Agent": _UA, "Accept": "application/json"}, timeout=_TIMEOUT_SECONDS
        )
        response.raise_for_status()
        table = parse_name_rows(response.json())
    except Exception as exc:  # fail-open: keep the caller's existing name
        logger.warning("[tw-names] %s name list unavailable, keeping Yahoo names: %s", board, exc)
        return {}
    if not table:
        logger.warning("[tw-names] %s name list empty or unrecognized, keeping Yahoo names", board)
    else:
        logger.info("[tw-names] loaded %d %s Chinese names", len(table), board)
    return table


def get_tw_chinese_name(stock_code: str) -> Optional[str]:
    """Return the Chinese short name for ``2330.TW`` / ``3105.TWO``, else None."""
    code = (stock_code or "").strip().upper()
    base, dot, suffix = code.rpartition(".")
    if not dot or suffix not in ("TW", "TWO") or not base:
        return None
    with _lock:
        if suffix not in _tables:
            _tables[suffix] = _load(suffix)
        table = _tables[suffix]
    return table.get(base) or _index_chinese_name(code)


def _index_chinese_name(code: str) -> Optional[str]:
    """Chinese name from the bundled stock index, used when the live feed misses."""
    try:
        from src.data.stock_index_loader import get_index_stock_name

        name = get_index_stock_name(code)
    except Exception as exc:  # fail-open: keep the caller's existing name
        logger.debug("[tw-names] stock index lookup failed for %s: %s", code, exc)
        return None
    if name and any("\u4e00" <= ch <= "\u9fff" for ch in name):
        return name
    return None


def _reset_cache_for_tests() -> None:
    with _lock:
        _tables.clear()
