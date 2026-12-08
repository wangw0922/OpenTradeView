"""TradingView 零延迟现货贵金属实时 WebSocket 流客户端（TVC:GOLD / TVC:SILVER 逐笔推送）。"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import string
import time
from collections.abc import Awaitable, Callable
from typing import Any

from websockets.asyncio.client import connect as async_ws_connect

from app.core.indicators import clean_float
from app.models import QuoteModel
from app.providers.overnight import TV_WS_URL, _TV_HEADERS, _pack_tv_msg, parse_tv_frames
from app.sessions import TV_SPOT_SYMBOL_MAP, get_current_market_status, to_tv_spot_symbol

logger = logging.getLogger("openview.tv_live")
RECONNECT_BACKOFF_SECS = (2, 4, 8, 15, 30)


def _default_tv_ws_connect(url: str) -> Any:
    return async_ws_connect(url, additional_headers=_TV_HEADERS, open_timeout=10, max_size=8 * 1024 * 1024)


def normalize_tv_spot_tick(
    raw: dict[str, Any],
    orig_symbol: str,
    prev_quote: QuoteModel | None = None,
) -> tuple[QuoteModel, int, float | None] | None:
    """将 TradingView qsd 字段字典规整为 (QuoteModel, tick_ts, volume_delta=None)。"""
    sym = orig_symbol.strip().upper()
    price = clean_float(raw.get("lp"))
    if not sym or price is None or price <= 0:
        return None

    tick_ts = int(time.time())
    if (raw_ts := raw.get("lp_time")) is not None:
        try:
            cand = int(float(raw_ts))
            if cand > 10**11:
                cand //= 1000
            if cand > 0:
                tick_ts = cand
        except (TypeError, ValueError):
            pass

    change = clean_float(raw.get("ch"))
    change_pct = clean_float(raw.get("chp"))
    prev_close = clean_float(raw.get("prev_close_price"))
    if (prev_close is None or prev_close <= 0) and change is not None and (price - change) > 0:
        prev_close = price - change
    if (prev_close is None or prev_close <= 0) and prev_quote and prev_quote.prev_close and prev_quote.prev_close > 0:
        prev_close = float(prev_quote.prev_close)

    if prev_close is not None and prev_close > 0:
        change = (price - prev_close) if change is None else change
        change_pct = ((change / prev_close) * 100.0) if change_pct is None else change_pct

    meta = TV_SPOT_SYMBOL_MAP.get(sym)
    display_name = meta[1] if meta else str(raw.get("description") or raw.get("short_name") or (prev_quote.name if prev_quote else "") or sym)
    currency = meta[2] if meta else (prev_quote.currency if prev_quote and prev_quote.currency else "USD")
    status = get_current_market_status(sym, now_ts=tick_ts)

    return (
        QuoteModel(
            symbol=sym,
            name=display_name,
            price=price,
            prev_close=prev_close,
            change=change,
            change_percent=change_pct,
            market_type=status["market_type"],
            session=status["session"],
            session_label=status["session_label"],
            currency=currency,
            updated_at=tick_ts,
        ),
        tick_ts,
        None,
    )


class TvSpotLiveClient:
    """带自动重连、多对一映射与动态订阅同步的 TradingView 现货实时报价流客户端。"""

    def __init__(
        self,
        url: str = TV_WS_URL,
        heartbeat_interval: float = 20.0,
        ws_connect: Callable[[str], Any] | None = None,
    ) -> None:
        self.url = url
        self.heartbeat_interval = max(5.0, heartbeat_interval)
        self._ws_connect = ws_connect or _default_tv_ws_connect
        self._orig_to_tv: dict[str, str] = {}
        self._tv_to_origs: dict[str, set[str]] = {}
        self._desired_tvs: set[str] = set()
        self._active_tvs: set[str] = set()
        self._sub_event = asyncio.Event()
        self._stop_event = asyncio.Event()
        self._ws: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def set_subscriptions(self, symbols: set[str]) -> None:
        orig_to_tv: dict[str, str] = {}
        tv_to_origs: dict[str, set[str]] = {}
        for s in symbols:
            clean = (s or "").strip().upper()
            if not clean:
                continue
            tv_sym = to_tv_spot_symbol(clean)
            orig_to_tv[clean] = tv_sym
            tv_to_origs.setdefault(tv_sym, set()).add(clean)
        desired_tvs = set(tv_to_origs.keys())
        changed = desired_tvs != self._desired_tvs or orig_to_tv != self._orig_to_tv
        self._orig_to_tv = orig_to_tv
        self._tv_to_origs = tv_to_origs
        self._desired_tvs = desired_tvs
        if not changed:
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not None and running is self._loop:
            self._sub_event.set()
        elif self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._sub_event.set)
        else:
            self._sub_event.set()

    async def _send_subscription_diff(self, ws: Any, qs: str, desired: set[str]) -> None:
        if (to_remove := sorted(self._active_tvs - desired)):
            await ws.send(_pack_tv_msg("quote_remove_symbols", [qs, *to_remove]))
        if (to_add := sorted(desired - self._active_tvs)):
            await ws.send(_pack_tv_msg("quote_add_symbols", [qs, *to_add]))
        self._active_tvs = set(desired)

    async def _sync_loop(self, ws: Any, qs: str) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._sub_event.wait(), timeout=self.heartbeat_interval)
                self._sub_event.clear()
                if (desired := set(self._desired_tvs)) != self._active_tvs:
                    await self._send_subscription_diff(ws, qs, desired)
            except asyncio.TimeoutError:
                try:
                    if (desired := set(self._desired_tvs)) != self._active_tvs:
                        await self._send_subscription_diff(ws, qs, desired)
                except Exception:
                    break
            except Exception:
                break

    async def _close_ws(self) -> None:
        ws, self._ws = self._ws, None
        self._active_tvs.clear()
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass

    async def stop(self) -> None:
        self._stop_event.set()
        self._sub_event.set()
        await self._close_ws()

    async def run(
        self,
        on_tick: Callable[[str, dict[str, Any]], Awaitable[None]],
        on_status: Callable[[str], Awaitable[None]],
    ) -> None:
        self._loop = asyncio.get_running_loop()
        backoff_idx = 0
        while not self._stop_event.is_set():
            if not self._desired_tvs:
                self._sub_event.clear()
                if not self._desired_tvs:
                    await self._sub_event.wait()
                continue
            sync_task: asyncio.Task[None] | None = None
            try:
                async with self._ws_connect(self.url) as ws:
                    self._ws, self._active_tvs = ws, set()
                    self._sub_event.clear()
                    backoff_idx = 0
                    qs = "qs_" + "".join(random.choices(string.ascii_lowercase, k=10))
                    await ws.send(_pack_tv_msg("set_auth_token", ["unauthorized_user_token"]))
                    await ws.send(_pack_tv_msg("quote_create_session", [qs]))
                    await ws.send(
                        _pack_tv_msg(
                            "quote_set_fields",
                            [qs, "lp", "ch", "chp", "prev_close_price", "lp_time", "short_name", "description"],
                        )
                    )
                    if (initial := sorted(self._desired_tvs)):
                        await ws.send(_pack_tv_msg("quote_add_symbols", [qs, *initial]))
                        self._active_tvs = set(initial)
                    await on_status("live")
                    sync_task = asyncio.create_task(self._sync_loop(ws, qs), name="openview-tv-ws-sync")
                    symbol_states: dict[str, dict[str, Any]] = {}
                    async for raw_frame in ws:
                        if self._stop_event.is_set() or sync_task.done():
                            break
                        if isinstance(raw_frame, bytes):
                            raw_frame = raw_frame.decode("utf-8", errors="ignore")
                        if "~h~" in raw_frame:
                            for part in raw_frame.split("~m~"):
                                if part.startswith("~h~"):
                                    await ws.send(f"~m~{len(part)}~m~{part}")
                        for obj in parse_tv_frames(raw_frame):
                            if obj.get("m") != "qsd":
                                continue
                            params = obj.get("p") or []
                            if len(params) < 2 or not isinstance(params[1], dict):
                                continue
                            tv_sym = str(params[1].get("n") or "").strip().upper()
                            vals = params[1].get("v")
                            if not tv_sym or not isinstance(vals, dict):
                                continue
                            merged = symbol_states.setdefault(tv_sym, {})
                            merged.update(vals)
                            if "lp" in vals:
                                for orig_sym in sorted(self._tv_to_origs.get(tv_sym, ())):
                                    await on_tick(orig_sym, dict(merged))
                        if self._stop_event.is_set():
                            break
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("TradingView 现货 WebSocket 连接异常，准备重连: %s", exc)
            finally:
                if sync_task and not sync_task.done():
                    sync_task.cancel()
                    try:
                        await sync_task
                    except (asyncio.CancelledError, Exception):
                        pass
                await self._close_ws()
            if self._stop_event.is_set():
                break
            await on_status("reconnecting")
            wait_sec = RECONNECT_BACKOFF_SECS[min(backoff_idx, len(RECONNECT_BACKOFF_SECS) - 1)]
            backoff_idx += 1
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=wait_sec)
            except asyncio.TimeoutError:
                continue
