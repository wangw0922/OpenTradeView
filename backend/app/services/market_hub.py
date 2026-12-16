"""市场全景服务：大盘云图 Treemap、市场筛选器、财报分红日历与聚合新闻流。"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass
from typing import Any, Literal

import numpy as np
import pandas as pd
import yfinance as yf

from app.core.cache import TTLCache
from app.core.defaults import load_defaults
from app.core.indicators import clean_float, rsi_wilder_last
from app.core.repo import SqliteTableRepo, dumps_json, loads_json
from app.db import get_db
from app.models import (
    AggregatedNewsItemModel, AggregatedNewsResponse, CalendarDayGroupModel, CalendarEventItemModel,
    CalendarResponse, GexLevelsResponse, HeatmapIndustryModel, HeatmapItemModel, HeatmapPresetModel,
    HeatmapResponse, HeatmapSectorModel, HeatmapSparklineItemModel, HeatmapSparklinesResponse,
    MacroShieldDimensionModel, MacroShieldResponse, MarketOverviewResponse, MarketPositioningResponse,
    ScreenerResponse, ScreenerRowModel, SignalScannerItemModel, SignalScannerResponse,
)
from app.providers.base import MarketDataProvider
from app.providers.composite import CompositeMarketDataProvider
from app.providers.gex import GexProvider
from app.providers.market_map import (
    FULL_MAP_PRESETS, apply_overnight_heatmap_overlay, fetch_market_overview, fetch_tv_market_map,
    fetch_yahoo_sparklines, normalize_tv_ticker,
)
from app.providers.overnight import fetch_robinhood_quotes_batch
from app.providers.yahoo import YahooProvider
from app.sessions import SESSION_LABELS, classify_us_equity_session, is_crypto_symbol


@dataclass(frozen=True)
class CoreSymbolMeta:
    symbol: str; name: str; sector: str; market_cap_b: float; pe_est: float | None; tags: tuple[str, ...]


CORE_UNIVERSE: list[CoreSymbolMeta] = [CoreSymbolMeta(s, n, sec, mc, pe, tuple(tags)) for s, n, sec, mc, pe, tags in load_defaults()["core_universe"]]
CORE_META_MAP: dict[str, CoreSymbolMeta] = {m.symbol: m for m in CORE_UNIVERSE}
CATEGORY_TO_SECTOR = {"美股/ETF": "美股自选", "期货/贵金属/外汇": "期货与外汇", "加密货币": "加密货币"}
_VALID_SCREENER_SORTS = {"symbol", "price", "change_percent", "amplitude_pct", "volume", "dollar_volume", "market_cap", "pe_ratio", "rsi14"}
_PRESET_REPO = SqliteTableRepo("heatmap_presets", not_found_msg="云图预设不存在")


def _compute_rsi14(closes: list[float]) -> float | None:
    if len(closes) < 6:
        return None
    val = rsi_wilder_last(closes, period=min(14, len(closes) - 1))
    return round(val, 2) if val is not None else None


def compute_macro_shield_from_inputs(
    overview: MarketOverviewResponse | None,
    daily_closes: dict[str, list[float]],
    vix_close: float | None,
    updated_at: int | None = None,
) -> MacroShieldResponse:
    """5 维白盒宏观风控护盾：趋势(20) + 广度(20) + 波动VIX(20) + 领涨新高(20) + 信用利差HYG/IEF(20)。"""
    now_ts = updated_at or int(time.time())
    dims: list[MacroShieldDimensionModel] = []

    # 1. 趋势结构 (SPY / QQQ vs MA50 & MA200)
    trend_score = 10.0
    trend_parts: list[str] = []
    trend_hits = 0
    trend_checks = 0
    for idx_sym in ("SPY", "QQQ"):
        arr = daily_closes.get(idx_sym) or []
        if len(arr) >= 50:
            px = arr[-1]
            ma50 = sum(arr[-50:]) / 50.0
            trend_checks += 1
            above50 = px >= ma50
            if above50:
                trend_hits += 1
            if len(arr) >= 200:
                ma200 = sum(arr[-200:]) / 200.0
                trend_checks += 1
                if px >= ma200:
                    trend_hits += 1
                trend_parts.append(f"{idx_sym}{'≥' if above50 else '<'}MA50/{'≥' if px >= ma200 else '<'}200")
            else:
                trend_parts.append(f"{idx_sym}{'≥' if above50 else '<'}MA50")
    if trend_checks > 0:
        trend_score = round((trend_hits / trend_checks) * 20.0, 1)
    trend_status: Literal["bull", "neutral", "bear"] = "bull" if trend_score >= 15 else ("bear" if trend_score <= 7 else "neutral")
    dims.append(MacroShieldDimensionModel(
        key="trend", label="指数趋势", score=trend_score, max_score=20.0, status=trend_status,
        detail=" · ".join(trend_parts) if trend_parts else "指数日线数据不足，暂按中性",
    ))

    # 2. 市场广度 (Advancing + SMA50 + SMA200)
    breadth_score = 10.0
    breadth_detail = "暂无宽度快照"
    if overview is not None:
        b = overview.breadth
        adv_pct = b.advancing.up_pct
        s50_pct = b.sma50.up_pct
        s200_pct = b.sma200.up_pct
        avg_b = (adv_pct * 0.4 + s50_pct * 0.35 + s200_pct * 0.25)
        breadth_score = round(max(0.0, min(20.0, (avg_b / 70.0) * 20.0)), 1)
        breadth_detail = f"涨 {adv_pct:.0f}% · >MA50 {s50_pct:.0f}% · >MA200 {s200_pct:.0f}%"
    b_status: Literal["bull", "neutral", "bear"] = "bull" if breadth_score >= 13 else ("bear" if breadth_score <= 7 else "neutral")
    dims.append(MacroShieldDimensionModel(key="breadth", label="市场广度", score=breadth_score, max_score=20.0, status=b_status, detail=breadth_detail))

    # 3. 恐慌波动 (VIX)
    if vix_close is None or vix_close <= 0:
        vol_score = 12.0
        vol_detail = "VIX 暂缺，按中性计"
    elif vix_close < 16.0:
        vol_score = 20.0
        vol_detail = f"VIX {vix_close:.2f}（低波稳态）"
    elif vix_close < 20.0:
        vol_score = 15.0
        vol_detail = f"VIX {vix_close:.2f}（正常波动）"
    elif vix_close < 25.0:
        vol_score = 10.0
        vol_detail = f"VIX {vix_close:.2f}（情绪偏谨慎）"
    elif vix_close < 32.0:
        vol_score = 4.0
        vol_detail = f"VIX {vix_close:.2f}（高波避险区）"
    else:
        vol_score = 0.0
        vol_detail = f"VIX {vix_close:.2f}（极端恐慌）"
    v_status: Literal["bull", "neutral", "bear"] = "bull" if vol_score >= 14 else ("bear" if vol_score <= 6 else "neutral")
    dims.append(MacroShieldDimensionModel(key="volatility", label="恐慌波动", score=vol_score, max_score=20.0, status=v_status, detail=vol_detail))

    # 4. 领涨强弱 (52W 新高/新低)
    lead_score = 10.0
    lead_detail = "新高新低暂缺"
    if overview is not None and overview.breadth.new_high_low.total > 0:
        nh = overview.breadth.new_high_low
        lead_score = round(max(0.0, min(20.0, (nh.up_pct / 75.0) * 20.0)), 1)
        lead_detail = f"新高 {nh.up_count} / 新低 {nh.down_count} ({nh.up_pct:.0f}%)"
    l_status: Literal["bull", "neutral", "bear"] = "bull" if lead_score >= 13 else ("bear" if lead_score <= 7 else "neutral")
    dims.append(MacroShieldDimensionModel(key="leadership", label="新高领涨", score=lead_score, max_score=20.0, status=l_status, detail=lead_detail))

    # 5. 信用风险偏好 (HYG/IEF 20D 比率变化)
    credit_score = 10.0
    credit_detail = "HYG/IEF 暂缺"
    hyg = daily_closes.get("HYG") or []
    ief = daily_closes.get("IEF") or []
    if len(hyg) >= 21 and len(ief) >= 21 and ief[-1] > 0 and ief[-21] > 0:
        r_now = hyg[-1] / ief[-1]
        r_prev = hyg[-21] / ief[-21]
        chg_pct = ((r_now / r_prev) - 1.0) * 100.0 if r_prev > 0 else 0.0
        credit_score = round(max(0.0, min(20.0, 10.0 + chg_pct * 4.0)), 1)
        credit_detail = f"HYG/IEF 20日 {chg_pct:+.2f}%"
    c_status: Literal["bull", "neutral", "bear"] = "bull" if credit_score >= 13 else ("bear" if credit_score <= 7 else "neutral")
    dims.append(MacroShieldDimensionModel(key="credit", label="信用利差", score=credit_score, max_score=20.0, status=c_status, detail=credit_detail))

    total_score = round(sum(d.score for d in dims), 1)
    if total_score >= 65.0:
        regime: Literal["OFFENSIVE", "NEUTRAL", "DEFENSIVE"] = "OFFENSIVE"
        label = "进攻区"
        size_mult = 1.0
        allow_long = True
        summary = f"宏观 5 维评分 {total_score:.0f}/100，市场结构健康，允许标准仓位开多"
    elif total_score >= 40.0:
        regime = "NEUTRAL"
        label = "中性谨慎"
        size_mult = 0.6
        allow_long = True
        summary = f"宏观 5 维评分 {total_score:.0f}/100，市场震荡分化，新开多头仓位自动缩减至 0.6x"
    else:
        regime = "DEFENSIVE"
        label = "防守警戒"
        size_mult = 0.25
        allow_long = False
        summary = f"宏观 5 维评分 {total_score:.0f}/100 触发防守护盾，建议停止追多并控制敞口"

    return MacroShieldResponse(
        updated_at=now_ts,
        score=total_score,
        regime=regime,
        label=label,
        size_multiplier=size_mult,
        allow_new_long=allow_long,
        vix=round(vix_close, 2) if vix_close else None,
        summary=summary,
        dimensions=dims,
    )


def evaluate_dip_pullback_signal(
    *,
    symbol: str,
    name: str,
    sector: str,
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    volumes: np.ndarray,
    spy_closes: np.ndarray | None,
    vix_val: float | None,
) -> SignalScannerItemModel | None:
    """评估单只美股是否命中 A/B/C 三级左侧抄底或右侧破底翻/强势回踩信号。"""
    n = len(closes)
    if n < 60:
        return None
    px = float(closes[-1])
    prev = float(closes[-2]) if n >= 2 else px
    if px <= 0:
        return None
    chg_pct = ((px - prev) / prev * 100.0) if prev > 0 else None

    ma20 = float(np.mean(closes[-20:]))
    ma50 = float(np.mean(closes[-50:]))
    ma200 = float(np.mean(closes[-min(n, 200):])) if n >= 120 else None
    ma200w = float(np.mean(closes[-min(n, 1000):])) if n >= 500 else None

    win_52w = min(n, 252)
    hi_52w = float(np.max(highs[-win_52w:]))
    dd_52w = ((px - hi_52w) / hi_52w * 100.0) if hi_52w > 0 else None

    vol5 = float(np.mean(volumes[-5:])) if n >= 5 else float(volumes[-1])
    vol20 = float(np.mean(volumes[-20:])) if n >= 20 else vol5
    vol_ratio = round(vol5 / vol20, 2) if vol20 > 1e-6 else None

    tr = np.maximum(
        highs[1:] - lows[1:],
        np.maximum(np.abs(highs[1:] - closes[:-1]), np.abs(lows[1:] - closes[:-1])),
    )
    atr10 = float(np.mean(tr[-10:])) if len(tr) >= 10 else None
    atr60 = float(np.mean(tr[-60:])) if len(tr) >= 60 else None
    vcp_ratio = round(atr10 / atr60, 2) if (atr10 and atr60 and atr60 > 1e-8) else None

    rs_vs_spy: float | None = None
    spy_day_chg = 0.0
    if spy_closes is not None and len(spy_closes) >= 21 and n >= 21 and spy_closes[-21] > 0 and closes[-21] > 0:
        sym_20 = (px / float(closes[-21]) - 1.0) * 100.0
        spy_20 = (float(spy_closes[-1]) / float(spy_closes[-21]) - 1.0) * 100.0
        rs_vs_spy = round(sym_20 - spy_20, 2)
        if spy_closes[-2] > 0:
            spy_day_chg = (float(spy_closes[-1]) / float(spy_closes[-2]) - 1.0) * 100.0

    dist_ma200 = round((px / ma200 - 1.0) * 100.0, 2) if ma200 and ma200 > 0 else None
    dist_ma200w = round((px / ma200w - 1.0) * 100.0, 2) if ma200w and ma200w > 0 else None
    dist_ma20 = (px / ma20 - 1.0) * 100.0 if ma20 > 0 else 0.0

    # 破底翻检测：近 6 根 K 线曾跌破前 20 日区间低点，但最新收盘放量站回该支撑上方
    reclaim_support = False
    if n >= 28:
        prior_20_low = float(np.min(lows[-26:-6]))
        recent_6_min = float(np.min(lows[-6:]))
        latest_vol_boost = float(volumes[-1]) >= 1.25 * vol20 if vol20 > 0 else False
        if recent_6_min < prior_20_low and px > prior_20_low and latest_vol_boost:
            reclaim_support = True

    reasons: list[str] = []
    # A 级左侧：回踩 200 周线 ±10%（或深跌>=28%近200日线）+ 缩量 + 恐慌 VIX >= 25
    near_200w = dist_ma200w is not None and -10.0 <= dist_ma200w <= 10.0
    deep_dip = dd_52w is not None and dd_52w <= -28.0
    shrinking = vol_ratio is not None and vol_ratio <= 0.78
    panic_vix = vix_val is not None and vix_val >= 25.0

    if (near_200w or (deep_dip and dist_ma200 is not None and dist_ma200 <= 5.0)) and shrinking and panic_vix:
        if near_200w:
            reasons.append(f"回踩200周线 ({dist_ma200w:+.1f}%)")
        if dd_52w is not None:
            reasons.append(f"52周回撤 {dd_52w:.1f}%")
        reasons.append(f"极致缩量 量比 {vol_ratio:.2f}")
        reasons.append(f"VIX={vix_val:.1f} 恐慌区")
        return SignalScannerItemModel(
            symbol=symbol, name=name, sector=sector, grade="A", side="left", tag="A级左侧 · 黄金坑",
            price=round(px, 4), change_percent=None if chg_pct is None else round(chg_pct, 2),
            drawdown_52w_pct=None if dd_52w is None else round(dd_52w, 2), rs_vs_spy_20d=rs_vs_spy,
            vol_ratio=vol_ratio, dist_ma200_pct=dist_ma200, dist_ma200w_pct=dist_ma200w,
            vcp_ratio=vcp_ratio, reasons=reasons,
        )

    # A 级右侧：放量破底翻 + RS 强于大盘
    if reclaim_support and rs_vs_spy is not None and rs_vs_spy > 0 and (chg_pct or 0.0) >= spy_day_chg:
        reasons.append("放量破底翻站稳前低")
        reasons.append(f"20日相对SPY走强 {rs_vs_spy:+.1f}%")
        return SignalScannerItemModel(
            symbol=symbol, name=name, sector=sector, grade="A", side="right", tag="A级右侧 · 破底翻RS",
            price=round(px, 4), change_percent=None if chg_pct is None else round(chg_pct, 2),
            drawdown_52w_pct=None if dd_52w is None else round(dd_52w, 2), rs_vs_spy_20d=rs_vs_spy,
            vol_ratio=vol_ratio, dist_ma200_pct=dist_ma200, dist_ma200w_pct=dist_ma200w,
            vcp_ratio=vcp_ratio, reasons=reasons,
        )

    # B 级左侧：贴近/跌破 200 日线 + 缩量或 VCP 波动收敛
    vcp_tight = vcp_ratio is not None and vcp_ratio <= 0.75
    near_200d_dip = dist_ma200 is not None and -12.0 <= dist_ma200 <= 3.0
    if near_200d_dip and (shrinking or vcp_tight):
        reasons.append(f"MA200 偏离 {dist_ma200:+.1f}%")
        if shrinking and vol_ratio is not None:
            reasons.append(f"5/20日缩量 {vol_ratio:.2f}")
        if vcp_tight and vcp_ratio is not None:
            reasons.append(f"VCP收敛 {vcp_ratio:.2f}")
        return SignalScannerItemModel(
            symbol=symbol, name=name, sector=sector, grade="B", side="left", tag="B级左侧 · 击球VCP",
            price=round(px, 4), change_percent=None if chg_pct is None else round(chg_pct, 2),
            drawdown_52w_pct=None if dd_52w is None else round(dd_52w, 2), rs_vs_spy_20d=rs_vs_spy,
            vol_ratio=vol_ratio, dist_ma200_pct=dist_ma200, dist_ma200w_pct=dist_ma200w,
            vcp_ratio=vcp_ratio, reasons=reasons,
        )

    # B 级右侧：多头排列 (px > ma50 > ma200) + 回踩 MA20 (-3% ~ +3.5%) + RS > 0
    if ma200 is not None and px > ma50 > ma200 and -3.0 <= dist_ma20 <= 3.5 and (rs_vs_spy is None or rs_vs_spy > 0):
        reasons.append("多头排列回踩MA20")
        if rs_vs_spy is not None:
            reasons.append(f"RS vs SPY {rs_vs_spy:+.1f}%")
        if vcp_tight and vcp_ratio is not None:
            reasons.append(f"波动收敛 {vcp_ratio:.2f}")
        return SignalScannerItemModel(
            symbol=symbol, name=name, sector=sector, grade="B", side="right", tag="B级右侧 · 强势回踩",
            price=round(px, 4), change_percent=None if chg_pct is None else round(chg_pct, 2),
            drawdown_52w_pct=None if dd_52w is None else round(dd_52w, 2), rs_vs_spy_20d=rs_vs_spy,
            vol_ratio=vol_ratio, dist_ma200_pct=dist_ma200, dist_ma200w_pct=dist_ma200w,
            vcp_ratio=vcp_ratio, reasons=reasons,
        )

    # C 级观察/底仓：贴近 MA200 (±5%) 或距52周高回撤 >= 15% 且缩量
    if (dist_ma200 is not None and -5.0 <= dist_ma200 <= 5.0) or (dd_52w is not None and dd_52w <= -15.0 and (vol_ratio is None or vol_ratio <= 0.92)):
        if dist_ma200 is not None and -5.0 <= dist_ma200 <= 5.0:
            reasons.append(f"贴近200日线 ({dist_ma200:+.1f}%)")
        if dd_52w is not None and dd_52w <= -15.0:
            reasons.append(f"52周回撤 {dd_52w:.1f}%")
        if vol_ratio is not None:
            reasons.append(f"量比 {vol_ratio:.2f}")
        return SignalScannerItemModel(
            symbol=symbol, name=name, sector=sector, grade="C", side="left", tag="C级观察 · 底仓区间",
            price=round(px, 4), change_percent=None if chg_pct is None else round(chg_pct, 2),
            drawdown_52w_pct=None if dd_52w is None else round(dd_52w, 2), rs_vs_spy_20d=rs_vs_spy,
            vol_ratio=vol_ratio, dist_ma200_pct=dist_ma200, dist_ma200w_pct=dist_ma200w,
            vcp_ratio=vcp_ratio, reasons=reasons,
        )

    return None


@dataclass
class _SymbolSnap:
    symbol: str; name: str; sector: str; price: float | None; prev_close: float | None
    change_percent: float | None; amplitude_pct: float | None; volume: float
    dollar_volume: float; market_cap: float; pe_ratio: float | None; rsi14: float | None


class MarketHubService:
    """提供全市场筛选器、大盘云图 Treemap、财报日历与聚合新闻服务。"""

    def __init__(self, provider: MarketDataProvider, db_path: str) -> None:
        self._provider, self._db_path = provider, db_path
        self._snap_cache: TTLCache[str, _SymbolSnap] = TTLCache(maxsize=512, default_ttl=120)
        self._full_map_cache: TTLCache[str, HeatmapResponse] = TTLCache(maxsize=24, default_ttl=15)
        self._spark_cache: TTLCache[str, HeatmapSparklineItemModel] = TTLCache(maxsize=1024, default_ttl=180)
        self._overview_cache: TTLCache[str, MarketOverviewResponse] = TTLCache(maxsize=6, default_ttl=15)
        self._news_cache: TTLCache[str, AggregatedNewsResponse] = TTLCache(maxsize=128, default_ttl=300)
        self._calendar_cache: TTLCache[str, CalendarResponse] = TTLCache(maxsize=32, default_ttl=900)
        self._macro_shield_cache: TTLCache[str, MacroShieldResponse] = TTLCache(maxsize=2, default_ttl=300)
        self._long_daily_cache: TTLCache[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = TTLCache(maxsize=256, default_ttl=3600)
        self._scanner_cache: TTLCache[str, SignalScannerResponse] = TTLCache(maxsize=16, default_ttl=180)
        self.gex_provider = GexProvider()
        self._dl_sem = asyncio.Semaphore(2)

    def _infer_meta(self, symbol: str, wl_map: dict[str, tuple[str, str]]) -> tuple[str, str, float, float | None]:
        sym = symbol.strip().upper()
        if (meta := CORE_META_MAP.get(sym)) is not None:
            return meta.name, meta.sector, meta.market_cap_b * 1e9, meta.pe_est
        wl = wl_map.get(sym)
        return (wl[0], CATEGORY_TO_SECTOR.get(wl[1], wl[1]), 50e9, None) if wl else (sym, "其他标的", 50e9, None)

    def _load_watchlist_rows(self) -> list[dict[str, Any]]:
        with get_db(self._db_path) as conn:
            return [dict(r) for r in conn.execute("SELECT symbol, name, category, group_id, flag_color FROM watchlist ORDER BY sort_order ASC, added_at ASC").fetchall()]

    def _make_snap(self, sym: str, wl_map: dict[str, tuple[str, str]], price: float | None, prev_close: float | None, high: float | None, low: float | None, volume: float, closes: list[float], override_name: str | None = None, rsi_calc: bool = True) -> _SymbolSnap:
        name, sector, mcap, pe = self._infer_meta(sym, wl_map)
        chg = ((price - prev_close) / prev_close) * 100.0 if (price is not None and prev_close and prev_close > 0) else None
        amp = ((high - low) / prev_close) * 100.0 if (high is not None and low is not None and prev_close and prev_close > 0) else None
        return _SymbolSnap(
            symbol=sym, name=override_name or name, sector=sector, price=price, prev_close=prev_close,
            change_percent=None if chg is None else round(chg, 2), amplitude_pct=None if amp is None else round(amp, 2),
            volume=volume, dollar_volume=(price or 0.0) * volume, market_cap=mcap, pe_ratio=pe,
            rsi14=_compute_rsi14(closes) if rsi_calc else None,
        )

    def _extract_snap_from_df(self, sym: str, df: pd.DataFrame, wl_map: dict[str, tuple[str, str]]) -> _SymbolSnap | None:
        if df is None or df.empty or "Close" not in df.columns or (clean := df.dropna(subset=["Close"])).empty:
            return None
        if not (closes := [v for x in clean["Close"].tolist() if (v := clean_float(x)) is not None]):
            return None
        last = clean.iloc[-1]
        prev_close = closes[-2] if len(closes) >= 2 else clean_float(last.get("Open"))
        return self._make_snap(sym, wl_map, clean_float(last.get("Close")), prev_close, clean_float(last.get("High")), clean_float(last.get("Low")), clean_float(last.get("Volume"), 0.0) or 0.0, closes)

    def _fallback_from_sqlite_bars(self, sym: str, wl_map: dict[str, tuple[str, str]]) -> _SymbolSnap | None:
        with get_db(self._db_path) as conn:
            rows = conn.execute("SELECT close, high, low, open, volume FROM bars WHERE symbol = ? AND interval = '1d' ORDER BY ts DESC LIMIT 20", (sym,)).fetchall()
        if not rows:
            return None
        rows = list(reversed(rows))
        closes = [float(r["close"]) for r in rows]
        last = rows[-1]
        return self._make_snap(sym, wl_map, closes[-1], closes[-2] if len(closes) >= 2 else float(last["open"]), float(last["high"]), float(last["low"]), float(last["volume"] or 0.0), closes)

    async def _ensure_snapshots(self, symbols: list[str], wl_rows: list[dict[str, Any]] | None = None) -> dict[str, _SymbolSnap]:
        unique_syms = list(dict.fromkeys(up for s in symbols if (up := s.strip().upper())))
        wl_map = {str(r["symbol"]): (str(r["name"]), str(r["category"])) for r in (wl_rows if wl_rows is not None else self._load_watchlist_rows())}
        stale: list[str] = []
        result: dict[str, _SymbolSnap] = {}
        for sym in unique_syms:
            if (cached := self._snap_cache.get(sym)) is not None:
                result[sym] = cached
            else:
                stale.append(sym)

        is_yahoo = isinstance(self._provider, (YahooProvider, CompositeMarketDataProvider))
        yahoo_stale = [s for s in stale if not is_crypto_symbol(s)] if is_yahoo else []
        if yahoo_stale:
            async def _download_chunk(batch: list[str]) -> None:
                try:
                    async with self._dl_sem:
                        df = await asyncio.to_thread(lambda: yf.download(tickers=batch if len(batch) > 1 else batch[0], period="1mo", interval="1d", group_by="ticker", threads=True, progress=False, auto_adjust=True))
                    if df is None or df.empty:
                        return
                    if isinstance(df.columns, pd.MultiIndex):
                        level0 = set(df.columns.get_level_values(0))
                        for sym in batch:
                            if sym in level0 and (snap := self._extract_snap_from_df(sym, df[sym], wl_map)):
                                self._snap_cache.set(sym, snap); result[sym] = snap
                    elif len(batch) == 1 and (snap := self._extract_snap_from_df(batch[0], df, wl_map)):
                        self._snap_cache.set(batch[0], snap); result[batch[0]] = snap
                except Exception:
                    pass
            await asyncio.gather(*(_download_chunk(yahoo_stale[i:i + 35]) for i in range(0, len(yahoo_stale), 35)))

        missing = [s for s in stale if s not in result]
        if missing:
            async def _fetch_fallback(sym: str) -> None:
                snap = self._fallback_from_sqlite_bars(sym, wl_map)
                if snap is not None and is_yahoo:
                    self._snap_cache.set(sym, snap); result[sym] = snap; return
                try:
                    q = await self._provider.fetch_quote(sym)
                    name, _, _, _ = self._infer_meta(sym, wl_map)
                    price, prev_close, pct = clean_float(q.price), clean_float(q.prev_close), clean_float(q.change_percent)
                    snap_q = self._make_snap(sym, wl_map, price, prev_close, None, None, 0.0, [], override_name=(name if name != sym else (q.name or sym)), rsi_calc=False)
                    if pct is not None:
                        snap_q.change_percent = round(pct, 2)
                    self._snap_cache.set(sym, snap_q); result[sym] = snap_q
                except Exception:
                    result[sym] = snap or _SymbolSnap(*self._infer_meta(sym, wl_map)[:0], symbol=sym, name=self._infer_meta(sym, wl_map)[0], sector=self._infer_meta(sym, wl_map)[1], price=None, prev_close=None, change_percent=0.0, amplitude_pct=None, volume=0.0, dollar_volume=0.0, market_cap=self._infer_meta(sym, wl_map)[2], pe_ratio=self._infer_meta(sym, wl_map)[3], rsi14=None)

            await asyncio.gather(*(_fetch_fallback(s) for s in (missing[:12] if is_yahoo else missing)))
            if is_yahoo:
                for sym in missing[12:]:
                    result[sym] = self._make_snap(sym, wl_map, None, None, None, None, 0.0, [], rsi_calc=False)
                    result[sym].change_percent = 0.0
        return result

    async def get_screener(self, pool: str = "sp_core", sort: str = "change_percent", order: str = "desc", q: str = "", sector: str = "all", rsi_filter: str = "all") -> ScreenerResponse:
        wl_rows = self._load_watchlist_rows()
        symbols = [str(r["symbol"]) for r in wl_rows] if pool == "watchlist" else ([m.symbol for m in CORE_UNIVERSE] + [str(r["symbol"]) for r in wl_rows]) if pool == "all" else [m.symbol for m in CORE_UNIVERSE if "sp_core" in m.tags]
        snaps = await self._ensure_snapshots(symbols, wl_rows=wl_rows)
        rows: list[ScreenerRowModel] = []
        kw = q.strip().lower()
        for sym in dict.fromkeys(symbols):
            if not (s := snaps.get(sym)): continue
            if kw and kw not in s.symbol.lower() and kw not in s.name.lower(): continue
            if sector != "all" and s.sector != sector: continue
            if (rsi_filter == "overbought" and (s.rsi14 is None or s.rsi14 < 70)) or (rsi_filter == "oversold" and (s.rsi14 is None or s.rsi14 > 30)): continue
            rows.append(ScreenerRowModel(symbol=s.symbol, name=s.name, sector=s.sector, price=s.price, change_percent=s.change_percent, amplitude_pct=s.amplitude_pct, volume=s.volume, dollar_volume=s.dollar_volume, market_cap=s.market_cap, pe_ratio=s.pe_ratio, rsi14=s.rsi14))
        sf, rev = (sort if sort in _VALID_SCREENER_SORTS else "change_percent"), order.lower() != "asc"
        if sf == "symbol":
            rows.sort(key=lambda r: r.symbol, reverse=rev)
        else:
            rows.sort(key=lambda r: (1 if getattr(r, sf, None) is None else 0, -(float(getattr(r, sf) or 0.0)) if rev else float(getattr(r, sf) or 0.0)))
        return ScreenerResponse(pool=pool, updated_at=int(time.time()), items=rows)

    @staticmethod
    def _row_to_preset(r: Any) -> HeatmapPresetModel:
        return HeatmapPresetModel(id=str(r["id"]), name=str(r["name"]), kind=str(r["kind"]), symbols=[str(s).upper() for s in loads_json(r["symbols_json"], list) if str(s).strip()], updated_at=int(r["updated_at"]))

    def list_heatmap_presets(self) -> list[HeatmapPresetModel]:
        return _PRESET_REPO.map_list(self._db_path, self._row_to_preset, columns="id, name, kind, symbols_json, updated_at", order_by="updated_at DESC")

    def create_heatmap_preset(self, name: str, symbols: list[str]) -> HeatmapPresetModel:
        pid, now_ts, clean_syms = f"hm-{uuid.uuid4().hex[:8]}", int(time.time()), list(dict.fromkeys(s.strip().upper() for s in symbols if s.strip()))
        with get_db(self._db_path, write=True) as conn:
            conn.execute("INSERT INTO heatmap_presets (id, name, kind, symbols_json, updated_at) VALUES (?, ?, 'custom', ?, ?)", (pid, name.strip(), dumps_json(clean_syms), now_ts))
        return HeatmapPresetModel(id=pid, name=name.strip(), kind="custom", symbols=clean_syms, updated_at=now_ts)

    def update_heatmap_preset(self, preset_id: str, name: str | None = None, symbols: list[str] | None = None) -> HeatmapPresetModel | None:
        now_ts = int(time.time())
        with get_db(self._db_path, write=True) as conn:
            if not (row := conn.execute("SELECT id, name, kind, symbols_json FROM heatmap_presets WHERE id = ?", (preset_id,)).fetchone()):
                return None
            new_name = name.strip() if name is not None else str(row["name"])
            clean_syms = list(dict.fromkeys(s.strip().upper() for s in symbols if s.strip())) if symbols is not None else loads_json(row["symbols_json"], list)
            conn.execute("UPDATE heatmap_presets SET name = ?, symbols_json = ?, updated_at = ? WHERE id = ?", (new_name, dumps_json(clean_syms), now_ts, preset_id))
        return HeatmapPresetModel(id=preset_id, name=new_name, kind=str(row["kind"]), symbols=clean_syms, updated_at=now_ts)

    def delete_heatmap_preset(self, preset_id: str) -> bool:
        with get_db(self._db_path, write=True) as conn:
            return conn.execute("DELETE FROM heatmap_presets WHERE id = ?", (preset_id,)).rowcount > 0

    @staticmethod
    def _build_heatmap_sectors(raw_items: list[HeatmapItemModel]) -> list[HeatmapSectorModel]:
        """将个股清单同时聚合为二级行业（Industry）与一级板块（Sector）两层嵌套统计结构。"""
        sector_map: dict[str, list[HeatmapItemModel]] = {}
        for item in raw_items:
            sector_map.setdefault(item.sector, []).append(item)
        sectors: list[HeatmapSectorModel] = []
        for sec_name, sec_items in sector_map.items():
            sec_items.sort(key=lambda i: i.market_cap, reverse=True)
            ind_map: dict[str, list[HeatmapItemModel]] = {}
            for item in sec_items:
                ind_name = item.industry.strip() if item.industry and item.industry.strip() else sec_name
                ind_map.setdefault(ind_name, []).append(item)
            industries: list[HeatmapIndustryModel] = []
            for ind_name, ind_items in ind_map.items():
                ind_items.sort(key=lambda i: i.market_cap, reverse=True)
                ind_mcap = sum(i.market_cap for i in ind_items)
                ind_weighted = (
                    sum(i.change_percent * i.market_cap for i in ind_items) / ind_mcap
                    if ind_mcap > 0
                    else sum(i.change_percent for i in ind_items) / max(len(ind_items), 1)
                )
                industries.append(
                    HeatmapIndustryModel(
                        name=ind_name,
                        sector=sec_name,
                        total_market_cap=ind_mcap,
                        total_dollar_volume=sum(i.dollar_volume for i in ind_items),
                        avg_change_percent=round(ind_weighted, 2),
                        items=ind_items,
                    )
                )
            industries.sort(key=lambda ind: ind.total_market_cap, reverse=True)
            total_mcap = sum(i.market_cap for i in sec_items)
            weighted = (
                sum(i.change_percent * i.market_cap for i in sec_items) / total_mcap
                if total_mcap > 0
                else sum(i.change_percent for i in sec_items) / max(len(sec_items), 1)
            )
            sectors.append(
                HeatmapSectorModel(
                    name=sec_name,
                    total_market_cap=total_mcap,
                    total_dollar_volume=sum(i.dollar_volume for i in sec_items),
                    avg_change_percent=round(weighted, 2),
                    items=sec_items,
                    industries=industries,
                )
            )
        sectors.sort(key=lambda s: s.total_market_cap, reverse=True)
        return sectors

    async def get_heatmap(self, preset: str = "sp_core", group_id: str = "all", session_mode: Literal["eth", "rth"] = "eth") -> HeatmapResponse:
        now_session, _ = classify_us_equity_session(int(time.time()))
        eff_session = now_session if session_mode == "eth" else "regular"
        eff_label = SESSION_LABELS.get(eff_session, "盘中") if session_mode == "eth" else "仅盘中(RTH)"

        if preset in FULL_MAP_PRESETS:
            cache_key = f"{preset}:{session_mode}:{eff_session}"
            if (cached := self._full_map_cache.get(cache_key)) is not None:
                return cached
            try:
                preset_name, raw_items, tv_session, tv_label = await fetch_tv_market_map(preset, session_mode=session_mode)
                if raw_items:
                    sectors = self._build_heatmap_sectors(raw_items)
                    resp = HeatmapResponse(
                        preset_id=preset,
                        preset_name=preset_name,
                        kind="market_map",
                        updated_at=int(time.time()),
                        total_items=sum(len(s.items) for s in sectors),
                        sectors=sectors,
                        session=tv_session,
                        session_label=tv_label,
                        session_mode=session_mode,
                    )
                    self._full_map_cache.set(cache_key, resp)
                    return resp
            except Exception:
                pass
            # 外网不可达时平滑降级为本地核心成分股池
            fallback_tag = str(FULL_MAP_PRESETS[preset].get("fallback_tag") or "sp_core")
            wl_rows = self._load_watchlist_rows()
            symbols = [m.symbol for m in CORE_UNIVERSE if fallback_tag in m.tags]
            snaps = await self._ensure_snapshots(symbols, wl_rows=wl_rows)
            raw_items = [
                HeatmapItemModel(
                    symbol=s.symbol, name=s.name, sector=s.sector, industry=s.sector,
                    price=s.price, prev_close=s.prev_close, change_percent=s.change_percent or 0.0,
                    volume=s.volume, dollar_volume=max(s.dollar_volume, 1.0), market_cap=max(s.market_cap, 1e9),
                )
                for sym in dict.fromkeys(symbols)
                if (s := snaps.get(sym)) is not None
            ]
            sectors = self._build_heatmap_sectors(raw_items)
            return HeatmapResponse(
                preset_id=preset,
                preset_name=str(FULL_MAP_PRESETS[preset]["name"]),
                kind="market_map",
                updated_at=int(time.time()),
                total_items=sum(len(s.items) for s in sectors),
                sectors=sectors,
                session=eff_session,
                session_label=eff_label,
                session_mode=session_mode,
            )

        wl_rows = self._load_watchlist_rows()
        preset_name, kind = "标普核心板块云图", "system"
        if preset == "nasdaq_core":
            preset_name, symbols = "纳指核心科技云图", [m.symbol for m in CORE_UNIVERSE if "nasdaq_core" in m.tags]
        elif preset == "watchlist":
            preset_name, kind = "我的自选股云图", "watchlist"
            symbols = [str(r["symbol"]) for r in wl_rows if group_id == "all" or str(r.get("group_id") or "default") == group_id]
        elif (custom := {p.id: p for p in self.list_heatmap_presets()}.get(preset)) is not None and preset != "sp_core":
            preset_name, kind, symbols = custom.name, custom.kind, custom.symbols
        else:
            symbols = [m.symbol for m in CORE_UNIVERSE if "sp_core" in m.tags]

        snaps = await self._ensure_snapshots(symbols, wl_rows=wl_rows)
        raw_items = [
            HeatmapItemModel(
                symbol=s.symbol, name=s.name, sector=s.sector, industry=s.sector,
                price=s.price, prev_close=s.prev_close, change_percent=s.change_percent or 0.0,
                volume=s.volume, dollar_volume=max(s.dollar_volume, 1.0), market_cap=max(s.market_cap, 1e9),
            )
            for sym in dict.fromkeys(symbols)
            if (s := snaps.get(sym)) is not None
        ]
        # 自定义云图/自选云图在 ETH 盘外同样并发叠加 Robinhood 实时扩展盘报价
        if session_mode == "eth" and eff_session in ("overnight", "pre", "post") and raw_items and isinstance(self._provider, (YahooProvider, CompositeMarketDataProvider)):
            try:
                all_syms = [it.symbol for it in raw_items]
                rh_map = await asyncio.wait_for(
                    fetch_robinhood_quotes_batch(all_syms, chunk_size=100),
                    timeout=6.0,
                )
                apply_overnight_heatmap_overlay(raw_items, {}, rh_map)
            except Exception:
                pass
        sectors = self._build_heatmap_sectors(raw_items)
        return HeatmapResponse(
            preset_id=preset, preset_name=preset_name, kind=kind, updated_at=int(time.time()),
            total_items=sum(len(s.items) for s in sectors), sectors=sectors,
            session=eff_session, session_label=eff_label, session_mode=session_mode,
        )

    async def get_heatmap_sparklines(self, symbols: list[str], period: str = "1d") -> HeatmapSparklinesResponse:
        clean_syms = list(dict.fromkeys(normalize_tv_ticker(s) for s in symbols if s and s.strip()))[:24]
        items: dict[str, HeatmapSparklineItemModel] = {}
        missing: list[str] = []
        for sym in clean_syms:
            if (cached := self._spark_cache.get(f"{sym}:{period}")) is not None:
                items[sym] = cached
            else:
                missing.append(sym)
        if missing:
            try:
                fetched = await fetch_yahoo_sparklines(missing, period=period)
                for sym, sp in fetched.items():
                    self._spark_cache.set(f"{sym}:{period}", sp)
                    items[sym] = sp
            except Exception:
                pass
        return HeatmapSparklinesResponse(period=period, items=items)

    async def get_market_overview(self, refresh: bool = False, session_mode: Literal["eth", "rth"] = "eth") -> MarketOverviewResponse:
        now_session, _ = classify_us_equity_session(int(time.time()))
        eff_session = now_session if session_mode == "eth" else "regular"
        cache_key = f"us:{session_mode}:{eff_session}"
        if not refresh and (cached := self._overview_cache.get(cache_key)) is not None:
            return cached
        overview = await fetch_market_overview(session_mode=session_mode)
        self._overview_cache.set(cache_key, overview)
        return overview

    async def get_gex_levels(self, symbol: str, refresh: bool = False) -> GexLevelsResponse:
        return await self.gex_provider.get_gex_levels(symbol, force_refresh=refresh)

    async def get_market_positioning(self, refresh: bool = False) -> MarketPositioningResponse:
        return await self.gex_provider.get_market_positioning(force_refresh=refresh)

    async def _ensure_long_daily_arrays(
        self, symbols: list[str], *, period: str = "2y"
    ) -> dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
        """批量获取用于均线/VCP/RS 扫描的日线 (high, low, close, volume) 数组（优先内存缓存与 SQLite）。"""
        unique_syms = list(dict.fromkeys(s.strip().upper() for s in symbols if s.strip()))
        out: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
        need_dl: list[str] = []

        for sym in unique_syms:
            if (cached := self._long_daily_cache.get(sym)) is not None:
                out[sym] = cached
                continue
            with get_db(self._db_path) as conn:
                rows = conn.execute(
                    "SELECT high, low, close, volume FROM bars WHERE symbol = ? AND interval = '1d' ORDER BY ts DESC LIMIT 1050",
                    (sym,),
                ).fetchall()
            if len(rows) >= 220:
                rows_asc = list(reversed(rows))
                tup = (
                    np.asarray([float(r["high"]) for r in rows_asc], dtype=np.float64),
                    np.asarray([float(r["low"]) for r in rows_asc], dtype=np.float64),
                    np.asarray([float(r["close"]) for r in rows_asc], dtype=np.float64),
                    np.asarray([float(r["volume"] or 0.0) for r in rows_asc], dtype=np.float64),
                )
                self._long_daily_cache.set(sym, tup)
                out[sym] = tup
            else:
                need_dl.append(sym)

        is_yahoo = isinstance(self._provider, (YahooProvider, CompositeMarketDataProvider))
        if need_dl and is_yahoo:
            async def _dl(batch: list[str]) -> None:
                try:
                    async with self._dl_sem:
                        df = await asyncio.to_thread(
                            lambda: yf.download(
                                tickers=batch if len(batch) > 1 else batch[0],
                                period=period,
                                interval="1d",
                                group_by="ticker",
                                threads=True,
                                progress=False,
                                auto_adjust=True,
                            )
                        )
                    if df is None or df.empty:
                        return
                    for sym in batch:
                        sub = df[sym] if isinstance(df.columns, pd.MultiIndex) and sym in set(df.columns.get_level_values(0)) else (df if len(batch) == 1 else None)
                        if sub is None or sub.empty or "Close" not in sub.columns:
                            continue
                        clean = sub.dropna(subset=["Close"])
                        if clean.empty:
                            continue
                        tup = (
                            clean["High"].to_numpy(dtype=np.float64),
                            clean["Low"].to_numpy(dtype=np.float64),
                            clean["Close"].to_numpy(dtype=np.float64),
                            clean["Volume"].fillna(0.0).to_numpy(dtype=np.float64),
                        )
                        self._long_daily_cache.set(sym, tup)
                        out[sym] = tup
                except Exception:
                    pass

            await asyncio.gather(*(_dl(need_dl[i:i + 25]) for i in range(0, len(need_dl), 25)))

        return out

    async def get_macro_shield(self, refresh: bool = False) -> MacroShieldResponse:
        if not refresh and (cached := self._macro_shield_cache.get("us")) is not None:
            return cached
        overview_task = asyncio.create_task(self.get_market_overview(refresh=refresh))
        daily_task = asyncio.create_task(self._ensure_long_daily_arrays(["SPY", "QQQ", "^VIX", "HYG", "IEF"], period="1y"))
        overview_res, daily_map = await asyncio.gather(overview_task, daily_task, return_exceptions=True)
        overview = overview_res if isinstance(overview_res, MarketOverviewResponse) else None
        closes_map: dict[str, list[float]] = {}
        vix_close: float | None = None
        if isinstance(daily_map, dict):
            for sym, tup in daily_map.items():
                closes_map[sym] = [float(x) for x in tup[2]]
            vix_arr = closes_map.get("^VIX")
            if vix_arr:
                vix_close = float(vix_arr[-1])
        shield = compute_macro_shield_from_inputs(overview, closes_map, vix_close)
        self._macro_shield_cache.set("us", shield)
        return shield

    async def get_signal_scanner(
        self,
        pool: str = "sp_core",
        grade: str = "all",
        side: str = "all",
        q: str = "",
        refresh: bool = False,
    ) -> SignalScannerResponse:
        cache_key = f"{pool}:{grade}:{side}:{q.strip().lower()}"
        if not refresh and (cached := self._scanner_cache.get(cache_key)) is not None:
            return cached

        wl_rows = self._load_watchlist_rows()
        wl_map = {str(r["symbol"]): (str(r["name"]), str(r["category"])) for r in wl_rows}
        if pool == "watchlist":
            raw_syms = [str(r["symbol"]) for r in wl_rows]
        elif pool == "all":
            raw_syms = [m.symbol for m in CORE_UNIVERSE] + [str(r["symbol"]) for r in wl_rows]
        else:
            raw_syms = [m.symbol for m in CORE_UNIVERSE if "sp_core" in m.tags]

        targets = [
            s for s in dict.fromkeys(x.strip().upper() for x in raw_syms if x.strip())
            if not is_crypto_symbol(s) and "=X" not in s and "=F" not in s and s not in {"XAUUSD", "XAGUSD"}
        ]
        kw = q.strip().lower()
        if kw:
            targets = [s for s in targets if kw in s.lower() or kw in self._infer_meta(s, wl_map)[0].lower()]

        daily_map = await self._ensure_long_daily_arrays(["SPY", "^VIX", *targets], period="5y")
        spy_tup = daily_map.get("SPY")
        spy_closes = spy_tup[2] if spy_tup is not None else None
        vix_tup = daily_map.get("^VIX")
        vix_val = float(vix_tup[2][-1]) if vix_tup is not None and len(vix_tup[2]) > 0 else None

        items: list[SignalScannerItemModel] = []
        for sym in targets:
            tup = daily_map.get(sym)
            if tup is None:
                continue
            name, sector, _, _ = self._infer_meta(sym, wl_map)
            sig = evaluate_dip_pullback_signal(
                symbol=sym, name=name, sector=sector,
                highs=tup[0], lows=tup[1], closes=tup[2], volumes=tup[3],
                spy_closes=spy_closes, vix_val=vix_val,
            )
            if sig is None:
                continue
            if grade != "all" and sig.grade != grade:
                continue
            if side != "all" and sig.side != side:
                continue
            items.append(sig)

        grade_rank = {"A": 0, "B": 1, "C": 2}
        items.sort(key=lambda it: (grade_rank.get(it.grade, 9), -(it.rs_vs_spy_20d or -999.0), it.drawdown_52w_pct or 0.0))
        res = SignalScannerResponse(
            pool=pool,
            updated_at=int(time.time()),
            vix=round(vix_val, 2) if vix_val else None,
            items=items,
        )
        self._scanner_cache.set(cache_key, res)
        return res

    async def get_calendar(self, scope: str = "watchlist") -> CalendarResponse:
        if (cached := self._calendar_cache.get(scope)) is not None:
            return cached
        wl_rows = self._load_watchlist_rows()
        wl_name_map = {str(r["symbol"]): str(r["name"]) for r in wl_rows}
        targets = [m.symbol for m in CORE_UNIVERSE[:14]] if scope == "core" else [str(r["symbol"]) for r in wl_rows[:12]]

        async def _load_events(sym: str) -> list[CalendarEventItemModel]:
            try:
                events = await self._provider.fetch_events(sym)
            except Exception:
                return []
            dname = CORE_META_MAP[sym].name if sym in CORE_META_MAP else wl_name_map.get(sym, sym)
            return [CalendarEventItemModel(symbol=sym, name=dname, ts=e.ts, date=e.date, event_type=e.event_type, title=e.title, detail=e.detail, value=e.value) for e in events]

        all_events = [item for sub in await asyncio.gather(*(_load_events(s) for s in targets)) for item in sub]
        now_sec = int(time.time())
        chosen = [e for e in all_events if now_sec - 45 * 86400 <= e.ts <= now_sec + 120 * 86400] or sorted(all_events, key=lambda e: e.ts, reverse=True)[:40]
        by_date: dict[str, list[CalendarEventItemModel]] = {}
        for ev in chosen:
            by_date.setdefault(ev.date, []).append(ev)
        days = [CalendarDayGroupModel(date=d, events=sorted(evs, key=lambda x: (x.event_type, x.symbol))) for d, evs in sorted(by_date.items(), key=lambda kv: kv[0], reverse=True)]
        res = CalendarResponse(scope=scope, updated_at=now_sec, days=days[:30])
        self._calendar_cache.set(scope, res)
        return res

    async def get_news(self, scope: str = "watchlist", symbol: str = "AAPL") -> AggregatedNewsResponse:
        sym = symbol.strip().upper() or "AAPL"
        cache_key = f"{scope}:{sym if scope == 'symbol' else 'all'}"
        if (cached := self._news_cache.get(cache_key)) is not None:
            return cached
        targets = [sym] if scope == "symbol" else ([str(r["symbol"]) for r in self._load_watchlist_rows()[:8]] or ["AAPL", "NVDA", "SPY"])

        async def _load_one(s: str) -> list[AggregatedNewsItemModel]:
            try:
                return [AggregatedNewsItemModel(symbol=s, title=n.title, publisher=n.publisher, link=n.link, published_at=n.published_at, summary=n.summary) for n in await self._provider.fetch_news(s)]
            except Exception:
                return []

        seen_titles: set[str] = set(); merged: list[AggregatedNewsItemModel] = []
        for sub in await asyncio.gather(*(_load_one(s) for s in targets)):
            for item in sub:
                if (key := item.title.strip().lower()) and key not in seen_titles:
                    seen_titles.add(key); merged.append(item)
        merged.sort(key=lambda x: x.published_at, reverse=True)
        res = AggregatedNewsResponse(scope=scope, updated_at=int(time.time()), items=merged[:40])
        self._news_cache.set(cache_key, res)
        return res
