"""全市场大盘云图数据源适配器（S&P 500 / Nasdaq 100 / Dow 30 / 全美股 / ETF + 行业迷你走势）。"""

from __future__ import annotations

import logging
from typing import Any

from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.models import HeatmapItemModel, HeatmapSparklineItemModel

logger = logging.getLogger("openview.market_map")

TV_AMERICA_SCAN_URL = "https://scanner.tradingview.com/america/scan"
YAHOO_SPARK_URL = "https://query1.finance.yahoo.com/v8/finance/spark"
_TV_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "Origin": "https://www.tradingview.com",
    "Content-Type": "application/json",
}
_YAHOO_HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"}

_EQUITY_COLUMNS: list[str] = [
    "name", "description", "close", "change", "change_abs",
    "market_cap_basic", "volume", "Value.Traded",
    "sector", "industry",
    "Perf.W", "Perf.1M", "Perf.3M", "Perf.6M", "Perf.Y", "Perf.YTD",
]
_ETF_COLUMNS: list[str] = [
    "name", "description", "close", "change", "change_abs",
    "aum", "volume", "Value.Traded",
    "asset_class.tr", "category.tr",
    "Perf.W", "Perf.1M", "Perf.3M", "Perf.6M", "Perf.Y", "Perf.YTD",
]

FULL_MAP_PRESETS: dict[str, dict[str, Any]] = {
    "sp500": {
        "name": "S&P 500 标普500全盘",
        "fallback_tag": "sp_core",
        "payload": {
            "symbols": {"symbolset": ["SYML:SP;SPX"]},
            "columns": _EQUITY_COLUMNS,
            "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"},
            "range": [0, 600],
        },
    },
    "nasdaq100": {
        "name": "Nasdaq 100 纳指100全盘",
        "fallback_tag": "nasdaq_core",
        "payload": {
            "symbols": {"symbolset": ["SYML:NASDAQ;NDX"]},
            "columns": _EQUITY_COLUMNS,
            "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"},
            "range": [0, 150],
        },
    },
    "dow30": {
        "name": "Dow 30 道琼斯30全盘",
        "fallback_tag": "sp_core",
        "payload": {
            "symbols": {"symbolset": ["SYML:DJ;DJI"]},
            "columns": _EQUITY_COLUMNS,
            "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"},
            "range": [0, 50],
        },
    },
    "us_all": {
        "name": "全美股 Top 500",
        "fallback_tag": "sp_core",
        "payload": {
            "filter": [
                {"left": "type", "operation": "in_range", "right": ["stock", "dr"]},
                {"left": "exchange", "operation": "in_range", "right": ["NYSE", "NASDAQ", "AMEX"]},
                {"left": "market_cap_basic", "operation": "greater", "right": 1_000_000_000},
            ],
            "options": {"lang": "en"},
            "symbols": {"query": {"types": []}, "tickers": []},
            "columns": _EQUITY_COLUMNS,
            "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"},
            "range": [0, 520],
        },
    },
    "etf": {
        "name": "美股主流 ETF Top 120",
        "fallback_tag": "sp_core",
        "is_etf": True,
        "payload": {
            "filter": [
                {"left": "type", "operation": "equal", "right": "fund"},
                {"left": "typespecs", "operation": "has", "right": ["etf"]},
                {"left": "exchange", "operation": "in_range", "right": ["NYSE", "NASDAQ", "AMEX"]},
            ],
            "columns": _ETF_COLUMNS,
            "sort": {"sortBy": "aum", "sortOrder": "desc"},
            "range": [0, 120],
        },
    },
}

