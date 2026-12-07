"""可插拔行情数据源抽象接口。"""

from abc import ABC, abstractmethod
from typing import Any, Literal

from app.models import (
    AnalystRatingsModel,
    BarModel,
    FundamentalsResponse,
    MarketEventModel,
    NewsItemModel,
    QuoteModel,
    SearchResultModel,
)


class MarketDataProvider(ABC):
    """行情数据提供者基类。"""

    @abstractmethod
    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
        """拉取指定标的和周期的历史 K 线。"""

    async def fetch_bars_deep_history(self, symbol: str, interval: str) -> list[BarModel]:
        return await self.fetch_bars(symbol, interval, period=None)

    async def fetch_bars_range(
        self,
        symbol: str,
        interval: str,
        start_ts: int,
        end_ts: int,
        *,
        max_pages: int = 35,
    ) -> list[BarModel]:
        """按起止 Unix 秒级时间戳拉取历史 K 线区间（默认基于最近数据裁剪）。"""
        bars = await self.fetch_bars(symbol, interval, period=None)
        return [b for b in bars if start_ts <= b.ts <= end_ts]

    @abstractmethod
    async def fetch_quote(self, symbol: str) -> QuoteModel:
        """拉取单标的最新报价快照。"""

    @abstractmethod
    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        """搜索标的联想列表。"""

    @abstractmethod
    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        """拉取标的基本面与概况信息。"""

    async def fetch_events(self, symbol: str) -> list[MarketEventModel]:
        return []

    async def fetch_news(self, symbol: str) -> list[NewsItemModel]:
        """轻量拉取单标的新闻流，默认降级复用 fetch_fundamentals。"""
        return (await self.fetch_fundamentals(symbol, "annual")).news

    async def fetch_fundamentals(
        self, symbol: str, period_type: Literal["annual", "quarterly"] = "annual"
    ) -> FundamentalsResponse:
        return FundamentalsResponse(
            symbol=symbol.strip().upper(),
            period_type=period_type,
            income=[],
            balance=[],
            cashflow=[],
            ratings=AnalystRatingsModel(),
            news=[],
        )
