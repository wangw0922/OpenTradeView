"""欧易量化预设标的包、1~50x 双模式动态杠杆算仓、三套同源策略与 10 USDT 碎股回测引擎。"""

from __future__ import annotations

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
    QuantInstrumentMode,
    QuantInstrumentRuleModel,
    QuantLeverageMode,
    QuantPresetBasketModel,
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
    """
    计算 1~50x 动态杠杆与规整下单数量。

    - volatility_target: 按止损距离反推名义仓位，自动控制单笔风险与强平安全垫；
    - signal_strength: 按信号强度映射杠杆到 max_eff_lever，强信号自动拉高杠杆；
    - fixed: 直接使用最大可用杠杆。
    """
    if budget_usdt <= 0 or price <= 0 or ct_val <= 0:
        return SizingResult(1, 0.0, 0.0, 0.0, "预算或价格无效")

    eff_alloc = max(0.05, min(0.95, float(alloc_fraction)))
    usable_margin = budget_usdt * eff_alloc
    stop_dist = max(0.004, min(0.5, float(stop_distance_pct)))
    strength = max(0.0, min(1.0, float(signal_strength)))

    if inst_type == "SPOT":
        leverage = 1
        # 现货以风险与可用现金双约束定名义仓位，但不低于可用资金内的最小可买份额
        risk_usdt = budget_usdt * (max(0.5, float(risk_per_trade_pct)) / 100.0)
        target_notional = risk_usdt / stop_dist if leverage_mode == "volatility_target" else usable_margin
        notional = min(usable_margin, max(target_notional, usable_margin * 0.5))
        margin = notional
    else:
        max_eff_lever = max(1, min(int(max_leverage), int(inst_max_lever), 50))
        # 强平距离须留出至少止损距离 1.4 倍的安全垫，避免针刺强平
        safe_lever_cap = max(1, int(math.floor(0.70 / stop_dist)))
        if leverage_mode == "volatility_target":
            risk_usdt = budget_usdt * (max(0.5, float(risk_per_trade_pct)) / 100.0)
            target_notional = risk_usdt / stop_dist
            # 先按预算的 35%~85% 弹性分配保证金，再反推所需杠杆并钳制
            base_margin = min(usable_margin, max(budget_usdt * 0.25, target_notional / max(1, min(max_eff_lever, safe_lever_cap))))
            raw_lever = round(target_notional / max(base_margin, 1e-6))
            leverage = max(1, min(raw_lever, max_eff_lever, safe_lever_cap))
            margin = min(usable_margin, max(budget_usdt * 0.15, target_notional / leverage))
            notional = margin * leverage
        elif leverage_mode == "signal_strength":
            # 强信号放大模式：弱信号用约 25% 上限，强共振信号最高拉满 max_eff_lever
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

    # 若按风控折算后刚好略低于 min_sz，但预算本身足以覆盖 1 个 min_sz 所需保证金，则自动补足到 min_sz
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


def _ema_series(arr: np.ndarray, period: int) -> np.ndarray:
    p = max(1, int(period))
    alpha = 2.0 / (p + 1.0)
    out = np.empty_like(arr, dtype=float)
    out[0] = float(arr[0])
    for i in range(1, len(arr)):
        out[i] = alpha * float(arr[i]) + (1.0 - alpha) * out[i - 1]
    return out


def _atr_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 14) -> np.ndarray:
    n = len(closes)
    tr = np.empty(n, dtype=float)
    tr[0] = float(highs[0] - lows[0])
    for i in range(1, n):
        hl = float(highs[i] - lows[i])
        hc = abs(float(highs[i]) - float(closes[i - 1]))
        lc = abs(float(lows[i]) - float(closes[i - 1]))
        tr[i] = max(hl, hc, lc)
    p = max(2, int(period))
    atr = np.empty(n, dtype=float)
    atr[0] = tr[0]
    alpha = 1.0 / p
    for i in range(1, n):
        atr[i] = (1.0 - alpha) * atr[i - 1] + alpha * tr[i]
    return atr


