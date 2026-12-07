"""统一周期规格表、市场类型与 K 线重采样聚合。"""

from __future__ import annotations

from dataclasses import dataclass

from app.models import BarModel
from app.sessions import classify_bar_session


@dataclass(frozen=True)
class IntervalSpec:
    ttl_sec: int
    retention_days: int | None
    default_period: str
    incremental_period: str
    step_sec: int | None
    align_step: int | None = None
    resample_source: str | None = None
    resample_sec: int | None = None


INTERVAL_SPECS: dict[str, IntervalSpec] = {
    "1m": IntervalSpec(20, 180, "7d", "5d", 60, align_step=60),
    "2m": IntervalSpec(30, 180, "60d", "5d", 120, align_step=120),
    "3m": IntervalSpec(30, 180, "7d", "5d", 180, resample_source="1m", resample_sec=180),
    "5m": IntervalSpec(30, None, "60d", "5d", 300, align_step=300),
    "10m": IntervalSpec(45, None, "60d", "5d", 600, resample_source="5m", resample_sec=600),
    "15m": IntervalSpec(60, None, "60d", "5d", 900, align_step=900),
    "30m": IntervalSpec(120, None, "60d", "5d", 1800, align_step=1800),
    "1h": IntervalSpec(180, None, "730d", "1mo", 3600),
    "2h": IntervalSpec(240, None, "730d", "1mo", 7200, resample_source="1h", resample_sec=7200),
    "4h": IntervalSpec(300, None, "730d", "1mo", 14400, resample_source="1h", resample_sec=14400),
    "6h": IntervalSpec(300, None, "730d", "1mo", 21600, resample_source="1h", resample_sec=21600),
    "12h": IntervalSpec(600, None, "730d", "1mo", 43200, resample_source="1h", resample_sec=43200),
    "1d": IntervalSpec(600, None, "10y", "3mo", None),
    "1wk": IntervalSpec(1800, None, "max", "1y", None),
    "1mo": IntervalSpec(3600, None, "max", "1y", None),
}

TTL_BY_INTERVAL: dict[str, int] = {k: v.ttl_sec for k, v in INTERVAL_SPECS.items()}
RETENTION_DAYS_BY_INTERVAL: dict[str, int | None] = {k: v.retention_days for k, v in INTERVAL_SPECS.items()}
DEFAULT_PERIOD_MAP: dict[str, str] = {k: v.default_period for k, v in INTERVAL_SPECS.items()}
INCREMENTAL_PERIOD_MAP: dict[str, str] = {k: v.incremental_period for k, v in INTERVAL_SPECS.items()}
INTRADAY_INTERVAL_SECONDS: dict[str, int] = {k: v.step_sec for k, v in INTERVAL_SPECS.items() if v.step_sec}
ALIGN_STEP_SECONDS: dict[str, int] = {k: v.align_step for k, v in INTERVAL_SPECS.items() if v.align_step}
RESAMPLE_SPEC: dict[str, tuple[str, int]] = {
    k: (v.resample_source, v.resample_sec)
    for k, v in INTERVAL_SPECS.items()
    if v.resample_source and v.resample_sec
}
VALID_INTERVAL_PATTERN = "^(1m|2m|3m|5m|10m|15m|30m|1h|2h|4h|6h|12h|1d|1wk|1mo)$"


def interval_to_seconds(interval: str) -> int:
    """将 K 线周期字符串换算为单根周期秒数。"""
    if interval in INTRADAY_INTERVAL_SECONDS:
        return INTRADAY_INTERVAL_SECONDS[interval]
    extra = {"1d": 86400, "1wk": 604800, "1mo": 2592000}
    return extra.get(interval, 900)

CATEGORY_BY_MARKET: dict[str, str] = {
    "us_equity": "美股/ETF",
    "futures": "期货/贵金属/外汇",
    "forex": "期货/贵金属/外汇",
    "crypto": "加密货币",
}


def aggregate_bars(
    symbol: str,
    base_bars: list[BarModel],
    bucket_sec: int,
    target_interval: str,
) -> list[BarModel]:
    """将细粒度 K 线按指定秒数桶聚合为高周期 K 线（支持美股 1h :30 基准对齐）。"""
    if not base_bars:
        return []
    ordered = sorted(base_bars, key=lambda b: b.ts)
    # 若 1h 基础柱多落在 :30 网格（美股 09:30 ET 开盘），高周期桶同步锚定 :30 偏移避免跨日割裂
    offset = 0
    if bucket_sec >= 7200 and any(b.ts % 3600 == 1800 for b in ordered[:6]):
        offset = 1800

    buckets: dict[int, list[BarModel]] = {}
    for bar in ordered:
        bucket_ts = ((bar.ts - offset) // bucket_sec) * bucket_sec + offset
        buckets.setdefault(bucket_ts, []).append(bar)

    result: list[BarModel] = []
    for bucket_ts in sorted(buckets):
        group = buckets[bucket_ts]
        session, trade_date = classify_bar_session(symbol, bucket_ts, interval=target_interval)
        result.append(
            BarModel(
                ts=bucket_ts,
                open=group[0].open,
                high=max(b.high for b in group),
                low=min(b.low for b in group),
                close=group[-1].close,
                volume=sum(b.volume for b in group),
                session=session,
                trade_date=trade_date,
            )
        )
    return result
