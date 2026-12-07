"""欧易自动量化系统单元测试与集成测试（全 Mock 零外网，覆盖加解密/签名隔离/动态杠杆/三套策略/分级熔断/实盘锁）。"""

from __future__ import annotations

from datetime import datetime, timezone
import math
from pathlib import Path
import time
from typing import Any

from fastapi.testclient import TestClient
import pytest

from app.config import settings
from app.core.crypto_vault import decrypt_secret, encrypt_secret, mask_secret
from app.main import create_app
from app.models import (
    BarModel,
    QuantBacktestRequest,
    QuantInstrumentRuleModel,
    QuoteModel,
    SearchResultModel,
)
from app.providers.base import MarketDataProvider
from app.services.okx_trader import (
    OkxCredentials,
    OkxTrader,
    build_okx_auth_headers,
    quantize_price,
    quantize_size,
)
from app.services.quant_strategies import (
    PRESET_BASKETS,
    compute_dynamic_sizing,
    evaluate_momentum_rotation,
    evaluate_trend_breakout_signal,
    recommend_grid_range,
    run_quant_backtest,
)


def _make_bars(
    prices: list[float],
    *,
    start_ts: int = 1_759_999_500,
    step_sec: int = 900,
    volatility: float = 0.008,
    volumes: list[float] | None = None,
) -> list[BarModel]:
    bars: list[BarModel] = []
    for i, c in enumerate(prices):
        prev = prices[i - 1] if i > 0 else c
        hi = max(prev, c) * (1.0 + volatility)
        lo = min(prev, c) * (1.0 - volatility)
        vol = volumes[i] if volumes else 1000.0
        bars.append(
            BarModel(
                ts=start_ts + i * step_sec,
                open=round(prev, 6),
                high=round(hi, 6),
                low=round(lo, 6),
                close=round(c, 6),
                volume=vol,
                session="24x7",
                trade_date="2025-10-09",
            )
        )
    return bars


class _DummyQuantMarketProvider(MarketDataProvider):
    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
        sym = symbol.upper()
        n = 160
        if "SOL" in sym:
            prices = [60.0 + 4.0 * math.sin(i / 4.0) + (0.15 * i if i > 80 else 0.0) for i in range(n)]
        elif "NVDA" in sym:
            prices = [130.0 + 0.28 * i + 1.5 * math.sin(i / 5.0) for i in range(n)]
        else:
            prices = [400.0 - 0.1 * i + 3.0 * math.sin(i / 6.0) for i in range(n)]
        return _make_bars(prices)

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        return QuoteModel(symbol=symbol.upper(), price=140.0)

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        return []

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        return {"symbol": symbol}


def test_crypto_vault_roundtrip_tamper_and_mask(tmp_path: Path):
    db_file = str(tmp_path / "vault.db")
    plain = "okx-api-key-99887766"
    token = encrypt_secret(plain, db_file)
    assert token.startswith("ov1:")
    assert plain not in token
    assert decrypt_secret(token, db_file) == plain
    assert encrypt_secret("", db_file) == ""
    assert decrypt_secret("", db_file) == ""

    # 篡改密文应拒绝解密
    tampered = token[:-4] + ("AAAA" if not token.endswith("AAAA") else "BBBB")
    with pytest.raises(ValueError):
        decrypt_secret(tampered, db_file)

    assert mask_secret("ab12cd34ef56") == "ab12****ef56"
    assert mask_secret("12345") == "1****5"


def test_okx_headers_env_isolation_and_precision_quantization():
    sim_creds = OkxCredentials("k1", "s1", "p1", env="simulated")
    live_creds = OkxCredentials("k2", "s2", "p2", env="live")

    sim_hdrs = build_okx_auth_headers(sim_creds, "GET", "/api/v5/account/balance", "", "2026-01-01T00:00:00.000Z")
    live_hdrs = build_okx_auth_headers(live_creds, "GET", "/api/v5/account/balance", "", "2026-01-01T00:00:00.000Z")

    assert sim_hdrs["x-simulated-trading"] == "1"
    assert "x-simulated-trading" not in live_hdrs
    assert sim_hdrs["OK-ACCESS-SIGN"] != ""

    assert quantize_size(0.159, 0.01, 0.01) == pytest.approx(0.15)
    assert quantize_size(0.009, 0.01, 0.01) == 0.0
    assert quantize_price(141.294, 0.01) == pytest.approx(141.29)
    assert quantize_price(141.296, 0.01) == pytest.approx(141.30)


@pytest.mark.asyncio
async def test_okx_trader_isolated_leverage_and_place_order_mock(monkeypatch):
    trader = OkxTrader(base_url="https://mock.okx")
    recorded_calls: list[tuple[str, str, dict[str, str], Any]] = []

    class _Resp:
        def __init__(self, status_code: int, body: dict[str, Any]) -> None:
            self.status_code = status_code
            self._body = body

        def json(self) -> dict[str, Any]:
            return self._body

    class _FakeHttp:
        async def get(self, url: str, params: Any = None, headers: dict[str, str] | None = None, timeout: float = 10.0):
            recorded_calls.append(("GET", url, dict(headers or {}), params))
            if url.endswith("/api/v5/public/instruments"):
                inst_type = (params or {}).get("instType")
                if inst_type == "SWAP":
                    return _Resp(200, {"code": "0", "data": [{"instId": "NVDA-USDT-SWAP", "state": "live", "minSz": "0.01", "lotSz": "0.01", "tickSz": "0.01", "ctVal": "1", "lever": "50", "settleCcy": "USDT"}]})
                return _Resp(200, {"code": "0", "data": [{"instId": "XNVDA-USDT", "state": "live", "minSz": "0.01", "lotSz": "0.01", "tickSz": "0.01", "baseCcy": "XNVDA", "quoteCcy": "USDT"}]})
            return _Resp(200, {"code": "0", "data": [{"instId": "NVDA-USDT-SWAP", "last": "141.4", "bidPx": "141.39", "askPx": "141.40"}]})

        async def request(self, method: str, url: str, content: bytes | None = None, headers: dict[str, str] | None = None, timeout: float = 12.0):
            import json as _json
            body = _json.loads(content.decode("utf-8")) if content else None
            recorded_calls.append((method, url, dict(headers or {}), body))
            if "/account/set-leverage" in url:
                return _Resp(200, {"code": "0", "data": [{"lever": body["lever"], "mgnMode": body["mgnMode"]}]})
            if "/trade/order" in url:
                return _Resp(200, {"code": "0", "data": [{"ordId": "ORD-999", "sCode": "0"}]})
            return _Resp(200, {"code": "0", "data": [{"totalEq": "10.0", "details": [{"ccy": "USDT", "availBal": "10.0", "eq": "10.0"}]}]})

    monkeypatch.setattr(trader, "_client", lambda: _FakeHttp())
    creds = OkxCredentials("ak", "sk", "pp", env="simulated")

    eff_lever = await trader.set_isolated_leverage(creds, "NVDA-USDT-SWAP", 35)
    assert eff_lever == 35
    set_lev_call = [c for c in recorded_calls if "set-leverage" in c[1]][-1]
    assert set_lev_call[2]["x-simulated-trading"] == "1"
    assert set_lev_call[3]["mgnMode"] == "isolated"

    ord_res = await trader.place_order(
        creds,
        "NVDA-USDT-SWAP",
        "buy",
        0.556,
        sl_trigger_px=135.123,
        tp_trigger_px=155.789,
    )
    assert ord_res["ord_id"] == "ORD-999"
    assert ord_res["sz"] == pytest.approx(0.55)
    order_call = [c for c in recorded_calls if c[1].endswith("/api/v5/trade/order")][-1]
    assert order_call[3]["tdMode"] == "isolated"
    assert order_call[3]["attachAlgoOrds"][0]["slTriggerPx"] == "135.12"
    assert order_call[3]["attachAlgoOrds"][0]["tpTriggerPx"] == "155.79"