def _rsi_series(closes: np.ndarray, period: int = 14) -> np.ndarray:
    n = len(closes)
    p = max(2, int(period))
    rsi = np.full(n, 50.0, dtype=float)
    if n <= p:
        return rsi
    diff = np.diff(closes)
    gains = np.where(diff > 0.0, diff, 0.0)
    losses = np.where(diff < 0.0, -diff, 0.0)
    avg_g = float(np.mean(gains[:p]))
    avg_l = float(np.mean(losses[:p]))
    if avg_l == 0.0:
        rsi[p] = 100.0 if avg_g > 0.0 else 50.0
    else:
        rsi[p] = 100.0 - (100.0 / (1.0 + avg_g / avg_l))
    for i in range(p + 1, n):
        g = float(gains[i - 1])
        l = float(losses[i - 1])
        avg_g = (avg_g * (p - 1) + g) / p
        avg_l = (avg_l * (p - 1) + l) / p
        if avg_l == 0.0:
            rsi[i] = 100.0 if avg_g > 0.0 else 50.0
        else:
            rsi[i] = 100.0 - (100.0 / (1.0 + avg_g / avg_l))
    return rsi


def recommend_grid_range(bars: list[BarModel], grid_count: int = 8) -> dict[str, Any]:
    """根据近期 K 线波幅与均价自动推荐合理的网格上下边界与每格价格。"""
    if not bars or len(bars) < 10:
        last_px = float(bars[-1].close) if bars else 100.0
        lower = round(last_px * 0.90, 4)
        upper = round(last_px * 1.10, 4)
    else:
        window = bars[-min(len(bars), 120) :]
        highs = np.array([float(b.high) for b in window], dtype=float)
        lows = np.array([float(b.low) for b in window], dtype=float)
        closes = np.array([float(b.close) for b in window], dtype=float)
        last_px = float(closes[-1])
        atr = float(_atr_series(highs, lows, closes, 14)[-1])
        p10 = float(np.percentile(lows, 10))
        p90 = float(np.percentile(highs, 90))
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

    closes = np.array([float(b.close) for b in bars], dtype=float)
    highs = np.array([float(b.high) for b in bars], dtype=float)
    lows = np.array([float(b.low) for b in bars], dtype=float)
    vols = np.array([float(b.volume) for b in bars], dtype=float)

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

    # 已持仓时的移动止损与反转平仓判定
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

    # 空仓开仓信号：多头排列 + 突破近期高点（或均线金叉放量）
    bull_cross = ema_fast[-2] <= ema_slow[-2] and ema_fast[-1] > ema_slow[-1]
    bear_cross = ema_fast[-2] >= ema_slow[-2] and ema_fast[-1] < ema_slow[-1]
    trend_up = ema_fast[-1] > ema_slow[-1] and last_close > ema_fast[-1]
    trend_down = ema_fast[-1] < ema_slow[-1] and last_close < ema_fast[-1]

    if trend_up and (last_close > prev_high or bull_cross) and rsi[-1] < 78.0:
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

    if allow_short and trend_down and (last_close < prev_low or bear_cross) and rsi[-1] > 22.0:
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
        closes = np.array([float(b.close) for b in bars], dtype=float)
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


