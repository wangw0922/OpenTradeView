"""多市场组合数据路由器：加密货币统一分流至 OKX，其余资产走 Yahoo Finance。"""

from __future__ import annotations

import asyncio
from typing import Any, Literal

from app.models import (
    BarModel,
    FundamentalsResponse,
    MarketEventModel,
    NewsItemModel,
    QuoteModel,
    SearchResultModel,
)
from app.providers.base import MarketDataProvider
from app.providers.okx import OkxProvider
from app.providers.yahoo import YahooProvider
from app.sessions import is_crypto_symbol

_CRYPTO_HINT_TOKENS = {
    "BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT",
    "PEPE", "SUI", "TON", "LTC", "ARB", "OP", "OKB", "SHIB", "USDT", "USDC", "SWAP",
}


class CompositeMarketDataProvider(MarketDataProvider):
    """按资产类别路由请求：crypto -> OkxProvider，stocks/ETFs/futures/forex -> YahooProvider。"""

    def __init__(self, yahoo: YahooProvider | None = None, okx: OkxProvider | None = None) -> None:
        self.yahoo = yahoo or YahooProvider()
        self.okx = okx or OkxProvider()

    def _pick(self, symbol: str) -> MarketDataProvider:
        return self.okx if is_crypto_symbol(symbol) else self.yahoo

    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
        return await self._pick(symbol).fetch_bars(symbol, interval, period=period)

    async def fetch_bars_deep_history(self, symbol: str, interval: str) -> list[BarModel]:
        return await self._pick(symbol).fetch_bars_deep_history(symbol, interval)

    async def fetch_bars_range(
        self,
        symbol: str,
        interval: str,
        start_ts: int,
        end_ts: int,
        *,
        max_pages: int = 35,
    ) -> list[BarModel]:
        return await self._pick(symbol).fetch_bars_range(symbol, interval, start_ts, end_ts, max_pages=max_pages)

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        return await self._pick(symbol).fetch_quote(symbol)

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        return await self._pick(symbol).fetch_summary(symbol)

    async def fetch_events(self, symbol: str) -> list[MarketEventModel]:
        return await self._pick(symbol).fetch_events(symbol)

    async def fetch_news(self, symbol: str) -> list[NewsItemModel]:
        return await self._pick(symbol).fetch_news(symbol)

    async def fetch_fundamentals(
        self, symbol: str, period_type: Literal["annual", "quarterly"] = "annual"
    ) -> FundamentalsResponse:
        return await self._pick(symbol).fetch_fundamentals(symbol, period_type=period_type)

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        q = query.strip().upper()
        yahoo_res, okx_res = await asyncio.gather(
            self.yahoo.search_symbols(query),
            self.okx.search_symbols(query),
            return_exceptions=True,
        )
        yahoo_items = [
            it for it in (yahoo_res if isinstance(yahoo_res, list) else []) if it.market_type != "crypto"
        ]
        okx_items = okx_res if isinstance(okx_res, list) else []

        if not q:
            return (yahoo_items[:9] + okx_items[:6])[:15]

        prefer_okx = (
            "-USDT" in q
            or "-SWAP" in q
            or "USDT" in q
            or "SWAP" in q
            or q in _CRYPTO_HINT_TOKENS
            or any(q.startswith(tok + "-") for tok in _CRYPTO_HINT_TOKENS)
        )
        merged: list[SearchResultModel] = []
        seen: set[str] = set()
        for item in (okx_items + yahoo_items) if prefer_okx else (yahoo_items + okx_items):
            if item.symbol in seen:
                continue
            seen.add(item.symbol)
            merged.append(item)
        return merged[:25]
