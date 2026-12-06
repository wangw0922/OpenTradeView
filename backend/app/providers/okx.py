"""欧易（OKX）加密货币现货与永续合约公开 REST 行情适配器。"""

from __future__ import annotations

import asyncio
import time
from typing import Any, Literal

from app.config import settings
from app.core.cache import TTLCache
from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.core.timeframes import ALIGN_STEP_SECONDS, aggregate_bars, interval_to_seconds
from app.models import BarModel, FundamentalsResponse, QuoteModel, SearchResultModel
from app.providers.base import MarketDataProvider
from app.sessions import classify_bar_session, is_crypto_swap_symbol, to_okx_inst_id

_OKX_NATIVE_BAR_MAP: dict[str, str] = {
    "1m": "1m",
    "3m": "3m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1H",
    "2h": "2H",
    "4h": "4H",
    "6h": "6H",
    "12h": "12H",
    "1d": "1Dutc",
    "1wk": "1Wutc",
    "1mo": "1Mutc",
}
_OKX_RESAMPLE_MAP: dict[str, tuple[str, int]] = {
    "2m": ("1m", 120),
    "10m": ("5m", 600),
}
_POPULAR_BASES = {
    "BTC": 1, "ETH": 2, "SOL": 3, "BNB": 4, "XRP": 5, "DOGE": 6,
    "SUI": 7, "PEPE": 8, "AVAX": 9, "ADA": 10, "LINK": 11, "TON": 12,
    "LTC": 13, "DOT": 14, "ARB": 15, "OP": 16, "OKB": 17,
}
_OKX_FALLBACK_RESULTS: list[SearchResultModel] = [
    SearchResultModel(symbol="BTC-USDT-SWAP", name="BTC/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
    SearchResultModel(symbol="BTC-USDT", name="BTC/USDT 现货", exchange="OKX", quote_type="SPOT", market_type="crypto"),
    SearchResultModel(symbol="ETH-USDT-SWAP", name="ETH/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
    SearchResultModel(symbol="ETH-USDT", name="ETH/USDT 现货", exchange="OKX", quote_type="SPOT", market_type="crypto"),
    SearchResultModel(symbol="SOL-USDT-SWAP", name="SOL/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
    SearchResultModel(symbol="SOL-USDT", name="SOL/USDT 现货", exchange="OKX", quote_type="SPOT", market_type="crypto"),
    SearchResultModel(symbol="DOGE-USDT-SWAP", name="DOGE/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
    SearchResultModel(symbol="XRP-USDT-SWAP", name="XRP/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
]


def _extract_quote_currency(inst_id: str) -> str:
    parts = inst_id.upper().split("-")
    return parts[1] if len(parts) >= 2 else "USDT"


def parse_okx_candles(
    symbol: str,
    rows: list[list[Any]],
    interval: str,
    is_swap: bool,
) -> list[BarModel]:
    """解析 OKX /candles 或 /history-candles 响应行并按 ts 去重升序规整。"""
    if not rows:
        return []
    sym = symbol.strip().upper()
    align_step = ALIGN_STEP_SECONDS.get(interval)
    by_ts: dict[int, BarModel] = {}
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) < 6:
            continue
        try:
            ts_ms = int(float(row[0]))
        except (TypeError, ValueError):
            continue
        ts_sec = ts_ms // 1000
        if align_step is not None:
            ts_sec -= ts_sec % align_step
        o, h, l, c = (clean_float(row[i]) for i in (1, 2, 3, 4))
        if o is None or h is None or l is None or c is None or o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        vol_raw = row[6] if (is_swap and len(row) > 6) else row[5]
        vol = max(0.0, clean_float(vol_raw, 0.0) or 0.0)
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


class OkxProvider(MarketDataProvider):
    """基于 OKX v5 公开行情接口的加密货币现货与永续合约适配器。"""

    def __init__(self, base_url: str | None = None, max_concurrency: int = 6) -> None:
        self.base_url = (base_url or settings.openview_okx_base_url).rstrip("/")
        self._sem = asyncio.Semaphore(max(1, max_concurrency))
        self._summary_cache: TTLCache[str, dict[str, Any]] = TTLCache(maxsize=256, default_ttl=15.0)
        self._instruments_cache: TTLCache[str, list[SearchResultModel]] = TTLCache(maxsize=4, default_ttl=3600.0)

    async def _get_data(self, path: str, params: dict[str, Any], *, timeout: float = 10.0) -> list[Any]:
        client = get_http_client()
        async with self._sem:
            resp = await client.get(f"{self.base_url}{path}", params=params, timeout=timeout)
            resp.raise_for_status()
            payload = resp.json()
        if not isinstance(payload, dict) or str(payload.get("code", "0")) != "0":
            msg = payload.get("msg", "OKX API 错误") if isinstance(payload, dict) else "OKX 响应格式无效"
            raise RuntimeError(f"OKX 请求失败 ({path}): {msg}")
        data = payload.get("data")
        return data if isinstance(data, list) else []

    async def _fetch_candles_paged(
        self,
        symbol: str,
        inst_id: str,
        parse_interval: str,
        okx_bar: str,
        is_swap: bool,
        history_pages: int,
    ) -> list[BarModel]:
        rows = await self._get_data("/api/v5/market/candles", {"instId": inst_id, "bar": okx_bar, "limit": "300"})
        all_rows: list[list[Any]] = list(rows)
        cursor_ms = rows[-1][0] if rows else None

        for _ in range(max(0, history_pages)):
            if not cursor_ms:
                break
            try:
                more = await self._get_data(
                    "/api/v5/market/history-candles",
                    {"instId": inst_id, "bar": okx_bar, "after": str(cursor_ms), "limit": "100"},
                )
            except Exception:
                break
            if not more:
                break
            all_rows.extend(more)
            next_cursor = more[-1][0]
            if next_cursor == cursor_ms:
                break
            cursor_ms = next_cursor

        return parse_okx_candles(symbol, all_rows, parse_interval, is_swap=is_swap)

    async def fetch_bars(
        self,
        symbol: str,
        interval: str,
        period: str | None = None,
        *,
        _history_pages: int | None = None,
    ) -> list[BarModel]:
        sym = symbol.strip().upper()
        inst_id = to_okx_inst_id(sym)
        is_swap = is_crypto_swap_symbol(sym)
        spec = _OKX_RESAMPLE_MAP.get(interval)
        base_iv = spec[0] if spec else interval
        okx_bar = _OKX_NATIVE_BAR_MAP.get(base_iv)
        if not okx_bar:
            raise ValueError(f"不支持的 OKX K线周期: {interval}")

        if _history_pages is not None:
            pages = _history_pages
        elif period is None:
            pages = 4 if spec else 3
        else:
            pages = 0

        raw_bars = await self._fetch_candles_paged(sym, inst_id, base_iv, okx_bar, is_swap=is_swap, history_pages=pages)
        return aggregate_bars(sym, raw_bars, spec[1], interval) if spec else raw_bars

    async def fetch_bars_deep_history(self, symbol: str, interval: str) -> list[BarModel]:
        return await self.fetch_bars(symbol, interval, period=None, _history_pages=9)

    async def fetch_bars_range(
        self,
        symbol: str,
        interval: str,
        start_ts: int,
        end_ts: int,
        *,
        max_pages: int = 35,
    ) -> list[BarModel]:
        """按起止时间向欧易分页拉取历史 K 线，支持多页翻页与限频重试。"""
        sym = symbol.strip().upper()
        inst_id = to_okx_inst_id(sym)
        is_swap = is_crypto_swap_symbol(sym)
        spec = _OKX_RESAMPLE_MAP.get(interval)
        base_iv = spec[0] if spec else interval
        okx_bar = _OKX_NATIVE_BAR_MAP.get(base_iv)
        if not okx_bar:
            raise ValueError(f"不支持的 OKX K线周期: {interval}")

        base_step_sec = max(60, interval_to_seconds(base_iv))
        now_ts = int(time.time())
        eff_end_ts = min(int(end_ts), now_ts)
        if eff_end_ts <= int(start_ts):
            return []

        cursor_ms = (eff_end_ts + base_step_sec) * 1000
        all_rows: list[list[Any]] = []
        oldest_ms: int | None = None

        if eff_end_ts >= now_ts - base_step_sec * 1200:
            candle_params: dict[str, Any] = {"instId": inst_id, "bar": okx_bar, "limit": "300"}
            if eff_end_ts < now_ts - base_step_sec:
                candle_params["after"] = str(cursor_ms)
            try:
                rows = await self._get_data("/api/v5/market/candles", candle_params)
            except Exception:
                rows = []
            if rows:
                all_rows.extend(rows)
                try:
                    last_ms = int(float(rows[-1][0]))
                    cursor_ms = last_ms
                    oldest_ms = last_ms
                except (TypeError, ValueError):
                    pass

        for _ in range(max(0, int(max_pages))):
            if oldest_ms is not None and oldest_ms // 1000 <= int(start_ts):
                break
            more: list[Any] | None = None
            for attempt in range(2):
                try:
                    more = await self._get_data(
                        "/api/v5/market/history-candles",
                        {"instId": inst_id, "bar": okx_bar, "after": str(cursor_ms), "limit": "100"},
                    )
                    break
                except Exception:
                    if attempt == 0:
                        await asyncio.sleep(0.5)
                    else:
                        more = None
            if not more:
                break
            all_rows.extend(more)
            try:
                next_cursor = int(float(more[-1][0]))
            except (TypeError, ValueError):
                break
            oldest_ms = next_cursor if oldest_ms is None else min(oldest_ms, next_cursor)
            if next_cursor == cursor_ms:
                break
            cursor_ms = next_cursor
            if oldest_ms // 1000 <= int(start_ts):
                break
            await asyncio.sleep(0.06)

        raw_bars = parse_okx_candles(sym, all_rows, base_iv, is_swap=is_swap)
        final_bars = aggregate_bars(sym, raw_bars, spec[1], interval) if spec else raw_bars
        return [b for b in final_bars if int(start_ts) <= b.ts <= eff_end_ts]

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        sym = symbol.strip().upper()
        inst_id = to_okx_inst_id(sym)
        rows = await self._get_data("/api/v5/market/ticker", {"instId": inst_id})
        if not rows or not isinstance(rows[0], dict):
            raise RuntimeError(f"未获取到 OKX 报价: {inst_id}")
        item = rows[0]
        price = clean_float(item.get("last"))
        if price is None or price <= 0:
            raise RuntimeError(f"OKX 最新价无效: {inst_id}")
        prev_close = clean_float(item.get("open24h"))
        change = (price - prev_close) if (prev_close and prev_close > 0) else None
        change_pct = ((change / prev_close) * 100.0) if (change is not None and prev_close) else None
        try:
            updated_at = int(int(float(item["ts"])) // 1000) if item.get("ts") else int(time.time())
        except (TypeError, ValueError):
            updated_at = int(time.time())
        return QuoteModel(
            symbol=sym,
            name=sym,
            price=price,
            prev_close=prev_close,
            change=change,
            change_percent=change_pct,
            market_type="crypto",
            session="24x7",
            session_label="7×24",
            currency=_extract_quote_currency(inst_id),
            updated_at=updated_at,
        )

    async def _load_instruments(self) -> list[SearchResultModel]:
        if (cached := self._instruments_cache.get("all")) is not None:
            return cached
        spot_task = self._get_data("/api/v5/public/instruments", {"instType": "SPOT"})
        swap_task = self._get_data("/api/v5/public/instruments", {"instType": "SWAP"})
        spot_rows, swap_rows = await asyncio.gather(spot_task, swap_task, return_exceptions=True)

        results: list[SearchResultModel] = []
        if isinstance(swap_rows, list):
            for r in swap_rows:
                if not isinstance(r, dict) or r.get("state") != "live":
                    continue
                inst_id = str(r.get("instId") or "").strip().upper()
                parts = inst_id.split("-")
                if len(parts) < 3 or parts[1] not in ("USDT", "USD", "USDC"):
                    continue
                results.append(
                    SearchResultModel(
                        symbol=inst_id,
                        name=f"{parts[0]}/{parts[1]} 永续合约",
                        exchange="OKX",
                        quote_type="SWAP",
                        market_type="crypto",
                    )
                )
        if isinstance(spot_rows, list):
            for r in spot_rows:
                if not isinstance(r, dict) or r.get("state") != "live":
                    continue
                inst_id = str(r.get("instId") or "").strip().upper()
                base = str(r.get("baseCcy") or "").strip().upper()
                quote = str(r.get("quoteCcy") or "").strip().upper()
                if not inst_id or quote not in ("USDT", "USDC", "BTC", "ETH"):
                    continue
                results.append(
                    SearchResultModel(
                        symbol=inst_id,
                        name=f"{base or inst_id}/{quote} 现货",
                        exchange="OKX",
                        quote_type="SPOT",
                        market_type="crypto",
                    )
                )
        if results:
            self._instruments_cache.set("all", results)
            return results
        return list(_OKX_FALLBACK_RESULTS)

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        q = query.strip().upper()
        try:
            catalog = await self._load_instruments()
        except Exception:
            catalog = list(_OKX_FALLBACK_RESULTS)

        if not q:
            return catalog[:10]

        q_norm = q.replace("/", "-").replace(" ", "")
        matches = [
            it
            for it in catalog
            if q in it.symbol or q_norm in it.symbol or q in it.name.upper()
        ]
        if not matches and q.isalpha() and len(q) <= 10:
            matches = [
                SearchResultModel(symbol=f"{q}-USDT-SWAP", name=f"{q}/USDT 永续合约", exchange="OKX", quote_type="SWAP", market_type="crypto"),
                SearchResultModel(symbol=f"{q}-USDT", name=f"{q}/USDT 现货", exchange="OKX", quote_type="SPOT", market_type="crypto"),
            ]

        def _score(item: SearchResultModel) -> tuple[int, int, int, str]:
            sym = item.symbol
            base = sym.split("-")[0]
            exact = 0 if (sym == q_norm or base == q_norm) else 1 if sym.startswith(q_norm) else 2
            pop = _POPULAR_BASES.get(base, 999)
            quote_prio = (
                0 if sym.endswith("-USDT-SWAP")
                else 1 if sym.endswith("-USDT")
                else 2 if sym.endswith("-SWAP")
                else 3 if sym.endswith("-USDC")
                else 4
            )
            return (exact, pop, quote_prio, sym)

        matches.sort(key=_score)
        return matches[:20]

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        sym = symbol.strip().upper()
        if (cached := self._summary_cache.get(sym)) is not None:
            return cached

        inst_id = to_okx_inst_id(sym)
        is_swap = is_crypto_swap_symbol(sym)
        parts = inst_id.split("-")
        base = parts[0] if parts else sym
        quote_ccy = parts[1] if len(parts) >= 2 else "USDT"

        async def _safe(path: str, params: dict[str, Any]) -> dict[str, Any]:
            try:
                rows = await self._get_data(path, params, timeout=6.0)
                return rows[0] if rows and isinstance(rows[0], dict) else {}
            except Exception:
                return {}

        if is_swap:
            ticker, funding, mark, oi = await asyncio.gather(
                _safe("/api/v5/market/ticker", {"instId": inst_id}),
                _safe("/api/v5/public/funding-rate", {"instId": inst_id}),
                _safe("/api/v5/public/mark-price", {"instType": "SWAP", "instId": inst_id}),
                _safe("/api/v5/public/open-interest", {"instType": "SWAP", "instId": inst_id}),
            )
        else:
            ticker = await _safe("/api/v5/market/ticker", {"instId": inst_id})
            funding, mark, oi = {}, {}, {}

        price = clean_float(ticker.get("last"))
        prev_close = clean_float(ticker.get("open24h"))
        day_high = clean_float(ticker.get("high24h"))
        day_low = clean_float(ticker.get("low24h"))
        if is_swap:
            avg_volume = clean_float(ticker.get("volCcy24h"))
            vol_usd = (avg_volume * price) if (avg_volume is not None and price is not None) else None
        else:
            avg_volume = clean_float(ticker.get("vol24h"))
            vol_usd = clean_float(ticker.get("volCcy24h"))

        funding_rate = clean_float(funding.get("fundingRate"))
        next_funding_time: int | None = None
        if funding.get("nextFundingTime"):
            try:
                next_funding_time = int(int(float(funding["nextFundingTime"])) // 1000)
            except (TypeError, ValueError):
                next_funding_time = None
        mark_price = clean_float(mark.get("markPx"))
        oi_usd = clean_float(oi.get("oiUsd"))
        if oi_usd is None and (oi_ccy := clean_float(oi.get("oiCcy"))) is not None and price is not None:
            oi_usd = oi_ccy * price

        summary = {
            "symbol": sym,
            "name": f"{base}/{quote_ccy} {'永续合约' if is_swap else '现货'}（OKX）",
            "exchange": "OKX",
            "sector": "加密货币",
            "industry": "永续合约 (SWAP)" if is_swap else "现货 (SPOT)",
            "currency": quote_ccy,
            "price": price,
            "prev_close": prev_close,
            "day_high": day_high,
            "day_low": day_low,
            "year_high": None,
            "year_low": None,
            "market_cap": None,
            "pe_ratio": None,
            "forward_pe": None,
            "dividend_yield": None,
            "beta": None,
            "avg_volume": avg_volume,
            "inst_type": "SWAP" if is_swap else "SPOT",
            "okx_inst_id": inst_id,
            "funding_rate": funding_rate,
            "next_funding_time": next_funding_time,
            "mark_price": mark_price,
            "open_interest_usd": oi_usd,
            "volume_24h_usd": vol_usd,
            "market_type": "crypto",
            "session": "24x7",
            "session_label": "7×24",
        }
        self._summary_cache.set(sym, summary)
        return summary

    async def fetch_fundamentals(
        self, symbol: str, period_type: Literal["annual", "quarterly"] = "annual"
    ) -> FundamentalsResponse:
        return await super().fetch_fundamentals(symbol, period_type=period_type)