_SEMICONDUCTOR_EQUIP_SYMS = {"AMAT", "LRCX", "KLAC", "ASML", "TER", "ENTG"}
_COMM_INTERNET_SYMS = {
    "GOOGL", "GOOG", "META", "NFLX", "SPOT", "SNAP", "PINS",
    "RDDT", "MTCH", "TTD", "TKO", "LYV", "OMC", "IPG", "EA", "TTWO", "RBLX",
}
_COMM_INDUSTRIES = {
    "Wireless Telecommunications", "Major Telecommunications", "Cable/Satellite TV",
    "Movies/Entertainment", "Broadcasting", "Advertising/Marketing Services", "Publishing: Newspapers",
}
_DEFENSIVE_INDUSTRIES = {
    "Discount Stores", "Food Retail", "Drugstore Chains", "Food Distributors",
    "Household/Personal Care", "Beverages: Non-Alcoholic", "Beverages: Alcoholic",
    "Food: Major Diversified", "Food: Specialty/Candy", "Food: Meat/Fish/Dairy",
    "Tobacco", "Agricultural Commodities/Milling",
}
_CYCLICAL_INDUSTRIES = {
    "Internet Retail", "Home Improvement Chains", "Specialty Stores",
    "Apparel/Footwear Retail", "Apparel/Footwear", "Motor Vehicles",
    "Auto Parts: OEM", "Homebuilding", "Restaurants", "Hotels/Resorts/Cruise lines",
    "Casinos/Gaming", "Tools & Hardware", "Recreational Products",
    "Other Consumer Services", "Department Stores",
}
_ENERGY_INDUSTRIES = {"Oil & Gas Pipelines", "Contract Drilling", "Oilfield Services/Equipment"}
_SPARK_PERIOD_PARAMS: dict[str, tuple[str, str]] = {
    "1d": ("1d", "5m"),
    "1w": ("5d", "30m"),
    "1m": ("1mo", "1d"),
    "3m": ("3mo", "1d"),
    "6m": ("6mo", "1d"),
    "ytd": ("ytd", "1d"),
    "1y": ("1y", "1wk"),
}


def normalize_tv_ticker(raw: str) -> str:
    """将 TradingView 代码统一规整为 OpenView / Yahoo 格式（如 BRK.B -> BRK-B）。"""
    return raw.strip().upper().replace(".", "-")


def map_to_gics_sector(tv_sector: str, tv_industry: str, symbol: str) -> tuple[str, str]:
    """将 TradingView 板块/行业映射为 Finviz 同口径 GICS 11 大标准板块与展示行业。"""
    sec = (tv_sector or "").strip()
    ind = (tv_industry or "").strip()
    sym = normalize_tv_ticker(symbol)

    if sym in _SEMICONDUCTOR_EQUIP_SYMS:
        return "Technology", "Semiconductor Equipment"
    if ind in ("Real Estate Investment Trusts", "Real Estate Development"):
        return "Real Estate", ind
    if ind == "Aerospace & Defense":
        return "Industrials", ind
    if ind in _COMM_INDUSTRIES or (ind == "Internet Software/Services" and sym in _COMM_INTERNET_SYMS):
        return "Communication Services", ind
    if ind in _DEFENSIVE_INDUSTRIES:
        return "Consumer Defensive", ind
    if ind in _CYCLICAL_INDUSTRIES or sec in ("Consumer Durables", "Consumer Services", "Retail Trade", "Consumer Non-Durables"):
        return ("Consumer Defensive" if sec == "Consumer Non-Durables" else "Consumer Cyclical"), (ind or sec)
    if ind == "Medical Distributors" or sec in ("Health Technology", "Health Services"):
        return "Healthcare", (ind or sec)
    if ind in _ENERGY_INDUSTRIES or sec == "Energy Minerals":
        return "Energy", (ind or sec)
    if ind == "Financial Publishing/Services" or sec == "Finance":
        return "Financial", (ind or sec)
    if sec in ("Electronic Technology", "Technology Services"):
        return "Technology", (ind or sec)
    if sec == "Utilities":
        return "Utilities", (ind or sec)
    if sec in ("Non-Energy Minerals", "Process Industries"):
        return "Basic Materials", (ind or sec)
    if sec in ("Producer Manufacturing", "Industrial Services", "Transportation", "Commercial Services", "Distribution Services"):
        return "Industrials", (ind or sec)
    return "Other", (ind or sec or "Other")


