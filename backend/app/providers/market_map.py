"""全市场大盘云图数据源适配器（S&P 500 / Nasdaq 100 / Dow 30 / 全美股 / ETF + 行业迷你走势）。"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo

from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.models import (
    HeatmapItemModel, HeatmapSparklineItemModel, MarketBreadthModel,
    MarketBreadthPairModel, MarketIndexCandleModel, MarketIndexCardModel, MarketOverviewResponse,
)
from app.providers.overnight import fetch_robinhood_quotes_batch
from app.sessions import SESSION_LABELS, classify_us_equity_session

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
    "premarket_close", "premarket_change", "premarket_change_abs",
    "postmarket_close", "postmarket_change", "postmarket_change_abs",
]
_ETF_COLUMNS: list[str] = [
    "name", "description", "close", "change", "change_abs",
    "aum", "volume", "Value.Traded",
    "asset_class.tr", "category.tr",
    "Perf.W", "Perf.1M", "Perf.3M", "Perf.6M", "Perf.Y", "Perf.YTD",
    "premarket_close", "premarket_change", "premarket_change_abs",
    "postmarket_close", "postmarket_change", "postmarket_change_abs",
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
_ET_TZ = ZoneInfo("America/New_York")
MARKET_OVERVIEW_INDICES: tuple[tuple[str, str, str, str, str], ...] = (
    ("^GSPC", "AMEX:SPY", "SPY", "S&P 500", "ES=F"),
    ("^IXIC", "NASDAQ:QQQ", "QQQ", "NASDAQ", "NQ=F"),
    ("^DJI", "AMEX:DIA", "DIA", "DOW", "YM=F"),
    ("^RUT", "AMEX:IWM", "IWM", "RUSSELL 2000", "RTY=F"),
)
_BREADTH_BASE_FILTERS: list[dict[str, Any]] = [
    {"left": "type", "operation": "in_range", "right": ["stock", "dr"]},
    {"left": "exchange", "operation": "in_range", "right": ["NYSE", "NASDAQ", "AMEX"]},
]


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


def _parse_tv_row(
    row: dict[str, Any],
    *,
    is_etf: bool = False,
    session: str = "regular",
    session_mode: Literal["eth", "rth"] = "eth",
) -> HeatmapItemModel | None:
    cols = row.get("d")
    if not isinstance(cols, list) or len(cols) < 10:
        return None
    raw_sym = str(cols[0] or "").strip()
    if not raw_sym:
        return None
    sym = normalize_tv_ticker(raw_sym)
    name = str(cols[1] or sym).strip() or sym
    rth_price = clean_float(cols[2])
    rth_chg = clean_float(cols[3], 0.0) or 0.0
    rth_abs = clean_float(cols[4])
    price = rth_price
    change_pct = rth_chg
    change_abs = rth_abs
    prev_close = (rth_price - rth_abs) if (rth_price is not None and rth_abs is not None) else None

    if session_mode == "eth" and len(cols) >= 22:
        if session == "pre":
            pre_px = clean_float(cols[16])
            pre_chg = clean_float(cols[17])
            pre_abs = clean_float(cols[18])
            if pre_px is not None and pre_px > 0 and pre_chg is not None:
                price = pre_px
                change_pct = pre_chg
                change_abs = pre_abs if pre_abs is not None else (pre_px - rth_price if rth_price else None)
                if rth_price and rth_price > 0:
                    prev_close = rth_price
        elif session == "post":
            post_px = clean_float(cols[19])
            post_chg = clean_float(cols[20])
            post_abs = clean_float(cols[21])
            if post_px is not None and post_px > 0 and post_chg is not None:
                price = post_px
                change_pct = post_chg
                change_abs = post_abs if post_abs is not None else (post_px - rth_price if rth_price else None)
                if rth_price and rth_price > 0:
                    prev_close = rth_price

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
        perf_1w=clean_float(cols[10]) if len(cols) > 10 else None,
        perf_1m=clean_float(cols[11]) if len(cols) > 11 else None,
        perf_3m=clean_float(cols[12]) if len(cols) > 12 else None,
        perf_6m=clean_float(cols[13]) if len(cols) > 13 else None,
        perf_1y=clean_float(cols[14]) if len(cols) > 14 else None,
        perf_ytd=clean_float(cols[15]) if len(cols) > 15 else None,
    )


def apply_overnight_heatmap_overlay(
    items: list[HeatmapItemModel],
    overnight_entries: dict[str, dict[str, Any]],
    rh_quotes: dict[str, dict[str, Any]],
    *,
    rth_close_map: dict[str, float] | None = None,
) -> int:
    """将盘前/盘后/夜盘实时扩展盘成交价与相对官方日盘收盘价的涨跌幅叠加到云图节点。"""
    updated = 0
    for item in items:
        sym = item.symbol.upper()
        base_px = item.price
        ov = overnight_entries.get(sym) or {}
        rh = rh_quotes.get(sym) or {}
        official_rth = clean_float(rth_close_map.get(sym)) if rth_close_map else None
        ov_px = clean_float(ov.get("price"))
        ov_base = (
            clean_float(ov.get("prev_close"))
            or (official_rth if official_rth and official_rth > 0 else None)
            or clean_float(rh.get("last_trade_price"))
            or base_px
        )

        if ov_px is None or ov_px <= 0:
            ext_px = clean_float(rh.get("last_extended_hours_trade_price"))
            if ext_px is not None and ext_px > 0:
                ov_px = ext_px
                ov_base = (
                    (official_rth if official_rth and official_rth > 0 else None)
                    or clean_float(rh.get("last_trade_price"))
                    or base_px
                )

        if ov_px is not None and ov_px > 0 and ov_base is not None and ov_base > 0:
            chg_abs = ov_px - ov_base
            chg_pct = (chg_abs / ov_base) * 100.0
            item.prev_close = round(ov_base, 4)
            item.price = round(ov_px, 4)
            item.change_abs = round(chg_abs, 4)
            item.change_percent = round(chg_pct, 2)
            updated += 1
    return updated


def apply_rth_heatmap_overlay(
    items: list[HeatmapItemModel],
    rh_quotes: dict[str, dict[str, Any]],
) -> int:
    """盘中（RTH）并发叠加 Robinhood 实时成交价，消除 TradingView 匿名 Scanner 约 15 分钟延迟。"""
    updated = 0
    for item in items:
        sym = item.symbol.upper()
        rh = rh_quotes.get(sym) or {}
        px = clean_float(rh.get("last_trade_price"))
        prev = clean_float(rh.get("previous_close")) or item.prev_close
        if px is not None and px > 0 and prev is not None and prev > 0:
            chg_abs = px - prev
            chg_pct = (chg_abs / prev) * 100.0
            item.prev_close = round(prev, 4)
            item.price = round(px, 4)
            item.change_abs = round(chg_abs, 4)
            item.change_percent = round(chg_pct, 2)
            updated += 1
    return updated


async def fetch_tv_market_map(
    preset: str,
    *,
    session_mode: Literal["eth", "rth"] = "eth",
) -> tuple[str, list[HeatmapItemModel], str, str]:
    """拉取 TradingView Scanner 全市场大盘成分股与多周期绩效数据（ETH 时自动融合盘前/盘后/夜盘）。"""
    cfg = FULL_MAP_PRESETS[preset]
    is_etf = bool(cfg.get("is_etf"))
    session, _ = classify_us_equity_session(int(time.time()))
    eff_session = session if session_mode == "eth" else "regular"
    session_label = SESSION_LABELS.get(eff_session, "盘中") if session_mode == "eth" else "仅盘中(RTH)"

    resp = await get_http_client().post(TV_AMERICA_SCAN_URL, json=cfg["payload"], headers=_TV_HEADERS, timeout=10.0)
    resp.raise_for_status()
    rows = (resp.json() or {}).get("data") or []
    items: list[HeatmapItemModel] = []
    seen: set[str] = set()
    rth_close_map: dict[str, float] = {}
    # 全美股榜同时存在 BRK.A/BRK.B 时优先保留已有顺位且去重同前缀双股类
    drop_class_a = preset == "us_all"
    for row in rows:
        item = _parse_tv_row(row, is_etf=is_etf, session=eff_session, session_mode=session_mode)
        if item is None or item.symbol in seen:
            continue
        if drop_class_a and item.symbol == "BRK-A":
            continue
        seen.add(item.symbol)
        cols = row.get("d")
        if isinstance(cols, list) and len(cols) > 2:
            rth_close = clean_float(cols[2])
            if rth_close is not None and rth_close > 0:
                rth_close_map[item.symbol.upper()] = rth_close
        items.append(item)
        if preset == "us_all" and len(items) >= 500:
            break

    # 盘中（regular）或盘外（ETH + pre/post/overnight）：并发叠加 Robinhood 实时成交价，消除 TradingView 15m 延迟
    if session == "regular" and items:
        all_syms = [it.symbol for it in sorted(items, key=lambda x: x.market_cap, reverse=True)]
        try:
            rh_map = await asyncio.wait_for(
                fetch_robinhood_quotes_batch(all_syms, chunk_size=100),
                timeout=8.0,
            )
            apply_rth_heatmap_overlay(items, rh_map)
        except Exception as exc:
            logger.debug("大盘云图盘中实时叠加跳过: %s", exc)
    elif session_mode == "eth" and eff_session in ("overnight", "pre", "post") and items:
        all_syms = [it.symbol for it in sorted(items, key=lambda x: x.market_cap, reverse=True)]
        try:
            rh_map = await asyncio.wait_for(
                fetch_robinhood_quotes_batch(all_syms, chunk_size=100),
                timeout=8.0,
            )
            apply_overnight_heatmap_overlay(items, {}, rh_map, rth_close_map=rth_close_map)
        except Exception as exc:
            logger.debug("大盘云图盘外实时叠加跳过: %s", exc)

    return str(cfg["name"]), items, eff_session, session_label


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


async def _fetch_index_chart_candles(
    symbol: str,
    etf_symbol: str,
    name: str,
    *,
    futures_symbol: str | None = None,
    use_futures: bool = False,
    session_badge: str = "",
) -> MarketIndexCardModel:
    """拉取单个美股大盘指数日内 15m 实体蜡烛；盘外 ETH 时自动切换 23×5 实时股指期货。"""
    client = get_http_client()
    payload_res: dict[str, Any] = {}
    fetch_sym = futures_symbol if (use_futures and futures_symbol) else symbol
    ranges = ("1d", "2d") if (use_futures and futures_symbol) else ("1d", "5d")
    used_range = ranges[0]
    for rng in ranges:
        try:
            resp = await client.get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{fetch_sym}",
                params={"range": rng, "interval": "15m", "includePrePost": "true" if use_futures else "false"},
                headers=_YAHOO_HEADERS,
                timeout=8.0,
            )
            resp.raise_for_status()
            results = (resp.json().get("chart") or {}).get("result") or []
            if results:
                cand = results[0]
                if (cand.get("timestamp") or []) or rng == ranges[-1]:
                    payload_res = cand
                    used_range = rng
                    break
        except Exception as exc:
            logger.debug("拉取大盘指数 %s (%s) 失败: %s", fetch_sym, rng, exc)

    meta = payload_res.get("meta") or {}
    price = clean_float(meta.get("regularMarketPrice"))
    meta_prev = clean_float(meta.get("previousClose"))
    chart_prev = clean_float(meta.get("chartPreviousClose"))
    prev_close = (meta_prev if used_range != "1d" else None) or chart_prev or meta_prev
    ts_list = payload_res.get("timestamp") or []
    quote_cols = (payload_res.get("indicators") or {}).get("quote") or []
    q_dict = quote_cols[0] if quote_cols and isinstance(quote_cols[0], dict) else {}
    opens = q_dict.get("open") or []
    highs = q_dict.get("high") or []
    lows = q_dict.get("low") or []
    closes = q_dict.get("close") or []
    vols = q_dict.get("volume") or []

    all_candles: list[MarketIndexCandleModel] = []
    for idx in range(min(len(ts_list), len(closes))):
        o = clean_float(opens[idx] if idx < len(opens) else None)
        h = clean_float(highs[idx] if idx < len(highs) else None)
        l = clean_float(lows[idx] if idx < len(lows) else None)
        c = clean_float(closes[idx])
        if None in (o, h, l, c):
            continue
        assert o is not None and h is not None and l is not None and c is not None
        v = max(0.0, clean_float(vols[idx] if idx < len(vols) else None, 0.0) or 0.0)
        all_candles.append(MarketIndexCandleModel(ts=int(ts_list[idx]), open=o, high=max(o, h, l, c), low=min(o, h, l, c), close=c, volume=v))

    candles = all_candles
    if use_futures and futures_symbol:
        # 期货 23×5 连续行情保留最近 40 根 15m K 线（覆盖夜盘/盘前/盘后走势）
        candles = all_candles[-40:]
    elif all_candles:
        # 现金指数当 range=5d 回退时仅保留最后一个美东交易日的蜡烛，并避免误用 5 日前 chartPreviousClose
        last_et_day = datetime.fromtimestamp(all_candles[-1].ts, tz=timezone.utc).astimezone(_ET_TZ).date()
        candles = [c for c in all_candles if datetime.fromtimestamp(c.ts, tz=timezone.utc).astimezone(_ET_TZ).date() == last_et_day]
        prior = [c for c in all_candles if c not in candles]
        if used_range != "1d" or len(candles) < len(all_candles):
            prev_close = meta_prev or (prior[-1].close if prior else None) or chart_prev
        reg_ts_raw = clean_float(meta.get("regularMarketTime"))
        if reg_ts_raw is not None:
            reg_et_day = datetime.fromtimestamp(int(reg_ts_raw), tz=timezone.utc).astimezone(_ET_TZ).date()
            if reg_et_day > last_et_day and meta_prev is None:
                prev_close = candles[-1].close
    if price is None and candles:
        price = candles[-1].close
    reg_ts = int(meta.get("regularMarketTime") or (candles[-1].ts if candles else time.time()))
    dt_et = datetime.fromtimestamp(reg_ts, tz=timezone.utc).astimezone(_ET_TZ)
    date_label = f"{dt_et.strftime('%b')} {dt_et.day}"
    change = (price - prev_close) if (price is not None and prev_close and prev_close > 0) else None
    change_pct = ((change / prev_close) * 100.0) if (change is not None and prev_close and prev_close > 0) else 0.0

    return MarketIndexCardModel(
        symbol=symbol,
        etf_symbol=etf_symbol,
        name=name,
        date_label=date_label,
        chart_symbol=(futures_symbol if (use_futures and futures_symbol) else symbol),
        session_badge=(session_badge if (use_futures and futures_symbol) else ""),
        price=None if price is None else round(price, 3),
        prev_close=None if prev_close is None else round(prev_close, 3),
        change=None if change is None else round(change, 3),
        change_percent=round(change_pct, 2),
        candles=candles,
    )


async def _fetch_overview_etf_rel_vol() -> dict[str, float]:
    """批量拉取 4 大代表性指数 ETF 的 10 日相对成交量。"""
    tickers = [item[1] for item in MARKET_OVERVIEW_INDICES]
    try:
        resp = await get_http_client().post(
            TV_AMERICA_SCAN_URL,
            json={"symbols": {"tickers": tickers}, "columns": ["name", "relative_volume_10d_calc"]},
            headers=_TV_HEADERS,
            timeout=8.0,
        )
        resp.raise_for_status()
        out: dict[str, float] = {}
        for row in (resp.json() or {}).get("data") or []:
            cols = row.get("d") or []
            if len(cols) >= 2 and cols[0]:
                rv = clean_float(cols[1])
                if rv is not None:
                    out[str(cols[0]).strip().upper()] = round(rv, 2)
        return out
    except Exception:
        return {}


async def _fetch_tv_breadth_count(extra_filters: list[dict[str, Any]]) -> int:
    try:
        resp = await get_http_client().post(
            TV_AMERICA_SCAN_URL,
            json={"filter": [*_BREADTH_BASE_FILTERS, *extra_filters], "columns": ["name"], "range": [0, 1]},
            headers=_TV_HEADERS,
            timeout=8.0,
        )
        resp.raise_for_status()
        return int((resp.json() or {}).get("totalCount") or 0)
    except Exception:
        return 0


def _build_pair(up: int, down: int, denom_override: int | None = None) -> MarketBreadthPairModel:
    denom = denom_override if denom_override and denom_override > 0 else (up + down)
    if denom <= 0:
        return MarketBreadthPairModel(up_count=up, down_count=down, up_pct=0.0, down_pct=0.0, total=0)
    return MarketBreadthPairModel(
        up_count=up,
        down_count=down,
        up_pct=round((up / denom) * 100.0, 1),
        down_pct=round((down / denom) * 100.0, 1),
        total=denom,
    )


async def fetch_market_overview(session_mode: Literal["eth", "rth"] = "eth") -> MarketOverviewResponse:
    """并发抓取四大指数日内 15m K 线（盘外 ETH 自动切股指期货）、ETF 相对成交量与全美股市场宽度统计。"""
    session, _ = classify_us_equity_session(int(time.time()))
    eff_session = session if session_mode == "eth" else "regular"
    session_label = SESSION_LABELS.get(eff_session, "盘中") if session_mode == "eth" else "仅盘中(RTH)"
    use_futures = session_mode == "eth" and eff_session in ("overnight", "pre", "post")
    badge_map = {"overnight": "夜盘期货", "pre": "盘前期货", "post": "盘后期货"}
    fut_badge = badge_map.get(eff_session, "期货")

    chg_field = "premarket_change" if (session_mode == "eth" and eff_session == "pre") else ("postmarket_change" if (session_mode == "eth" and eff_session == "post") else "change")
    breadth_queries: list[tuple[str, list[dict[str, Any]]]] = [
        ("total", []),
        ("adv", [{"left": chg_field, "operation": "greater", "right": 0}]),
        ("dec", [{"left": chg_field, "operation": "less", "right": 0}]),
        ("nh52", [{"left": "price_52_week_high", "operation": "eless", "right": "high"}]),
        ("nl52", [{"left": "price_52_week_low", "operation": "egreater", "right": "low"}]),
        ("above50", [{"left": "close", "operation": "greater", "right": "SMA50"}]),
        ("below50", [{"left": "close", "operation": "less", "right": "SMA50"}]),
        ("above200", [{"left": "close", "operation": "greater", "right": "SMA200"}]),
        ("below200", [{"left": "close", "operation": "less", "right": "SMA200"}]),
    ]
    index_tasks = [
        _fetch_index_chart_candles(sym, etf, name, futures_symbol=fut_sym, use_futures=use_futures, session_badge=fut_badge)
        for sym, _tv_etf, etf, name, fut_sym in MARKET_OVERVIEW_INDICES
    ]
    rel_vol_task = _fetch_overview_etf_rel_vol()
    breadth_tasks = [_fetch_tv_breadth_count(flt) for _k, flt in breadth_queries]

    all_res = await asyncio.gather(*index_tasks, rel_vol_task, *breadth_tasks, return_exceptions=True)
    idx_cards: list[MarketIndexCardModel] = []
    for i, (sym, _tv_etf, etf, name, fut_sym) in enumerate(MARKET_OVERVIEW_INDICES):
        res = all_res[i]
        idx_cards.append(res if isinstance(res, MarketIndexCardModel) else MarketIndexCardModel(symbol=sym, etf_symbol=etf, name=name, chart_symbol=fut_sym if use_futures else sym, session_badge=fut_badge if use_futures else ""))

    rel_vols = all_res[len(MARKET_OVERVIEW_INDICES)]
    if isinstance(rel_vols, dict):
        for card in idx_cards:
            if card.etf_symbol in rel_vols:
                card.rel_volume = rel_vols[card.etf_symbol]

    counts: dict[str, int] = {}
    offset = len(MARKET_OVERVIEW_INDICES) + 1
    for i, (key, _flt) in enumerate(breadth_queries):
        val = all_res[offset + i]
        counts[key] = val if isinstance(val, int) else 0

    adv_pair = _build_pair(counts["adv"], counts["dec"], denom_override=(counts["total"] if counts["total"] > 0 else None))
    hl_pair = _build_pair(counts["nh52"], counts["nl52"])
    sma50_pair = _build_pair(counts["above50"], counts["below50"])
    sma200_pair = _build_pair(counts["above200"], counts["below200"])

    # 综合市场多空比：以上涨家数为主，结合新高新低与均线多空占比
    has_breadth = (counts["adv"] + counts["dec"]) > 0
    if has_breadth:
        adv_ratio = counts["adv"] / max(counts["adv"] + counts["dec"], 1) * 100.0
        hl_ratio = hl_pair.up_pct if hl_pair.total > 0 else 50.0
        s50_ratio = sma50_pair.up_pct if sma50_pair.total > 0 else 50.0
        s200_ratio = sma200_pair.up_pct if sma200_pair.total > 0 else 50.0
        bull_pct = round(max(1.0, min(99.0, 0.55 * adv_ratio + 0.15 * hl_ratio + 0.15 * s50_ratio + 0.15 * s200_ratio)), 1)
    else:
        avg_idx_pct = sum(c.change_percent for c in idx_cards) / max(len(idx_cards), 1)
        bull_pct = round(max(10.0, min(90.0, 50.0 + avg_idx_pct * 12.0)), 1)
    bear_pct = round(100.0 - bull_pct, 1)

    # 构造日内多空走势曲线（基于指数 15m 蜡烛波动并锚定到当前 bull_pct）
    primary_candles = max((c.candles for c in idx_cards), key=len, default=[])
    sentiment_series: list[float] = []
    if primary_candles:
        raw_vals: list[float] = []
        for slot in range(len(primary_candles)):
            diffs = [
                ((c.candles[slot].close - c.prev_close) / c.prev_close) * 100.0
                for c in idx_cards
                if slot < len(c.candles) and c.prev_close and c.prev_close > 0
            ]
            avg_d = sum(diffs) / max(len(diffs), 1) if diffs else 0.0
            raw_vals.append(50.0 + avg_d * 18.0)
        shift = bull_pct - raw_vals[-1]
        sentiment_series = [round(max(4.0, min(96.0, v + shift)), 1) for v in raw_vals]
    else:
        sentiment_series = [bull_pct]

    return MarketOverviewResponse(
        updated_at=int(time.time()),
        indices=idx_cards,
        breadth=MarketBreadthModel(
            advancing=adv_pair,
            new_high_low=hl_pair,
            sma50=sma50_pair,
            sma200=sma200_pair,
            bull_pct=bull_pct,
            bear_pct=bear_pct,
            sentiment_series=sentiment_series,
        ),
        session=eff_session,
        session_label=session_label,
        session_mode=session_mode,
    )
