"""欧易自动量化控制台 REST 路由（密钥加密仓 + 策略工坊回测 + 机器人生命周期 + 全局急停）。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.models import (
    IntervalStr,
    QuantBacktestRequest,
    QuantBacktestResponse,
    QuantBotCreateRequest,
    QuantBotModel,
    QuantBotUpdateRequest,
    QuantCredentialSaveRequest,
    QuantCredentialStatusModel,
    QuantDashboardSnapshotModel,
    QuantEnv,
    QuantGlobalConfigModel,
    QuantGlobalConfigPatchRequest,
    QuantHistorySyncRequest,
    QuantHistorySyncStatusModel,
    QuantInstrumentRuleModel,
    QuantWalkForwardRequest,
    QuantWalkForwardResponse,
)
from app.services.okx_trader import OkxApiError
from app.services.quant_engine import QuantEngine

router = APIRouter(prefix="/api/quant", tags=["quant"])


def _engine(request: Request) -> QuantEngine:
    eng = getattr(request.app.state, "quant_engine", None)
    if eng is None:
        raise HTTPException(status_code=503, detail="量化服务尚未初始化")
    return eng


class GridRecommendRequest(BaseModel):
    symbol: str = Field(..., min_length=2, max_length=32)
    interval: IntervalStr = "15m"
    grid_count: int = Field(default=8, ge=3, le=30)


@router.get("/dashboard", response_model=QuantDashboardSnapshotModel)
def get_quant_dashboard(request: Request):
    return _engine(request).get_dashboard()


@router.patch("/config", response_model=QuantGlobalConfigModel)
def patch_quant_config(request: Request, body: QuantGlobalConfigPatchRequest):
    try:
        return _engine(request).update_global_config(body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/config/test-feishu")
async def test_quant_feishu(request: Request):
    ok, detail = await _engine(request).send_feishu_test()
    if not ok:
        raise HTTPException(status_code=400, detail=detail)
    return {"ok": True, "detail": detail}


@router.post("/config/test-telegram")
async def test_quant_telegram(request: Request):
    ok, detail = await _engine(request).send_telegram_test()
    if not ok:
        raise HTTPException(status_code=400, detail=detail)
    return {"ok": True, "detail": detail}


@router.post("/credentials", response_model=QuantCredentialStatusModel)
def save_quant_credentials(request: Request, body: QuantCredentialSaveRequest):
    try:
        return _engine(request).save_credentials(body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/credentials/{env}/verify", response_model=QuantCredentialStatusModel)
async def verify_quant_credentials(request: Request, env: QuantEnv):
    try:
        return await _engine(request).verify_credentials(env)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OkxApiError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/credentials/{env}", response_model=QuantCredentialStatusModel)
def delete_quant_credentials(request: Request, env: QuantEnv):
    return _engine(request).delete_credentials(env)


@router.get("/instruments", response_model=list[QuantInstrumentRuleModel])
async def list_quant_instruments(request: Request, env: QuantEnv = Query(default="simulated")):
    try:
        return await _engine(request).trader.list_supported_instruments(env)
    except OkxApiError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/grid-recommend")
async def recommend_quant_grid(request: Request, body: GridRecommendRequest):
    try:
        return await _engine(request).recommend_grid(body.symbol, body.interval, body.grid_count)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/backtest", response_model=QuantBacktestResponse)
async def run_quant_backtest_endpoint(request: Request, body: QuantBacktestRequest):
    try:
        return await _engine(request).run_backtest(body)
    except (ValueError, OkxApiError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/backtest/walk-forward", response_model=QuantWalkForwardResponse)
async def run_quant_walk_forward_endpoint(request: Request, body: QuantWalkForwardRequest):
    try:
        return await _engine(request).run_walk_forward(body)
    except (ValueError, OkxApiError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/history/sync", response_model=QuantHistorySyncStatusModel)
async def start_quant_history_sync(request: Request, body: QuantHistorySyncRequest):
    try:
        return _engine(request).start_history_sync(body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/history/status", response_model=QuantHistorySyncStatusModel)
def get_quant_history_status(
    request: Request,
    symbols: str = Query(default=""),
    interval: IntervalStr = Query(default="5m"),
):
    sym_list = [s.strip() for s in symbols.split(",") if s.strip()] if symbols else None
    return _engine(request).get_history_status(sym_list, interval)


@router.post("/history/cancel", response_model=QuantHistorySyncStatusModel)
async def cancel_quant_history_sync(request: Request):
    return await _engine(request).cancel_history_sync()


@router.post("/bots", response_model=QuantBotModel)
def create_quant_bot(request: Request, body: QuantBotCreateRequest):
    try:
        return _engine(request).create_bot(body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.patch("/bots/{bot_id}", response_model=QuantBotModel)
def update_quant_bot(request: Request, bot_id: str, body: QuantBotUpdateRequest):
    try:
        return _engine(request).update_bot(bot_id, body)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="量化机器人不存在") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/bots/{bot_id}")
def delete_quant_bot(request: Request, bot_id: str):
    try:
        _engine(request).delete_bot(bot_id)
        return {"deleted": bot_id}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="量化机器人不存在") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/bots/{bot_id}/start", response_model=QuantBotModel)
def start_quant_bot(request: Request, bot_id: str):
    try:
        return _engine(request).start_bot(bot_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="量化机器人不存在") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/bots/{bot_id}/pause", response_model=QuantBotModel)
def pause_quant_bot(request: Request, bot_id: str):
    try:
        return _engine(request).pause_bot(bot_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="量化机器人不存在") from exc


@router.post("/bots/{bot_id}/close-all", response_model=QuantBotModel)
async def close_quant_bot_positions(request: Request, bot_id: str):
    try:
        return await _engine(request).close_bot_positions(bot_id, halt=False, reason="用户手动一键平仓")
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="量化机器人不存在") from exc
    except OkxApiError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/emergency-stop")
async def emergency_stop_quant(request: Request):
    return await _engine(request).emergency_stop_all()
