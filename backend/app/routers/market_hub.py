"""市场全景与大盘云图路由（筛选器、日历、聚合新闻、Treemap 云图与预设管理）。"""

from fastapi import APIRouter, HTTPException, Query, Request

from app.models import (
    AggregatedNewsResponse,
    CalendarResponse,
    HeatmapPresetCreateRequest,
    HeatmapPresetModel,
    HeatmapPresetUpdateRequest,
    HeatmapResponse,
    HeatmapSparklinesResponse,
    MarketOverviewResponse,
    ScreenerResponse,
)

router = APIRouter(tags=["market_hub"])


@router.get("/api/market/screener", response_model=ScreenerResponse)
async def get_market_screener(
    request: Request,
    pool: str = Query(default="sp_core", pattern="^(sp_core|watchlist|all)$"),
    sort: str = Query(
        default="change_percent",
        pattern="^(symbol|price|change_percent|amplitude_pct|volume|dollar_volume|market_cap|pe_ratio|rsi14)$",
    ),
    order: str = Query(default="desc", pattern="^(asc|desc)$"),
    q: str = Query(default=""),
    sector: str = Query(default="all"),
    rsi_filter: str = Query(default="all", pattern="^(all|overbought|oversold)$"),
):
    hub = request.app.state.market_hub
    return await hub.get_screener(pool=pool, sort=sort, order=order, q=q, sector=sector, rsi_filter=rsi_filter)


@router.get("/api/market/calendar", response_model=CalendarResponse)
async def get_market_calendar(
    request: Request,
    scope: str = Query(default="watchlist", pattern="^(watchlist|core)$"),
):
    hub = request.app.state.market_hub
    return await hub.get_calendar(scope=scope)


@router.get("/api/market/news", response_model=AggregatedNewsResponse)
async def get_market_news(
    request: Request,
    scope: str = Query(default="watchlist", pattern="^(watchlist|symbol)$"),
    symbol: str = Query(default="AAPL"),
):
    hub = request.app.state.market_hub
    return await hub.get_news(scope=scope, symbol=symbol)


@router.get("/api/market/heatmap", response_model=HeatmapResponse)
async def get_market_heatmap(
    request: Request,
    preset: str = Query(default="sp_core"),
    group_id: str = Query(default="all"),
):
    hub = request.app.state.market_hub
    return await hub.get_heatmap(preset=preset, group_id=group_id)


@router.get("/api/market/heatmap/sparklines", response_model=HeatmapSparklinesResponse)
async def get_market_heatmap_sparklines(
    request: Request,
    symbols: str = Query(..., min_length=1),
    period: str = Query(default="1d", pattern="^(1d|1w|1m|3m|6m|ytd|1y)$"),
):
    hub = request.app.state.market_hub
    sym_list = [s.strip() for s in symbols.split(",") if s.strip()]
    return await hub.get_heatmap_sparklines(sym_list, period=period)


@router.get("/api/market/overview", response_model=MarketOverviewResponse)
async def get_market_overview(
    request: Request,
    refresh: bool = Query(default=False),
):
    hub = request.app.state.market_hub
    return await hub.get_market_overview(refresh=refresh)


@router.get("/api/heatmaps", response_model=list[HeatmapPresetModel])
def list_heatmap_presets(request: Request):
    hub = request.app.state.market_hub
    return hub.list_heatmap_presets()


@router.post("/api/heatmaps", response_model=HeatmapPresetModel)
def create_heatmap_preset(request: Request, payload: HeatmapPresetCreateRequest):
    hub = request.app.state.market_hub
    if not payload.name.strip():
        raise HTTPException(status_code=400, detail="云图名称不能为空")
    return hub.create_heatmap_preset(payload.name, payload.symbols)


@router.put("/api/heatmaps/{preset_id}", response_model=HeatmapPresetModel)
def update_heatmap_preset(request: Request, preset_id: str, payload: HeatmapPresetUpdateRequest):
    hub = request.app.state.market_hub
    updated = hub.update_heatmap_preset(preset_id, name=payload.name, symbols=payload.symbols)
    if not updated:
        raise HTTPException(status_code=404, detail="自定义云图不存在")
    return updated


@router.delete("/api/heatmaps/{preset_id}")
def delete_heatmap_preset(request: Request, preset_id: str):
    hub = request.app.state.market_hub
    if not hub.delete_heatmap_preset(preset_id):
        raise HTTPException(status_code=404, detail="自定义云图不存在")
    return {"deleted": preset_id}
