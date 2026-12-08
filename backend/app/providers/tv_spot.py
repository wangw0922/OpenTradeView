"""TradingView 零延迟现货贵金属适配器（TVC:GOLD / TVC:SILVER 等实时报价与全周期历史 K 线）。"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import string
import time
from datetime import datetime, timezone
from typing import Any

from websockets.asyncio.client import connect as async_ws_connect

from app.core.cache import TTLCache
from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.core.timeframes import ALIGN_STEP_SECONDS, aggregate_bars
from app.models import BarModel, QuoteModel, SearchResultModel
from app.providers.base import MarketDataProvider
from app.providers.overnight import TV_WS_URL, _TV_HEADERS, _pack_tv_msg, parse_tv_frames
from app.sessions import TV_SPOT_SYMBOL_MAP, classify_bar_session, get_current_market_status, to_tv_spot_symbol

logger = logging.getLogger("openview.tv_spot")

TV_CFD_SCAN_URL = "https://scanner.tradingview.com/cfd/scan"
_SCAN_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "Origin": "https://www.tradingview.com",
    "Content-Type": "application/json",
}

_TV_RES_MAP: dict[str, str] = {
    "1m": "1",
    "2m": "2",
    "3m": "3",
    "5m": "5",
    "10m": "10",
    "15m": "15",
    "30m": "30",
    "1h": "60",
    "2h": "120",
    "4h": "240",
    "1d": "1D",
    "1wk": "1W",
    "1mo": "1M",
}

_SEARCH_CATALOG: list[tuple[str, str, tuple[str, ...]]] = [
    ("XAUUSD", "现货黄金 / 国际金价 (GOLD)", ("XAUUSD", "XAU", "GOLD", "黄金", "金价", "伦敦金", "TVC:GOLD")),
    ("XAGUSD", "现货白银 / 国际银价 (SILVER)", ("XAGUSD", "XAG", "SILVER", "白银", "银价", "伦敦银", "TVC:SILVER")),
    ("XPTUSD", "现货铂金 (PLATINUM)", ("XPTUSD", "XPT", "PLATINUM", "铂金")),
    ("XPDUSD", "现货钯金 (PALLADIUM)", ("XPDUSD", "XPD", "PALLADIUM", "钯金")),
]


class TvSpotProvider(MarketDataProvider):
    """基于 TradingView CFD Scanner 与 Chart WS 的零延迟现货贵金属数据适配器。"""

    def __init__(self, max_concurrency: int = 4) -> None:
        self._sem = asyncio.Semaphore(max_concurrency)
        self._quote_cache: TTLCache[str, QuoteModel] = TTLCache(maxsize=64, default_ttl=2.0)

    def _parse_series_bars(self, sym: str, interval: str, raw_points: list[Any]) -> list[BarModel]:
        by_ts: dict[int, BarModel] = {}
        align_step = ALIGN_STEP_SECONDS.get(interval)
        is_macro = interval in ("1d", "1wk", "1mo")
        for pt in raw_points:
            vals = pt.get("v") if isinstance(pt, dict) else pt
            if not isinstance(vals, (list, tuple)) or len(vals) < 5:
                continue
            ts_raw = clean_float(vals[0])
            o, h, l, c = (clean_float(vals[i]) for i in (1, 2, 3, 4))
            if ts_raw is None or o is None or h is None or l is None or c is None:
                continue
            ts_sec = int(ts_raw)
            if align_step is not None:
                ts_sec -= ts_sec % align_step
            vol = max(0.0, clean_float(vals[5], 0.0) or 0.0) if len(vals) >= 6 else 0.0
            if is_macro:
                # NY 17:00 (22:00/23:00 UTC) 归属次一自然交易日
                trade_date = datetime.fromtimestamp(ts_sec + 4 * 3600, tz=timezone.utc).date().isoformat()
                session = "futures"
            else:
                session, trade_date = classify_bar_session(sym, ts_sec, interval=interval)
            by_ts[ts_sec] = BarModel(
                ts=ts_sec,
                open=o,
                high=max(o, h, l, c),
                low=min(o, h, l, c),
                close=c,
                volume=vol,
                session=session,
                trade_date=trade_date,
            )
        return [by_ts[ts] for ts in sorted(by_ts)]

    async def _fetch_ws_series(self, sym: str, tv_sym: str, interval: str, count: int) -> list[BarModel]:
        tv_res = _TV_RES_MAP.get(interval)
        if not tv_res:
            return []
        raw_points: list[Any] = []
        async with self._sem:
            async with async_ws_connect(
                TV_WS_URL,
                additional_headers=_TV_HEADERS,
                open_timeout=10,
                max_size=8 * 1024 * 1024,
            ) as ws:
                await ws.send(_pack_tv_msg("set_auth_token", ["unauthorized_user_token"]))
                cs = "cs_" + "".join(random.choices(string.ascii_lowercase, k=10))
                await ws.send(_pack_tv_msg("chart_create_session", [cs, ""]))
                await ws.send(
                    _pack_tv_msg(
                        "resolve_symbol",
                        [cs, "sym_1", "=" + json.dumps({"symbol": tv_sym, "adjustment": "splits"})],
                    )
                )
                await ws.send(_pack_tv_msg("create_series", [cs, "s_1", "s_1", "sym_1", tv_res, count]))

                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    remaining = max(0.2, deadline - time.monotonic())
                    try:
                        raw_msg = await asyncio.wait_for(ws.recv(), timeout=min(2.5, remaining))
                    except asyncio.TimeoutError:
                        break
                    if isinstance(raw_msg, bytes):
                        raw_msg = raw_msg.decode("utf-8", errors="ignore")
                    if "~h~" in raw_msg:
                        for part in raw_msg.split("~m~"):
                            if part.startswith("~h~"):
                                await ws.send(f"~m~{len(part)}~m~{part}")
                    completed = False
                    for obj in parse_tv_frames(raw_msg):
                        method = obj.get("m")
                        params = obj.get("p") or []
                        if method in ("timescale_update", "du") and len(params) >= 2 and isinstance(params[1], dict):
                            ser_obj = params[1].get("s_1")
                            if isinstance(ser_obj, dict) and isinstance(ser_obj.get("s"), list) and ser_obj["s"]:
                                raw_points = ser_obj["s"]
                        elif method == "series_completed":
                            completed = True
                    if completed and raw_points:
                        break
        return self._parse_series_bars(sym, interval, raw_points)

    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None, *, _count: int | None = None) -> list[BarModel]:
        sym = symbol.strip().upper()
        tv_sym = to_tv_spot_symbol(sym)
        if interval in ("6h", "12h"):
            base_cnt = _count or 1200
            base_bars = await self._fetch_ws_series(sym, tv_sym, "1h", base_cnt)
            return aggregate_bars(sym, base_bars, 21600 if interval == "6h" else 43200, interval)
        default_cnt = 800 if interval == "1d" else (300 if interval in ("1wk", "1mo") else 500)
        return await self._fetch_ws_series(sym, tv_sym, interval, _count or default_cnt)

    async def fetch_bars_deep_history(self, symbol: str, interval: str) -> list[BarModel]:
        cnt = 2000 if interval == "1d" else (300 if interval in ("1wk", "1mo") else 1200)
        return await self.fetch_bars(symbol, interval, _count=cnt)

    async def _scan_cfd(self, tv_sym: str) -> list[Any] | None:
        resp = await get_http_client().post(
            TV_CFD_SCAN_URL,
            json={
                "symbols": {"tickers": [tv_sym]},
                "columns": ["close", "change", "change_abs", "open", "high", "low", "description"],
            },
            headers=_SCAN_HEADERS,
            timeout=6.0,
        )
        resp.raise_for_status()
        rows = (resp.json() or {}).get("data") or []
        if not rows:
            return None
        return rows[0].get("d")

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        sym = symbol.strip().upper()
        if (cached := self._quote_cache.get(sym)) is not None:
            return cached
        tv_sym = to_tv_spot_symbol(sym)
        meta = TV_SPOT_SYMBOL_MAP.get(sym)
        display_name = meta[1] if meta else sym
        currency = meta[2] if meta else "USD"

        cols: list[Any] | None = None
        async with self._sem:
            try:
                cols = await self._scan_cfd(tv_sym)
            except Exception as exc:
                logger.debug("TradingView CFD 报价获取失败 %s: %s", sym, exc)

        price = clean_float(cols[0]) if cols and len(cols) >= 1 else None
        change_pct = clean_float(cols[1]) if cols and len(cols) >= 2 else None
        change = clean_float(cols[2]) if cols and len(cols) >= 3 else None
        prev_close = (price - change) if (price is not None and change is not None and (price - change) > 0) else None
        status = get_current_market_status(sym)
        quote = QuoteModel(
            symbol=sym,
            name=display_name,
            price=price,
            prev_close=prev_close,
            change=change,
            change_percent=change_pct,
            market_type=status["market_type"],
            session=status["session"],
            session_label=status["session_label"],
            currency=currency,
            updated_at=int(time.time()),
        )
        if price is not None:
            self._quote_cache.set(sym, quote)
        return quote

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        sym = symbol.strip().upper()
        tv_sym = to_tv_spot_symbol(sym)
        meta = TV_SPOT_SYMBOL_MAP.get(sym)
        display_name = meta[1] if meta else sym
        currency = meta[2] if meta else "USD"
        cols: list[Any] | None = None
        async with self._sem:
            try:
                cols = await self._scan_cfd(tv_sym)
            except Exception:
                cols = None
        price = clean_float(cols[0]) if cols and len(cols) >= 1 else None
        change = clean_float(cols[2]) if cols and len(cols) >= 3 else None
        prev_close = (price - change) if (price is not None and change is not None and (price - change) > 0) else None
        day_high = clean_float(cols[4]) if cols and len(cols) >= 5 else None
        day_low = clean_float(cols[5]) if cols and len(cols) >= 6 else None
        return {
            "symbol": sym,
            "name": display_name,
            "exchange": "TVC",
            "sector": "贵金属现货",
            "industry": "Spot Precious Metals",
            "currency": currency,
            "price": price,
            "prev_close": prev_close,
            "day_high": day_high,
            "day_low": day_low,
            **get_current_market_status(sym),
        }

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        q = query.strip().upper()
        out: list[SearchResultModel] = []
        for sym, name, keywords in _SEARCH_CATALOG:
            if not q or q in sym or q in name.upper() or any(q in kw for kw in keywords):
                out.append(
                    SearchResultModel(
                        symbol=sym,
                        name=name,
                        exchange="TVC",
                        quote_type="CFD",
                        market_type="futures",
                    )
                )
        return out
