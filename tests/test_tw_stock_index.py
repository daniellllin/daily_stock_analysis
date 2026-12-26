# -*- coding: utf-8 -*-
"""Taiwan rows in the Web stock autocomplete index."""

import csv
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / 'scripts'))

from fetch_tw_stock_list import build_rows  # noqa: E402
from generate_index_from_csv import (  # noqa: E402
    determine_market,
    extract_symbol_from_ts_code,
    parse_stock_row,
    run_tw_only,
)

REPO_ROOT = Path(__file__).parent.parent
SEED_PATH = REPO_ROOT / 'scripts' / 'stock_index_seeds' / 'stock_list_tw.csv'
WEB_INDEX_PATH = REPO_ROOT / 'apps' / 'dsa-web' / 'public' / 'stocks.index.json'


def test_tw_suffixes_map_to_tw_market_and_keep_suffix():
    assert determine_market('2330.TW') == 'TW'
    assert determine_market('3105.TWO') == 'TW'
    assert extract_symbol_from_ts_code('2330.TW', 'TW') == '2330.TW'
    row = {'ts_code': '2330.TW', 'symbol': '2330.TW', 'name': '台積電', 'enname': '', 'aliases': '2330'}
    parsed = parse_stock_row(row, 'TW')
    assert parsed == {'ts_code': '2330.TW', 'symbol': '2330.TW', 'name': '台積電', 'market': 'TW', 'aliases': ['2330']}


def test_build_rows_keeps_stocks_and_etfs_only():
    rows = build_rows(
        {'2330': '台積電', '0050': '元大台灣50', '00631L': '元大台灣50正2', '030001': '某權證'},
        {'3105': '穩懋', '31051': '某可轉債'},
    )
    assert [r['ts_code'] for r in rows] == ['0050.TW', '00631L.TW', '2330.TW', '3105.TWO']
    assert rows[-1]['aliases'] == '3105'


def _row(code, market, name='x'):
    return [code, code, name, 'x', 'x', [], market, 'stock', True, 100]


def test_run_tw_only_replaces_tw_rows_and_keeps_others(tmp_path):
    output = tmp_path / 'stocks.index.json'
    existing = [_row(f'{i:06d}.SZ', 'CN') for i in range(120)] + [_row('9999.TW', 'TW', 'old')]
    output.write_text(json.dumps(existing, ensure_ascii=False), encoding='utf-8')
    seed = tmp_path / 'stock_list_tw.csv'
    with open(seed, 'w', encoding='utf-8', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=['ts_code', 'symbol', 'name', 'enname', 'aliases'])
        writer.writeheader()
        writer.writerow({'ts_code': '2330.TW', 'symbol': '2330.TW', 'name': '台積電', 'enname': '', 'aliases': '2330'})

    merged = run_tw_only(output, seed_path=seed)

    written = json.loads(output.read_text(encoding='utf-8'))
    assert written == merged
    assert [item[0] for item in written if item[6] == 'TW'] == ['2330.TW']
    assert sum(1 for item in written if item[6] == 'CN') == 120
    tw = next(item for item in written if item[6] == 'TW')
    assert tw[2] == '台積電' and tw[5] == ['2330']


@pytest.mark.skipif(not SEED_PATH.exists(), reason='TW seed not generated')
def test_bundled_index_contains_the_tw_seed():
    with open(SEED_PATH, encoding='utf-8-sig') as f:
        seed_codes = {row['ts_code'] for row in csv.DictReader(f)}
    index = json.loads(WEB_INDEX_PATH.read_text(encoding='utf-8'))
    index_codes = {item[0] for item in index if item[6] == 'TW'}
    assert '2330.TW' in seed_codes
    assert index_codes == seed_codes