def _parse_tv_row(row: dict[str, Any], *, is_etf: bool = False) -> HeatmapItemModel | None:
    cols = row.get("d")
    if not isinstance(cols, list) or len(cols) < 10:
        return None
    raw_sym = str(cols[0] or "").strip()
    if not raw_sym:
        return None
    sym = normalize_tv_ticker(raw_sym)
    name = str(cols[1] or sym).strip() or sym
    price = clean_float(cols[2])
    change_pct = clean_float(cols[3], 0.0) or 0.0
    change_abs = clean_float(cols[4])
    mcap = clean_float(cols[5], 0.0) or 0.0
    vol = max(0.0, clean_float(cols[6], 0.0) or 0.0)
    dollar_vol = max(0.0, clean_float(cols[7], 0.0) or 0.0)
    if dollar_vol <= 0 and price is not None and vol > 0:
        dollar_vol = price * vol
    raw_sec = str(cols[8] or "").strip()
    raw_ind = str(cols[9] or "").strip()
    if is_etf:
        gics_sec = raw_sec or "ETF"
        disp_ind = raw_ind or gics_sec
    else:
        gics_sec, disp_ind = map_to_gics_sector(raw_sec, raw_ind, sym)
    prev_close = (price - change_abs) if (price is not None and change_abs is not None) else None
    return HeatmapItemModel(
        symbol=sym,
        name=name,
        sector=gics_sec,
        industry=disp_ind,
        price=price,
        prev_close=prev_close,
        change_percent=round(change_pct, 2),
        change_abs=None if change_abs is None else round(change_abs, 4),
        volume=vol,
        dollar_volume=max(dollar_vol, 1.0),
        market_cap=max(mcap, 1e6),
        perf_1w=clean_float(cols[10]),
        perf_1m=clean_float(cols[11]),
        perf_3m=clean_float(cols[12]),
        perf_6m=clean_float(cols[13]),
        perf_1y=clean_float(cols[14]),
        perf_ytd=clean_float(cols[15]),
    )


async def fetch_tv_market_map(preset: str) -> tuple[str, list[HeatmapItemModel]]:
    """拉取 TradingView Scanner 全市场大盘成分股与多周期绩效数据。"""
    cfg = FULL_MAP_PRESETS[preset]
    is_etf = bool(cfg.get("is_etf"))
    resp = await get_http_client().post(TV_AMERICA_SCAN_URL, json=cfg["payload"], headers=_TV_HEADERS, timeout=10.0)
    resp.raise_for_status()
    rows = (resp.json() or {}).get("data") or []
    items: list[HeatmapItemModel] = []
    seen: set[str] = set()
    # 全美股榜同时存在 BRK.A/BRK.B 时优先保留已有顺位且去重同前缀双股类
    drop_class_a = preset == "us_all"
    for row in rows:
        item = _parse_tv_row(row, is_etf=is_etf)
        if item is None or item.symbol in seen:
            continue
        if drop_class_a and item.symbol == "BRK-A":
            continue
        seen.add(item.symbol)
        items.append(item)
        if preset == "us_all" and len(items) >= 500:
            break
    return str(cfg["name"]), items


def _downsample_points(closes: list[float], max_points: int = 48) -> list[float]:
    n = len(closes)
    if n <= max_points:
        return closes
    step = (n - 1) / (max_points - 1)
    indices = [round(i * step) for i in range(max_points - 1)] + [n - 1]
    return [closes[idx] for idx in indices]


async def fetch_yahoo_sparklines(symbols: list[str], period: str = "1d") -> dict[str, HeatmapSparklineItemModel]:
    """批量拉取同行业个股的迷你走势收盘序列（<=48点）。"""
    clean_syms = list(dict.fromkeys(normalize_tv_ticker(s) for s in symbols if s and s.strip()))[:24]
    if not clean_syms:
        return {}
    y_range, y_interval = _SPARK_PERIOD_PARAMS.get(period, ("1d", "5m"))
    resp = await get_http_client().get(
        YAHOO_SPARK_URL,
        params={"symbols": ",".join(clean_syms), "range": y_range, "interval": y_interval},
        headers=_YAHOO_HEADERS,
        timeout=8.0,
    )
    resp.raise_for_status()
    data = resp.json() or {}
    out: dict[str, HeatmapSparklineItemModel] = {}
    for sym in clean_syms:
        entry = data.get(sym)
        if not isinstance(entry, dict):
            continue
        raw_closes = entry.get("close") or []
        closes = [round(v, 4) for raw_v in raw_closes if (v := clean_float(raw_v)) is not None]
        prev_close = clean_float(entry.get("chartPreviousClose")) or clean_float(entry.get("previousClose"))
        out[sym] = HeatmapSparklineItemModel(
            symbol=sym,
            prev_close=prev_close,
            closes=_downsample_points(closes, max_points=48),
        )
    return out