def test_dynamic_sizing_modes_and_bounds():
    # 稳健反推：大止损距离自动降杠杆，且严格被单品种最高杠杆钳制
    s_wide = compute_dynamic_sizing(
        budget_usdt=10.0,
        price=140.0,
        inst_type="SWAP",
        leverage_mode="volatility_target",
        max_leverage=50,
        inst_max_lever=20,
        risk_per_trade_pct=3.0,
        stop_distance_pct=0.10,
        lot_sz=0.01,
        min_sz=0.01,
    )
    assert 1 <= s_wide.leverage <= 7
    assert s_wide.qty > 0

    # 强信号放大模式：信号强度接近 1.0 时拉高杠杆并受 inst_max_lever 钳制
    s_weak = compute_dynamic_sizing(
        budget_usdt=10.0,
        price=140.0,
        inst_type="SWAP",
        leverage_mode="signal_strength",
        max_leverage=50,
        inst_max_lever=20,
        risk_per_trade_pct=3.0,
        stop_distance_pct=0.02,
        signal_strength=0.1,
    )
    s_strong = compute_dynamic_sizing(
        budget_usdt=10.0,
        price=140.0,
        inst_type="SWAP",
        leverage_mode="signal_strength",
        max_leverage=50,
        inst_max_lever=20,
        risk_per_trade_pct=3.0,
        stop_distance_pct=0.02,
        signal_strength=1.0,
    )
    assert s_strong.leverage == 20
    assert s_strong.leverage > s_weak.leverage

    # 现货永远 1x
    s_spot = compute_dynamic_sizing(
        budget_usdt=10.0,
        price=60.0,
        inst_type="SPOT",
        leverage_mode="signal_strength",
        max_leverage=50,
        inst_max_lever=50,
        risk_per_trade_pct=3.0,
        stop_distance_pct=0.03,
        signal_strength=1.0,
    )
    assert s_spot.leverage == 1
    assert s_spot.qty > 0


def test_three_strategies_and_10_usdt_backtest():
    assert len(PRESET_BASKETS) == 3

    # 1. 顺势突破信号 + 回测（先横盘震荡蓄势，再稳步放量突破，保证 RSI 处于健康趋势区）
    trend_prices = [100.0 + (1.2 if i % 2 == 0 else -1.2) for i in range(25)] + [101.8, 102.6, 103.5, 104.8] + [105.0 + i * 0.8 for i in range(35)] + [133.0 - i * 1.1 for i in range(25)]
    bars_nvda = _make_bars(trend_prices, volatility=0.005)
    sig = evaluate_trend_breakout_signal(bars_nvda[:29], allow_short=True)
    assert sig.action == "open_long"
    assert sig.stop_loss is not None and sig.stop_loss < bars_nvda[28].close

    bt_trend = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="trend_breakout",
            instrument_mode="swap",
            symbols=["NVDA-USDT-SWAP"],
            interval="15m",
            budget_usdt=10.0,
            leverage_mode="volatility_target",
            max_leverage=20,
        ),
        {"NVDA-USDT-SWAP": bars_nvda},
        {"NVDA-USDT-SWAP": QuantInstrumentRuleModel(inst_id="NVDA-USDT-SWAP", inst_type="SWAP", min_sz=0.01, lot_sz=0.01, max_lever=50, last_price=130.0)},
    )
    assert bt_trend.budget_usdt == 10.0
    assert bt_trend.metrics.total_trades >= 1
    assert len(bt_trend.equity_curve) >= 10

    # 2. 震荡区间自动网格回测
    osc_prices = [60.0 + 5.0 * math.sin(i / 2.2) for i in range(90)]
    bars_sol = _make_bars(osc_prices, volatility=0.015)
    rec = recommend_grid_range(bars_sol[:30], grid_count=6)
    assert rec["upper_price"] > rec["lower_price"]

    bt_grid = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="spot_grid",
            instrument_mode="spot",
            symbols=["SOL-USDT"],
            interval="15m",
            budget_usdt=10.0,
            params={"lower_price": 55.0, "upper_price": 65.0, "grid_count": 5},
        ),
        {"SOL-USDT": bars_sol},
        {"SOL-USDT": QuantInstrumentRuleModel(inst_id="SOL-USDT", inst_type="SPOT", min_sz=0.01, lot_sz=0.01, max_lever=1, last_price=60.0)},
    )
    assert bt_grid.metrics.total_trades >= 1

    # 3. 强弱轮动：全跌时应空仓避险
    bear_bars = _make_bars([120.0 - i * 0.8 for i in range(70)])
    rot_bear = evaluate_momentum_rotation({"XNVDA-USDT": bear_bars, "SOL-USDT": bear_bars})
    assert rot_bear.cash_hedge is True
    assert rot_bear.target_symbols == []

    bull_bars = _make_bars([100.0 + i * 0.9 for i in range(70)])
    rot_bull = evaluate_momentum_rotation({"XNVDA-USDT": bull_bars, "SOL-USDT": bear_bars})
    assert rot_bull.cash_hedge is False
    assert rot_bull.target_symbols == ["XNVDA-USDT"]


