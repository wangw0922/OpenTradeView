"""市场全景服务：大盘云图 Treemap、市场筛选器、财报分红日历与聚合新闻流。"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass
from typing import Any

import pandas as pd
import yfinance as yf

from app.core.cache import TTLCache
from app.core.defaults import load_defaults
from app.core.indicators import clean_float, rsi_wilder_last
from app.core.repo import SqliteTableRepo, dumps_json, loads_json
from app.db import get_db
from app.models import (
    AggregatedNewsItemModel, AggregatedNewsResponse, CalendarDayGroupModel, CalendarEventItemModel,
    CalendarResponse, HeatmapIndustryModel, HeatmapItemModel, HeatmapPresetModel, HeatmapResponse,
    HeatmapSectorModel, HeatmapSparklineItemModel, HeatmapSparklinesResponse, MarketOverviewResponse,
    ScreenerResponse, ScreenerRowModel,
)
from app.providers.base import MarketDataProvider
from app.providers.composite import CompositeMarketDataProvider
from app.providers.market_map import (
    FULL_MAP_PRESETS, fetch_market_overview, fetch_tv_market_map, fetch_yahoo_sparklines, normalize_tv_ticker,
)
from app.providers.yahoo import YahooProvider
from app.sessions import is_crypto_symbol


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
        self._full_map_cache: TTLCache[str, HeatmapResponse] = TTLCache(maxsize=16, default_ttl=60)
        self._spark_cache: TTLCache[str, HeatmapSparklineItemModel] = TTLCache(maxsize=1024, default_ttl=180)
        self._overview_cache: TTLCache[str, MarketOverviewResponse] = TTLCache(maxsize=4, default_ttl=45)
        self._news_cache: TTLCache[str, AggregatedNewsResponse] = TTLCache(maxsize=128, default_ttl=300)
        self._calendar_cache: TTLCache[str, CalendarResponse] = TTLCache(maxsize=32, default_ttl=900)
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

    async def get_heatmap(self, preset: str = "sp_core", group_id: str = "all") -> HeatmapResponse:
        if preset in FULL_MAP_PRESETS:
            if (cached := self._full_map_cache.get(preset)) is not None:
                return cached
            try:
                preset_name, raw_items = await fetch_tv_market_map(preset)
                if raw_items:
                    sectors = self._build_heatmap_sectors(raw_items)
                    resp = HeatmapResponse(
                        preset_id=preset,
                        preset_name=preset_name,
                        kind="market_map",
                        updated_at=int(time.time()),
                        total_items=sum(len(s.items) for s in sectors),
                        sectors=sectors,
                    )
                    self._full_map_cache.set(preset, resp)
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
        sectors = self._build_heatmap_sectors(raw_items)
        return HeatmapResponse(preset_id=preset, preset_name=preset_name, kind=kind, updated_at=int(time.time()), total_items=sum(len(s.items) for s in sectors), sectors=sectors)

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

    async def get_market_overview(self, refresh: bool = False) -> MarketOverviewResponse:
        if not refresh and (cached := self._overview_cache.get("us")) is not None:
            return cached
        overview = await fetch_market_overview()
        self._overview_cache.set("us", overview)
        return overview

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
