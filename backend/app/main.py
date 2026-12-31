"""OpenView FastAPI 应用入口。"""

from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from app.auth import is_request_authenticated, router as auth_router
from app.config import settings
from app.core.http_safe import close_http_client
from app.db import close_db_connections, init_db
from app.providers.base import MarketDataProvider
from app.providers.composite import CompositeMarketDataProvider
from app.providers.okx import OkxProvider
from app.providers.yahoo import YahooProvider
from app.routers import alerts, backtest, drawings, gg_screener, layouts, market, market_hub, notes, paper, quant, scripts, templates, watchlist, ws
from app.services.alert_engine import AlertEngine
from app.services.archiver import BackgroundArchiver
from app.services.bar_store import BarStoreService
from app.services.market_hub import MarketHubService
from app.services.okx_trader import OkxTrader
from app.services.quant_engine import QuantEngine
from app.services.streamer import QuoteStreamer

PUBLIC_API_PATHS = {"/api/health", "/api/auth/status", "/api/auth/login", "/api/auth/logout"}
DEFAULT_LOCAL_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8088",
    "http://127.0.0.1:8088",
]


def create_app(
    db_path: str | None = None,
    provider: MarketDataProvider | None = None,
    enable_background_tasks: bool | None = None,
) -> FastAPI:
    effective_db_path = db_path or settings.openview_db_path
    effective_provider = provider or CompositeMarketDataProvider(YahooProvider(), OkxProvider())
    has_yahoo = isinstance(effective_provider, (YahooProvider, CompositeMarketDataProvider))
    has_okx = isinstance(effective_provider, (OkxProvider, CompositeMarketDataProvider))
    bg_enabled = (
        settings.openview_enable_background_tasks
        if enable_background_tasks is None
        else enable_background_tasks
    )

    bar_store = BarStoreService(provider=effective_provider, db_path=effective_db_path)
    archiver = BackgroundArchiver(
        bar_store=bar_store,
        interval_sec=settings.openview_archive_interval_sec,
        db_path=effective_db_path,
        enable_overnight_backfill=settings.openview_enable_overnight_backfill and has_yahoo,
    )
    streamer = QuoteStreamer(
        provider=effective_provider,
        bar_store=bar_store,
        poll_interval_sec=settings.openview_stream_interval_sec,
        enable_yahoo_ws=settings.openview_enable_yahoo_ws and has_yahoo,
        enable_okx_ws=settings.openview_enable_okx_ws and has_okx,
        enable_tv_ws=has_yahoo,
        bar_sync_interval_sec=settings.openview_bar_sync_interval_sec,
        db_path=effective_db_path,
        record_watchlist=bg_enabled,
    )
    alert_engine = AlertEngine(
        bar_store=bar_store,
        streamer=streamer,
        db_path=effective_db_path,
        interval_sec=settings.openview_alert_interval_sec,
    )
    market_hub_service = MarketHubService(provider=effective_provider, db_path=effective_db_path)
    quant_engine = QuantEngine(
        bar_store=bar_store,
        streamer=streamer,
        trader=OkxTrader(),
        market_hub=market_hub_service,
        db_path=effective_db_path,
        interval_sec=settings.openview_quant_interval_sec,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        init_db(effective_db_path)
        if bg_enabled:
            archiver.start()
            streamer.start()
            alert_engine.start()
            quant_engine.start()
        try:
            yield
        finally:
            if bg_enabled:
                await quant_engine.stop()
                await alert_engine.stop()
                await archiver.stop()
                await streamer.stop()
            await close_http_client()
            close_db_connections(effective_db_path)

    app = FastAPI(title="OpenView API", version="0.1.0", lifespan=lifespan)
    app.state.db_path = effective_db_path
    app.state.provider = effective_provider
    app.state.bar_store = bar_store
    app.state.archiver = archiver
    app.state.streamer = streamer
    app.state.alert_engine = alert_engine
    app.state.market_hub = market_hub_service
    app.state.quant_engine = quant_engine

    raw_origins = [o.strip() for o in settings.openview_cors_origins.split(",") if o.strip()]
    if not raw_origins or raw_origins == ["*"]:
        cors_origins = DEFAULT_LOCAL_ORIGINS
    else:
        cors_origins = [o for o in raw_origins if o != "*"]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def auth_gate_middleware(request: Request, call_next):
        path = request.url.path
        if path.startswith("/api") and path not in PUBLIC_API_PATHS:
            if not is_request_authenticated(request):
                return JSONResponse(status_code=401, content={"detail": "需要访问密码验证"})
        return await call_next(request)

    @app.get("/api/health")
    def health_check():
        return {"status": "ok", "service": "openview-backend"}

    for r in (
        auth_router,
        market.router,
        watchlist.router,
        drawings.router,
        layouts.router,
        scripts.router,
        backtest.router,
        alerts.router,
        templates.router,
        paper.router,
        quant.router,
        notes.router,
        market_hub.router,
        gg_screener.router,
        ws.router,
    ):
        app.include_router(r)

    static_dir = Path(__file__).resolve().parents[2] / "frontend_dist"
    if static_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(static_dir), html=True), name="static")

    return app


app = create_app()