@pytest.mark.asyncio
async def test_risk_circuit_breaker_swap_vs_spot(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    app = create_app(db_path=str(tmp_path / "risk.db"), provider=_DummyQuantMarketProvider(), enable_background_tasks=False)
    engine = app.state.quant_engine

    # Mock trader 以测试合约全平 vs 现货保留
    closed_swaps: list[str] = []
    sold_spots: list[str] = []

    async def _fake_balance(creds):
        return {"usdt_available": 100.0, "usdt_equity": 100.0, "total_eq": 100.0}

    async def _fake_close_swap(creds, inst_id):
        closed_swaps.append(inst_id)
        return {"ordId": "CLOSE-1"}

    async def _fake_sell_spot(creds, base_ccy, inst_id, qty=None):
        sold_spots.append(inst_id)
        return {"ord_id": "SELL-1"}

    async def _fake_spread(env, inst_id):
        return {"last": 100.0, "bid": 99.9, "ask": 100.1, "spread_bps": 20.0}

    monkeypatch.setattr(engine.trader, "test_connection_and_balance", _fake_balance)
    monkeypatch.setattr(engine.trader, "close_swap_position", _fake_close_swap)
    monkeypatch.setattr(engine.trader, "sell_spot_balance", _fake_sell_spot)
    monkeypatch.setattr(engine.trader, "fetch_ticker_spread", _fake_spread)

    with TestClient(app) as client:
        client.post("/api/quant/credentials", json={"env": "simulated", "api_key": "sim-k1234", "secret_key": "sim-s1234", "passphrase": "sim-p"})
        assert client.post("/api/quant/credentials/simulated/verify").status_code == 200

        # 创建一台 SWAP 机器人（人工注入浮亏状态）
        swap_bot = client.post("/api/quant/bots", json={
            "name": "SWAP熔断测试", "env": "simulated", "strategy_type": "trend_breakout",
            "instrument_mode": "swap", "symbols": ["NVDA-USDT-SWAP"], "interval": "15m",
            "budget_usdt": 10.0, "max_daily_loss_pct": 5.0, "max_drawdown_pct": 10.0, "auto_start": True,
        }).json()

        # 创建一台 SPOT 机器人（人工注入浮亏状态，确认触发熔断后绝不卖出割肉）
        spot_bot = client.post("/api/quant/bots", json={
            "name": "SPOT保留测试", "env": "simulated", "strategy_type": "trend_breakout",
            "instrument_mode": "spot", "symbols": ["SOL-USDT"], "interval": "15m",
            "budget_usdt": 10.0, "max_daily_loss_pct": 5.0, "max_drawdown_pct": 10.0, "auto_start": True,
        }).json()

        # 修改本地 state 与实时报价让持仓出现明显浮亏（触发 >5% 日亏）
        engine.streamer._latest_quotes.set("NVDA-USDT-SWAP", QuoteModel(symbol="NVDA-USDT-SWAP", price=120.0))
        engine.streamer._latest_quotes.set("SOL-USDT", QuoteModel(symbol="SOL-USDT", price=120.0))
        today_utc = datetime.now(timezone.utc).date().isoformat()
        from app.db import get_db
        import json as _json
        with get_db(str(tmp_path / "risk.db"), write=True) as conn:
            swap_state = {
                "cash_usdt": 5.0, "equity_usdt": 10.0, "realized_pnl_usdt": 0.0, "unrealized_pnl_usdt": 0.0,
                "day_str": today_utc, "day_start_equity": 10.0, "peak_equity": 10.0, "buy_paused": False,
                "positions": {"NVDA-USDT-SWAP": {"inst_type": "SWAP", "side": "long", "qty": 0.1, "entry_px": 170.0, "ct_val": 1.0, "leverage": 3, "margin_usdt": 5.0}},
                "grid_lots": {}, "last_equity_point_ts": int(time.time()),
            }
            spot_state = {
                "cash_usdt": 2.0, "equity_usdt": 10.0, "realized_pnl_usdt": 0.0, "unrealized_pnl_usdt": 0.0,
                "day_str": today_utc, "day_start_equity": 10.0, "peak_equity": 10.0, "buy_paused": False,
                "positions": {"SOL-USDT": {"inst_type": "SPOT", "side": "long", "qty": 0.04, "entry_px": 250.0, "ct_val": 1.0, "leverage": 1, "margin_usdt": 8.0}},
                "grid_lots": {}, "last_equity_point_ts": int(time.time()),
            }
            conn.execute("UPDATE quant_bots SET state_json = ? WHERE id = ?", (_json.dumps(swap_state), swap_bot["id"]))
            conn.execute("UPDATE quant_bots SET state_json = ? WHERE id = ?", (_json.dumps(spot_state), spot_bot["id"]))

        await engine.tick_once()

        dash = client.get("/api/quant/dashboard").json()
        by_id = {b["id"]: b for b in dash["bots"]}
        assert by_id[swap_bot["id"]]["status"] == "halted"
        assert "NVDA-USDT-SWAP" in closed_swaps
        assert by_id[spot_bot["id"]]["status"] == "halted"
        assert by_id[spot_bot["id"]]["state"]["buy_paused"] is True
        assert by_id[spot_bot["id"]]["state"]["positions"].get("SOL-USDT") is not None
        assert sold_spots == []  # 现货风控只停买单、绝不强制割肉


def test_rest_api_live_unlock_budget_guard_and_emergency_stop(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    app = create_app(db_path=str(tmp_path / "api_quant.db"), provider=_DummyQuantMarketProvider(), enable_background_tasks=False)
    engine = app.state.quant_engine

    async def _fake_balance(creds):
        return {"usdt_available": 12.0 if creds.env == "live" else 500.0, "usdt_equity": 12.0, "total_eq": 12.0}

    monkeypatch.setattr(engine.trader, "test_connection_and_balance", _fake_balance)

    with TestClient(app) as client:
        # 1. 保存密钥后返回的掩码绝对不包含原文 Secret
        r_save = client.post("/api/quant/credentials", json={
            "env": "live", "api_key": "live-key-abcdef1234", "secret_key": "super-secret-xyz", "passphrase": "my-pass",
        })
        assert r_save.status_code == 200
        assert "super-secret-xyz" not in r_save.text
        assert r_save.json()["api_key_mask"] == "live****1234"
        assert client.post("/api/quant/credentials/live/verify").status_code == 200

        # 2. 切实盘口令不对必须被拦截
        bad_unlock = client.patch("/api/quant/config", json={"active_env": "live", "unlock_confirm_phrase": "我要开实盘"})
        assert bad_unlock.status_code == 400

        ok_unlock = client.patch("/api/quant/config", json={"active_env": "live", "unlock_confirm_phrase": "确认实盘"})
        assert ok_unlock.status_code == 200
        assert ok_unlock.json()["live_unlocked"] is True

        # 3. 实盘创建两台机器人：第一台 8U 成功启动，第二台 8U（合计 16U > 余额 12U）被拒绝启动
        b1 = client.post("/api/quant/bots", json={
            "name": "实盘1号", "env": "live", "strategy_type": "trend_breakout",
            "instrument_mode": "swap", "symbols": ["NVDA-USDT-SWAP"], "interval": "15m",
            "budget_usdt": 8.0, "auto_start": True,
        })
        assert b1.status_code == 200
        assert b1.json()["status"] == "running"

        b2 = client.post("/api/quant/bots", json={
            "name": "实盘2号", "env": "live", "strategy_type": "trend_breakout",
            "instrument_mode": "swap", "symbols": ["SOL-USDT-SWAP"], "interval": "15m",
            "budget_usdt": 8.0, "auto_start": False,
        }).json()
        r_b2_start = client.post(f"/api/quant/bots/{b2['id']}/start")
        assert r_b2_start.status_code == 400
        assert "超过账户可用余额" in r_b2_start.json()["detail"]

        # 4. 同环境同标的冲突拦截（模拟盘跑同一个标的）
        client.post("/api/quant/credentials", json={"env": "simulated", "api_key": "sim-key-11112222", "secret_key": "sim-s", "passphrase": "sim-p"})
        client.post("/api/quant/credentials/simulated/verify")
        s1 = client.post("/api/quant/bots", json={
            "name": "模拟1号", "env": "simulated", "strategy_type": "trend_breakout",
            "instrument_mode": "swap", "symbols": ["SOL-USDT-SWAP"], "interval": "15m",
            "budget_usdt": 10.0, "auto_start": True,
        })
        assert s1.status_code == 200
        s2 = client.post("/api/quant/bots", json={
            "name": "模拟冲突", "env": "simulated", "strategy_type": "spot_grid",
            "instrument_mode": "swap", "symbols": ["SOL-USDT-SWAP"], "interval": "15m",
            "budget_usdt": 10.0, "auto_start": False,
        }).json()
        r_conflict = client.post(f"/api/quant/bots/{s2['id']}/start")
        assert r_conflict.status_code == 400
        assert "避免仓位打架" in r_conflict.json()["detail"]

        # 5. 回测接口实测
        r_bt = client.post("/api/quant/backtest", json={
            "strategy_type": "trend_breakout", "instrument_mode": "swap",
            "symbols": ["NVDA-USDT-SWAP"], "interval": "15m", "budget_usdt": 10.0,
        })
        assert r_bt.status_code == 200
        assert r_bt.json()["budget_usdt"] == 10.0

        # 6. 全局紧急停机接口：停止所有运行中机器人并重新扣上实盘安全锁
        r_stop = client.post("/api/quant/emergency-stop")
        assert r_stop.status_code == 200
        assert r_stop.json()["stopped_count"] >= 2
        dash = client.get("/api/quant/dashboard").json()
        assert dash["global_config"]["live_unlocked"] is False
        assert dash["global_config"]["active_env"] == "simulated"


def test_normalize_symbols_preserves_xrp_and_maps_us_stocks(tmp_path: Path):
    from app.services.bar_store import BarStoreService
    from app.services.quant_engine import QuantEngine
    from app.services.streamer import QuoteStreamer

    prov = _DummyQuantMarketProvider()
    db_file = str(tmp_path / "norm.db")
    bs = BarStoreService(prov, db_path=db_file)
    st = QuoteStreamer(prov, bs, db_path=db_file)
    eng = QuantEngine(bar_store=bs, streamer=st, db_path=db_file)

    assert eng._normalize_symbols(["XRP-USDT", "XNVDA-USDT", "NVDA-USDT-SWAP"], "swap") == [
        "XRP-USDT-SWAP",
        "NVDA-USDT-SWAP",
    ]
    assert eng._normalize_symbols(["NVDA-USDT-SWAP", "XRP-USDT-SWAP", "SOL-USDT-SWAP"], "spot") == [
        "XNVDA-USDT",
        "XRP-USDT",
        "SOL-USDT",
    ]


@pytest.mark.asyncio
async def test_spot_grid_locks_recommended_range_across_ticks(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    app = create_app(db_path=str(tmp_path / "grid_lock.db"), provider=_DummyQuantMarketProvider(), enable_background_tasks=False)
    engine = app.state.quant_engine

    async def _fake_balance(creds):
        return {"usdt_available": 100.0, "usdt_equity": 100.0, "total_eq": 100.0}

    async def _fake_spread(env, inst_id):
        return {"last": 65.0, "bid": 64.99, "ask": 65.01, "spread_bps": 3.0}

    async def _fake_rule(env, inst_id):
        return QuantInstrumentRuleModel(inst_id=inst_id, inst_type="SPOT", min_sz=0.01, lot_sz=0.01, max_lever=1, last_price=65.0)

    monkeypatch.setattr(engine.trader, "test_connection_and_balance", _fake_balance)
    monkeypatch.setattr(engine.trader, "fetch_ticker_spread", _fake_spread)
    monkeypatch.setattr(engine.trader, "get_instrument_rule", _fake_rule)

    with TestClient(app) as client:
        client.post("/api/quant/credentials", json={"env": "simulated", "api_key": "sim-k1", "secret_key": "sim-s1", "passphrase": "p"})
        assert client.post("/api/quant/credentials/simulated/verify").status_code == 200
        bot = client.post("/api/quant/bots", json={
            "name": "网格锁边界测试", "env": "simulated", "strategy_type": "spot_grid",
            "instrument_mode": "spot", "symbols": ["SOL-USDT"], "interval": "15m",
            "budget_usdt": 10.0, "params": {"grid_count": 6}, "auto_start": True,
        }).json()

        await engine.tick_once()
        b_after_1 = engine.get_bot(bot["id"])
        lo1, hi1 = b_after_1.state.get("grid_lower"), b_after_1.state.get("grid_upper")
        assert lo1 and hi1 and hi1 > lo1

        # 第二次巡检价格大幅上涨，网格边界仍应保持锁定不漂移
        engine.streamer._latest_quotes.set("SOL-USDT", QuoteModel(symbol="SOL-USDT", price=180.0))
        await engine.tick_once()
        b_after_2 = engine.get_bot(bot["id"])
        assert b_after_2.state.get("grid_lower") == lo1
        assert b_after_2.state.get("grid_upper") == hi1


@pytest.mark.asyncio
async def test_cancel_pending_algos_for_inst_fetches_and_cancels(monkeypatch):
    trader = OkxTrader(base_url="https://mock.okx")
    cancelled_payloads: list[Any] = []

    class _Resp:
        def __init__(self, body: dict[str, Any]) -> None:
            self.status_code = 200
            self._body = body

        def json(self) -> dict[str, Any]:
            return self._body

    class _FakeHttp:
        async def request(self, method: str, url: str, content: bytes | None = None, headers: dict[str, str] | None = None, timeout: float = 12.0):
            import json as _json
            if "orders-algo-pending" in url:
                if "ordType=conditional" in url:
                    return _Resp({"code": "0", "data": [{"algoId": "ALGO-1"}, {"algoId": "ALGO-2"}]})
                return _Resp({"code": "0", "data": [{"algoId": "ALGO-2"}, {"algoId": "ALGO-3"}]})
            if "cancel-algos" in url:
                cancelled_payloads.append(_json.loads(content.decode("utf-8")))
                return _Resp({"code": "0", "data": [{"sCode": "0"}]})
            return _Resp({"code": "0", "data": []})

    monkeypatch.setattr(trader, "_client", lambda: _FakeHttp())
    creds = OkxCredentials("ak", "sk", "pp", env="simulated")
    cnt = await trader.cancel_pending_algos_for_inst(creds, "NVDA-USDT-SWAP")
    assert cnt == 3
    assert len(cancelled_payloads) == 1
    assert [x["algoId"] for x in cancelled_payloads[0]] == ["ALGO-1", "ALGO-2", "ALGO-3"]
    assert await trader.cancel_pending_algos_for_inst(creds, "XNVDA-USDT") == 0


@pytest.mark.asyncio
async def test_telegram_notification_sender_and_sanitization(monkeypatch):
    from app.services import alert_engine

    monkeypatch.setattr(alert_engine, "validate_safe_url", lambda url, **_kw: url)

    class _FakeResp:
        def __init__(self, status_code: int, body: dict[str, Any]) -> None:
            self.status_code = status_code
            self._body = body

        def json(self) -> dict[str, Any]:
            return self._body

    calls: list[tuple[str, dict[str, Any]]] = []

    class _OkClient:
        async def post(self, url: str, json: dict[str, Any], timeout: float = 8.0):
            calls.append((url, json))
            return _FakeResp(200, {"ok": True, "result": {"message_id": 1}})

    monkeypatch.setattr(alert_engine, "get_http_client", lambda: _OkClient())
    ok, msg = await alert_engine.send_telegram_notification(
        "bot123456:SECRET_TOKEN_ABC", "-100998877", "<b>Hello &amp; Test</b>"
    )
    assert ok is True
    assert "成功" in msg
    assert calls[0][0] == "https://api.telegram.org/bot123456:SECRET_TOKEN_ABC/sendMessage"
    assert calls[0][1]["chat_id"] == "-100998877"
    assert calls[0][1]["parse_mode"] == "HTML"

    # 非法 Token 字符拦截
    ok_bad, err_bad = await alert_engine.send_telegram_notification(
        "123456:BAD/TOKEN", "-100998877", "hi"
    )
    assert ok_bad is False
    assert "无效" in err_bad

    # Telegram 接口错误及网络异常时严禁泄露 bot_token
    class _FailClient:
        async def post(self, url: str, json: dict[str, Any], timeout: float = 8.0):
            raise RuntimeError("Connect failed to https://api.telegram.org/bot999:MY_SUPER_SECRET/sendMessage")

    monkeypatch.setattr(alert_engine, "get_http_client", lambda: _FailClient())
    ok_exc, err_exc = await alert_engine.send_telegram_notification(
        "999:MY_SUPER_SECRET", "12345", "hi"
    )
    assert ok_exc is False
    assert "MY_SUPER_SECRET" not in err_exc
    assert "***" in err_exc

    # 还原真实 validate_safe_url 验证非 HTTPS 拦截
    from app.core.http_safe import validate_safe_url as real_validate

    monkeypatch.setattr(alert_engine, "validate_safe_url", real_validate)
    ok_http, err_http = await alert_engine.send_telegram_notification(
        "999:MY_SUPER_SECRET", "12345", "hi", api_base="http://tg-proxy.example.com"
    )
    assert ok_http is False
    assert "https" in err_http


@pytest.mark.asyncio
async def test_quant_telegram_config_test_and_dual_channel_dispatch(tmp_path: Path, monkeypatch):
    from app.services import alert_engine, quant_engine as qe_mod

    db_file = tmp_path / "openview_tg.db"
    monkeypatch.setattr(settings, "openview_access_password", "")
    monkeypatch.setattr(qe_mod, "validate_safe_url", lambda url, **_kw: url)

    sent_tg: list[tuple[str, str, str, str]] = []
    sent_feishu: list[dict[str, Any]] = []

    async def _fake_send_tg(bot_token: str, chat_id: str, text_html: str, *, api_base: str = "https://api.telegram.org", disable_web_page_preview: bool = True):
        sent_tg.append((bot_token, chat_id, text_html, api_base))
        return True, "电报测试消息发送成功"

    async def _fake_send_feishu(url: str, secret: str, card: dict[str, Any]):
        sent_feishu.append(card)
        return True, "发送成功"

    monkeypatch.setattr(qe_mod, "send_telegram_notification", _fake_send_tg)
    monkeypatch.setattr(qe_mod, "send_feishu_notification", _fake_send_feishu)
    monkeypatch.setattr(alert_engine, "send_telegram_notification", _fake_send_tg)

    app = create_app(db_path=str(db_file), provider=_DummyQuantMarketProvider(), enable_background_tasks=False)
    with TestClient(app) as client:
        # 未配置前测试电报返回 400 中文提示
        r_empty = client.post("/api/quant/config/test-telegram")
        assert r_empty.status_code == 400
        assert "Token" in r_empty.json()["detail"]

        # 保存电报配置并确认返回脱敏字段（无明文 Token）
        r_patch = client.patch("/api/quant/config", json={
            "feishu_enabled": False,
            "telegram_enabled": True,
            "telegram_bot_token": "bot888:SECRET_TG_VAL",
            "telegram_chat_id": "-1001234567",
            "telegram_api_base": "https://tg.proxy.example/custom/",
        })
        assert r_patch.status_code == 200
        cfg_json = r_patch.json()
        assert cfg_json["telegram_enabled"] is True
        assert cfg_json["has_telegram_token"] is True
        assert cfg_json["telegram_chat_id"] == "-1001234567"
        assert cfg_json["telegram_api_base"] == "https://tg.proxy.example/custom"
        assert "SECRET_TG_VAL" not in str(cfg_json)

        # 测试电报发送
        r_test = client.post("/api/quant/config/test-telegram")
        assert r_test.status_code == 200
        assert r_test.json()["ok"] is True
        assert len(sent_tg) == 1
        assert sent_tg[0][0] == "888:SECRET_TG_VAL"
        assert sent_tg[0][1] == "-1001234567"
        assert sent_tg[0][3] == "https://tg.proxy.example/custom"

        # 创建机器人并触发双通道分发 + 每日战报（即使 feishu_enabled=False 也应推送到电报）
        engine = app.state.quant_engine
        await engine._push_feishu(
            "模拟开仓成功 <NVDA>", env="simulated", bot_name="TrendBot & 1",
            symbol="NVDA-USDT-SWAP", detail="做多 0.01 张", template="green",
        )
        assert len(sent_feishu) == 0
        assert len(sent_tg) == 2
        assert "&lt;NVDA&gt;" in sent_tg[1][2]
        assert "TrendBot &amp; 1" in sent_tg[1][2]

        client.post("/api/quant/bots", json={
            "name": "TG日报测试bot", "env": "simulated", "strategy_type": "spot_grid",
            "instrument_mode": "spot", "symbols": ["SOL-USDT"], "interval": "15m",
            "budget_usdt": 10.0, "auto_start": False,
        })
        monkeypatch.setattr(qe_mod, "datetime", type("_FixedDt", (), {
            "now": staticmethod(lambda tz=None: datetime(2026, 12, 6, 0, 5, tzinfo=timezone.utc)),
            "fromtimestamp": staticmethod(datetime.fromtimestamp),
        }))
        await engine._maybe_send_daily_report()
        assert len(sent_tg) == 3
        assert "每日战报汇总" in sent_tg[2][2]

        # 清除电报 Token
        r_clear = client.patch("/api/quant/config", json={"telegram_bot_token": ""})
        assert r_clear.status_code == 200
        assert r_clear.json()["has_telegram_token"] is False


@pytest.mark.asyncio
async def test_okx_fetch_bars_range_pagination_and_stop(monkeypatch):
    from app.providers.okx import OkxProvider

    prov = OkxProvider(base_url="https://mock.okx")
    now_ts = int(time.time())
    step = 900
    base_ts = (now_ts // step) * step
    # 生成 8 根测试 K 线（倒序，符合 OKX 接口格式 [ts_ms, o, h, l, c, vol, volCcy]）
    all_rows = [
        [str((base_ts - i * step) * 1000), "100", "102", "99", str(100 + i), "500", "500"]
        for i in range(12)
    ]
    calls: list[tuple[str, dict[str, Any]]] = []

    async def _fake_get_data(path: str, params: dict[str, Any], *, timeout: float = 10.0):
        calls.append((path, dict(params)))
        if path == "/api/v5/market/candles":
            return all_rows[:3]
        after_ms = int(params["after"])
        older = [r for r in all_rows if int(r[0]) < after_ms]
        return older[:3]

    monkeypatch.setattr(prov, "_get_data", _fake_get_data)
    start_ts = base_ts - 7 * step
    end_ts = base_ts - 1 * step
    bars = await prov.fetch_bars_range("NVDA-USDT-SWAP", "15m", start_ts, end_ts, max_pages=10)

    assert len(bars) == 7
    assert bars[0].ts == start_ts
    assert bars[-1].ts == end_ts
    assert [c[0] for c in calls].count("/api/v5/market/history-candles") == 2


@pytest.mark.asyncio
async def test_bar_store_get_bars_in_range_caches_and_reuses_sqlite(tmp_path: Path):
    from app.db import init_db
    from app.services.bar_store import BarStoreService

    now_ts = int(time.time())
    step = 900
    aligned_end = (now_ts // step) * step - step
    eval_start = aligned_end - 30 * step
    warmup_start = eval_start - 60 * step
    total_bars = [
        BarModel(
            ts=warmup_start + i * step,
            open=100.0 + i * 0.1,
            high=101.0 + i * 0.1,
            low=99.0 + i * 0.1,
            close=100.5 + i * 0.1,
            volume=1000.0,
            session="24x7",
            trade_date="2026-12-06",
        )
        for i in range(95)
    ]

    class _RangeProvider(MarketDataProvider):
        def __init__(self) -> None:
            self.range_calls = 0

        async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
            return total_bars

        async def fetch_bars_range(self, symbol: str, interval: str, start_ts: int, end_ts: int, *, max_pages: int = 35) -> list[BarModel]:
            self.range_calls += 1
            return [b for b in total_bars if start_ts <= b.ts <= end_ts]

        async def fetch_quote(self, symbol: str) -> QuoteModel:
            return QuoteModel(symbol=symbol, price=105.0)

        async def search_symbols(self, query: str) -> list[SearchResultModel]:
            return []

        async def fetch_summary(self, symbol: str) -> dict[str, Any]:
            return {}

    db_file = str(tmp_path / "range_cache.db")
    init_db(db_file)
    prov = _RangeProvider()
    bs = BarStoreService(prov, db_path=db_file)

    first = await bs.get_bars_in_range("NVDA-USDT-SWAP", "15m", eval_start, aligned_end, warmup_bars=60)
    assert prov.range_calls == 1
    assert len(first) >= 85
    assert first[0].ts <= eval_start

    # 同时间段第二次查询应直接命中本地 SQLite 缓存，0 次外部请求
    second = await bs.get_bars_in_range("NVDA-USDT-SWAP", "15m", eval_start, aligned_end, warmup_bars=60)
    assert prov.range_calls == 1
    assert len(second) == len(first)


def test_run_quant_backtest_with_time_range_and_warmup():
    prices = [100.0 + (0.8 if i % 2 == 0 else -0.8) for i in range(30)] + [102.0 + i * 0.7 for i in range(45)]
    step = 900
    start_all = 1_760_000_000
    bars = _make_bars(prices, start_ts=start_all, step_sec=step, volatility=0.005)
    eval_start = start_all + 28 * step
    eval_end = start_all + 68 * step

    bt_trend = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="trend_breakout",
            instrument_mode="swap",
            symbols=["NVDA-USDT-SWAP"],
            interval="15m",
            budget_usdt=10.0,
            start_time=eval_start,
            end_time=eval_end,
        ),
        {"NVDA-USDT-SWAP": bars},
        {"NVDA-USDT-SWAP": QuantInstrumentRuleModel(inst_id="NVDA-USDT-SWAP", inst_type="SWAP", min_sz=0.01, lot_sz=0.01, max_lever=50, last_price=130.0)},
    )
    assert bt_trend.start_time == eval_start
    assert bt_trend.end_time == eval_end
    assert bt_trend.bar_count == 41
    assert all(p.time >= eval_start and p.time <= eval_end for p in bt_trend.equity_curve)
    assert all(t.entry_time >= eval_start and t.exit_time <= eval_end for t in bt_trend.trades)

    osc_prices = [60.0 + 4.0 * math.sin(i / 2.2) for i in range(80)]
    osc_bars = _make_bars(osc_prices, start_ts=start_all, step_sec=step, volatility=0.012)
    bt_grid = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="spot_grid",
            instrument_mode="spot",
            symbols=["SOL-USDT"],
            interval="15m",
            budget_usdt=10.0,
            start_time=eval_start,
            end_time=eval_end,
            params={"grid_count": 5},
        ),
        {"SOL-USDT": osc_bars},
        {"SOL-USDT": QuantInstrumentRuleModel(inst_id="SOL-USDT", inst_type="SPOT", min_sz=0.01, lot_sz=0.01, max_lever=1, last_price=60.0)},
    )
    assert bt_grid.start_time == eval_start
    assert bt_grid.end_time == eval_end
    assert bt_grid.bar_count == 41


def test_rest_backtest_custom_time_range_and_validation(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    now_ts = int(time.time())
    step = 3600
    aligned_end = (now_ts // step) * step - step

    class _RecentProvider(_DummyQuantMarketProvider):
        async def fetch_bars_range(self, symbol: str, interval: str, start_ts: int, end_ts: int, *, max_pages: int = 35) -> list[BarModel]:
            prices = [110.0 + 0.3 * i + 2.0 * math.sin(i / 4.0) for i in range(180)]
            bars = _make_bars(prices, start_ts=aligned_end - 179 * step, step_sec=step, volatility=0.008)
            return [b for b in bars if start_ts <= b.ts <= end_ts]

    app = create_app(db_path=str(tmp_path / "bt_range_api.db"), provider=_RecentProvider(), enable_background_tasks=False)
    eval_start = aligned_end - 90 * step
    with TestClient(app) as client:
        r_ok = client.post("/api/quant/backtest", json={
            "strategy_type": "trend_breakout",
            "instrument_mode": "swap",
            "symbols": ["NVDA-USDT-SWAP"],
            "interval": "1h",
            "budget_usdt": 10.0,
            "start_time": eval_start,
            "end_time": aligned_end,
        })
        assert r_ok.status_code == 200
        body = r_ok.json()
        assert body["start_time"] == eval_start
        assert body["end_time"] == aligned_end
        assert body["bar_count"] == 91

        r_bad = client.post("/api/quant/backtest", json={
            "strategy_type": "trend_breakout",
            "instrument_mode": "swap",
            "symbols": ["NVDA-USDT-SWAP"],
            "interval": "1h",
            "budget_usdt": 10.0,
            "start_time": aligned_end,
            "end_time": eval_start,
        })
        assert r_bad.status_code in (400, 422)


def test_fast_backtest_1_year_5m_performance():
    import numpy as np
    from app.services.quant_strategies import run_quant_backtest_arrays

    n = 105_120  # 365 * 288 根 5 分钟 K 线（完整 1 年）
    step = 300
    t0 = 1_700_000_000
    ts = np.arange(t0, t0 + n * step, step, dtype=np.int64)
    idx = np.arange(n, dtype=np.float64)
    close = 50000.0 + 3000.0 * np.sin(idx / 300.0) + 0.08 * idx
    high = close * 1.0025
    low = close * 0.9975
    open_arr = np.roll(close, 1)
    open_arr[0] = close[0]
    vol = np.full(n, 1500.0, dtype=np.float64)

    arrs = {
        "BTC-USDT-SWAP": {
            "ts": ts,
            "open": open_arr,
            "high": high,
            "low": low,
            "close": close,
            "volume": vol,
        }
    }
    req = QuantBacktestRequest(
        strategy_type="trend_breakout",
        instrument_mode="swap",
        symbols=["BTC-USDT-SWAP"],
        interval="5m",
        budget_usdt=100.0,
        start_time=int(ts[0]),
        end_time=int(ts[-1]),
        include_funding=True,
        regime_filter=True,
    )
    rules = {
        "BTC-USDT-SWAP": QuantInstrumentRuleModel(
            inst_id="BTC-USDT-SWAP", inst_type="SWAP", min_sz=0.01, lot_sz=0.01, ct_val=0.01, max_lever=50, last_price=55000.0
        )
    }
    started = time.perf_counter()
    res = run_quant_backtest_arrays(req, arrs, rules_by_symbol=rules)
    elapsed = time.perf_counter() - started

    assert res.bar_count == n
    assert elapsed < 5.0, f"1 年 5m 105,120 根回测耗时 {elapsed:.2f}s 超过 5s 目标"


def test_maker_vs_taker_grid_fees():
    osc = [60.0 + 5.0 * math.sin(i / 2.2) for i in range(120)]
    bars = _make_bars(osc, volatility=0.018)
    rule = {"SOL-USDT": QuantInstrumentRuleModel(inst_id="SOL-USDT", inst_type="SPOT", min_sz=0.01, lot_sz=0.01, max_lever=1, last_price=60.0)}

    res_maker = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="spot_grid", instrument_mode="spot", symbols=["SOL-USDT"], interval="15m",
            budget_usdt=50.0, execution_mode="maker_limit", maker_fee_rate=0.0002,
            regime_filter=False, params={"lower_price": 55.0, "upper_price": 65.0, "grid_count": 5},
        ),
        {"SOL-USDT": bars}, rule,
    )
    res_taker = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="spot_grid", instrument_mode="spot", symbols=["SOL-USDT"], interval="15m",
            budget_usdt=50.0, execution_mode="taker_market", fee_rate=0.001, slippage_bps=2.0,
            regime_filter=False, params={"lower_price": 55.0, "upper_price": 65.0, "grid_count": 5},
        ),
        {"SOL-USDT": bars}, rule,
    )
    assert res_maker.execution_mode == "maker_limit"
    assert res_maker.metrics.total_trades >= 1
    assert res_taker.metrics.total_trades >= 1
    assert res_maker.total_fee_usdt < res_taker.total_fee_usdt