def _downsample_equity_points(points: list[tuple[int, float]], max_points: int = 360) -> list[BacktestEquityPointModel]:
    n = len(points)
    if n == 0:
        return []
    if n <= max_points:
        return [BacktestEquityPointModel(time=ts, equity=round(eq, 4)) for ts, eq in points]
    buckets = max(1, max_points // 2)
    step = n / buckets
    chosen = {0, n - 1}
    arr = np.array([eq for _, eq in points], dtype=float)
    for b in range(buckets):
        lo = int(b * step)
        hi = min(n, int((b + 1) * step))
        if hi > lo:
            seg = arr[lo:hi]
            chosen.add(lo + int(np.argmin(seg)))
            chosen.add(lo + int(np.argmax(seg)))
    return [BacktestEquityPointModel(time=points[i][0], equity=round(points[i][1], 4)) for i in sorted(chosen)]


def _compute_backtest_metrics(
    initial_cash: float,
    equity_series: list[tuple[int, float]],
    trades: list[QuantBacktestTradeModel],
) -> BacktestMetricsModel:
    if not equity_series:
        return BacktestMetricsModel(final_equity=round(initial_cash, 2))
    final_eq = float(equity_series[-1][1])
    total_ret = ((final_eq - initial_cash) / initial_cash * 100.0) if initial_cash > 0 else 0.0

    # 最大回撤
    peak = initial_cash
    max_dd = 0.0
    for _, eq in equity_series:
        if eq > peak:
            peak = eq
        if peak > 0:
            dd = (peak - eq) / peak * 100.0
            if dd > max_dd:
                max_dd = dd

    # 年化与夏普
    t0, t1 = equity_series[0][0], equity_series[-1][0]
    days = max(1.0 / 24.0, (t1 - t0) / 86400.0)
    annual_ret = (((max(1e-6, final_eq) / initial_cash) ** (365.0 / days)) - 1.0) * 100.0 if initial_cash > 0 else 0.0
    annual_ret = max(-99.9, min(9999.0, annual_ret))

    eq_vals = np.array([max(1e-8, eq) for _, eq in equity_series], dtype=float)
    sharpe = 0.0
    if len(eq_vals) >= 3:
        rets = np.diff(eq_vals) / eq_vals[:-1]
        std = float(np.std(rets))
        if std > 1e-10:
            bars_per_year = (365.0 * 86400.0) / max(60.0, (t1 - t0) / max(1, len(eq_vals) - 1))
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


def run_quant_backtest(
    req: QuantBacktestRequest,
    bars_by_symbol: dict[str, list[BarModel]],
    rules_by_symbol: dict[str, QuantInstrumentRuleModel] | None = None,
) -> QuantBacktestResponse:
    """
    10 USDT 碎股/碎币多品种组合回测器（与实盘同源策略 + 真实手续费/滑点 + 逐仓爆仓 + 分级熔断）。
    """
    warnings: list[str] = []
    raw_symbols = [s.strip().upper() for s in req.symbols if s.strip() and bars_by_symbol.get(s.strip().upper())]
    trimmed_bars: dict[str, list[BarModel]] = {}
    for sym in raw_symbols:
        s_bars = bars_by_symbol[sym]
        if req.end_time is not None:
            s_bars = [b for b in s_bars if b.ts <= req.end_time]
        if s_bars:
            trimmed_bars[sym] = s_bars

    symbols = [s for s in raw_symbols if s in trimmed_bars]
    if not symbols:
        raise ValueError("所选标的在指定时间段内均无有效历史 K 线数据，无法回测")

    rules = rules_by_symbol or {}
    default_rule_map: dict[str, QuantInstrumentRuleModel] = {}
    for sym in symbols:
        inst_type: Literal["SPOT", "SWAP"] = "SWAP" if sym.endswith("-SWAP") else "SPOT"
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
                last_price=float(trimmed_bars[sym][-1].close),
            )
        default_rule_map[sym] = r
        last_px = r.last_price or float(trimmed_bars[sym][-1].close)
        min_notional = r.min_sz * (r.ct_val if r.inst_type == "SWAP" else 1.0) * last_px
        max_possible_notional = req.budget_usdt * (1 if r.inst_type == "SPOT" else min(req.max_leverage, r.max_lever, 50))
        if min_notional > max_possible_notional:
            warnings.append(
                f"{sym} 最小一单门槛约 {min_notional:.2f} USDT，当前 {req.budget_usdt:.2f} USDT 预算可能无法触发开仓"
            )

    # 对齐共同时间轴
    all_ts = sorted({b.ts for sym in symbols for b in trimmed_bars[sym]})
    if req.start_time is None and len(all_ts) < 25:
        raise ValueError("有效历史 K 线少于 25 根，请切换周期或检查标的")

    bar_lookup: dict[str, dict[int, BarModel]] = {
        sym: {b.ts: b for b in trimmed_bars[sym]} for sym in symbols
    }
    history_acc: dict[str, list[BarModel]] = {sym: [] for sym in symbols}
    last_known_price: dict[str, float] = {}

    cash = float(req.budget_usdt)
    peak_equity = cash
    cur_day = ""
    day_start_equity = cash
    buy_paused = False
    halted = False
    trades: list[QuantBacktestTradeModel] = []
    equity_points: list[tuple[int, float]] = []

    slip_mult = max(0.0, req.slippage_bps) / 10000.0
    fee_rate = max(0.0, req.fee_rate)

    if req.strategy_type == "spot_grid":
        # 震荡区间自动网格：锁定第一个有 K 线的品种执行独立分格高抛低吸
        primary = symbols[0]
        if len(symbols) > 1:
            warnings.append(f"自动网格回测将集中使用全部 {req.budget_usdt:.2f} USDT 预算运行主标的 {primary}（避免 10 美金拆散后不够每格最小下单量）")
        p_bars = trimmed_bars[primary]
        if req.start_time is not None:
            warmup_bars = [b for b in p_bars if b.ts < req.start_time]
            eval_bars = [b for b in p_bars if b.ts >= req.start_time]
            if len(eval_bars) < 5:
                raise ValueError("所选时间段内有效 K 线少于 5 根，请扩大时间范围或调整周期")
        else:
            warmup_bars = []
            eval_bars = p_bars
        rule = default_rule_map[primary]
        rec_source = warmup_bars if len(warmup_bars) >= 15 else eval_bars[: max(20, len(eval_bars) // 3)]
        rec = recommend_grid_range(rec_source, int(req.params.get("grid_count", 8)))
        lower = float(req.params.get("lower_price") or rec["lower_price"])
        upper = float(req.params.get("upper_price") or rec["upper_price"])
        grid_count = max(3, min(30, int(req.params.get("grid_count", 8))))
        if upper <= lower:
            lower, upper = rec["lower_price"], rec["upper_price"]
        levels = [lower + i * (upper - lower) / grid_count for i in range(grid_count + 1)]
        grid_lots: dict[int, dict[str, Any]] = {}  # grid_idx -> {qty, entry_px, entry_ts, fee}

        for bar in eval_bars:
            px = float(bar.close)
            day_str = datetime.fromtimestamp(bar.ts, tz=timezone.utc).date().isoformat()
            pos_val = sum(lot["qty"] * px for lot in grid_lots.values())
            eq = cash + pos_val
            if day_str != cur_day:
                cur_day = day_str
                day_start_equity = eq
            if eq > peak_equity:
                peak_equity = eq

            daily_loss_pct = ((day_start_equity - eq) / day_start_equity * 100.0) if day_start_equity > 0 else 0.0
            dd_pct = ((peak_equity - eq) / peak_equity * 100.0) if peak_equity > 0 else 0.0
            if not buy_paused and (daily_loss_pct >= req.max_daily_loss_pct or dd_pct >= req.max_drawdown_pct):
                buy_paused = True
                warnings.append(f"回测于 {day_str} 触发现货风控线，暂停新买单但保留已有仓位等待反弹")

            # 先检测卖出止盈：价格涨破某一已持仓网格的上一格
            for g_idx in sorted(list(grid_lots.keys())):
                sell_trigger = levels[min(grid_count, g_idx + 1)]
                if float(bar.high) >= sell_trigger:
                    lot = grid_lots.pop(g_idx)
                    fill_px = sell_trigger * (1.0 - slip_mult)
                    gross = lot["qty"] * fill_px
                    fee = gross * fee_rate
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
                            exit_time=bar.ts,
                            entry_price=round(lot["entry_px"], 6),
                            exit_price=round(fill_px, 6),
                            fee_usdt=round(lot["fee"] + fee, 4),
                            pnl_usdt=round(pnl, 4),
                            return_pct=round((pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0, 2),
                            reason=f"网格第 {g_idx + 1} 格高抛止盈",
                        )
                    )

            # 再检测买入低吸：价格跌至网格线上且该格未持有
            if not buy_paused:
                per_grid_budget = req.budget_usdt / max(2, grid_count // 2)
                for g_idx in range(grid_count):
                    if g_idx in grid_lots:
                        continue
                    buy_trigger = levels[g_idx]
                    if float(bar.low) <= buy_trigger <= float(bar.high) or px <= buy_trigger:
                        fill_px = buy_trigger * (1.0 + slip_mult)
                        raw_qty = min(per_grid_budget, cash * 0.95) / (fill_px * (1.0 + fee_rate))
                        qty = quantize_size(raw_qty, rule.lot_sz, rule.min_sz)
                        if qty > 0:
                            cost = qty * fill_px
                            fee = cost * fee_rate
                            if cash >= cost + fee:
                                cash -= cost + fee
                                grid_lots[g_idx] = {"qty": qty, "entry_px": fill_px, "entry_ts": bar.ts, "fee": fee}

            pos_val = sum(lot["qty"] * px for lot in grid_lots.values())
            equity_points.append((bar.ts, cash + pos_val))

        metrics = _compute_backtest_metrics(req.budget_usdt, equity_points, trades)
        return QuantBacktestResponse(
            strategy_type=req.strategy_type,
            symbols=[primary],
            interval=req.interval,
            budget_usdt=req.budget_usdt,
            start_time=eval_bars[0].ts,
            end_time=eval_bars[-1].ts,
            bar_count=len(eval_bars),
            metrics=metrics,
            trades=trades[-150:],
            equity_curve=_downsample_equity_points(equity_points),
            warnings=warnings,
        )

    # 顺势突破 / 强弱轮动状态机
    positions: dict[str, dict[str, Any]] = {}  # sym -> {side, qty, entry_px, entry_ts, lever, margin, fee, sl, tp, peak_px, inst_type}
    max_open_pos = max(1, min(len(symbols), int(req.params.get("max_positions", 2 if req.budget_usdt >= 15 else 1))))
    rebalance_bars = max(1, int(req.params.get("rebalance_bars", 4)))
    bar_idx = 0

    def _unrealized(pos: dict[str, Any], cur_px: float) -> float:
        ct = default_rule_map[pos["symbol"]].ct_val if pos["inst_type"] == "SWAP" else 1.0
        if pos["side"] == "long":
            return (cur_px - pos["entry_px"]) * pos["qty"] * ct
        return (pos["entry_px"] - cur_px) * pos["qty"] * ct

    def _close_pos(sym: str, exit_px: float, exit_ts: int, reason: str) -> None:
        nonlocal cash
        pos = positions.pop(sym)
        ct = default_rule_map[sym].ct_val if pos["inst_type"] == "SWAP" else 1.0
        fill_px = exit_px * (1.0 - slip_mult) if pos["side"] == "long" else exit_px * (1.0 + slip_mult)
        notional = pos["qty"] * ct * fill_px
        exit_fee = notional * fee_rate
        raw_pnl = (
            (fill_px - pos["entry_px"]) * pos["qty"] * ct
            if pos["side"] == "long"
            else (pos["entry_px"] - fill_px) * pos["qty"] * ct
        )
        net_pnl = raw_pnl - pos["entry_fee"] - exit_fee
        if pos["inst_type"] == "SPOT":
            cash += max(0.0, notional - exit_fee)
        else:
            # 合约退回占用保证金 + 净实现盈亏（逐仓最多亏光保证金）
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
                pnl_usdt=round(net_pnl, 4),
                return_pct=round((net_pnl / base_cap * 100.0) if base_cap > 0 else 0.0, 2),
                reason=reason,
            )
        )

    for ts in all_ts:
        for sym in symbols:
            if (b := bar_lookup[sym].get(ts)) is not None:
                history_acc[sym].append(b)
                last_known_price[sym] = float(b.close)

        if req.start_time is not None and ts < req.start_time:
            continue

        bar_idx += 1
        if halted:
            break

        # 先检查已有持仓的爆仓/止盈/止损
        for sym in list(positions.keys()):
            pos = positions[sym]
            b = bar_lookup[sym].get(ts)
            if b is None:
                continue
            cur_px = float(b.close)
            hi, lo = float(b.high), float(b.low)
            pos["peak_px"] = max(pos["peak_px"], hi) if pos["side"] == "long" else min(pos["peak_px"], lo)

            # 逐仓爆仓保护（亏损 >= 90% 逐仓保证金）
            if pos["inst_type"] == "SWAP":
                worst_px = lo if pos["side"] == "long" else hi
                worst_pnl = _unrealized(pos, worst_px)
                if worst_pnl <= -0.90 * pos["margin"]:
                    _close_pos(sym, worst_px, ts, f"逐仓 {pos['lever']}x 触发强平线")
                    continue

            # 硬止损 / 止盈检测
            if pos["side"] == "long":
                if pos["sl"] and lo <= pos["sl"]:
                    _close_pos(sym, pos["sl"], ts, "触及硬止损")
                    continue
                if pos["tp"] and hi >= pos["tp"]:
                    _close_pos(sym, pos["tp"], ts, "触及止盈目标")
                    continue
            else:
                if pos["sl"] and hi >= pos["sl"]:
                    _close_pos(sym, pos["sl"], ts, "触及空头硬止损")
                    continue
                if pos["tp"] and lo <= pos["tp"]:
                    _close_pos(sym, pos["tp"], ts, "触及空头止盈目标")
                    continue

        # 计算总净值并做分级风控检查
        locked_val = 0.0
        for sym, pos in positions.items():
            px = last_known_price.get(sym, pos["entry_px"])
            if pos["inst_type"] == "SPOT":
                locked_val += pos["qty"] * px
            else:
                locked_val += max(0.0, pos["margin"] + _unrealized(pos, px))
        eq = cash + locked_val

        day_str = datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
        if day_str != cur_day:
            cur_day = day_str
            day_start_equity = eq
        if eq > peak_equity:
            peak_equity = eq

        daily_loss_pct = ((day_start_equity - eq) / day_start_equity * 100.0) if day_start_equity > 0 else 0.0
        dd_pct = ((peak_equity - eq) / peak_equity * 100.0) if peak_equity > 0 else 0.0
        if daily_loss_pct >= req.max_daily_loss_pct or dd_pct >= req.max_drawdown_pct:
            has_swap = any(p["inst_type"] == "SWAP" for p in positions.values()) or req.instrument_mode == "swap"
            if has_swap:
                for sym in list(positions.keys()):
                    if positions[sym]["inst_type"] == "SWAP":
                        _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), ts, "触发合约风控熔断自动全平")
                halted = True
                warnings.append(f"回测于 {day_str} 触发合约风控红线（日亏 {daily_loss_pct:.1f}% / 回撤 {dd_pct:.1f}%），已强制全平停机")
                equity_points.append((ts, cash))
                break
            elif not buy_paused:
                buy_paused = True
                warnings.append(f"回测于 {day_str} 触发现货风控红线，停止新买单但保留现货等待修复")

        # 评估策略信号
        if req.strategy_type == "trend_breakout":
            for sym in symbols:
                bars = history_acc[sym]
                if len(bars) < 25:
                    continue
                rule = default_rule_map[sym]
                allow_short = rule.inst_type == "SWAP"
                cur_pos = positions.get(sym)
                sig = evaluate_trend_breakout_signal(
                    bars,
                    allow_short=allow_short,
                    current_side=cur_pos["side"] if cur_pos else None,
                    current_stop_loss=cur_pos["sl"] if cur_pos else None,
                    peak_price=cur_pos["peak_px"] if cur_pos else None,
                    params=req.params,
                )
                if cur_pos is not None:
                    if sig.action == "close":
                        _close_pos(sym, float(bars[-1].close), ts, sig.reason)
                    elif sig.action == "update_sl" and sig.stop_loss:
                        cur_pos["sl"] = sig.stop_loss
                elif not buy_paused and len(positions) < max_open_pos and sig.action in ("open_long", "open_short"):
                    cur_px = float(bars[-1].close)
                    slots_left = max(1, max_open_pos - len(positions))
                    sizing = compute_dynamic_sizing(
                        budget_usdt=cash / slots_left,
                        price=cur_px,
                        inst_type=rule.inst_type,
                        leverage_mode=req.leverage_mode,
                        max_leverage=req.max_leverage,
                        inst_max_lever=rule.max_lever,
                        risk_per_trade_pct=req.risk_per_trade_pct,
                        stop_distance_pct=sig.stop_distance_pct,
                        signal_strength=sig.signal_strength,
                        lot_sz=rule.lot_sz,
                        min_sz=rule.min_sz,
                        ct_val=rule.ct_val,
                        alloc_fraction=0.90,
                    )
                    if sizing.qty > 0:
                        side: Literal["long", "short"] = "long" if sig.action == "open_long" else "short"
                        fill_px = cur_px * (1.0 + slip_mult) if side == "long" else cur_px * (1.0 - slip_mult)
                        notional = sizing.qty * (rule.ct_val if rule.inst_type == "SWAP" else 1.0) * fill_px
                        entry_fee = notional * fee_rate
                        margin_needed = (notional if rule.inst_type == "SPOT" else notional / sizing.leverage) + entry_fee
                        if cash >= margin_needed:
                            cash -= margin_needed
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
                                "sl": sig.stop_loss,
                                "tp": sig.take_profit,
                                "peak_px": fill_px,
                            }

        elif req.strategy_type == "momentum_rotation" and bar_idx % rebalance_bars == 0:
            rot = evaluate_momentum_rotation(history_acc, params=req.params)
            target_set = set(rot.target_symbols)
            for sym in list(positions.keys()):
                if sym not in target_set:
                    _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), ts, "轮动调仓卖出弱势标的")
            if not buy_paused and not rot.cash_hedge:
                for sym in rot.target_symbols:
                    if sym in positions:
                        continue
                    bars = history_acc[sym]
                    if not bars:
                        continue
                    cur_px = float(bars[-1].close)
                    rule = default_rule_map[sym]
                    slots_left = max(1, len(rot.target_symbols) - len(positions))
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
                        entry_fee = notional * fee_rate
                        margin_needed = (notional if rule.inst_type == "SPOT" else notional / sizing.leverage) + entry_fee
                        if cash >= margin_needed:
                            cash -= margin_needed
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
                                "sl": round(fill_px * 0.92, 6),
                                "tp": None,
                                "peak_px": fill_px,
                            }

        # 记录净值
        locked_val = 0.0
        for sym, pos in positions.items():
            px = last_known_price.get(sym, pos["entry_px"])
            if pos["inst_type"] == "SPOT":
                locked_val += pos["qty"] * px
            else:
                locked_val += max(0.0, pos["margin"] + _unrealized(pos, px))
        equity_points.append((ts, cash + locked_val))

    if not equity_points:
        raise ValueError("所选时间段内有效 K 线不足，请扩大时间范围或调整周期")

    # 回测结束结算未平仓以统计完整指标
    last_ts = equity_points[-1][0]
    for sym in list(positions.keys()):
        _close_pos(sym, last_known_price.get(sym, positions[sym]["entry_px"]), last_ts, "回测期末结算平仓")
    equity_points[-1] = (last_ts, cash)

    metrics = _compute_backtest_metrics(req.budget_usdt, equity_points, trades)
    return QuantBacktestResponse(
        strategy_type=req.strategy_type,
        symbols=symbols,
        interval=req.interval,
        budget_usdt=req.budget_usdt,
        start_time=equity_points[0][0],
        end_time=equity_points[-1][0],
        bar_count=len(equity_points),
        metrics=metrics,
        trades=trades[-150:],
        equity_curve=_downsample_equity_points(equity_points),
        warnings=list(dict.fromkeys(warnings)),
    )
