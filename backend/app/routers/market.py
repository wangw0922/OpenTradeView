"""行情检索、K 线、报价、基本面与缓存状态路由。"""

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from app.core.timeframes import VALID_INTERVAL_PATTERN
from app.models import BarModel, BarsResponse, FundamentalsResponse, MarketEventModel, QuoteModel, SearchResultModel
from app.sessions import get_current_market_status, is_us_equity_symbol

router = APIRouter(prefix="/api", tags=["market"])


@router.get("/search", response_model=list[SearchResultModel])
async def search_symbols(request: Request, q: str = Query(default="", max_length=60)):
    return await request.app.state.provider.search_symbols(q)


@router.get("/bars", response_model=BarsResponse)
async def get_bars(
    request: Request,
    symbol: str = Query(..., min_length=1, max_length=32),
    interval: str = Query(default="5m", pattern=VALID_INTERVAL_PATTERN),
    session_mode: Literal["eth", "rth"] = Query(default="eth"),
    limit: int = Query(default=800, ge=10, le=5000),
    before_ts: int | None = Query(default=None, ge=1),
    refresh: bool = Query(default=False),
):
    try:
        resp = await request.app.state.bar_store.get_bars(
            symbol=symbol, interval=interval, session_mode=session_mode,
            limit=limit, before_ts=before_ts, refresh=refresh,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"获取 {symbol} K线数据失败: {exc}") from exc

    if before_ts is None and (streamer := getattr(request.app.state, "streamer", None)) is not None:
        sym = resp.symbol
        if (overlay := streamer.get_live_bars_overlay(sym, interval)):
            filter_rth = session_mode == "rth" and interval not in ("1d", "1wk", "1mo") and is_us_equity_symbol(sym)
            by_ts: dict[int, BarModel] = {b.ts: b for b in resp.bars}
            for lb in overlay:
                if filter_rth and lb.session != "regular":
                    continue
                if (cur := by_ts.get(lb.ts)) is not None:
                    by_ts[lb.ts] = cur.model_copy(update={"high": max(cur.high, lb.high), "low": min(cur.low, lb.low), "close": lb.close, "volume": max(cur.volume, lb.volume)})
                else:
                    by_ts[lb.ts] = lb
            resp = resp.model_copy(update={"bars": [by_ts[ts] for ts in sorted(by_ts)][-limit:]})
    return resp


@router.get("/quote", response_model=QuoteModel)
async def get_quote(request: Request, symbol: str = Query(..., min_length=1, max_length=32)):
    streamer = getattr(request.app.state, "streamer", None)
    if streamer is not None and (fresh := streamer.get_fresh_quote(symbol, max_age_sec=30.0)) is not None:
        return fresh
    try:
        quote = await request.app.state.provider.fetch_quote(symbol)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"获取 {symbol} 实时报价失败: {exc}") from exc
    if streamer is not None:
        streamer.seed_quote(quote)
    return quote


@router.get("/summary/{symbol}")
async def get_summary(request: Request, symbol: str):
    try:
        summary = await request.app.state.provider.fetch_summary(symbol)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"获取 {symbol} 基本面摘要失败: {exc}") from exc
    if not isinstance(summary, dict):
        return summary
    out = dict(summary)
    status = get_current_market_status(symbol)
    out["session"] = status["session"]
    out["session_label"] = status["session_label"]
    streamer = getattr(request.app.state, "streamer", None)
    if streamer is not None and (fresh := streamer.get_fresh_quote(symbol, max_age_sec=120.0)) is not None and fresh.price is not None:
        out["price"] = fresh.price
        out["prev_close"] = fresh.prev_close
        out["session"] = fresh.session
        out["session_label"] = fresh.session_label
        if out.get("day_high") is not None and fresh.price > out["day_high"]:
            out["day_high"] = fresh.price
        if out.get("day_low") is not None and fresh.price < out["day_low"]:
            out["day_low"] = fresh.price
    return out


@router.get("/events/{symbol}", response_model=list[MarketEventModel])
async def get_events(request: Request, symbol: str):
    try:
        return await request.app.state.provider.fetch_events(symbol)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"获取 {symbol} 公司事件失败: {exc}") from exc


@router.get("/fundamentals/{symbol}", response_model=FundamentalsResponse)
async def get_fundamentals(
    request: Request, symbol: str, period_type: Literal["annual", "quarterly"] = Query(default="annual")
):
    try:
        return await request.app.state.provider.fetch_fundamentals(symbol, period_type=period_type)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"获取 {symbol} 财务数据失败: {exc}") from exc


@router.get("/cache/status")
async def get_cache_status(request: Request):
    stats = request.app.state.bar_store.get_cache_stats()
    archiver = request.app.state.archiver
    return {**stats, "last_archive_run_at": archiver.last_run_at, "last_archived_bars": archiver.last_archived_bars}