def test_swap_8h_funding_rate_settlement():
    # 从整 8 小时节点前开始构造稳步单边上涨行情，跨越多段 28800s 结算节点
    step = 3600
    t0 = 1_760_000_000 - (1_760_000_000 % 28800) - 20 * step
    prices_up = [100.0 + (0.6 if i % 2 == 0 else -0.6) for i in range(25)] + [101.2, 102.5, 104.0] + [105.0 + i * 0.9 for i in range(48)]
    bars_up = _make_bars(prices_up, start_ts=t0, step_sec=step, volatility=0.004)
    funding_map = {
        "NVDA-USDT-SWAP": {
            (b.ts - (b.ts % 28800)): 0.0025
            for b in bars_up
            if b.ts % 28800 == 0
        }
    }
    rule = {"NVDA-USDT-SWAP": QuantInstrumentRuleModel(inst_id="NVDA-USDT-SWAP", inst_type="SWAP", min_sz=0.01, lot_sz=0.01, max_lever=20, last_price=120.0)}

    res_long = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="trend_breakout", instrument_mode="swap", symbols=["NVDA-USDT-SWAP"], interval="1h",
            budget_usdt=50.0, include_funding=True, regime_filter=False, max_daily_loss_pct=50.0, max_drawdown_pct=50.0,
        ),
        {"NVDA-USDT-SWAP": bars_up}, rule, funding_by_symbol=funding_map,
    )
    assert res_long.total_funding_usdt < 0.0
    assert any(t.funding_usdt < 0.0 for t in res_long.trades)

    # 反向暴跌空头持仓应收到正资金费率
    prices_down = [200.0 + (0.6 if i % 2 == 0 else -0.6) for i in range(25)] + [198.5, 197.0, 195.0] + [194.0 - i * 1.1 for i in range(48)]
    bars_down = _make_bars(prices_down, start_ts=t0, step_sec=step, volatility=0.004)
    funding_down = {
        "NVDA-USDT-SWAP": {
            (b.ts - (b.ts % 28800)): 0.0025
            for b in bars_down
            if b.ts % 28800 == 0
        }
    }
    res_short = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="trend_breakout", instrument_mode="swap", symbols=["NVDA-USDT-SWAP"], interval="1h",
            budget_usdt=50.0, include_funding=True, regime_filter=False, max_daily_loss_pct=50.0, max_drawdown_pct=50.0,
        ),
        {"NVDA-USDT-SWAP": bars_down}, rule, funding_by_symbol=funding_down,
    )
    assert res_short.total_funding_usdt > 0.0


