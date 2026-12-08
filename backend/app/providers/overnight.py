"""美股 24/5（Blue Ocean ATS）夜盘历史 K 线回补适配器。

双源互补设计：
1. 主高精度 1m 源：TradingView 公开 `BOATS:<SYMBOL>` WebSocket 历史序列，
   提供过去数个夜盘（20:00–03:59 ET）严格的 1 分钟真实 OHLCV，无 1 小时长度限制；
2. 中长周期与降级源：Robinhood `bounds=24_5` 公开 REST 接口，提供 7 天 `5m/10m`、
   30 天 `30m`、90 天 `1h` 真实夜盘历史，并在 BOATS 不可用时提供 `15s -> 1m` 降级。
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import string
import time as _time
from datetime import datetime, time, timedelta, timezone
from typing import Any

from websockets.asyncio.client import connect as async_ws_connect

from app.core.cache import TTLCache
from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.models import BarModel
from app.sessions import ET_TZ, classify_us_equity_session, is_us_equity_symbol

logger = logging.getLogger("openview.overnight")

ROBINHOOD_HISTORICALS_URL = "https://api.robinhood.com/marketdata/historicals/"
ROBINHOOD_QUOTES_URL = "https://api.robinhood.com/marketdata/quotes/"
TV_WS_URL = "wss://data.tradingview.com/socket.io/websocket"
_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
_RH_HEADERS = {"User-Agent": _USER_AGENT, "Accept": "application/json"}
_TV_HEADERS = {"Origin": "https://www.tradingview.com", "User-Agent": _USER_AGENT}
_OVERNIGHT_ET_HOURS = frozenset({20, 21, 22, 23, 0, 1, 2, 3})

# target_interval -> (rh_interval, default_span, deep_span, agg_bucket_sec)
OVERNIGHT_FETCH_SPECS: dict[str, tuple[str, str, str, int | None]] = {
    "1m": ("15second", "hour", "hour", 60),
    "2m": ("15second", "hour", "hour", 120),
    "3m": ("15second", "hour", "hour", 180),
    "5m": ("5minute", "day", "week", None),
    "10m": ("10minute", "day", "week", None),
    "15m": ("5minute", "day", "week", 900),
    "30m": ("30minute", "week", "month", None),
    "1h": ("hour", "week", "3month", None),
    "2h": ("hour", "week", "3month", 7200),
    "4h": ("hour", "week", "3month", 14400),
    "6h": ("hour", "week", "3month", 21600),
    "12h": ("hour", "week", "3month", 43200),
}

_RAW_CACHE: TTLCache[tuple[str, str, str], list[BarModel]] = TTLCache(maxsize=512, default_ttl=12.0)
_BOATS_CACHE: TTLCache[tuple[str, int], list[BarModel]] = TTLCache(maxsize=512, default_ttl=20.0)
_RH_QUOTES_CACHE: TTLCache[str, dict[str, Any]] = TTLCache(maxsize=1024, default_ttl=60.0)


def to_robinhood_symbol(symbol: str) -> str:
    """将 Yahoo/OpenView 标的代码转为 Robinhood/BOATS 点号格式（例如 BRK-B -> BRK.B）。"""
    return symbol.strip().upper().replace("-", ".")


def overnight_trade_date(ts_utc: int) -> str:
    """计算夜盘所属的美东交易日（20:00 ET 及之后归属次日）。"""
    dt_et = datetime.fromtimestamp(ts_utc, tz=timezone.utc).astimezone(ET_TZ)
    if dt_et.time() >= time(20, 0):
        return (dt_et.date() + timedelta(days=1)).isoformat()
    return dt_et.date().isoformat()


def _pack_tv_msg(func: str, args: list[Any]) -> str:
    msg = json.dumps({"m": func, "p": args}, separators=(",", ":"))
    return f"~m~{len(msg)}~m~{msg}"


def parse_tv_frames(raw: str) -> list[dict[str, Any]]:
    """按 TradingView Socket 帧格式拆解多段 JSON 载荷，跳过心跳或非 JSON 帧。"""
    out: list[dict[str, Any]] = []
    idx = 0
    total_len = len(raw)
    while idx < total_len:
        if raw[idx : idx + 3] != "~m~":
            break
        sep = raw.find("~m~", idx + 3)
        if sep < 0:
            break
        try:
            frame_len = int(raw[idx + 3 : sep])
        except ValueError:
            break
        start = sep + 3
        payload = raw[start : start + frame_len]
        idx = start + frame_len
        if payload.startswith("{"):
            try:
                obj = json.loads(payload)
                if isinstance(obj, dict):
                    out.append(obj)
            except Exception:
                pass
    return out


def parse_boats_series_bars(raw_points: list[Any]) -> list[BarModel]:
    """解析 BOATS:SYM 1m K 线点列表，仅保留整分钟对齐且属于美股 20:00–03:59 ET 夜盘柱。"""
    if not raw_points:
        return []
    by_ts: dict[int, BarModel] = {}
    for pt in raw_points:
        vals = pt.get("v") if isinstance(pt, dict) else pt
        if not isinstance(vals, (list, tuple)) or len(vals) < 5:
            continue
        ts_raw = clean_float(vals[0])
        if ts_raw is None:
            continue
        ts_sec = int(ts_raw)
        if ts_sec % 60 != 0:
            continue
        dt_et = datetime.fromtimestamp(ts_sec, tz=timezone.utc).astimezone(ET_TZ)
        if dt_et.weekday() in (4, 5) and not (dt_et.weekday() == 4 and dt_et.hour < 4):
            continue
        if dt_et.hour not in _OVERNIGHT_ET_HOURS:
            continue
        o, h, l, c = (clean_float(vals[i]) for i in (1, 2, 3, 4))
        if o is None or h is None or l is None or c is None or o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        vol = max(0.0, (clean_float(vals[5], 0.0) if len(vals) > 5 else 0.0) or 0.0)
        by_ts[ts_sec] = BarModel(
            ts=ts_sec,
            open=o,
            high=max(o, h, l, c),
            low=min(o, h, l, c),
            close=c,
            volume=vol,
            session="overnight",
            trade_date=overnight_trade_date(ts_sec),
        )
    return [by_ts[ts] for ts in sorted(by_ts)]


def parse_robinhood_overnight_bars(
    raw_items: list[dict[str, Any]],
    align_step: int | None = None,
) -> list[BarModel]:
    """解析 Robinhood historicals 列表，仅保留真实成交的夜盘（overnight）K 线。"""
    if not raw_items:
        return []
    by_ts: dict[int, BarModel] = {}
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        if item.get("session") != "overnight" or item.get("interpolated"):
            continue
        begins_at = item.get("begins_at")
        if not isinstance(begins_at, str) or not begins_at:
            continue
        try:
            ts_sec = int(datetime.fromisoformat(begins_at.replace("Z", "+00:00")).timestamp())
        except Exception:
            continue
        if align_step and align_step > 0:
            ts_sec -= ts_sec % align_step
        o = clean_float(item.get("open_price"))
        h = clean_float(item.get("high_price"))
        l = clean_float(item.get("low_price"))
        c = clean_float(item.get("close_price"))
        if o is None or h is None or l is None or c is None or o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        vol = max(0.0, clean_float(item.get("volume"), 0.0) or 0.0)
        by_ts[ts_sec] = BarModel(
            ts=ts_sec,
            open=o,
            high=max(o, h, l, c),
            low=min(o, h, l, c),
            close=c,
            volume=vol,
            session="overnight",
            trade_date=overnight_trade_date(ts_sec),
        )
    return [by_ts[ts] for ts in sorted(by_ts)]


def aggregate_overnight_bars(
    bars: list[BarModel],
    bucket_sec: int,
    offset: int = 0,
) -> list[BarModel]:
    """将细粒度真实夜盘柱聚合成目标周期夜盘柱，保留 session='overnight'。"""
    if not bars:
        return []
    ordered = sorted(bars, key=lambda b: b.ts)
    buckets: dict[int, list[BarModel]] = {}
    for bar in ordered:
        bucket_ts = ((bar.ts - offset) // bucket_sec) * bucket_sec + offset
        buckets.setdefault(bucket_ts, []).append(bar)
    result: list[BarModel] = []
    for bucket_ts in sorted(buckets):
        group = buckets[bucket_ts]
        result.append(
            BarModel(
                ts=bucket_ts,
                open=group[0].open,
                high=max(b.high for b in group),
                low=min(b.low for b in group),
                close=group[-1].close,
                volume=sum(b.volume for b in group),
                session="overnight",
                trade_date=overnight_trade_date(bucket_ts),
            )
        )
    return result


def merge_bars_with_overnight(primary_bars: list[BarModel], overnight_bars: list[BarModel]) -> list[BarModel]:
    """将夜盘历史补入主 K 线序列；相同时间戳优先保留主数据源。"""
    if not overnight_bars:
        return primary_bars
    if not primary_bars:
        return list(overnight_bars)
    by_ts: dict[int, BarModel] = {b.ts: b for b in overnight_bars}
    for bar in primary_bars:
        by_ts[bar.ts] = bar
    return [by_ts[ts] for ts in sorted(by_ts)]


def _merge_overnight_sources(boats_bars: list[BarModel], rh_bars: list[BarModel]) -> list[BarModel]:
    """合并 BOATS 历史与 Robinhood 实时夜盘；若 BOATS 停更滞后，则用更新的 Robinhood 补齐尾部。"""
    if not boats_bars:
        return list(rh_bars)
    if not rh_bars:
        return list(boats_bars)
    by_ts: dict[int, BarModel] = {b.ts: b for b in boats_bars}
    boats_last_ts = boats_bars[-1].ts
    for bar in rh_bars:
        if bar.ts not in by_ts or bar.ts >= boats_last_ts - 120:
            by_ts[bar.ts] = bar
    return [by_ts[ts] for ts in sorted(by_ts)]


async def _fetch_boats_chunk(chunk: list[str], count: int, sem: asyncio.Semaphore) -> dict[str, list[BarModel]]:
    results: dict[str, list[BarModel]] = {}
    async with sem:
        try:
            async with async_ws_connect(
                TV_WS_URL,
                additional_headers=_TV_HEADERS,
                open_timeout=10,
                max_size=8 * 1024 * 1024,
            ) as ws:
                await ws.send(_pack_tv_msg("set_auth_token", ["unauthorized_user_token"]))
                sid = "cs_" + "".join(random.choices(string.ascii_lowercase, k=10))
                await ws.send(_pack_tv_msg("chart_create_session", [sid, ""]))
                for idx, orig_sym in enumerate(chunk, 1):
                    tv_sym = to_robinhood_symbol(orig_sym)
                    sym_key, ser_key = f"sym_{idx}", f"s_{idx}"
                    spec_json = "=" + json.dumps(
                        {"symbol": f"BOATS:{tv_sym}", "adjustment": "splits", "session": "extended"},
                        separators=(",", ":"),
                    )
                    await ws.send(_pack_tv_msg("resolve_symbol", [sid, sym_key, spec_json]))
                    await ws.send(_pack_tv_msg("create_series", [sid, ser_key, ser_key, sym_key, "1", count, ""]))
                    bars: list[BarModel] | None = None
                    errored = False
                    for _ in range(30):
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=3.0)
                        except asyncio.TimeoutError:
                            break
                        if not isinstance(raw, str):
                            continue
                        if "~h~" in raw:
                            await ws.send(raw)
                            continue
                        for obj in parse_tv_frames(raw):
                            msg_type = obj.get("m")
                            if msg_type == "timescale_update":
                                p = obj.get("p")
                                if isinstance(p, list) and len(p) >= 2 and isinstance(p[1], dict) and ser_key in p[1]:
                                    series_data = p[1][ser_key]
                                    pts = series_data.get("s", []) if isinstance(series_data, dict) else []
                                    bars = parse_boats_series_bars(pts)
                                    break
                            elif msg_type in ("symbol_error", "series_error"):
                                errored = True
                                break
                        if bars is not None or errored:
                            break
                    try:
                        await ws.send(_pack_tv_msg("remove_series", [sid, ser_key]))
                    except Exception:
                        pass
                    if bars is not None:
                        results[orig_sym] = bars
        except Exception as exc:
            logger.debug("BOATS WS 批次拉取异常 (%s): %s", chunk[:3], exc)
    return results


async def fetch_boats_overnight_batch(
    symbols: list[str],
    count: int = 600,
    chunk_size: int = 8,
    concurrency: int = 4,
) -> dict[str, list[BarModel]]:
    """通过 TradingView BOATS:SYM 并发分片获取美股原生 1m 夜盘历史（含断线重试 1 次）。"""
    clean_syms = list(dict.fromkeys(s.strip().upper() for s in symbols if s and is_us_equity_symbol(s)))
    if not clean_syms:
        return {}

    sem = asyncio.Semaphore(max(1, concurrency))
    chunks = [clean_syms[i : i + max(1, chunk_size)] for i in range(0, len(clean_syms), max(1, chunk_size))]
    batch_res = await asyncio.gather(*(_fetch_boats_chunk(c, count, sem) for c in chunks))
    merged: dict[str, list[BarModel]] = {}
    for part in batch_res:
        merged.update(part)

    missing = [s for s in clean_syms if s not in merged]
    if missing:
        retry_chunks = [missing[i : i + max(1, chunk_size)] for i in range(0, len(missing), max(1, chunk_size))]
        retry_res = await asyncio.gather(*(_fetch_boats_chunk(c, count, sem) for c in retry_chunks))
        for part in retry_res:
            merged.update(part)

    for sym, bars in merged.items():
        _BOATS_CACHE.set((sym, count), bars)
    return merged


async def fetch_overnight_batch_raw(
    symbols: list[str],
    rh_interval: str,
    span: str,
    chunk_size: int = 35,
) -> dict[str, list[BarModel]]:
    """分片批量拉取美股标的的 Robinhood 夜盘原始柱，单片失败不影响其余批次。"""
    clean_syms = list(dict.fromkeys(s.strip().upper() for s in symbols if s and is_us_equity_symbol(s)))
    if not clean_syms:
        return {}

    align_step = (
        300 if rh_interval == "5minute"
        else 600 if rh_interval == "10minute"
        else 1800 if rh_interval == "30minute"
        else 3600 if rh_interval == "hour"
        else None
    )
    client = get_http_client()
    out: dict[str, list[BarModel]] = {}

    for i in range(0, len(clean_syms), max(1, chunk_size)):
        chunk = clean_syms[i : i + max(1, chunk_size)]
        rh_to_orig = {to_robinhood_symbol(s): s for s in chunk}
        rh_list = list(rh_to_orig.keys())
        try:
            resp = await client.get(
                ROBINHOOD_HISTORICALS_URL,
                params={
                    "symbols": ",".join(rh_list),
                    "interval": rh_interval,
                    "span": span,
                    "bounds": "24_5",
                },
                headers=_RH_HEADERS,
                timeout=12.0,
            )
            if resp.status_code != 200:
                logger.debug("夜盘批量拉取非 200 (%s/%s): HTTP %s", rh_interval, span, resp.status_code)
                continue
            payload = resp.json()
            results = payload.get("results") if isinstance(payload, dict) else None
            if not isinstance(results, list):
                continue
            for rh_sym, item in zip(rh_list, results):
                if not isinstance(item, dict):
                    continue
                item_sym = str(item.get("symbol") or rh_sym).strip().upper()
                orig_sym = rh_to_orig.get(item_sym) or rh_to_orig.get(rh_sym)
                if not orig_sym:
                    continue
                bars = parse_robinhood_overnight_bars(item.get("historicals") or [], align_step=align_step)
                out[orig_sym] = bars
                _RAW_CACHE.set((orig_sym, rh_interval, span), bars)
        except Exception as exc:
            logger.debug("夜盘批量拉取异常 (%s/%s): %s", rh_interval, span, exc)
    return out


async def fetch_symbol_overnight_bars(
    symbol: str,
    interval: str,
    deep: bool = False,
    align_offset: int = 0,
) -> list[BarModel]:
    """拉取单个美股标的在指定周期下的历史夜盘 K 线（1m/2m/3m 优先 BOATS 原生 1m 源）。"""
    sym = symbol.strip().upper()
    if not is_us_equity_symbol(sym):
        return []
    spec = OVERNIGHT_FETCH_SPECS.get(interval)
    if spec is None:
        return []

    if interval in ("1m", "2m", "3m"):
        count = 1500 if deep else 600
        boats_bars = _BOATS_CACHE.get((sym, count))
        if boats_bars is None:
            fetched_boats = await fetch_boats_overnight_batch([sym], count=count, chunk_size=1, concurrency=1)
            boats_bars = fetched_boats.get(sym, [])
        now_ts = int(_time.time())
        is_live_overnight = classify_us_equity_session(now_ts)[0] == "overnight"
        is_stale = not boats_bars or (is_live_overnight and (now_ts - boats_bars[-1].ts) > 180)
        rh_agg_bars: list[BarModel] = []
        if is_stale:
            rh_iv, rh_span, _, _ = spec
            cache_key = (sym, rh_iv, rh_span)
            raw_15s = _RAW_CACHE.get(cache_key)
            if raw_15s is None:
                fetched_rh = await fetch_overnight_batch_raw([sym], rh_interval=rh_iv, span=rh_span, chunk_size=1)
                raw_15s = fetched_rh.get(sym, [])
                _RAW_CACHE.set(cache_key, raw_15s)
            if raw_15s:
                bucket_sec = 60 if interval == "1m" else 120 if interval == "2m" else 180
                rh_agg_bars = aggregate_overnight_bars(raw_15s, bucket_sec)
        if boats_bars or rh_agg_bars:
            boats_out = (
                boats_bars
                if interval == "1m"
                else aggregate_overnight_bars(boats_bars, 120 if interval == "2m" else 180)
            )
            return _merge_overnight_sources(boats_out, rh_agg_bars)

    rh_interval, default_span, deep_span, agg_bucket_sec = spec
    span = deep_span if deep else default_span
    cache_key = (sym, rh_interval, span)
    raw_bars = _RAW_CACHE.get(cache_key)
    if raw_bars is None:
        fetched = await fetch_overnight_batch_raw([sym], rh_interval=rh_interval, span=span, chunk_size=1)
        raw_bars = fetched.get(sym, [])
        _RAW_CACHE.set(cache_key, raw_bars)

    if not raw_bars:
        return []
    if agg_bucket_sec is not None:
        return aggregate_overnight_bars(raw_bars, agg_bucket_sec, offset=align_offset)
    return raw_bars


async def fetch_watchlist_overnight_entries(
    symbols: list[str],
    full_history: bool = False,
) -> list[tuple[str, str, BarModel]]:
    """批量拉取美股自选全量夜盘历史：BOATS 补齐近期多日原生 1m，Robinhood 互补 7–30 天周期。"""
    us_syms = list(dict.fromkeys(s.strip().upper() for s in symbols if s and is_us_equity_symbol(s)))
    if not us_syms:
        return []

    entries: list[tuple[str, str, BarModel]] = []
    boats_count = 1500 if full_history else 240
    boats_map = await fetch_boats_overnight_batch(us_syms, count=boats_count)
    boats_targets: list[tuple[str, int | None]] = [
        ("1m", None), ("2m", 120), ("3m", 180),
        ("5m", 300), ("10m", 600), ("15m", 900), ("30m", 1800), ("1h", 3600),
    ]
    for sym, bars_1m in boats_map.items():
        if not bars_1m:
            continue
        for target_iv, bucket_sec in boats_targets:
            out_bars = aggregate_overnight_bars(bars_1m, bucket_sec) if bucket_sec else bars_1m
            for bar in out_bars:
                entries.append((sym, target_iv, bar))

    batch_jobs: list[tuple[list[str], str, str, list[tuple[str, int | None]]]] = []
    now_ts = int(_time.time())
    is_live_overnight = classify_us_equity_session(now_ts)[0] == "overnight"
    missing_1m_syms = [
        s
        for s in us_syms
        if not boats_map.get(s) or (is_live_overnight and (now_ts - boats_map[s][-1].ts) > 300)
    ]
    if missing_1m_syms:
        batch_jobs.append((missing_1m_syms, "15second", "hour", [("1m", 60), ("2m", 120), ("3m", 180)]))

    if full_history:
        batch_jobs.extend([
            (us_syms, "5minute", "week", [("5m", None), ("15m", 900)]),
            (us_syms, "10minute", "week", [("10m", None)]),
            (us_syms, "30minute", "month", [("30m", None)]),
            (us_syms, "hour", "month", [("1h", None)]),
        ])
    else:
        batch_jobs.extend([
            (us_syms, "5minute", "day", [("5m", None), ("15m", 900)]),
            (us_syms, "10minute", "day", [("10m", None)]),
        ])

    for job_syms, rh_interval, span, targets in batch_jobs:
        raw_map = await fetch_overnight_batch_raw(job_syms, rh_interval=rh_interval, span=span)
        for sym, raw_bars in raw_map.items():
            if not raw_bars:
                continue
            for target_iv, bucket_sec in targets:
                out_bars = aggregate_overnight_bars(raw_bars, bucket_sec) if bucket_sec else raw_bars
                for bar in out_bars:
                    entries.append((sym, target_iv, bar))
    return entries


async def fetch_robinhood_quotes_batch(symbols: list[str], chunk_size: int = 40) -> dict[str, dict[str, Any]]:
    """批量获取美股在 Robinhood 的日盘收盘价、前收盘价与扩展盘参考价（60s TTL 缓存）。"""
    out: dict[str, dict[str, Any]] = {}
    to_fetch: list[str] = []
    seen: set[str] = set()
    for raw in symbols:
        sym = raw.strip().upper()
        if not sym or sym in seen or not is_us_equity_symbol(sym):
            continue
        seen.add(sym)
        if (cached := _RH_QUOTES_CACHE.get(sym)) is not None:
            out[sym] = cached
        else:
            to_fetch.append(sym)
    if not to_fetch:
        return out

    client = get_http_client()
    step = max(1, chunk_size)
    for i in range(0, len(to_fetch), step):
        chunk = to_fetch[i : i + step]
        rh_to_orig: dict[str, list[str]] = {}
        for orig in chunk:
            rh_to_orig.setdefault(to_robinhood_symbol(orig), []).append(orig)
        try:
            resp = await client.get(
                ROBINHOOD_QUOTES_URL,
                params={"symbols": ",".join(rh_to_orig.keys())},
                headers=_RH_HEADERS,
                timeout=8.0,
            )
            resp.raise_for_status()
            payload = resp.json()
        except Exception as exc:
            logger.debug("Robinhood 批量基础报价拉取失败 (%d 标的): %s", len(chunk), exc)
            continue

        for item in payload.get("results") or []:
            if not isinstance(item, dict):
                continue
            rh_sym = str(item.get("symbol") or "").strip().upper()
            if not rh_sym:
                continue
            parsed = {
                "last_trade_price": clean_float(item.get("last_trade_price")),
                "previous_close": clean_float(item.get("adjusted_previous_close")) or clean_float(item.get("previous_close")),
                "last_extended_hours_trade_price": clean_float(item.get("last_extended_hours_trade_price")),
                "previous_close_date": item.get("previous_close_date"),
                "updated_at": item.get("updated_at"),
            }
            for orig in rh_to_orig.get(rh_sym, [rh_sym]):
                _RH_QUOTES_CACHE.set(orig, parsed)
                out[orig] = parsed
    return out
