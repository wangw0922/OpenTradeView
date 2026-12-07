"""欧易量化预设标的包、1~50x 动态杠杆、状态机过滤、资金费率模拟、O(N) 向量化回测与 Walk-Forward 验证。"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
import math
from typing import Any, Literal

import numpy as np

from app.models import (
    BacktestEquityPointModel,
    BacktestMetricsModel,
    BarModel,
    QuantBacktestRequest,
    QuantBacktestResponse,
    QuantBacktestTradeModel,
    QuantInstrumentRuleModel,
    QuantLeverageMode,
    QuantPresetBasketModel,
    QuantWalkForwardFoldModel,
    QuantWalkForwardRequest,
    QuantWalkForwardResponse,
)
from app.services.okx_trader import quantize_size

PRESET_BASKETS: list[QuantPresetBasketModel] = [
    QuantPresetBasketModel(
        id="balanced_allstar",
        name="均衡全明星组合",
        description="美股 NVDA/QQQ/TSLA 搭配 SOL/ETH/BTC，10 美金下单门槛最低、模拟盘与实盘兼容性最好",
        spot_symbols=["XNVDA-USDT", "XQQQ-USDT", "XTSLA-USDT", "SOL-USDT", "ETH-USDT", "BTC-USDT"],
        swap_symbols=["NVDA-USDT-SWAP", "QQQ-USDT-SWAP", "TSLA-USDT-SWAP", "SOL-USDT-SWAP", "ETH-USDT-SWAP", "BTC-USDT-SWAP"],
    ),
    QuantPresetBasketModel(
        id="us_tech_core",
        name="美股科技主力组合",
        description="聚焦英伟达、特斯拉、苹果、Meta、纳指 QQQ 与标普 SPY，仅配 BTC 作避险轮动",
        spot_symbols=["XNVDA-USDT", "XTSLA-USDT", "XAAPL-USDT", "XMETA-USDT", "XQQQ-USDT", "XSPY-USDT", "BTC-USDT"],
        swap_symbols=["NVDA-USDT-SWAP", "TSLA-USDT-SWAP", "AAPL-USDT-SWAP", "META-USDT-SWAP", "QQQ-USDT-SWAP", "SPY-USDT-SWAP", "BTC-USDT-SWAP"],
    ),
    QuantPresetBasketModel(
        id="high_beta_hot",
        name="高波动热门组合",
        description="专盯 TSLA、MSTR、COIN、NVDA 搭配 SOL、DOGE，弹性大、波段与网格触发最频繁",
        spot_symbols=["XTSLA-USDT", "XMSTR-USDT", "XCOIN-USDT", "XNVDA-USDT", "SOL-USDT", "DOGE-USDT"],
        swap_symbols=["TSLA-USDT-SWAP", "MSTR-USDT-SWAP", "COIN-USDT-SWAP", "NVDA-USDT-SWAP", "SOL-USDT-SWAP", "DOGE-USDT-SWAP"],
    ),
]


def get_preset_basket(basket_id: str) -> QuantPresetBasketModel | None:
    for b in PRESET_BASKETS:
        if b.id == basket_id:
            return b
    return None


@dataclass(frozen=True, slots=True)
class SizingResult:
    """动态杠杆与下单数量算仓结果。"""

    leverage: int
    margin_usdt: float
    notional_usdt: float
    qty: float
    rejected_reason: str = ""


def compute_dynamic_sizing(
    *,
    budget_usdt: float,
    price: float,
    inst_type: Literal["SPOT", "SWAP"],
    leverage_mode: QuantLeverageMode,
    max_leverage: int,
    inst_max_lever: int,
    risk_per_trade_pct: float,
    stop_distance_pct: float,
    signal_strength: float = 0.5,
    lot_sz: float = 0.01,
    min_sz: float = 0.01,
    ct_val: float = 1.0,
    alloc_fraction: float = 0.85,
) -> SizingResult:
    """计算 1~50x 动态杠杆与规整下单数量。"""
    if budget_usdt <= 0 or price <= 0 or ct_val <= 0:
        return SizingResult(1, 0.0, 0.0, 0.0, "预算或价格无效")

    eff_alloc = max(0.05, min(0.95, float(alloc_fraction)))
    usable_margin = budget_usdt * eff_alloc
    stop_dist = max(0.004, min(0.5, float(stop_distance_pct)))
    strength = max(0.0, min(1.0, float(signal_strength)))

    if inst_type == "SPOT":
        leverage = 1
        risk_usdt = budget_usdt * (max(0.5, float(risk_per_trade_pct)) / 100.0)
        target_notional = risk_usdt / stop_dist if leverage_mode == "volatility_target" else usable_margin
        notional = min(usable_margin, max(target_notional, usable_margin * 0.5))
        margin = notional
    else:
        max_eff_lever = max(1, min(int(max_leverage), int(inst_max_lever), 50))
        safe_lever_cap = max(1, int(math.floor(0.70 / stop_dist)))
        if leverage_mode == "volatility_target":
            risk_usdt = budget_usdt * (max(0.5, float(risk_per_trade_pct)) / 100.0)
            target_notional = risk_usdt / stop_dist
            base_margin = min(
                usable_margin,
                max(budget_usdt * 0.25, target_notional / max(1, min(max_eff_lever, safe_lever_cap))),
            )
            raw_lever = round(target_notional / max(base_margin, 1e-6))
            leverage = max(1, min(raw_lever, max_eff_lever, safe_lever_cap))
            margin = min(usable_margin, max(budget_usdt * 0.15, target_notional / leverage))
            notional = margin * leverage
        elif leverage_mode == "signal_strength":
            ratio = 0.20 + 0.80 * (strength ** 1.15)
            leverage = max(1, min(max_eff_lever, int(round(1 + (max_eff_lever - 1) * ratio))))
            margin = usable_margin * (0.45 + 0.55 * strength)
            margin = min(usable_margin, max(budget_usdt * 0.2, margin))
            notional = margin * leverage
        else:
            leverage = max_eff_lever
            margin = usable_margin
            notional = margin * leverage

    unit_notional = price * ct_val
    raw_sz = notional / unit_notional
    q_sz = quantize_size(raw_sz, lot_sz, min_sz)

    if q_sz <= 0:
        min_notional = min_sz * unit_notional
        min_req_margin = min_notional / max(1, leverage)
        if min_req_margin <= usable_margin * 1.05:
            q_sz = float(min_sz)
            notional = min_notional
            margin = notional / max(1, leverage)
        else:
            return SizingResult(
                leverage=leverage,
                margin_usdt=round(margin, 4),
                notional_usdt=round(notional, 4),
                qty=0.0,
                rejected_reason=f"可用预算 {usable_margin:.2f} USDT 不足以支撑最小下单门槛（需保证金 {min_req_margin:.2f} USDT）",
            )
    else:
        notional = q_sz * unit_notional
        margin = notional / max(1, leverage)

    return SizingResult(
        leverage=int(leverage),
        margin_usdt=round(margin, 4),
        notional_usdt=round(notional, 4),
        qty=q_sz,
    )


# ----------------------------------------------------------------------
# O(N) 向量化技术指标与行情状态机
# ----------------------------------------------------------------------


def _ema_series(arr: np.ndarray, period: int) -> np.ndarray:
    n = len(arr)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    p = max(1, int(period))
    alpha = 2.0 / (p + 1.0)
    one_m = 1.0 - alpha
    vals = arr.tolist()
    out = [0.0] * n
    cur = float(vals[0])
    out[0] = cur
    for i in range(1, n):
        cur = alpha * vals[i] + one_m * cur
        out[i] = cur
    return np.asarray(out, dtype=np.float64)


def _atr_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 14) -> np.ndarray:
    n = len(closes)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    prev_c = np.empty(n, dtype=np.float64)
    prev_c[0] = closes[0]
    if n > 1:
        prev_c[1:] = closes[:-1]
    tr_arr = np.maximum(highs - lows, np.maximum(np.abs(highs - prev_c), np.abs(lows - prev_c)))
    p = max(2, int(period))
    alpha = 1.0 / p
    one_m = 1.0 - alpha
    tr_l = tr_arr.tolist()
    atr = [0.0] * n
    cur = float(tr_l[0])
    atr[0] = cur
    for i in range(1, n):
        cur = one_m * cur + alpha * tr_l[i]
        atr[i] = cur
    return np.asarray(atr, dtype=np.float64)


def _rsi_series(closes: np.ndarray, period: int = 14) -> np.ndarray:
    n = len(closes)
    p = max(2, int(period))
    if n <= p:
        return np.full(n, 50.0, dtype=np.float64)
    diff = np.diff(closes)
    gains = np.where(diff > 0.0, diff, 0.0).tolist()
    losses = np.where(diff < 0.0, -diff, 0.0).tolist()
    rsi = [50.0] * n
    avg_g = sum(gains[:p]) / p
    avg_l = sum(losses[:p]) / p
    rsi[p] = (100.0 if avg_g > 0.0 else 50.0) if avg_l == 0.0 else (100.0 - 100.0 / (1.0 + avg_g / avg_l))
    pm1 = p - 1
    for i in range(p + 1, n):
        avg_g = (avg_g * pm1 + gains[i - 1]) / p
        avg_l = (avg_l * pm1 + losses[i - 1]) / p
        if avg_l == 0.0:
            rsi[i] = 100.0 if avg_g > 0.0 else 50.0
        else:
            rsi[i] = 100.0 - 100.0 / (1.0 + avg_g / avg_l)
    return np.asarray(rsi, dtype=np.float64)


def _rolling_max_prev(arr: np.ndarray, period: int) -> np.ndarray:
    n = len(arr)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    p = max(1, int(period))
    vals = arr.tolist()
    out = [0.0] * n
    out[0] = vals[0]
    dq: deque[int] = deque([0])
    for i in range(1, n):
        cutoff = i - p
        while dq and dq[0] < cutoff:
            dq.popleft()
        out[i] = vals[dq[0]]
        v = vals[i]
        while dq and vals[dq[-1]] <= v:
            dq.pop()
        dq.append(i)
    return np.asarray(out, dtype=np.float64)


def _rolling_min_prev(arr: np.ndarray, period: int) -> np.ndarray:
    n = len(arr)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    p = max(1, int(period))
    vals = arr.tolist()
    out = [0.0] * n
    out[0] = vals[0]
    dq: deque[int] = deque([0])
    for i in range(1, n):
        cutoff = i - p
        while dq and dq[0] < cutoff:
            dq.popleft()
        out[i] = vals[dq[0]]
        v = vals[i]
        while dq and vals[dq[-1]] >= v:
            dq.pop()
        dq.append(i)
    return np.asarray(out, dtype=np.float64)


def _rolling_mean_prev(arr: np.ndarray, period: int) -> np.ndarray:
    n = len(arr)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    p = max(1, int(period))
    csum = np.empty(n + 1, dtype=np.float64)
    csum[0] = 0.0
    np.cumsum(arr, out=csum[1:])
    idx = np.arange(n)
    lo = np.maximum(0, idx - p)
    cnt = np.maximum(1, idx - lo)
    out = np.where(idx > 0, (csum[idx] - csum[lo]) / cnt, arr[0])
    return out


def _adx_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 14) -> np.ndarray:
    n = len(closes)
    if n < 3:
        return np.full(n, 20.0, dtype=np.float64)
    up_move = np.diff(highs, prepend=highs[0])
    down_move = -np.diff(lows, prepend=lows[0])
    plus_dm = np.where((up_move > down_move) & (up_move > 0.0), up_move, 0.0).tolist()
    minus_dm = np.where((down_move > up_move) & (down_move > 0.0), down_move, 0.0).tolist()
    atr = _atr_series(highs, lows, closes, period).tolist()

    p = max(2, int(period))
    alpha = 1.0 / p
    one_m = 1.0 - alpha
    sm_p = plus_dm[0]
    sm_m = minus_dm[0]
    adx_val = 20.0
    adx_out = [20.0] * n
    for i in range(1, n):
        sm_p = one_m * sm_p + alpha * plus_dm[i]
        sm_m = one_m * sm_m + alpha * minus_dm[i]
        a = max(atr[i], 1e-10)
        p_di = 100.0 * sm_p / a
        m_di = 100.0 * sm_m / a
        denom = p_di + m_di
        dx = 100.0 * abs(p_di - m_di) / denom if denom > 1e-10 else 0.0
        adx_val = one_m * adx_val + alpha * dx
        adx_out[i] = adx_val
    return np.asarray(adx_out, dtype=np.float64)


# 状态编码：0=ranging, 1=trend_up, 2=trend_down, 3=volatile_shock
_REGIME_NAMES: dict[int, Literal["ranging", "trend_up", "trend_down", "volatile_shock"]] = {
    0: "ranging",
    1: "trend_up",
    2: "trend_down",
    3: "volatile_shock",
}


def compute_regime_arrays(
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """向量化识别行情状态：震荡(0)、多头单边(1)、空头单边(2)、极端放量暴动(3)。"""
    n = len(closes)
    if n == 0:
        return np.empty(0, dtype=np.int8), np.empty(0, dtype=np.float64), np.empty(0, dtype=np.float64)
    atr = _atr_series(highs, lows, closes, 14)
    atr_ma = _rolling_mean_prev(atr, 50)
    ema50 = _ema_series(closes, 50)
    adx = _adx_series(highs, lows, closes, 14)

    ema50_prev = np.roll(ema50, 10)
    ema50_prev[: min(10, n)] = ema50[0]
    bar_range = highs - lows
    shock = (bar_range > 2.5 * np.maximum(atr_ma, 1e-10)) | (atr > 2.5 * np.maximum(atr_ma, 1e-10))
    trend_up = (~shock) & (adx >= 25.0) & (closes > ema50) & (ema50 >= ema50_prev)
    trend_down = (~shock) & (adx >= 25.0) & (closes < ema50) & (ema50 <= ema50_prev)

    regime = np.zeros(n, dtype=np.int8)
    regime[trend_up] = 1
    regime[trend_down] = 2
    regime[shock] = 3
    return regime, adx, ema50


def classify_market_regime(
    bars: list[BarModel],
) -> tuple[Literal["ranging", "trend_up", "trend_down", "volatile_shock"], float]:
    """根据近期 K 线判定当前市场状态与 ADX 强度（供实盘巡检与状态机过滤共用）。"""
    if len(bars) < 20:
        return "ranging", 20.0
    win = bars[-min(len(bars), 200) :]
    highs = np.asarray([float(b.high) for b in win], dtype=np.float64)
    lows = np.asarray([float(b.low) for b in win], dtype=np.float64)
    closes = np.asarray([float(b.close) for b in win], dtype=np.float64)
    reg, adx, _ = compute_regime_arrays(highs, lows, closes)
    return _REGIME_NAMES.get(int(reg[-1]), "ranging"), round(float(adx[-1]), 2)


def recommend_grid_range(bars: list[BarModel], grid_count: int = 8) -> dict[str, Any]:
    """根据近期 K 线波幅与均价自动推荐合理的网格上下边界与每格价格。"""
    if not bars or len(bars) < 10:
        last_px = float(bars[-1].close) if bars else 100.0
        lower = round(last_px * 0.90, 4)
        upper = round(last_px * 1.10, 4)
    else:
        window = bars[-min(len(bars), 120) :]
        highs = np.asarray([float(b.high) for b in window], dtype=np.float64)
        lows = np.asarray([float(b.low) for b in window], dtype=np.float64)
        closes = np.asarray([float(b.close) for b in window], dtype=np.float64)
        return recommend_grid_range_arrays(highs, lows, closes, grid_count=grid_count)
    cnt = max(3, min(30, int(grid_count)))
    step = (upper - lower) / cnt
    levels = [round(lower + i * step, 4) for i in range(cnt + 1)]
    grid_pct = round(((upper - lower) / cnt) / max(lower, 1e-8) * 100.0, 2)
    return {
        "last_price": round(last_px, 4),
        "lower_price": round(lower, 4),
        "upper_price": round(upper, 4),
        "grid_count": cnt,
        "step_price": round(step, 4),
        "profit_per_grid_pct": grid_pct,
        "levels": levels,
    }


def recommend_grid_range_arrays(
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    grid_count: int = 8,
) -> dict[str, Any]:
    """NumPy 数组版网格推荐上下界。"""
    n = len(closes)
    if n < 10:
        last_px = float(closes[-1]) if n else 100.0
        lower = last_px * 0.90
        upper = last_px * 1.10
    else:
        sl = slice(max(0, n - 120), n)
        wh = highs[sl]
        wl = lows[sl]
        wc = closes[sl]
        last_px = float(wc[-1])
        atr = float(_atr_series(wh, wl, wc, 14)[-1])
        p10 = float(np.percentile(wl, 10))
        p90 = float(np.percentile(wh, 90))
        span_half = max(last_px * 0.05, atr * 3.0, (p90 - p10) * 0.55)
        lower = max(last_px * 0.5, min(p10, last_px - span_half))
        upper = max(p90, last_px + span_half)
        if upper <= lower * 1.02:
            lower = last_px * 0.92
            upper = last_px * 1.08
    cnt = max(3, min(30, int(grid_count)))
    step = (upper - lower) / cnt
    levels = [round(lower + i * step, 4) for i in range(cnt + 1)]
    grid_pct = round(((upper - lower) / cnt) / max(lower, 1e-8) * 100.0, 2)
    return {
        "last_price": round(last_px, 4),
        "lower_price": round(lower, 4),
        "upper_price": round(upper, 4),
        "grid_count": cnt,
        "step_price": round(step, 4),
        "profit_per_grid_pct": grid_pct,
        "levels": levels,
    }


@dataclass(frozen=True, slots=True)
class TrendSignal:
    """顺势突破策略单步信号（回测与实盘同源）。"""

    action: Literal["hold", "open_long", "open_short", "close", "update_sl"]
    direction: Literal["long", "short", "none"]
    stop_loss: float | None
    take_profit: float | None
    stop_distance_pct: float
    signal_strength: float
    reason: str


def evaluate_trend_breakout_signal(
    bars: list[BarModel],
    *,
    allow_short: bool,
    current_side: Literal["long", "short"] | None = None,
    current_stop_loss: float | None = None,
    peak_price: float | None = None,
    params: dict[str, Any] | None = None,
    regime_filter: bool = False,
) -> TrendSignal:
    """评估顺势突破 + 自动移动止盈止损策略信号。"""
    cfg = params or {}
    fast_ema_p = max(3, int(cfg.get("fast_ema", 9)))
    slow_ema_p = max(fast_ema_p + 2, int(cfg.get("slow_ema", 21)))
    breakout_p = max(5, int(cfg.get("breakout_period", 14)))
    atr_p = max(5, int(cfg.get("atr_period", 14)))
    sl_atr_mult = max(0.8, float(cfg.get("sl_atr_mult", 1.8)))
    trail_atr_mult = max(0.8, float(cfg.get("trail_atr_mult", 2.0)))
    tp_rr = max(1.2, float(cfg.get("tp_rr", 2.8)))
    min_bars = max(slow_ema_p + 3, breakout_p + 2, atr_p + 2)

    if len(bars) < min_bars:
        return TrendSignal("hold", "none", current_stop_loss, None, 0.02, 0.0, "K 线样本不足")

    closes = np.asarray([float(b.close) for b in bars], dtype=np.float64)
    highs = np.asarray([float(b.high) for b in bars], dtype=np.float64)
    lows = np.asarray([float(b.low) for b in bars], dtype=np.float64)
    vols = np.asarray([float(b.volume) for b in bars], dtype=np.float64)

    ema_fast = _ema_series(closes, fast_ema_p)
    ema_slow = _ema_series(closes, slow_ema_p)
    atr = _atr_series(highs, lows, closes, atr_p)
    rsi = _rsi_series(closes, 14)

    last_close = float(closes[-1])
    last_atr = max(float(atr[-1]), last_close * 0.003)
    prev_high = float(np.max(highs[-(breakout_p + 1) : -1]))
    prev_low = float(np.min(lows[-(breakout_p + 1) : -1]))
    vol_avg = float(np.mean(vols[-(breakout_p + 1) : -1])) if len(vols) > breakout_p else float(vols[-1])
    vol_ratio = (float(vols[-1]) / vol_avg) if vol_avg > 0 else 1.0

    if current_side == "long":
        best_high = max(float(peak_price or last_close), float(highs[-1]), last_close)
        trail_sl = best_high - trail_atr_mult * last_atr
        new_sl = max(float(current_stop_loss or 0.0), trail_sl)
        if current_stop_loss and last_close <= current_stop_loss:
            return TrendSignal("close", "long", current_stop_loss, None, 0.02, 0.5, f"多头触及移动止损 {current_stop_loss:.4f}")
        if ema_fast[-1] < ema_slow[-1] and last_close < ema_slow[-1]:
            return TrendSignal("close", "long", new_sl, None, 0.02, 0.5, "快慢均线死叉，多头趋势结束平仓")
        if current_stop_loss is None or new_sl > current_stop_loss * 1.0015:
            return TrendSignal("update_sl", "long", round(new_sl, 6), None, max(0.005, (last_close - new_sl) / last_close), 0.5, f"多头盈利，止损上移至 {new_sl:.4f}")
        return TrendSignal("hold", "long", current_stop_loss, None, 0.02, 0.5, "多头趋势保持中")

    if current_side == "short":
        best_low = min(float(peak_price or last_close), float(lows[-1]), last_close)
        trail_sl = best_low + trail_atr_mult * last_atr
        new_sl = min(float(current_stop_loss), trail_sl) if current_stop_loss else trail_sl
        if current_stop_loss and last_close >= current_stop_loss:
            return TrendSignal("close", "short", current_stop_loss, None, 0.02, 0.5, f"空头触及移动止损 {current_stop_loss:.4f}")
        if ema_fast[-1] > ema_slow[-1] and last_close > ema_slow[-1]:
            return TrendSignal("close", "short", new_sl, None, 0.02, 0.5, "快慢均线金叉，空头趋势结束平仓")
        if current_stop_loss is None or new_sl < current_stop_loss * 0.9985:
            return TrendSignal("update_sl", "short", round(new_sl, 6), None, max(0.005, (new_sl - last_close) / last_close), 0.5, f"空头盈利，止损下移至 {new_sl:.4f}")
        return TrendSignal("hold", "short", current_stop_loss, None, 0.02, 0.5, "空头趋势保持中")

    bull_cross = ema_fast[-2] <= ema_slow[-2] and ema_fast[-1] > ema_slow[-1]
    bear_cross = ema_fast[-2] >= ema_slow[-2] and ema_fast[-1] < ema_slow[-1]
    trend_up = ema_fast[-1] > ema_slow[-1] and last_close > ema_fast[-1]
    trend_down = ema_fast[-1] < ema_slow[-1] and last_close < ema_fast[-1]

    reg_ok_long = True
    reg_ok_short = True
    if regime_filter:
        tail = min(len(closes), 160)
        reg_arr, adx_arr, ema50_arr = compute_regime_arrays(highs[-tail:], lows[-tail:], closes[-tail:])
        cur_adx = float(adx_arr[-1])
        cur_reg = int(reg_arr[-1])
        cur_ema50 = float(ema50_arr[-1])
        if cur_adx < 18.0 or cur_reg == 3:
            return TrendSignal("hold", "none", None, None, 0.02, 0.0, f"行情状态机过滤：ADX={cur_adx:.1f} 震荡或极端暴动，观望避险")
        reg_ok_long = last_close >= cur_ema50
        reg_ok_short = last_close <= cur_ema50

    if reg_ok_long and trend_up and (last_close > prev_high or bull_cross) and rsi[-1] < 78.0:
        sl = max(last_close * 0.7, last_close - sl_atr_mult * last_atr)
        dist = max(0.005, (last_close - sl) / last_close)
        tp = last_close + tp_rr * (last_close - sl)
        ema_spread = min(1.0, abs(ema_fast[-1] - ema_slow[-1]) / max(last_atr, 1e-8) * 0.5)
        vol_score = min(1.0, max(0.0, (vol_ratio - 0.8) / 1.5))
        brk_score = 0.35 if last_close > prev_high else 0.15
        strength = min(1.0, max(0.2, 0.35 * ema_spread + 0.30 * vol_score + brk_score))
        return TrendSignal(
            action="open_long",
            direction="long",
            stop_loss=round(sl, 6),
            take_profit=round(tp, 6),
            stop_distance_pct=dist,
            signal_strength=round(strength, 3),
            reason=f"顺势多头突破（EMA{fast_ema_p}>{slow_ema_p}, RSI={rsi[-1]:.1f}, 量比={vol_ratio:.2f}）",
        )

    if reg_ok_short and allow_short and trend_down and (last_close < prev_low or bear_cross) and rsi[-1] > 22.0:
        sl = last_close + sl_atr_mult * last_atr
        dist = max(0.005, (sl - last_close) / last_close)
        tp = max(last_close * 0.3, last_close - tp_rr * (sl - last_close))
        ema_spread = min(1.0, abs(ema_fast[-1] - ema_slow[-1]) / max(last_atr, 1e-8) * 0.5)
        vol_score = min(1.0, max(0.0, (vol_ratio - 0.8) / 1.5))
        brk_score = 0.35 if last_close < prev_low else 0.15
        strength = min(1.0, max(0.2, 0.35 * ema_spread + 0.30 * vol_score + brk_score))
        return TrendSignal(
            action="open_short",
            direction="short",
            stop_loss=round(sl, 6),
            take_profit=round(tp, 6),
            stop_distance_pct=dist,
            signal_strength=round(strength, 3),
            reason=f"顺势空头破位（EMA{fast_ema_p}<{slow_ema_p}, RSI={rsi[-1]:.1f}, 量比={vol_ratio:.2f}）",
        )

    return TrendSignal("hold", "none", None, None, 0.02, 0.0, "等待均线与突破共振信号")


@dataclass(frozen=True, slots=True)
class RotationSignal:
    """美股+币圈强弱轮动打分与持仓决策。"""

    target_symbols: list[str]
    scores: dict[str, float]
    cash_hedge: bool
    reason: str


def evaluate_momentum_rotation(
    bars_by_symbol: dict[str, list[BarModel]],
    *,
    params: dict[str, Any] | None = None,
) -> RotationSignal:
    """评估一篮子美股与加密货币的相对强弱，全弱时退回 USDT 避险。"""
    cfg = params or {}
    fast_lb = max(3, int(cfg.get("fast_lookback", 12)))
    slow_lb = max(fast_lb + 4, int(cfg.get("slow_lookback", 36)))
    trend_ema_p = max(10, int(cfg.get("trend_ema", 50)))
    top_n = max(1, min(3, int(cfg.get("top_n", 1))))
    min_score = float(cfg.get("min_momentum_pct", 0.5))

    scores: dict[str, float] = {}
    eligible: list[tuple[str, float]] = []

    for sym, bars in bars_by_symbol.items():
        if len(bars) < max(slow_lb + 2, trend_ema_p):
            continue
        closes = np.asarray([float(b.close) for b in bars], dtype=np.float64)
        cur = float(closes[-1])
        fast_base = float(closes[-(fast_lb + 1)])
        slow_base = float(closes[-(slow_lb + 1)])
        if cur <= 0 or fast_base <= 0 or slow_base <= 0:
            continue
        ret_fast = (cur - fast_base) / fast_base * 100.0
        ret_slow = (cur - slow_base) / slow_base * 100.0
        score = round(0.6 * ret_fast + 0.4 * ret_slow, 3)
        scores[sym] = score
        ema_val = float(_ema_series(closes, trend_ema_p)[-1])
        if cur >= ema_val and score >= min_score:
            eligible.append((sym, score))

    eligible.sort(key=lambda x: x[1], reverse=True)
    targets = [sym for sym, _ in eligible[:top_n]]
    if not targets:
        return RotationSignal(
            target_symbols=[],
            scores=scores,
            cash_hedge=True,
            reason="全篮子均低于趋势均线或动量不足，空仓持有 USDT 避险",
        )
    best_str = ", ".join(f"{s}({scores[s]:+.2f}%)" for s in targets)
    return RotationSignal(
        target_symbols=targets,
        scores=scores,
        cash_hedge=False,
        reason=f"强弱轮动锁定强势标的: {best_str}",
    )


# ----------------------------------------------------------------------
# O(N) 向量化净值曲线采样、指标评估与多标的回测核心
# ----------------------------------------------------------------------


def _downsample_equity_arrays(ts_list: list[int], eq_list: list[float], max_points: int = 360) -> list[BacktestEquityPointModel]:
    n = len(ts_list)
    if n == 0:
        return []
    if n <= max_points:
        return [BacktestEquityPointModel(time=ts_list[i], equity=round(eq_list[i], 4)) for i in range(n)]
    buckets = max(1, max_points // 2)
    step = n / buckets
    chosen = {0, n - 1}
    arr = np.asarray(eq_list, dtype=np.float64)
    for b in range(buckets):
        lo = int(b * step)
        hi = min(n, int((b + 1) * step))
        if hi > lo:
            seg = arr[lo:hi]
            chosen.add(lo + int(np.argmin(seg)))
            chosen.add(lo + int(np.argmax(seg)))
    return [BacktestEquityPointModel(time=ts_list[i], equity=round(eq_list[i], 4)) for i in sorted(chosen)]


def _compute_backtest_metrics_arrays(
    initial_cash: float,
    ts_list: list[int],
    eq_list: list[float],
    trades: list[QuantBacktestTradeModel],
) -> BacktestMetricsModel:
    n = len(eq_list)
    if n == 0:
        return BacktestMetricsModel(final_equity=round(initial_cash, 2))
    eq_vals = np.maximum(1e-8, np.asarray(eq_list, dtype=np.float64))
    final_eq = float(eq_vals[-1])
    total_ret = ((final_eq - initial_cash) / initial_cash * 100.0) if initial_cash > 0 else 0.0

    # 向量化最大回撤
    peaks = np.maximum.accumulate(np.maximum(initial_cash, eq_vals))
    dd_arr = (peaks - eq_vals) / np.maximum(peaks, 1e-8) * 100.0
    max_dd = float(np.max(dd_arr)) if n > 0 else 0.0

    t0, t1 = int(ts_list[0]), int(ts_list[-1])
    days = max(1.0 / 24.0, (t1 - t0) / 86400.0)
    annual_ret = (((max(1e-6, final_eq) / initial_cash) ** (365.0 / days)) - 1.0) * 100.0 if initial_cash > 0 else 0.0
    annual_ret = max(-99.9, min(9999.0, annual_ret))

    sharpe = 0.0
    if n >= 3:
        rets = np.diff(eq_vals) / eq_vals[:-1]
        std = float(np.std(rets))
        if std > 1e-10:
            bars_per_year = (365.0 * 86400.0) / max(60.0, (t1 - t0) / max(1, n - 1))
            sharpe = float(np.mean(rets) / std * math.sqrt(bars_per_year))

    wins = [t.pnl_usdt for t in trades if t.pnl_usdt > 0]
    losses = [abs(t.pnl_usdt) for t in trades if t.pnl_usdt < 0]
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
    if losses:
        profit_factor = sum(wins) / sum(losses)
    elif wins:
        profit_factor = 99.0
    else:
        profit_factor = 0.0

    return BacktestMetricsModel(
        total_return_pct=round(total_ret, 2),
        annual_return_pct=round(annual_ret, 2),
        win_rate_pct=round(win_rate, 2),
        profit_factor=round(min(99.0, profit_factor), 2),
        max_drawdown_pct=round(max_dd, 2),
        sharpe_ratio=round(max(-20.0, min(20.0, sharpe)), 2),
        total_trades=len(trades),
        final_equity=round(final_eq, 2),
    )


def bars_to_arrays(bars: list[BarModel]) -> dict[str, np.ndarray]:
    """将 BarModel 列表转换为供高速回测使用的 NumPy 数组字典。"""
    if not bars:
        return {
            "ts": np.empty(0, dtype=np.int64),
            "open": np.empty(0, dtype=np.float64),
            "high": np.empty(0, dtype=np.float64),
            "low": np.empty(0, dtype=np.float64),
            "close": np.empty(0, dtype=np.float64),
            "volume": np.empty(0, dtype=np.float64),
        }
    return {
        "ts": np.asarray([int(b.ts) for b in bars], dtype=np.int64),
        "open": np.asarray([float(b.open) for b in bars], dtype=np.float64),
        "high": np.asarray([float(b.high) for b in bars], dtype=np.float64),
        "low": np.asarray([float(b.low) for b in bars], dtype=np.float64),
        "close": np.asarray([float(b.close) for b in bars], dtype=np.float64),
        "volume": np.asarray([float(b.volume) for b in bars], dtype=np.float64),
    }


def _slice_arrays_window(
    arrays_by_symbol: dict[str, dict[str, np.ndarray]],
    start_ts: int,
    end_ts: int,
) -> dict[str, dict[str, np.ndarray]]:
    """使用二分查找切片截取 [start_ts, end_ts] 数组子视图（零拷贝视图）。"""
    out: dict[str, dict[str, np.ndarray]] = {}
    for sym, arrs in arrays_by_symbol.items():
        ts = arrs["ts"]
        if len(ts) == 0:
            continue
        i0 = int(np.searchsorted(ts, start_ts, side="left"))
        i1 = int(np.searchsorted(ts, end_ts, side="right"))
        if i1 > i0:
            out[sym] = {k: v[i0:i1] for k, v in arrs.items()}
    return out


def _precompute_symbol_indicators(
    arrs: dict[str, np.ndarray],
    strategy_type: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    """O(N) 一次性预计算整段 K 线指标，避免在回测主循环重复切片重算。"""
    ts = arrs["ts"]
    hi = arrs["high"]
    lo = arrs["low"]
    cl = arrs["close"]
    vol = arrs["volume"]
    n = len(cl)

    reg_arr, adx_arr, ema50_arr = compute_regime_arrays(hi, lo, cl)
    data: dict[str, Any] = {
        "n": n,
        "ts": ts.tolist(),
        "high": hi.tolist(),
        "low": lo.tolist(),
        "close": cl.tolist(),
        "regime": reg_arr.tolist(),
        "adx": adx_arr.tolist(),
        "ema50": ema50_arr.tolist(),
    }

    if strategy_type == "trend_breakout":
        fast_ema_p = max(3, int(params.get("fast_ema", 9)))
        slow_ema_p = max(fast_ema_p + 2, int(params.get("slow_ema", 21)))
        breakout_p = max(5, int(params.get("breakout_period", 14)))
        atr_p = max(5, int(params.get("atr_period", 14)))
        min_bars = max(slow_ema_p + 3, breakout_p + 2, atr_p + 2)

        ema_f = _ema_series(cl, fast_ema_p)
        ema_s = _ema_series(cl, slow_ema_p)
        atr = _atr_series(hi, lo, cl, atr_p)
        rsi = _rsi_series(cl, 14)
        prev_hi = _rolling_max_prev(hi, breakout_p)
        prev_lo = _rolling_min_prev(lo, breakout_p)
        vol_avg = _rolling_mean_prev(vol, breakout_p)

        data.update(
            {
                "min_bars": min_bars,
                "ema_f": ema_f.tolist(),
                "ema_s": ema_s.tolist(),
                "atr": atr.tolist(),
                "rsi": rsi.tolist(),
                "prev_hi": prev_hi.tolist(),
                "prev_lo": prev_lo.tolist(),
                "vol": vol.tolist(),
                "vol_avg": vol_avg.tolist(),
            }
        )
    elif strategy_type == "momentum_rotation":
        fast_lb = max(3, int(params.get("fast_lookback", 12)))
        slow_lb = max(fast_lb + 4, int(params.get("slow_lookback", 36)))
        trend_ema_p = max(10, int(params.get("trend_ema", 50)))
        ema_tr = _ema_series(cl, trend_ema_p)
        ret_f = np.zeros(n, dtype=np.float64)
        ret_s = np.zeros(n, dtype=np.float64)
        if n > fast_lb:
            base_f = np.maximum(cl[:-fast_lb], 1e-10)
            ret_f[fast_lb:] = (cl[fast_lb:] - cl[:-fast_lb]) / base_f * 100.0
        if n > slow_lb:
            base_s = np.maximum(cl[:-slow_lb], 1e-10)
            ret_s[slow_lb:] = (cl[slow_lb:] - cl[:-slow_lb]) / base_s * 100.0
        scores = np.round(0.6 * ret_f + 0.4 * ret_s, 3)
        data.update(
            {
                "min_bars": max(slow_lb + 2, trend_ema_p),
                "ema_trend": ema_tr.tolist(),
                "scores": scores.tolist(),
            }
        )
    return data


def _build_funding_lookup(
    raw_rates: dict[int, float] | None,
) -> dict[int, float]:
    if not raw_rates:
        return {}
    out: dict[int, float] = {}
    for k, v in raw_rates.items():
        ts = int(k)
        # 对齐到最近的 8 小时整点或保留原键
        aligned = int(round(ts / 28800.0) * 28800)
        out[aligned] = float(v)
        out[ts] = float(v)
    return out


def run_quant_backtest_arrays(
    req: QuantBacktestRequest,
    arrays_by_symbol: dict[str, dict[str, np.ndarray]],
    rules_by_symbol: dict[str, QuantInstrumentRuleModel] | None = None,
    funding_by_symbol: dict[str, dict[int, float]] | None = None,
) -> QuantBacktestResponse:
    """
    O(N) 高性能向量化回测引擎（支持 1~10 年 5m 百万级 K 线 + Maker 挂单 + 8h 资金费率 + 状态机保护）。
    """
    warnings: list[str] = []
    raw_symbols = [s.strip().upper() for s in req.symbols if s.strip()]
    trimmed: dict[str, dict[str, np.ndarray]] = {}
    for sym in raw_symbols:
        arrs = arrays_by_symbol.get(sym)
        if arrs is None or len(arrs["ts"]) == 0:
            continue
        if req.end_time is not None:
            idx_end = int(np.searchsorted(arrs["ts"], req.end_time, side="right"))
            if idx_end <= 0:
                continue
            arrs = {k: v[:idx_end] for k, v in arrs.items()}
        trimmed[sym] = arrs

    symbols = [s for s in raw_symbols if s in trimmed]
    if not symbols:
        raise ValueError("所选标的在指定时间段内均无有效历史 K 线数据，无法回测")

    rules = rules_by_symbol or {}
    default_rule_map: dict[str, QuantInstrumentRuleModel] = {}
    for sym in symbols:
        inst_type: Literal["SPOT", "SWAP"] = "SWAP" if sym.endswith("-SWAP") else "SPOT"
        last_close = float(trimmed[sym]["close"][-1])
        if sym in rules:
            r = rules[sym]
        else:
            r = QuantInstrumentRuleModel(
                inst_id=sym,
                inst_type=inst_type,
                min_sz=0.01,
                lot_sz=0.01,
                tick_sz=0.01,
                ct_val=1.0,
                max_lever=1 if inst_type == "SPOT" else min(50, req.max_leverage),
                last_price=last_close,
            )
        default_rule_map[sym] = r
        last_px = r.last_price or last_close
        min_notional = r.min_sz * (r.ct_val if r.inst_type == "SWAP" else 1.0) * last_px
        max_possible_notional = req.budget_usdt * (1 if r.inst_type == "SPOT" else min(req.max_leverage, r.max_lever, 50))
        if min_notional > max_possible_notional:
            warnings.append(
                f"{sym} 最小一单门槛约 {min_notional:.2f} USDT，当前 {req.budget_usdt:.2f} USDT 预算可能无法触发开仓"
            )

    is_maker = req.execution_mode == "maker_limit"
    eff_fee_rate = max(0.0, req.maker_fee_rate if is_maker else req.fee_rate)
    slip_mult = 0.0 if is_maker else max(0.0, req.slippage_bps) / 10000.0
    funding_maps = {
        sym: _build_funding_lookup((funding_by_symbol or {}).get(sym))
        for sym in symbols
    }

    cash = float(req.budget_usdt)
    peak_equity = cash
    cur_day_epoch = -1
    day_start_equity = cash
    buy_paused = False
    halted = False
    trades: list[QuantBacktestTradeModel] = []
    eq_ts_list: list[int] = []
    eq_val_list: list[float] = []
    total_fee_usdt = 0.0
    total_funding_usdt = 0.0
    regime_skips = 0

    # ==================================================================
    # 分支 1：震荡区间自动网格（支持 Maker post_only 与行情状态机保护）
    # ==================================================================
    if req.strategy_type == "spot_grid":
        primary = symbols[0]
        if len(symbols) > 1:
            warnings.append(f"自动网格回测将集中使用全部 {req.budget_usdt:.2f} USDT 预算运行主标的 {primary}（避免 10 美金拆散后不够每格最小下单量）")

        p_arrs = trimmed[primary]
        ts_arr = p_arrs["ts"]
        if req.start_time is not None:
            split_idx = int(np.searchsorted(ts_arr, req.start_time, side="left"))
            n_eval = len(ts_arr) - split_idx
            if n_eval < 5:
                raise ValueError("所选时间段内有效 K 线少于 5 根，请扩大时间范围或调整周期")
        else:
            if len(ts_arr) < 25:
                raise ValueError("有效历史 K 线少于 25 根，请切换周期或检查标的")
            split_idx = 0

        grid_count = max(3, min(30, int(req.params.get("grid_count", 8))))
        if split_idx >= 15:
            rec = recommend_grid_range_arrays(
                p_arrs["high"][:split_idx],
                p_arrs["low"][:split_idx],
                p_arrs["close"][:split_idx],
                grid_count,
            )
        else:
            rec_len = min(len(ts_arr), split_idx + max(20, (len(ts_arr) - split_idx) // 3))
            rec = recommend_grid_range_arrays(
                p_arrs["high"][split_idx:rec_len],
                p_arrs["low"][split_idx:rec_len],
                p_arrs["close"][split_idx:rec_len],
                grid_count,
            )
        lower = float(req.params.get("lower_price") or rec["lower_price"])
        upper = float(req.params.get("upper_price") or rec["upper_price"])
        if upper <= lower:
            lower, upper = float(rec["lower_price"]), float(rec["upper_price"])
        levels = [lower + i * (upper - lower) / grid_count for i in range(grid_count + 1)]

        rule = default_rule_map[primary]
        reg_arr, _, _ = compute_regime_arrays(p_arrs["high"], p_arrs["low"], p_arrs["close"])
        ts_l = ts_arr.tolist()
        hi_l = p_arrs["high"].tolist()
        lo_l = p_arrs["low"].tolist()
        cl_l = p_arrs["close"].tolist()
        reg_l = reg_arr.tolist()

        grid_lots: dict[int, dict[str, Any]] = {}
        per_grid_budget = req.budget_usdt / max(2, grid_count // 2)
        held_qty_sum = 0.0
        n_bars = len(ts_l)

        for i in range(split_idx, n_bars):
            ts = ts_l[i]
            hi = hi_l[i]
            lo = lo_l[i]
            px = cl_l[i]
            reg = reg_l[i]

            eq = cash + held_qty_sum * px
            day_ep = ts // 86400
            if day_ep != cur_day_epoch:
                cur_day_epoch = day_ep
                day_start_equity = eq
            if eq > peak_equity:
                peak_equity = eq

            daily_loss_pct = ((day_start_equity - eq) / day_start_equity * 100.0) if day_start_equity > 0 else 0.0
            dd_pct = ((peak_equity - eq) / peak_equity * 100.0) if peak_equity > 0 else 0.0
            if not buy_paused and (daily_loss_pct >= req.max_daily_loss_pct or dd_pct >= req.max_drawdown_pct):
                buy_paused = True
                day_str = datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
                warnings.append(f"回测于 {day_str} 触发现货风控线，暂停新买单但保留已有仓位等待反弹")

            # 1. 先卖出高抛格
            if grid_lots:
                for g_idx in sorted(list(grid_lots.keys())):
                    sell_trigger = levels[min(grid_count, g_idx + 1)]
                    triggered = (hi > sell_trigger) if is_maker else (hi >= sell_trigger)
                    if triggered:
                        lot = grid_lots.pop(g_idx)
                        held_qty_sum = max(0.0, held_qty_sum - lot["qty"])
                        fill_px = sell_trigger * (1.0 - slip_mult)
                        gross = lot["qty"] * fill_px
                        fee = gross * eff_fee_rate
                        total_fee_usdt += fee
                        cash += gross - fee
                        pnl = (fill_px - lot["entry_px"]) * lot["qty"] - lot["fee"] - fee
                        cost_basis = lot["entry_px"] * lot["qty"]
                        trades.append(
                            QuantBacktestTradeModel(
                                symbol=primary,
                                side="long",
                                leverage=1,
                                qty=lot["qty"],
                                notional_usdt=round(gross, 4),
                                entry_time=lot["entry_ts"],
                                exit_time=ts,
                                entry_price=round(lot["entry_px"], 6),
                                exit_price=round(fill_px, 6),
                                fee_usdt=round(lot["fee"] + fee, 4),
                                funding_usdt=0.0,
                                pnl_usdt=round(pnl, 4),
                                return_pct=round((pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0, 2),
                                reason=f"网格第 {g_idx + 1} 格高抛止盈 ({'Maker' if is_maker else 'Taker'})",
                            )
                        )

            # 2. 再买入低吸格（受行情状态机保护）
            if not buy_paused and cash >= 0.5:
                bad_regime = req.regime_filter and (reg == 2 or reg == 3)
                for g_idx in range(grid_count):
                    if g_idx in grid_lots:
                        continue
                    buy_trigger = levels[g_idx]
                    buy_hit = (lo < buy_trigger) if is_maker else ((lo <= buy_trigger <= hi) or px <= buy_trigger)
                    if buy_hit:
                        if bad_regime:
                            regime_skips += 1
                            break
                        fill_px = buy_trigger * (1.0 + slip_mult)
                        raw_qty = min(per_grid_budget, cash * 0.95) / (fill_px * (1.0 + eff_fee_rate))
                        qty = quantize_size(raw_qty, rule.lot_sz, rule.min_sz)
                        if qty > 0:
                            cost = qty * fill_px
                            fee = cost * eff_fee_rate
                            if cash >= cost + fee:
                                cash -= cost + fee
                                total_fee_usdt += fee
                                held_qty_sum += qty
                                grid_lots[g_idx] = {"qty": qty, "entry_px": fill_px, "entry_ts": ts, "fee": fee}

            eq_ts_list.append(ts)
            eq_val_list.append(cash + held_qty_sum * px)

        metrics = _compute_backtest_metrics_arrays(req.budget_usdt, eq_ts_list, eq_val_list, trades)
        return QuantBacktestResponse(
            strategy_type=req.strategy_type,
            symbols=[primary],
            interval=req.interval,
            budget_usdt=req.budget_usdt,
            start_time=eq_ts_list[0],
            end_time=eq_ts_list[-1],
            bar_count=len(eq_ts_list),
            execution_mode=req.execution_mode,
            total_fee_usdt=round(total_fee_usdt, 4),
            total_funding_usdt=0.0,
            regime_skips=regime_skips,
            metrics=metrics,
            trades=trades[-150:],
            equity_curve=_downsample_equity_arrays(eq_ts_list, eq_val_list),
            warnings=list(dict.fromkeys(warnings)),
        )

    # ==================================================================
    # 分支 2：顺势突破 / 强弱轮动 O(N) 多标的引擎
    # ==================================================================
    if len(symbols) == 1:
        all_ts_arr = trimmed[symbols[0]]["ts"]
    else:
        all_ts_arr = np.unique(np.concatenate([trimmed[s]["ts"] for s in symbols]))
    if req.start_time is None and len(all_ts_arr) < 25:
        raise ValueError("有效历史 K 线少于 25 根，请切换周期或检查标的")

    pre_ind = {sym: _precompute_symbol_indicators(trimmed[sym], req.strategy_type, req.params) for sym in symbols}
    ptrs: dict[str, int] = {sym: 0 for sym in symbols}
    cur_idx: dict[str, int] = {sym: -1 for sym in symbols}
    last_known_price: dict[str, float] = {}

    fast_ema_p = max(3, int(req.params.get("fast_ema", 9)))
    slow_ema_p = max(fast_ema_p + 2, int(req.params.get("slow_ema", 21)))
    sl_atr_mult = max(0.8, float(req.params.get("sl_atr_mult", 1.8)))
    trail_atr_mult = max(0.8, float(req.params.get("trail_atr_mult", 2.0)))
    tp_rr = max(1.2, float(req.params.get("tp_rr", 2.8)))
    top_n = max(1, min(3, int(req.params.get("top_n", 1))))
    min_score = float(req.params.get("min_momentum_pct", 0.5))

    positions: dict[str, dict[str, Any]] = {}
    max_open_pos = max(1, min(len(symbols), int(req.params.get("max_positions", 2 if req.budget_usdt >= 15 else 1))))
    rebalance_bars = max(1, int(req.params.get("rebalance_bars", 4)))
    bar_idx = 0
    prev_eval_ts: int | None = None

    def _unrealized(pos: dict[str, Any], cur_px: float) -> float:
        ct = default_rule_map[pos["symbol"]].ct_val if pos["inst_type"] == "SWAP" else 1.0
        if pos["side"] == "long":
            return (cur_px - pos["entry_px"]) * pos["qty"] * ct
        return (pos["entry_px"] - cur_px) * pos["qty"] * ct

    def _close_pos(sym: str, exit_px: float, exit_ts: int, reason: str, *, use_maker: bool = False) -> None:
        nonlocal cash, total_fee_usdt
        pos = positions.pop(sym)
        ct = default_rule_map[sym].ct_val if pos["inst_type"] == "SWAP" else 1.0
        cur_slip = 0.0 if use_maker else slip_mult
        fill_px = exit_px * (1.0 - cur_slip) if pos["side"] == "long" else exit_px * (1.0 + cur_slip)
        notional = pos["qty"] * ct * fill_px
        exit_fee = notional * (req.maker_fee_rate if use_maker else eff_fee_rate)
        total_fee_usdt += exit_fee
        raw_pnl = (
            (fill_px - pos["entry_px"]) * pos["qty"] * ct
            if pos["side"] == "long"
            else (pos["entry_px"] - fill_px) * pos["qty"] * ct
        )
        funding_pnl = float(pos.get("funding_usdt", 0.0))
        net_pnl = raw_pnl + funding_pnl - pos["entry_fee"] - exit_fee
        if pos["inst_type"] == "SPOT":
            cash += max(0.0, notional - exit_fee)
        else:
            # funding_pnl 已随 8h 整点实时结算进 cash/margin，这里退回当前保留保证金 + 价差净盈亏
            cash += max(0.0, pos["margin"] + raw_pnl - exit_fee)
        base_cap = pos["margin"] if pos["inst_type"] == "SWAP" else pos["entry_px"] * pos["qty"]
        trades.append(
            QuantBacktestTradeModel(
                symbol=sym,
                side=pos["side"],
                leverage=pos["lever"],
                qty=pos["qty"],
                notional_usdt=round(notional, 4),
                entry_time=pos["entry_ts"],
                exit_time=exit_ts,
                entry_price=round(pos["entry_px"], 6),
                exit_price=round(fill_px, 6),
                fee_usdt=round(pos["entry_fee"] + exit_fee, 4),
                funding_usdt=round(funding_pnl, 4),
                pnl_usdt=round(net_pnl, 4),
                return_pct=round((net_pnl / base_cap * 100.0) if base_cap > 0 else 0.0, 2),
                reason=reason,
            )
        )

    all_ts_list = all_ts_arr.tolist()
    req_start = req.start_time
    req_strategy = req.strategy_type
    do_funding = req.include_funding
    do_regime = req.regime_filter

    for ts in all_ts_list:
        updated_syms: list[str] = []
        for sym in symbols:
            ind = pre_ind[sym]
            p = ptrs[sym]
            if p < ind["n"] and ind["ts"][p] == ts:
                cur_idx[sym] = p
                ptrs[sym] = p + 1
                last_known_price[sym] = ind["close"][p]
                updated_syms.append(sym)

        if req_start is not None and ts < req_start:
            continue

        bar_idx += 1
        if halted:
            break

        # 1. 跨 8 小时节点结算永续资金费率 (UTC 00:00 / 08:00 / 16:00)
        if do_funding and positions and prev_eval_ts is not None:
            ep0 = prev_eval_ts // 28800
            ep1 = ts // 28800
            if ep1 > ep0:
                for ep in range(ep0 + 1, min(ep1 + 1, ep0 + 120)):
                    settle_ts = ep * 28800
                    for sym, pos in positions.items():
                        if pos["inst_type"] != "SWAP":
                            continue
                        rate = funding_maps[sym].get(settle_ts, req.default_funding_rate_8h)
                        cur_px = last_known_price.get(sym, pos["entry_px"])
                        ct = default_rule_map[sym].ct_val
                        notional = pos["qty"] * ct * cur_px
                        cf = (-notional * rate) if pos["side"] == "long" else (notional * rate)
                        cash += cf
                        if cash < 0.0:
                            pos["margin"] = max(0.0, pos["margin"] + cash)
                            cash = 0.0
                        pos["funding_usdt"] += cf
                        total_funding_usdt += cf
        prev_eval_ts = ts

        # 2. 检查已有持仓的强平 / 硬止损 / 止盈
        for sym in list(positions.keys()):
            idx = cur_idx[sym]
            if idx < 0:
                continue
            ind = pre_ind[sym]
            if ind["ts"][idx] != ts:
                continue
            pos = positions[sym]
            hi = ind["high"][idx]
            lo = ind["low"][idx]
            pos["peak_px"] = max(pos["peak_px"], hi) if pos["side"] == "long" else min(pos["peak_px"], lo)

            if pos["inst_type"] == "SWAP":
                worst_px = lo if pos["side"] == "long" else hi
                worst_pnl = _unrealized(pos, worst_px)
                if worst_pnl <= -0.90 * pos["margin"]:
                    _close_pos(sym, worst_px, ts, f"逐仓 {pos['lever']}x 触发强平线")
                    continue

            if pos["side"] == "long":
                if pos["sl"] and lo <= pos["sl"]:
                    _close_pos(sym, pos["sl"], ts, "触及硬止损")
                    continue
                if pos["tp"] and hi >= pos["tp"]:
                    _close_pos(sym, pos["tp"], ts, "触及止盈目标", use_maker=is_maker)
                    continue
            else:
                if pos["sl"] and hi >= pos["sl"]:
                    _close_pos(sym, pos["sl"], ts, "触及空头硬止损")
                    continue
                if pos["tp"] and lo <= pos["tp"]:
                    _close_pos(sym, pos["tp"], ts, "触及空头止盈目标", use_maker=is_maker)
                    continue

        # 3. 净值与分级风控熔断检测
        locked_val = 0.0
        for sym, pos in positions.items():
            px = last_known_price.get(sym, pos["entry_px"])
            if pos["inst_type"] == "SPOT":
                locked_val += pos["qty"] * px
            else:
                locked_val += max(0.0, pos["margin"] + _unrealized(pos, px))
        eq = cash + locked_val

        day_ep = ts // 86400
        if day_ep != cur_day_epoch:
            cur_day_epoch = day_ep
            day_start_equity = eq
        if eq > peak_equity:
            peak_equity = eq

        daily_loss_pct = ((day_start_equity - eq) / day_start_equity * 100.0) if day_start_equity > 0 else 0.0
        dd_pct = ((peak_equity - eq) / peak_equity * 100.0) if peak_equity > 0 else 0.0
        if daily_loss_pct >= req.max_daily_loss_pct or dd_pct >= req.max_drawdown_pct:
            has_swap = any(p["inst_type"] == "SWAP" for p in positions.values()) or req.instrument_mode == "swap"
            day_str = datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
            if has_swap:
                for sym in list(positions.keys()):
                    if positions[sym]["inst_type"] == "SWAP":
                        _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), ts, "触发合约风控熔断自动全平")
                halted = True
                warnings.append(f"回测于 {day_str} 触发合约风控红线（日亏 {daily_loss_pct:.1f}% / 回撤 {dd_pct:.1f}%），已强制全平停机")
                eq_ts_list.append(ts)
                eq_val_list.append(cash)
                break
            elif not buy_paused:
                buy_paused = True
                warnings.append(f"回测于 {day_str} 触发现货风控红线，停止新买单但保留现货等待修复")

        # 4. 策略决策（O(1) 读预计算数组）
        if req_strategy == "trend_breakout":
            for sym in updated_syms:
                idx = cur_idx[sym]
                ind = pre_ind[sym]
                if idx + 1 < ind["min_bars"]:
                    continue
                rule = default_rule_map[sym]
                allow_short = rule.inst_type == "SWAP"
                last_close = ind["close"][idx]
                last_atr = max(ind["atr"][idx], last_close * 0.003)
                ef = ind["ema_f"][idx]
                es = ind["ema_s"][idx]
                ef_prev = ind["ema_f"][idx - 1]
                es_prev = ind["ema_s"][idx - 1]
                cur_pos = positions.get(sym)

                if cur_pos is not None:
                    if cur_pos["side"] == "long":
                        best_high = max(cur_pos["peak_px"], ind["high"][idx], last_close)
                        trail_sl = best_high - trail_atr_mult * last_atr
                        cur_sl = cur_pos["sl"] or 0.0
                        new_sl = max(cur_sl, trail_sl)
                        if cur_sl > 0 and last_close <= cur_sl:
                            _close_pos(sym, last_close, ts, f"多头触及移动止损 {cur_sl:.4f}")
                        elif ef < es and last_close < es:
                            _close_pos(sym, last_close, ts, "快慢均线死叉，多头趋势结束平仓")
                        elif cur_pos["sl"] is None or new_sl > cur_sl * 1.0015:
                            cur_pos["sl"] = round(new_sl, 6)
                    else:
                        best_low = min(cur_pos["peak_px"], ind["low"][idx], last_close)
                        trail_sl = best_low + trail_atr_mult * last_atr
                        cur_sl = cur_pos["sl"]
                        new_sl = min(cur_sl, trail_sl) if cur_sl else trail_sl
                        if cur_sl and last_close >= cur_sl:
                            _close_pos(sym, last_close, ts, f"空头触及移动止损 {cur_sl:.4f}")
                        elif ef > es and last_close > es:
                            _close_pos(sym, last_close, ts, "快慢均线金叉，空头趋势结束平仓")
                        elif cur_sl is None or new_sl < cur_sl * 0.9985:
                            cur_pos["sl"] = round(new_sl, 6)
                elif not buy_paused and len(positions) < max_open_pos:
                    bull_cross = ef_prev <= es_prev and ef > es
                    bear_cross = ef_prev >= es_prev and ef < es
                    trend_up = ef > es and last_close > ef
                    trend_down = ef < es and last_close < ef
                    rsi_val = ind["rsi"][idx]
                    prev_hi = ind["prev_hi"][idx]
                    prev_lo = ind["prev_lo"][idx]

                    sig_action: Literal["open_long", "open_short"] | None = None
                    sig_sl: float | None = None
                    sig_tp: float | None = None
                    sig_dist = 0.02
                    sig_str = 0.5

                    want_long = trend_up and (last_close > prev_hi or bull_cross) and rsi_val < 78.0
                    want_short = allow_short and trend_down and (last_close < prev_lo or bear_cross) and rsi_val > 22.0

                    if want_long or want_short:
                        if do_regime:
                            adx_val = ind["adx"][idx]
                            reg_val = ind["regime"][idx]
                            ema50_val = ind["ema50"][idx]
                            if adx_val < 18.0 or reg_val == 3:
                                regime_skips += 1
                                want_long = False
                                want_short = False
                            else:
                                if want_long and last_close < ema50_val:
                                    regime_skips += 1
                                    want_long = False
                                if want_short and last_close > ema50_val:
                                    regime_skips += 1
                                    want_short = False

                    if want_long:
                        sig_action = "open_long"
                        sig_sl = round(max(last_close * 0.7, last_close - sl_atr_mult * last_atr), 6)
                        sig_dist = max(0.005, (last_close - sig_sl) / last_close)
                        sig_tp = round(last_close + tp_rr * (last_close - sig_sl), 6)
                    elif want_short:
                        sig_action = "open_short"
                        sig_sl = round(last_close + sl_atr_mult * last_atr, 6)
                        sig_dist = max(0.005, (sig_sl - last_close) / last_close)
                        sig_tp = round(max(last_close * 0.3, last_close - tp_rr * (sig_sl - last_close)), 6)

                    if sig_action is not None:
                        vol_avg = ind["vol_avg"][idx]
                        vol_ratio = (ind["vol"][idx] / vol_avg) if vol_avg > 0 else 1.0
                        ema_spread = min(1.0, abs(ef - es) / max(last_atr, 1e-8) * 0.5)
                        vol_score = min(1.0, max(0.0, (vol_ratio - 0.8) / 1.5))
                        brk_score = 0.35 if ((last_close > prev_hi) if sig_action == "open_long" else (last_close < prev_lo)) else 0.15
                        sig_str = round(min(1.0, max(0.2, 0.35 * ema_spread + 0.30 * vol_score + brk_score)), 3)

                        slots_left = max(1, max_open_pos - len(positions))
                        sizing = compute_dynamic_sizing(
                            budget_usdt=cash / slots_left,
                            price=last_close,
                            inst_type=rule.inst_type,
                            leverage_mode=req.leverage_mode,
                            max_leverage=req.max_leverage,
                            inst_max_lever=rule.max_lever,
                            risk_per_trade_pct=req.risk_per_trade_pct,
                            stop_distance_pct=sig_dist,
                            signal_strength=sig_str,
                            lot_sz=rule.lot_sz,
                            min_sz=rule.min_sz,
                            ct_val=rule.ct_val,
                            alloc_fraction=0.90,
                        )
                        if sizing.qty > 0:
                            side: Literal["long", "short"] = "long" if sig_action == "open_long" else "short"
                            fill_px = last_close * (1.0 + slip_mult) if side == "long" else last_close * (1.0 - slip_mult)
                            notional = sizing.qty * (rule.ct_val if rule.inst_type == "SWAP" else 1.0) * fill_px
                            entry_fee = notional * eff_fee_rate
                            margin_needed = (notional if rule.inst_type == "SPOT" else notional / sizing.leverage) + entry_fee
                            if cash >= margin_needed:
                                cash -= margin_needed
                                total_fee_usdt += entry_fee
                                positions[sym] = {
                                    "symbol": sym,
                                    "inst_type": rule.inst_type,
                                    "side": side,
                                    "qty": sizing.qty,
                                    "entry_px": fill_px,
                                    "entry_ts": ts,
                                    "lever": sizing.leverage,
                                    "margin": notional if rule.inst_type == "SPOT" else notional / sizing.leverage,
                                    "entry_fee": entry_fee,
                                    "funding_usdt": 0.0,
                                    "sl": sig_sl,
                                    "tp": sig_tp,
                                    "peak_px": fill_px,
                                }

        elif req_strategy == "momentum_rotation" and bar_idx % rebalance_bars == 0:
            eligible: list[tuple[str, float]] = []
            for sym in symbols:
                idx = cur_idx[sym]
                ind = pre_ind[sym]
                if idx < 0 or idx + 1 < ind["min_bars"]:
                    continue
                if do_regime and ind["regime"][idx] == 3:
                    regime_skips += 1
                    continue
                cur = ind["close"][idx]
                ema_v = ind["ema_trend"][idx]
                sc = ind["scores"][idx]
                if cur >= ema_v and sc >= min_score:
                    eligible.append((sym, sc))
            eligible.sort(key=lambda x: x[1], reverse=True)
            targets = [s for s, _ in eligible[:top_n]]
            target_set = set(targets)

            for sym in list(positions.keys()):
                if sym not in target_set:
                    _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), ts, "轮动调仓卖出弱势标的")
            if not buy_paused and targets:
                for sym in targets:
                    if sym in positions:
                        continue
                    idx = cur_idx[sym]
                    if idx < 0:
                        continue
                    cur_px = pre_ind[sym]["close"][idx]
                    rule = default_rule_map[sym]
                    slots_left = max(1, len(targets) - len(positions))
                    sizing = compute_dynamic_sizing(
                        budget_usdt=cash / slots_left,
                        price=cur_px,
                        inst_type=rule.inst_type,
                        leverage_mode=req.leverage_mode,
                        max_leverage=req.max_leverage,
                        inst_max_lever=rule.max_lever,
                        risk_per_trade_pct=req.risk_per_trade_pct,
                        stop_distance_pct=0.04,
                        signal_strength=0.6,
                        lot_sz=rule.lot_sz,
                        min_sz=rule.min_sz,
                        ct_val=rule.ct_val,
                        alloc_fraction=0.92,
                    )
                    if sizing.qty > 0:
                        fill_px = cur_px * (1.0 + slip_mult)
                        notional = sizing.qty * (rule.ct_val if rule.inst_type == "SWAP" else 1.0) * fill_px
                        entry_fee = notional * eff_fee_rate
                        margin_needed = (notional if rule.inst_type == "SPOT" else notional / sizing.leverage) + entry_fee
                        if cash >= margin_needed:
                            cash -= margin_needed
                            total_fee_usdt += entry_fee
                            positions[sym] = {
                                "symbol": sym,
                                "inst_type": rule.inst_type,
                                "side": "long",
                                "qty": sizing.qty,
                                "entry_px": fill_px,
                                "entry_ts": ts,
                                "lever": sizing.leverage,
                                "margin": notional if rule.inst_type == "SPOT" else notional / sizing.leverage,
                                "entry_fee": entry_fee,
                                "funding_usdt": 0.0,
                                "sl": round(fill_px * 0.92, 6),
                                "tp": None,
                                "peak_px": fill_px,
                            }

        locked_val = 0.0
        for sym, pos in positions.items():
            px = last_known_price.get(sym, pos["entry_px"])
            if pos["inst_type"] == "SPOT":
                locked_val += pos["qty"] * px
            else:
                locked_val += max(0.0, pos["margin"] + _unrealized(pos, px))
        eq_ts_list.append(ts)
        eq_val_list.append(cash + locked_val)

    if not eq_ts_list:
        raise ValueError("所选时间段内有效 K 线不足，请扩大时间范围或调整周期")

    last_ts = eq_ts_list[-1]
    for sym in list(positions.keys()):
        _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), last_ts, "回测期末结算平仓")
    eq_val_list[-1] = cash

    metrics = _compute_backtest_metrics_arrays(req.budget_usdt, eq_ts_list, eq_val_list, trades)
    return QuantBacktestResponse(
        strategy_type=req.strategy_type,
        symbols=symbols,
        interval=req.interval,
        budget_usdt=req.budget_usdt,
        start_time=eq_ts_list[0],
        end_time=eq_ts_list[-1],
        bar_count=len(eq_ts_list),
        execution_mode=req.execution_mode,
        total_fee_usdt=round(total_fee_usdt, 4),
        total_funding_usdt=round(total_funding_usdt, 4),
        regime_skips=regime_skips,
        metrics=metrics,
        trades=trades[-150:],
        equity_curve=_downsample_equity_arrays(eq_ts_list, eq_val_list),
        warnings=list(dict.fromkeys(warnings)),
    )


def run_quant_backtest(
    req: QuantBacktestRequest,
    bars_by_symbol: dict[str, list[BarModel]],
    rules_by_symbol: dict[str, QuantInstrumentRuleModel] | None = None,
    funding_by_symbol: dict[str, dict[int, float]] | None = None,
) -> QuantBacktestResponse:
    """兼容 BarModel 列表入参的统一回测入口（内部自动转为 NumPy 数组加速）。"""
    arrays_by_symbol = {
        sym.strip().upper(): bars_to_arrays(bars)
        for sym, bars in bars_by_symbol.items()
        if bars
    }
    return run_quant_backtest_arrays(
        req,
        arrays_by_symbol,
        rules_by_symbol=rules_by_symbol,
        funding_by_symbol=funding_by_symbol,
    )


# ----------------------------------------------------------------------
# 全自动 Walk-Forward 样本外滚动验证引擎
# ----------------------------------------------------------------------


def _candidate_params_for_strategy(strategy_type: str, base_params: dict[str, Any]) -> list[dict[str, Any]]:
    if strategy_type == "trend_breakout":
        return [
            {**base_params, "fast_ema": f, "slow_ema": s, "sl_atr_mult": sl, "trail_atr_mult": tr}
            for f, s in ((7, 18), (9, 21), (12, 30))
            for sl, tr in ((1.5, 1.8), (1.8, 2.0), (2.2, 2.5))
        ]
    if strategy_type == "spot_grid":
        # Walk-Forward 每折动态重算网格区间，避免锁死旧区间的样本外失真
        cleaned = {k: v for k, v in base_params.items() if k not in ("lower_price", "upper_price")}
        return [{**cleaned, "grid_count": gc} for gc in (5, 8, 12, 16)]
    return [
        {**base_params, "fast_lookback": fl, "slow_lookback": sl, "rebalance_bars": rb}
        for fl, sl in ((8, 24), (12, 36), (18, 54))
        for rb in (4, 8)
    ]


def run_walk_forward_arrays(
    req: QuantWalkForwardRequest,
    arrays_by_symbol: dict[str, dict[str, np.ndarray]],
    rules_by_symbol: dict[str, QuantInstrumentRuleModel] | None = None,
    funding_by_symbol: dict[str, dict[int, float]] | None = None,
) -> QuantWalkForwardResponse:
    """执行多折 Walk-Forward（样本内寻优 + 样本外盲测），评估参数真实鲁棒性与过拟合风险。"""
    symbols = [s.strip().upper() for s in req.symbols if s.strip() and s.strip().upper() in arrays_by_symbol and len(arrays_by_symbol[s.strip().upper()]["ts"]) > 0]
    if not symbols:
        raise ValueError("所选标的均无有效历史数据，无法执行样本外滚动验证")

    if len(symbols) == 1:
        full_ts = arrays_by_symbol[symbols[0]]["ts"]
    else:
        full_ts = np.unique(np.concatenate([arrays_by_symbol[s]["ts"] for s in symbols]))

    eff_start = int(req.start_time) if req.start_time is not None else int(full_ts[0])
    eff_end = int(req.end_time) if req.end_time is not None else int(full_ts[-1])
    i_start = int(np.searchsorted(full_ts, eff_start, side="left"))
    i_end = int(np.searchsorted(full_ts, eff_end, side="right"))
    eval_ts = full_ts[i_start:i_end]

    folds_req = max(2, min(8, int(req.folds)))
    min_per_fold = 35
    if len(eval_ts) < folds_req * min_per_fold:
        raise ValueError(
            f"有效评估 K 线共 {len(eval_ts)} 根，不足以切分 {folds_req} 折 Walk-Forward（至少需 {folds_req * min_per_fold} 根），请扩大时间跨度或同步更多历史数据"
        )

    candidates = _candidate_params_for_strategy(req.strategy_type, req.params)
    fold_size = len(eval_ts) // folds_req
    step_sec = max(60, int(np.median(np.diff(eval_ts[: min(200, len(eval_ts))]))) if len(eval_ts) > 2 else 300)
    warmup_sec = 60 * step_sec

    fold_models: list[QuantWalkForwardFoldModel] = []
    oos_ts_all: list[int] = []
    oos_eq_all: list[float] = []
    oos_trades_all: list[QuantBacktestTradeModel] = []
    warnings: list[str] = []
    compounded_equity = float(req.budget_usdt)

    for f_idx in range(folds_req):
        lo = f_idx * fold_size
        hi = len(eval_ts) if f_idx == folds_req - 1 else (f_idx + 1) * fold_size
        fold_ts = eval_ts[lo:hi]
        split_pt = max(20, min(len(fold_ts) - 10, int(len(fold_ts) * req.train_ratio)))

        train_start = int(fold_ts[0])
        train_end = int(fold_ts[split_pt - 1])
        test_start = int(fold_ts[split_pt])
        test_end = int(fold_ts[-1])

        train_slice = _slice_arrays_window(arrays_by_symbol, max(0, train_start - warmup_sec), train_end)
        best_cand = candidates[0]
        best_score = -1e9
        best_in_ret = 0.0

        for cand in candidates:
            sub_req = QuantBacktestRequest(
                strategy_type=req.strategy_type,
                instrument_mode=req.instrument_mode,
                symbols=symbols,
                interval=req.interval,
                budget_usdt=req.budget_usdt,
                leverage_mode=req.leverage_mode,
                max_leverage=req.max_leverage,
                risk_per_trade_pct=req.risk_per_trade_pct,
                max_daily_loss_pct=req.max_daily_loss_pct,
                max_drawdown_pct=req.max_drawdown_pct,
                fee_rate=req.fee_rate,
                slippage_bps=req.slippage_bps,
                execution_mode=req.execution_mode,
                maker_fee_rate=req.maker_fee_rate,
                include_funding=req.include_funding,
                default_funding_rate_8h=req.default_funding_rate_8h,
                regime_filter=req.regime_filter,
                start_time=train_start,
                end_time=train_end,
                params=cand,
            )
            try:
                res = run_quant_backtest_arrays(sub_req, train_slice, rules_by_symbol, funding_by_symbol)
                trade_bonus = 2.0 if res.metrics.total_trades >= 2 else (-50.0 if res.metrics.total_trades == 0 else 0.0)
                score = trade_bonus + res.metrics.sharpe_ratio * 0.5 + res.metrics.total_return_pct / max(5.0, res.metrics.max_drawdown_pct)
                if score > best_score:
                    best_score = score
                    best_cand = cand
                    best_in_ret = res.metrics.total_return_pct
            except Exception:
                continue

        test_slice = _slice_arrays_window(arrays_by_symbol, max(0, test_start - warmup_sec), test_end)
        oos_req = QuantBacktestRequest(
            strategy_type=req.strategy_type,
            instrument_mode=req.instrument_mode,
            symbols=symbols,
            interval=req.interval,
            budget_usdt=req.budget_usdt,
            leverage_mode=req.leverage_mode,
            max_leverage=req.max_leverage,
            risk_per_trade_pct=req.risk_per_trade_pct,
            max_daily_loss_pct=req.max_daily_loss_pct,
            max_drawdown_pct=req.max_drawdown_pct,
            fee_rate=req.fee_rate,
            slippage_bps=req.slippage_bps,
            execution_mode=req.execution_mode,
            maker_fee_rate=req.maker_fee_rate,
            include_funding=req.include_funding,
            default_funding_rate_8h=req.default_funding_rate_8h,
            regime_filter=req.regime_filter,
            start_time=test_start,
            end_time=test_end,
            params=best_cand,
        )
        oos_res = run_quant_backtest_arrays(oos_req, test_slice, rules_by_symbol, funding_by_symbol)
        warnings.extend(oos_res.warnings)

        fold_scale = compounded_equity / max(req.budget_usdt, 1e-8)
        for pt in oos_res.equity_curve:
            oos_ts_all.append(pt.time)
            oos_eq_all.append(round(pt.equity * fold_scale, 4))
        compounded_equity = max(0.01, compounded_equity * (1.0 + oos_res.metrics.total_return_pct / 100.0))
        oos_trades_all.extend(oos_res.trades)

        fold_models.append(
            QuantWalkForwardFoldModel(
                fold_index=f_idx + 1,
                train_start=train_start,
                train_end=train_end,
                test_start=test_start,
                test_end=test_end,
                best_params={k: best_cand[k] for k in sorted(best_cand)},
                in_sample_return_pct=round(best_in_ret, 2),
                out_sample_return_pct=round(oos_res.metrics.total_return_pct, 2),
                out_sample_max_dd_pct=round(oos_res.metrics.max_drawdown_pct, 2),
                out_sample_win_rate_pct=round(oos_res.metrics.win_rate_pct, 2),
                out_sample_trades=oos_res.metrics.total_trades,
                out_sample_funding_usdt=round(oos_res.total_funding_usdt, 4),
            )
        )

    avg_in = sum(f.in_sample_return_pct for f in fold_models) / len(fold_models)
    avg_out = sum(f.out_sample_return_pct for f in fold_models) / len(fold_models)
    if avg_in > 0.5:
        wfe = avg_out / avg_in
    elif avg_out >= avg_in:
        wfe = 1.0 if avg_out >= 0 else 0.3
    else:
        wfe = 0.0

    oos_metrics = _compute_backtest_metrics_arrays(req.budget_usdt, oos_ts_all, oos_eq_all, oos_trades_all)
    if oos_metrics.total_return_pct > 0 and wfe >= 0.5:
        risk: Literal["low", "medium", "high"] = "low"
        summary = f"样本外总收益 {oos_metrics.total_return_pct:+.2f}%，WFE 效率比 {wfe:.2f}，样本外表现稳健，过拟合风险较低"
    elif oos_metrics.total_return_pct > -5.0 and wfe >= 0.2:
        risk = "medium"
        summary = f"样本外总收益 {oos_metrics.total_return_pct:+.2f}%，WFE 效率比 {wfe:.2f}，策略有一定样本外衰减，建议用模拟盘小仓验证"
    else:
        risk = "high"
        summary = f"样本外总收益 {oos_metrics.total_return_pct:+.2f}%，WFE 效率比 {wfe:.2f}，样本内优化明显优于样本外，存在过拟合风险，请谨慎实盘"

    return QuantWalkForwardResponse(
        strategy_type=req.strategy_type,
        symbols=symbols,
        interval=req.interval,
        budget_usdt=req.budget_usdt,
        start_time=int(eval_ts[0]),
        end_time=int(eval_ts[-1]),
        bar_count=len(eval_ts),
        folds=fold_models,
        oos_metrics=oos_metrics,
        oos_equity_curve=_downsample_equity_arrays(oos_ts_all, oos_eq_all),
        avg_in_sample_return_pct=round(avg_in, 2),
        avg_out_sample_return_pct=round(avg_out, 2),
        wfe_ratio=round(max(-5.0, min(5.0, wfe)), 2),
        overfit_risk=risk,
        summary=summary,
        warnings=list(dict.fromkeys(warnings)),
    )