def test_regime_filter_protects_grid_in_downtrend():
    # 先在 90~100 震荡预热，随后持续单边下跌穿过多个网格买点
    prices = [95.0 + 3.0 * math.sin(i / 2.5) for i in range(40)] + [94.0 - i * 1.1 for i in range(45)]
    bars = _make_bars(prices, volatility=0.008)
    rule = {"SOL-USDT": QuantInstrumentRuleModel(inst_id="SOL-USDT", inst_type="SPOT", min_sz=0.01, lot_sz=0.01, max_lever=1, last_price=60.0)}

    res_protected = run_quant_backtest(
        QuantBacktestRequest(
            strategy_type="spot_grid", instrument_mode="spot", symbols=["SOL-USDT"], interval="15m",
            budget_usdt=100.0, regime_filter=True, max_daily_loss_pct=80.0, max_drawdown_pct=90.0,
            params={"lower_price": 50.0, "upper_price": 100.0, "grid_count": 10},
        ),
        {"SOL-USDT": bars}, rule,
    )
    assert res_protected.regime_skips > 0


def test_walk_forward_rest_endpoint(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    now_ts = int(time.time())
    step = 3600
    aligned_end = (now_ts // step) * step - step

    class _WfProvider(_DummyQuantMarketProvider):
        async def fetch_bars_range(self, symbol: str, interval: str, start_ts: int, end_ts: int, *, max_pages: int = 35) -> list[BarModel]:
            prices = [100.0 + 0.25 * i + 4.0 * math.sin(i / 5.0) for i in range(360)]
            bars = _make_bars(prices, start_ts=aligned_end - 359 * step, step_sec=step, volatility=0.008)
            return [b for b in bars if start_ts <= b.ts <= end_ts]

    app = create_app(db_path=str(tmp_path / "wf_api.db"), provider=_WfProvider(), enable_background_tasks=False)
    eval_start = aligned_end - 260 * step
    with TestClient(app) as client:
        r_wf = client.post("/api/quant/backtest/walk-forward", json={
            "strategy_type": "trend_breakout",
            "instrument_mode": "swap",
            "symbols": ["NVDA-USDT-SWAP"],
            "interval": "1h",
            "budget_usdt": 50.0,
            "start_time": eval_start,
            "end_time": aligned_end,
            "folds": 4,
            "train_ratio": 0.7,
            "regime_filter": False,
        })
        assert r_wf.status_code == 200
        body = r_wf.json()
        assert len(body["folds"]) == 4
        assert body["overfit_risk"] in ("low", "medium", "high")
        assert len(body["oos_equity_curve"]) >= 4
        assert body["summary"] != ""


@pytest.mark.asyncio
async def test_history_sync_service_resumable_and_coverage(tmp_path: Path, monkeypatch):
    from app.db import init_db
    from app.models import QuantHistorySyncRequest
    from app.services.bar_store import BarStoreService
    from app.services.okx_trader import OkxTrader
    from app.services.quant_history import QuantHistorySyncService

    db_file = str(tmp_path / "hist_sync.db")
    init_db(db_file)

    now_ts = int(time.time())
    step = 300
    aligned_end = (now_ts // step) * step - step
    start_ts = aligned_end - 49 * step
    sample_bars = _make_bars([100.0 + i * 0.2 for i in range(50)], start_ts=start_ts, step_sec=step)

    class _SyncProvider(MarketDataProvider):
        def __init__(self) -> None:
            self.calls = 0

        async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
            return sample_bars

        async def fetch_bars_range(self, symbol: str, interval: str, s: int, e: int, *, max_pages: int = 35) -> list[BarModel]:
            self.calls += 1
            return [b for b in sample_bars if s <= b.ts <= e]

        async def fetch_quote(self, symbol: str) -> QuoteModel:
            return QuoteModel(symbol=symbol, price=105.0)

        async def search_symbols(self, query: str) -> list[SearchResultModel]:
            return []

        async def fetch_summary(self, symbol: str) -> dict[str, Any]:
            return {}

    prov = _SyncProvider()
    bs = BarStoreService(prov, db_path=db_file)
    trader = OkxTrader(base_url="https://mock.okx")

    async def _fake_funding(env, inst_id, s, e, *, max_pages=40):
        return [(start_ts - (start_ts % 28800) + 28800, 0.00015)]

    monkeypatch.setattr(trader, "fetch_funding_rate_history", _fake_funding)

    svc = QuantHistorySyncService(bar_store=bs, trader=trader, db_path=db_file)
    req = QuantHistorySyncRequest(symbols=["BTC-USDT-SWAP"], interval="5m", start_time=start_ts, end_time=aligned_end, include_funding=True)
    svc.start_sync(req, ["BTC-USDT-SWAP"])
    if svc._task:
        await svc._task

    st = svc.get_status(["BTC-USDT-SWAP"], "5m")
    assert st.status == "completed"
    assert prov.calls == 1
    assert st.coverage[0].bar_count == 50
    assert st.coverage[0].funding_count == 1

    # 同时间段再次发起同步，覆盖校验后不应再请求 fetch_bars_range（断点续传零冗余拉取）
    svc.start_sync(req, ["BTC-USDT-SWAP"])
    if svc._task:
        await svc._task
    assert prov.calls == 1
