"""Yahoo Finance 数据适配器（有界缓存 + HTTP连接池 + 独立轻量新闻 + 前复权日线）。"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import pandas as pd
import yfinance as yf

from app.config import settings
from app.core.cache import TTLCache
from app.core.defaults import load_defaults
from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.core.timeframes import ALIGN_STEP_SECONDS, DEFAULT_PERIOD_MAP, RESAMPLE_SPEC, aggregate_bars
from app.models import (
    AnalystRatingsModel, BarModel, FinancialPeriodModel, FundamentalsResponse,
    MarketEventModel, NewsItemModel, QuoteModel, SearchResultModel,
)
from app.providers.base import MarketDataProvider
from app.providers.overnight import (
    OVERNIGHT_FETCH_SPECS,
    _RAW_CACHE,
    fetch_overnight_batch_raw,
    fetch_symbol_overnight_bars,
    merge_bars_with_overnight,
)
from app.sessions import classify_bar_session, classify_us_equity_session, detect_market_type, get_current_market_status, is_us_equity_symbol


def aggregate_bars_4h(symbol: str, hourly_bars: list[BarModel]) -> list[BarModel]:
    return aggregate_bars(symbol, hourly_bars, 4 * 3600, "4h")


_NORMALIZED_FALLBACK: list[SearchResultModel] = [
    SearchResultModel(symbol=s, name=n, exchange=ex, quote_type=qt, market_type=mt)
    for s, n, ex, qt, mt in load_defaults()["fallback_symbols"]
]
_INCOME_ALIASES = {"revenue": ["Total Revenue", "Operating Revenue"], "gross_profit": ["Gross Profit"], "operating_income": ["Operating Income", "EBIT"], "net_income": ["Net Income", "Net Income Common Stockholders"], "eps": ["Diluted EPS", "Basic EPS"]}
_BALANCE_ALIASES = {"total_assets": ["Total Assets"], "total_liabilities": ["Total Liabilities Net Minority Interest", "Total Debt"], "equity": ["Stockholders Equity", "Common Stock Equity"], "cash": ["Cash And Cash Equivalents", "Cash Cash Equivalents And Short Term Investments"], "total_debt": ["Total Debt", "Long Term Debt"]}
_CASHFLOW_ALIASES = {"operating_cf": ["Operating Cash Flow", "Cash Flow From Continuing Operating Activities"], "investing_cf": ["Investing Cash Flow"], "financing_cf": ["Financing Cash Flow"], "free_cf": ["Free Cash Flow"]}


def _parse_news_items(raw_news: list[dict[str, Any]]) -> list[NewsItemModel]:
    items: list[NewsItemModel] = []
    for item in raw_news[:12]:
        c = item.get("content") if isinstance(item.get("content"), dict) else item
        title = str(c.get("title") or "").strip()
        if not title:
            continue
        pub_obj = c.get("provider")
        publisher = str(pub_obj.get("displayName") or "") if isinstance(pub_obj, dict) else str(c.get("publisher") or "")
        url_obj = c.get("canonicalUrl") or c.get("clickThroughUrl")
        link = str(url_obj.get("url") or "") if isinstance(url_obj, dict) else str(c.get("link") or "")
        pub_ts = 0
        if isinstance((pub_date := c.get("pubDate")), str) and pub_date:
            try:
                pub_ts = int(datetime.fromisoformat(pub_date.replace("Z", "+00:00")).timestamp())
            except Exception:
                pub_ts = 0
        elif c.get("providerPublishTime"):
            pub_ts = int(c.get("providerPublishTime") or 0)
        items.append(NewsItemModel(title=title, publisher=publisher, link=link, published_at=pub_ts, summary=str(c.get("summary") or "")[:220]))
    return items


class YahooProvider(MarketDataProvider):
    """基于 yfinance 与 Yahoo Search REST API 的免费数据适配器。"""

    def __init__(self, max_concurrency: int = 4, enable_overnight_backfill: bool | None = None) -> None:
        self._sem = asyncio.Semaphore(max_concurrency)
        self.enable_overnight_backfill = (
            settings.openview_enable_overnight_backfill
            if enable_overnight_backfill is None
            else enable_overnight_backfill
        )
        self._summary_cache: TTLCache[str, dict[str, Any]] = TTLCache(maxsize=256, default_ttl=600)
        self._quote_cache: TTLCache[str, QuoteModel] = TTLCache(maxsize=512, default_ttl=5.0)
        self._search_cache: TTLCache[str, list[SearchResultModel]] = TTLCache(maxsize=256, default_ttl=300)
        self._events_cache: TTLCache[str, list[MarketEventModel]] = TTLCache(maxsize=256, default_ttl=1800)
        self._fundamentals_cache: TTLCache[str, FundamentalsResponse] = TTLCache(maxsize=128, default_ttl=3600)
        self._news_cache: TTLCache[str, list[NewsItemModel]] = TTLCache(maxsize=256, default_ttl=300)

    def _df_to_bars(self, sym: str, df: pd.DataFrame, interval_for_session: str) -> list[BarModel]:
        if df is None or df.empty:
            return []
        by_ts: dict[int, BarModel] = {}
        idx = df.index.tz_localize("UTC") if df.index.tz is None else df.index.tz_convert("UTC")
        align_step = ALIGN_STEP_SECONDS.get(interval_for_session)
        for ts_pd, row in zip(idx, df.itertuples(index=False)):
            o, h, l, c = (clean_float(getattr(row, col, None)) for col in ("Open", "High", "Low", "Close"))
            if o is None or h is None or l is None or c is None:
                continue
            ts_sec = int(ts_pd.timestamp())
            if align_step is not None:
                ts_sec -= ts_sec % align_step
            elif interval_for_session == "1h" and ts_sec % 1800 != 0:
                continue
            v = clean_float(getattr(row, "Volume", 0.0), 0.0) or 0.0
            session, trade_date = classify_bar_session(sym, ts_sec, interval=interval_for_session)
            by_ts[ts_sec] = BarModel(ts=ts_sec, open=o, high=h, low=l, close=c, volume=v, session=session, trade_date=trade_date)
        return [by_ts[ts] for ts in sorted(by_ts)]

    async def _merge_overnight(
        self,
        sym: str,
        interval: str,
        bars: list[BarModel],
        *,
        deep: bool = False,
        align_offset: int = 0,
    ) -> list[BarModel]:
        if not self.enable_overnight_backfill or interval not in OVERNIGHT_FETCH_SPECS or not is_us_equity_symbol(sym):
            return bars
        try:
            overnight_bars = await fetch_symbol_overnight_bars(sym, interval, deep=deep, align_offset=align_offset)
            return merge_bars_with_overnight(bars, overnight_bars)
        except Exception:
            return bars

    async def fetch_bars(
        self,
        symbol: str,
        interval: str,
        period: str | None = None,
        *,
        _deep_overnight: bool = False,
    ) -> list[BarModel]:
        sym = symbol.strip().upper()
        spec = RESAMPLE_SPEC.get(interval)
        fetch_iv = spec[0] if spec else interval
        fetch_period = period or DEFAULT_PERIOD_MAP.get(interval, "60d")
        async with self._sem:
            raw_bars = await asyncio.to_thread(
                lambda: self._df_to_bars(sym, yf.Ticker(sym).history(period=fetch_period, interval=fetch_iv, prepost=True, auto_adjust=fetch_iv in ("1d", "1wk", "1mo"), actions=False), fetch_iv)
            )
        result = aggregate_bars(sym, raw_bars, spec[1], interval) if spec else raw_bars
        offset = 1800 if spec and spec[1] >= 7200 and any(b.ts % 3600 == 1800 for b in raw_bars[:6]) else 0
        return await self._merge_overnight(sym, interval, result, deep=_deep_overnight, align_offset=offset)

    async def fetch_bars_deep_history(self, symbol: str, interval: str) -> list[BarModel]:
        sym = symbol.strip().upper()
        if interval in ("1m", "3m"):
            now_dt, by_ts = datetime.now(timezone.utc), {}
            for chunk_idx in range(4):
                end_dt, start_dt = now_dt - timedelta(days=7 * chunk_idx), now_dt - timedelta(days=7 * (chunk_idx + 1))
                try:
                    async with self._sem:
                        chunk_bars = await asyncio.to_thread(lambda s=start_dt, e=end_dt: self._df_to_bars(sym, yf.Ticker(sym).history(start=s, end=e, interval="1m", prepost=True, auto_adjust=False, actions=False), "1m"))
                    for b in chunk_bars:
                        by_ts[b.ts] = b
                except Exception:
                    if chunk_idx > 0:
                        break
                await asyncio.sleep(0.15)
            merged = [by_ts[ts] for ts in sorted(by_ts)]
            res = aggregate_bars(sym, merged, 180, "3m") if interval == "3m" else merged
            return await self._merge_overnight(sym, interval, res, deep=True)
        deep_period = "60d" if interval in ("2m", "5m", "10m", "15m", "30m") else "730d" if interval in ("1h", "2h", "4h", "6h", "12h") else "10y" if interval == "1d" else "max"
        return await self.fetch_bars(sym, interval, period=deep_period, _deep_overnight=True)

    async def _fetch_v8_chart_quote(self, sym: str) -> QuoteModel | None:
        """优先用 Yahoo v8 chart 接口提取准确昨收与最新盘前/盘后/夜盘报价，绕开 fast_info 偏差。"""
        try:
            resp = await get_http_client().get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}",
                params={"range": "1d", "interval": "1m", "includePrePost": "true"},
                headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"},
                timeout=8.0,
            )
            resp.raise_for_status()
            results = (resp.json().get("chart") or {}).get("result") or []
            if not results:
                return None
            payload = results[0]
            meta = payload.get("meta") or {}
        except Exception:
            return None

        reg_px = clean_float(meta.get("regularMarketPrice"))
        reg_ts = int(meta.get("regularMarketTime") or 0)
        prev_close_meta = clean_float(meta.get("previousClose")) or clean_float(meta.get("chartPreviousClose"))
        short_name = str(meta.get("shortName") or meta.get("longName") or sym)
        currency = str(meta.get("currency") or "USD")

        ts_list = payload.get("timestamp") or []
        quote_cols = (payload.get("indicators") or {}).get("quote") or []
        closes = (quote_cols[0].get("close") or []) if quote_cols and isinstance(quote_cols[0], dict) else []
        last_1m_ts: int | None = None
        last_1m_close: float | None = None
        for idx in range(min(len(ts_list), len(closes)) - 1, -1, -1):
            c_val = clean_float(closes[idx])
            if c_val is not None and c_val > 0:
                last_1m_ts = int(ts_list[idx])
                last_1m_close = c_val
                break

        now_ts = int(time.time())
        price: float | None = None
        prev_close: float | None = prev_close_meta
        updated_at = reg_ts if reg_ts > 0 else now_ts
        status = get_current_market_status(sym, now_ts=now_ts)

        if is_us_equity_symbol(sym):
            cur_us_sess = classify_us_equity_session(now_ts)[0]
            last_1m_sess = classify_us_equity_session(last_1m_ts)[0] if last_1m_ts is not None else None
            latest_ov = None
            if self.enable_overnight_backfill and cur_us_sess == "overnight":
                cache_key = (sym, "15second", "hour")
                raw_15s = _RAW_CACHE.get(cache_key)
                if raw_15s is None:
                    try:
                        fetched = await fetch_overnight_batch_raw([sym], rh_interval="15second", span="hour", chunk_size=1)
                        raw_15s = fetched.get(sym, [])
                        _RAW_CACHE.set(cache_key, raw_15s)
                    except Exception:
                        raw_15s = []
                if raw_15s and (now_ts - raw_15s[-1].ts) <= 1200:
                    latest_ov = raw_15s[-1]

            if latest_ov is not None:
                price = latest_ov.close
                prev_close = reg_px if (reg_px is not None and reg_px > 0) else prev_close_meta
                updated_at = latest_ov.ts
                status = get_current_market_status(sym, now_ts=latest_ov.ts)
            elif (
                last_1m_close is not None
                and last_1m_ts is not None
                and last_1m_ts > reg_ts + 60
                and last_1m_sess in ("pre", "post", "overnight")
            ):
                price = last_1m_close
                prev_close = reg_px if (reg_px is not None and reg_px > 0) else prev_close_meta
                updated_at = last_1m_ts
                status = get_current_market_status(sym, now_ts=now_ts if cur_us_sess == "closed" else last_1m_ts)
            else:
                if (
                    last_1m_close is not None
                    and last_1m_ts is not None
                    and last_1m_ts > reg_ts + 60
                    and last_1m_sess == "regular"
                ):
                    price = last_1m_close
                    updated_at = last_1m_ts
                else:
                    price = reg_px if reg_px is not None else last_1m_close
                    updated_at = reg_ts if reg_ts > 0 else (last_1m_ts or now_ts)
                prev_close = prev_close_meta
                if cur_us_sess == "closed":
                    status = get_current_market_status(sym, now_ts=now_ts)
                elif cur_us_sess == "overnight" and reg_ts > 0:
                    status = get_current_market_status(sym, now_ts=reg_ts)
        else:
            if last_1m_close is not None and last_1m_ts is not None and last_1m_ts >= reg_ts:
                price = last_1m_close
                updated_at = last_1m_ts
            else:
                price = reg_px if reg_px is not None else last_1m_close
                updated_at = reg_ts if reg_ts > 0 else (last_1m_ts or now_ts)
            prev_close = prev_close_meta

        if price is None:
            return None
        change = (price - prev_close) if (prev_close is not None and prev_close > 0) else None
        change_pct = ((change / prev_close) * 100.0) if (change is not None and prev_close and prev_close > 0) else None
        return QuoteModel(
            symbol=sym,
            name=short_name,
            price=price,
            prev_close=prev_close,
            change=change,
            change_percent=change_pct,
            market_type=status["market_type"],
            session=status["session"],
            session_label=status["session_label"],
            currency=currency,
            updated_at=updated_at,
        )

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        sym = symbol.strip().upper()
        if (cached := self._quote_cache.get(sym)) is not None:
            return cached

        async with self._sem:
            v8_quote = await self._fetch_v8_chart_quote(sym)
        if v8_quote is not None:
            self._quote_cache.set(sym, v8_quote)
            return v8_quote

        def _sync_quote() -> QuoteModel:
            ticker = yf.Ticker(sym)
            fast = ticker.fast_info
            price = clean_float(getattr(fast, "last_price", None))
            prev_close = clean_float(getattr(fast, "regular_market_previous_close", None)) or clean_float(getattr(fast, "previous_close", None))
            if price is None and (df := ticker.history(period="5d", interval="1m", prepost=True, actions=False)) is not None and not df.empty:
                price = clean_float(df["Close"].dropna().iloc[-1])
            change = (price - prev_close) if (price is not None and prev_close) else None
            change_pct = ((change / prev_close) * 100.0) if (change is not None and prev_close) else None
            status = get_current_market_status(sym)
            return QuoteModel(symbol=sym, name=sym, price=price, prev_close=prev_close, change=change, change_percent=change_pct, market_type=status["market_type"], session=status["session"], session_label=status["session_label"], currency=str(getattr(fast, "currency", None) or "USD"), updated_at=int(time.time()))

        async with self._sem:
            fallback_quote = await asyncio.to_thread(_sync_quote)
        self._quote_cache.set(sym, fallback_quote)
        return fallback_quote

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        q = query.strip()
        if not q:
            return _NORMALIZED_FALLBACK[:12]
        cache_key = q.upper()
        if (cached := self._search_cache.get(cache_key)) is not None:
            return cached
        results: list[SearchResultModel] = []
        try:
            async with self._sem:
                resp = await get_http_client().get(
                    "https://query2.finance.yahoo.com/v1/finance/search",
                    params={"q": q, "quotesCount": 15, "newsCount": 0},
                    headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"}, timeout=6.0,
                )
                resp.raise_for_status()
                data = resp.json()
            for item in data.get("quotes", []):
                if (sym := item.get("symbol")):
                    results.append(SearchResultModel(symbol=sym, name=item.get("shortname") or item.get("longname") or sym, exchange=item.get("exchDisp") or item.get("exchange") or "", quote_type=item.get("quoteType") or "", market_type=detect_market_type(sym)))
        except Exception:
            results = []
        if not results:
            lq = q.lower()
            results = [i for i in _NORMALIZED_FALLBACK if lq in i.symbol.lower() or lq in i.name.lower()]
        self._search_cache.set(cache_key, results)
        return results

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        sym = symbol.strip().upper()
        if (cached := self._summary_cache.get(sym)) is not None:
            return cached

        def _sync_summary() -> dict[str, Any]:
            ticker = yf.Ticker(sym)
            fast = ticker.fast_info
            try:
                info = ticker.info or {}
            except Exception:
                info = {}
            return {
                "symbol": sym, "name": info.get("shortName") or info.get("longName") or sym,
                "exchange": info.get("exchange") or getattr(fast, "exchange", "") or "",
                "sector": info.get("sector") or "", "industry": info.get("industry") or "",
                "currency": getattr(fast, "currency", None) or info.get("currency") or "USD",
                "price": getattr(fast, "last_price", None) or info.get("regularMarketPrice"),
                "prev_close": getattr(fast, "regular_market_previous_close", None) or info.get("regularMarketPreviousClose") or getattr(fast, "previous_close", None) or info.get("previousClose"),
                "day_high": getattr(fast, "day_high", None) or info.get("dayHigh"),
                "day_low": getattr(fast, "day_low", None) or info.get("dayLow"),
                "year_high": getattr(fast, "year_high", None) or info.get("fiftyTwoWeekHigh"),
                "year_low": getattr(fast, "year_low", None) or info.get("fiftyTwoWeekLow"),
                "market_cap": getattr(fast, "market_cap", None) or info.get("marketCap"),
                "pe_ratio": info.get("trailingPE"), "forward_pe": info.get("forwardPE"),
                "dividend_yield": info.get("dividendYield"), "beta": info.get("beta"), "avg_volume": info.get("averageVolume"),
                **get_current_market_status(sym),
            }

        async with self._sem:
            summary = await asyncio.to_thread(_sync_summary)
        self._summary_cache.set(sym, summary)
        return summary

    @staticmethod
    def _extract_statement_periods(df: Any, field_aliases: dict[str, list[str]], limit: int = 6) -> list[FinancialPeriodModel]:
        if df is None or getattr(df, "empty", True):
            return []
        cols = sorted(list(df.columns)[:limit], key=lambda c: str(c))
        index_lookup = {str(idx).strip().lower(): idx for idx in df.index}
        periods: list[FinancialPeriodModel] = []
        for col in cols:
            label = col.strftime("%Y-%m-%d") if hasattr(col, "strftime") else str(col)[:10]
            metrics: dict[str, float | None] = {}
            for key, aliases in field_aliases.items():
                val = next((v for a in aliases if (m := index_lookup.get(a.lower())) is not None and (v := clean_float(df.loc[m, col])) is not None), None)
                metrics[key] = val
            periods.append(FinancialPeriodModel(period=label, metrics=metrics))
        return periods

    async def fetch_events(self, symbol: str) -> list[MarketEventModel]:
        sym = symbol.strip().upper()
        if (cached := self._events_cache.get(sym)) is not None:
            return cached

        def _sync_events() -> list[MarketEventModel]:
            ticker, events = yf.Ticker(sym), []
            to_utc = lambda t: t.tz_localize("UTC") if t.tzinfo is None else t.tz_convert("UTC")
            for attr, ev_type, tail_n in (("dividends", "D", 30), ("splits", "S", 20)):
                try:
                    if (series := getattr(ticker, attr)) is not None and not series.empty:
                        for ts_pd, val in series.tail(tail_n).items():
                            if (v := clean_float(val)) is not None and v > 0:
                                dt = to_utc(ts_pd)
                                events.append(MarketEventModel(ts=int(dt.timestamp()), date=dt.strftime("%Y-%m-%d"), event_type=ev_type, title=f"分红 ${v:.3f}" if ev_type == "D" else f"拆股 {v:g}:1", detail=f"每股现金分红 ${v:.4f}" if ev_type == "D" else f"股票拆分比例 {v:g}:1", value=v))
                except Exception:
                    pass
            try:
                if (earn := ticker.earnings_dates) is not None and not earn.empty:
                    for ts_pd, row in earn.head(16).iterrows():
                        dt = to_utc(ts_pd)
                        eps_est, eps_rep, surp = clean_float(row.get("EPS Estimate")), clean_float(row.get("Reported EPS")), clean_float(row.get("Surprise(%)"))
                        parts = [p for p in (f"预期 EPS: {eps_est:.2f}" if eps_est is not None else "", f"实际 EPS: {eps_rep:.2f}" if eps_rep is not None else "", f"超预期: {surp:+.2f}%" if surp is not None else "") if p]
                        events.append(MarketEventModel(ts=int(dt.timestamp()), date=dt.strftime("%Y-%m-%d"), event_type="E", title=f"财报 EPS {eps_rep:.2f}" if eps_rep is not None else "财报发布", detail=" | ".join(parts) if parts else "季度财务报告", value=eps_rep if eps_rep is not None else eps_est))
            except Exception:
                pass
            events.sort(key=lambda e: e.ts)
            return events

        async with self._sem:
            events = await asyncio.to_thread(_sync_events)
        self._events_cache.set(sym, events)
        return events

    async def fetch_news(self, symbol: str) -> list[NewsItemModel]:
        sym = symbol.strip().upper()
        if (cached := self._news_cache.get(sym)) is not None:
            return cached

        def _sync_news() -> list[NewsItemModel]:
            try:
                return _parse_news_items(yf.Ticker(sym).news or [])
            except Exception:
                return []

        async with self._sem:
            items = await asyncio.to_thread(_sync_news)
        self._news_cache.set(sym, items)
        return items

    async def fetch_fundamentals(self, symbol: str, period_type: Literal["annual", "quarterly"] = "annual") -> FundamentalsResponse:
        sym, cache_key = symbol.strip().upper(), f"{symbol.strip().upper()}:{period_type}"
        if (cached := self._fundamentals_cache.get(cache_key)) is not None:
            return cached

        def _sync_fundamentals() -> FundamentalsResponse:
            ticker = yf.Ticker(sym)
            income_p: list[FinancialPeriodModel] = []; balance_p: list[FinancialPeriodModel] = []; cashflow_p: list[FinancialPeriodModel] = []
            ratings = AnalystRatingsModel(); is_q = period_type == "quarterly"
            if detect_market_type(sym) == "us_equity":
                for target, attr, aliases in ((income_p, "quarterly_income_stmt" if is_q else "income_stmt", _INCOME_ALIASES), (balance_p, "quarterly_balance_sheet" if is_q else "balance_sheet", _BALANCE_ALIASES), (cashflow_p, "quarterly_cashflow" if is_q else "cashflow", _CASHFLOW_ALIASES)):
                    try:
                        target.extend(self._extract_statement_periods(getattr(ticker, attr), aliases))
                    except Exception:
                        pass
                try:
                    if (rec := ticker.recommendations_summary) is not None and not rec.empty:
                        row = rec.iloc[0]
                        ratings.strong_buy, ratings.buy, ratings.hold, ratings.sell, ratings.strong_sell = (int(row.get(k, 0) or 0) for k in ("strongBuy", "buy", "hold", "sell", "strongSell"))
                except Exception:
                    pass
                try:
                    targets = ticker.analyst_price_targets or {}
                    ratings.target_mean, ratings.target_high, ratings.target_low = (clean_float(targets.get(k)) for k in ("mean", "high", "low"))
                except Exception:
                    pass
                try:
                    info = ticker.info or {}
                    ratings.recommendation = str(info.get("recommendationKey") or "")
                    ratings.target_mean = ratings.target_mean or clean_float(info.get("targetMeanPrice"))
                    ratings.target_high = ratings.target_high or clean_float(info.get("targetHighPrice"))
                    ratings.target_low = ratings.target_low or clean_float(info.get("targetLowPrice"))
                except Exception:
                    pass
            try:
                news_items = _parse_news_items(ticker.news or [])
            except Exception:
                news_items = []
            self._news_cache.set(sym, news_items)
            return FundamentalsResponse(symbol=sym, period_type=period_type, income=income_p, balance=balance_p, cashflow=cashflow_p, ratings=ratings, news=news_items)

        async with self._sem:
            res = await asyncio.to_thread(_sync_fundamentals)
        self._fundamentals_cache.set(cache_key, res)
        return res
