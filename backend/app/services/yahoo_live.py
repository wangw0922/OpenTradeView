"""Yahoo Finance 实时 WebSocket Protobuf 流封装（含断线退避重连与子任务异常监控）。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from google.protobuf.json_format import MessageToDict
from websockets.asyncio.client import connect as async_ws_connect
from yfinance.pricing_pb2 import PricingData

from app.core.indicators import clean_float, clean_nonneg_float
from app.models import QuoteModel
from app.sessions import get_current_market_status

logger = logging.getLogger("openview.yahoo_live")
YAHOO_WS_URL = "wss://streamer.finance.yahoo.com/?version=2"
RECONNECT_BACKOFF_SECS = (2, 4, 8, 15, 30)


def decode_yahoo_pricing_message(base64_message: str) -> dict[str, Any] | None:
    if not base64_message or not isinstance(base64_message, str):
        return None
    try:
        pricing = PricingData()
        pricing.ParseFromString(base64.b64decode(base64_message))
        data = MessageToDict(pricing, preserving_proto_field_name=True)
        return data if isinstance(data, dict) else None
    except Exception as exc:
        logger.debug("Yahoo PricingData 解码失败: %s", exc)
        return None


def normalize_yahoo_tick(raw: dict[str, Any], prev_quote: QuoteModel | None = None) -> tuple[QuoteModel, int, float | None] | None:
    """将解码后的 Yahoo Tick 字典规整为 (QuoteModel, tick_ts, day_volume)。"""
    sym, price = str(raw.get("id") or "").strip().upper(), clean_float(raw.get("price"))
    if not sym or price is None or price <= 0:
        return None
    tick_ts = int(time.time())
    if (raw_time := raw.get("time")) is not None:
        try:
            ts_int = int(raw_time)
            cand = ts_int // 1000 if ts_int > 10**11 else ts_int
            if cand > 0:
                tick_ts = cand
        except (TypeError, ValueError):
            pass

    prev_close, change, change_pct = clean_float(raw.get("previous_close")), clean_float(raw.get("change")), clean_float(raw.get("change_percent"))
    if prev_close is None or prev_close <= 0:
        if change is not None and (price - change) > 0:
            prev_close = price - change
        elif prev_quote and prev_quote.prev_close and prev_quote.prev_close > 0:
            prev_close = float(prev_quote.prev_close)
    if prev_close is not None and prev_close > 0:
        change = (price - prev_close) if change is None else change
        change_pct = ((change / prev_close) * 100.0) if change_pct is None else change_pct

    status = get_current_market_status(sym, now_ts=tick_ts)
    return (
        QuoteModel(
            symbol=sym, name=str(raw.get("short_name") or (prev_quote.name if prev_quote else "") or sym),
            price=price, prev_close=prev_close, change=change, change_percent=change_pct,
            market_type=status["market_type"], session=status["session"], session_label=status["session_label"],
            currency=str(raw.get("currency") or (prev_quote.currency if prev_quote else "") or "USD"), updated_at=tick_ts,
        ),
        tick_ts,
        clean_nonneg_float(raw.get("day_volume")),
    )


class YahooLiveClient:
    """带自动重连与增量订阅同步的 Yahoo Finance WebSocket 客户端。"""

    def __init__(self, url: str = YAHOO_WS_URL, heartbeat_interval: float = 15.0, ws_connect: Callable[[str], Any] | None = None) -> None:
        self.url, self.heartbeat_interval, self._ws_connect = url, max(1.0, heartbeat_interval), ws_connect or async_ws_connect
        self._desired_symbols: set[str] = set()
        self._active_symbols: set[str] = set()
        self._sub_event, self._stop_event, self._ws = asyncio.Event(), asyncio.Event(), None
        self._loop: asyncio.AbstractEventLoop | None = None

    def set_subscriptions(self, symbols: set[str]) -> None:
        if (normalized := {s.strip().upper() for s in symbols if s and s.strip()}) != self._desired_symbols:
            self._desired_symbols = normalized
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

    async def _send_batched(self, ws: Any, action: str, symbols: list[str], chunk_size: int = 50) -> None:
        for i in range(0, len(symbols), chunk_size):
            await ws.send(json.dumps({action: symbols[i : i + chunk_size]}))

    async def _send_subscription_diff(self, ws: Any, desired: set[str]) -> None:
        if (to_remove := sorted(self._active_symbols - desired)):
            await self._send_batched(ws, "unsubscribe", to_remove)
        if (to_add := sorted(desired - self._active_symbols)):
            await self._send_batched(ws, "subscribe", to_add)
        self._active_symbols = set(desired)

    async def _heartbeat_and_sync_loop(self, ws: Any) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._sub_event.wait(), timeout=self.heartbeat_interval)
                self._sub_event.clear()
                if (desired := set(self._desired_symbols)) != self._active_symbols:
                    await self._send_subscription_diff(ws, desired)
            except asyncio.TimeoutError:
                try:
                    if (desired := set(self._desired_symbols)) != self._active_symbols:
                        await self._send_subscription_diff(ws, desired)
                    elif desired:
                        await self._send_batched(ws, "subscribe", sorted(desired))
                except Exception:
                    break
            except Exception:
                break

    async def _close_ws(self) -> None:
        ws, self._ws = self._ws, None
        self._active_symbols.clear()
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass

    async def stop(self) -> None:
        self._stop_event.set(); self._sub_event.set()
        await self._close_ws()

    async def run(self, on_raw_message: Callable[[dict[str, Any]], Awaitable[None]], on_status: Callable[[str], Awaitable[None]]) -> None:
        self._loop = asyncio.get_running_loop()
        backoff_idx = 0
        while not self._stop_event.is_set():
            if not self._desired_symbols:
                self._sub_event.clear()
                if not self._desired_symbols:
                    await self._sub_event.wait()
                continue
            sync_task: asyncio.Task[None] | None = None
            try:
                async with self._ws_connect(self.url) as ws:
                    self._ws, self._active_symbols = ws, set()
                    self._sub_event.clear(); backoff_idx = 0
                    if (initial := set(self._desired_symbols)):
                        await self._send_batched(ws, "subscribe", sorted(initial))
                        self._active_symbols = set(initial)
                    await on_status("live")
                    sync_task = asyncio.create_task(self._heartbeat_and_sync_loop(ws), name="openview-yahoo-ws-sync")
                    async for raw_frame in ws:
                        if self._stop_event.is_set() or sync_task.done():
                            if sync_task.done() and not sync_task.cancelled() and (exc := sync_task.exception()) is not None:
                                raise exc
                            break
                        if isinstance(raw_frame, bytes):
                            raw_frame = raw_frame.decode("utf-8", errors="ignore")
                        try:
                            envelope = json.loads(raw_frame)
                        except Exception:
                            continue
                        if isinstance(envelope, dict) and (encoded := envelope.get("message")) and (decoded := decode_yahoo_pricing_message(encoded)):
                            await on_raw_message(decoded)
                        if self._stop_event.is_set():
                            break
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Yahoo WebSocket 连接异常，准备重连: %s", exc)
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
