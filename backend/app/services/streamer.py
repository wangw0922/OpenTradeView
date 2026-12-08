"""实时报价与 K 线增量 WebSocket 广播服务（倒排索引 + 预编码并发扇出 + 有界缓存）。"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import date, datetime, timezone
from typing import Any

from fastapi import WebSocket

from app.config import settings
from app.core.cache import TTLCache
from app.core.timeframes import INTRADAY_INTERVAL_SECONDS
from app.db import get_db
from app.models import BarModel, QuoteModel
from app.providers.base import MarketDataProvider
from app.providers.overnight import (
    aggregate_overnight_bars,
    fetch_overnight_batch_raw,
    fetch_robinhood_quotes_batch,
)
from app.services.bar_store import BarStoreService
from app.services.okx_live import OkxLiveClient, normalize_okx_ticker
from app.services.tv_live import TvSpotLiveClient, normalize_tv_spot_tick
from app.services.yahoo_live import YahooLiveClient, normalize_yahoo_tick
from app.sessions import (
    classify_bar_session,
    classify_us_equity_session,
    get_current_market_status,
    is_crypto_symbol,
    is_tv_spot_symbol,
    is_us_equity_symbol,
)

logger = logging.getLogger("openview.streamer")
LIVE_RECORD_INTERVALS: tuple[str, ...] = ("1m", "2m", "3m", "5m", "10m", "15m", "30m", "1h")


def _seed_intraday_bar(symbol: str, interval: str, price: float, tick_ts: int, volume_delta: float = 0.0) -> BarModel | None:
    """无种子柱时按周期桶边界冷启动合成实时 K 线（支持 24/5 夜盘、盘前、大宗商品与加密货币）。"""
    step = INTRADAY_INTERVAL_SECONDS.get(interval)
    if step is None:
        return None
    bucket_ts = (tick_ts // step) * step
    session, trade_date = classify_bar_session(symbol, bucket_ts, interval=interval)
    return BarModel(ts=bucket_ts, open=price, high=price, low=price, close=price, volume=max(0.0, float(volume_delta)), session=session, trade_date=trade_date)


def _same_macro_period(prev_date: str, new_date: str, interval: str) -> bool:
    if not prev_date or prev_date == new_date:
        return True
    if interval == "1wk":
        try:
            return date.fromisoformat(prev_date).isocalendar()[:2] == date.fromisoformat(new_date).isocalendar()[:2]
        except ValueError:
            return prev_date == new_date
    return prev_date[:7] == new_date[:7] if interval == "1mo" else False


def apply_tick_to_bar(last_bar: BarModel | None, symbol: str, interval: str, price: float, tick_ts: int, volume_delta: float = 0.0) -> BarModel | None:
    """将实时成交 Tick 增量合成为当前周期最新 K 线（支持日/周/月跨期开新柱与美股 1h :30 网格对齐）。"""
    if last_bar is None:
        return None
    vol_inc = max(0.0, float(volume_delta))
    if interval in ("1d", "1wk", "1mo"):
        if tick_ts < last_bar.ts:
            return None
        session, trade_date = classify_bar_session(symbol, tick_ts, interval=interval)
        if _same_macro_period(last_bar.trade_date, trade_date, interval):
            return last_bar.model_copy(update={"high": max(last_bar.high, price), "low": min(last_bar.low, price), "close": price, "volume": last_bar.volume + vol_inc})
        new_ts = int(datetime.fromisoformat(trade_date).replace(tzinfo=timezone.utc).timestamp())
        return BarModel(ts=new_ts if new_ts > last_bar.ts else tick_ts, open=price, high=price, low=price, close=price, volume=vol_inc, session=session, trade_date=trade_date)

    step = INTRADAY_INTERVAL_SECONDS.get(interval)
    if step is None:
        return None
    # 美股 1h/高周期若基准落在 :30 网格，沿用 :30 相位偏移，防止与历史 :30 柱分叉
    offset = 1800 if (step >= 3600 and last_bar.ts % 3600 == 1800) else 0
    if offset == 0 and step <= 1800 and last_bar.ts % step != 0:
        last_bar = last_bar.model_copy(update={"ts": (last_bar.ts // step) * step})
    bucket_ts = ((tick_ts - offset) // step) * step + offset
    if bucket_ts < last_bar.ts:
        return None
    if bucket_ts == last_bar.ts:
        return last_bar.model_copy(update={"high": max(last_bar.high, price), "low": min(last_bar.low, price), "close": price, "volume": last_bar.volume + vol_inc})
    session, trade_date = classify_bar_session(symbol, bucket_ts, interval=interval)
    return BarModel(ts=bucket_ts, open=price, high=price, low=price, close=price, volume=vol_inc, session=session, trade_date=trade_date)


class QuoteStreamer:
    """管理 WebSocket 客户端订阅，优先 Yahoo 实时流，断线自动降级并发轮询。"""

    def __init__(
        self, provider: MarketDataProvider, bar_store: BarStoreService, poll_interval_sec: int = 5,
        enable_yahoo_ws: bool = False, bar_sync_interval_sec: int = 45, yahoo_client: YahooLiveClient | None = None,
        enable_okx_ws: bool = False, okx_client: OkxLiveClient | None = None,
        enable_tv_ws: bool = False, tv_client: TvSpotLiveClient | None = None,
        throttle_sec: float = 0.15, flush_interval_sec: float = 0.2, reconnect_grace_sec: float = 3.0,
        db_path: str | None = None, record_watchlist: bool = False, persist_interval_sec: float = 5.0,
    ) -> None:
        self.provider, self.bar_store = provider, bar_store
        self.poll_interval_sec = max(1, poll_interval_sec)
        self.enable_yahoo_ws = bool(enable_yahoo_ws or yahoo_client is not None)
        self.enable_okx_ws = bool(enable_okx_ws or okx_client is not None)
        self.enable_tv_ws = bool(enable_tv_ws or tv_client is not None)
        self.bar_sync_interval_sec, self.throttle_sec = max(10, bar_sync_interval_sec), max(0.0, throttle_sec)
        self.flush_interval_sec, self.reconnect_grace_sec = max(0.05, flush_interval_sec), max(0.0, reconnect_grace_sec)
        self.db_path = db_path or bar_store.db_path
        self.record_watchlist, self.persist_interval_sec = record_watchlist, max(0.2, persist_interval_sec)
        self._yahoo_client = yahoo_client if yahoo_client is not None else (YahooLiveClient() if self.enable_yahoo_ws else None)
        self._okx_client = okx_client if okx_client is not None else (OkxLiveClient() if self.enable_okx_ws else None)
        self._tv_client = tv_client if tv_client is not None else (TvSpotLiveClient() if self.enable_tv_ws else None)
        self._stream_mode: str = "live" if (self.enable_yahoo_ws or self.enable_okx_ws or self.enable_tv_ws) else "polling"
        self._reconnecting_since: float | None = None
        self._clients: dict[WebSocket, dict[str, Any]] = {}
        self._symbol_clients: dict[str, set[WebSocket]] = {}
        self._pair_clients: dict[tuple[str, str], set[WebSocket]] = {}
        self._watchlist_symbols: set[str] = set()
        self._latest_quotes: TTLCache[str, QuoteModel] = TTLCache(maxsize=1024, default_ttl=14400)
        self._latest_bars: TTLCache[tuple[str, str], BarModel] = TTLCache(maxsize=4096, default_ttl=14400)
        self._missing_bar_pairs: TTLCache[tuple[str, str], bool] = TTLCache(maxsize=1024, default_ttl=15)
        self._pending_persist: dict[tuple[str, str, int], BarModel] = {}
        self._last_day_volume: dict[str, tuple[str, float]] = {}
        self._last_sent_at: dict[str, float] = {}
        self._last_ws_tick_at: dict[str, float] = {}
        self._quote_cached_at: dict[str, float] = {}
        self._dirty_symbols: set[str] = set()
        self._loop_task = self._yahoo_task = self._okx_task = self._tv_task = self._flush_task = self._persist_task = None
        self._overnight_fb_task: asyncio.Task[None] | None = None
        self._non_us_fb_task: asyncio.Task[None] | None = None
        self._warmup_tasks: set[asyncio.Task[None]] = set()
        self._stop_event = asyncio.Event()

    def get_fresh_quote(self, symbol: str, max_age_sec: float = 30.0) -> QuoteModel | None:
        """读取仍处于新鲜有效期内的实时缓存报价，供 REST /api/quote 优先复用。"""
        sym = symbol.strip().upper()
        cached_at = self._quote_cached_at.get(sym)
        if cached_at is None or (time.monotonic() - cached_at) > max_age_sec:
            return None
        q = self._latest_quotes.get(sym)
        if q is None or q.price is None or q.prev_close is None or q.prev_close <= 0:
            return None
        return q

    def seed_quote(self, quote: QuoteModel) -> None:
        """将 REST 拉取的较新报价写入缓存，避免旧时间戳覆盖已有实时推送。"""
        sym = quote.symbol.strip().upper()
        cur = self._latest_quotes.get(sym)
        cached_at = self._quote_cached_at.get(sym, 0.0)
        if cur is None or (time.monotonic() - cached_at) > 30.0 or (quote.updated_at or 0) >= (cur.updated_at or 0):
            self._latest_quotes.set(sym, quote)
            self._quote_cached_at[sym] = time.monotonic()

    def _provider_label(self) -> str:
        if (self.enable_yahoo_ws or self.enable_okx_ws or self.enable_tv_ws) and self._stream_mode in ("live", "reconnecting"):
            if self.enable_yahoo_ws and self.enable_okx_ws:
                return "yahoo+okx_ws"
            if self.enable_okx_ws:
                return "okx_ws"
            if self.enable_yahoo_ws:
                return "yahoo_ws"
            return "tv_ws"
        return "polling"

    def _build_status_payload(self) -> dict[str, Any]:
        return {"type": "stream_status", "mode": self._stream_mode, "provider": self._provider_label(), "connected": True}

    def reload_watchlist_symbols(self) -> set[str]:
        """从自选表重载需后台实时录制的全部标的（股票/ETF/大宗商品/外汇/加密）。"""
        if not self.record_watchlist:
            return set()
        try:
            with get_db(self.db_path) as conn:
                rows = conn.execute("SELECT symbol FROM watchlist").fetchall()
            syms = {str(r["symbol"]).strip().upper() for r in rows if r["symbol"] and str(r["symbol"]).strip()}
        except Exception as exc:
            logger.debug("加载自选录制列表失败: %s", exc)
            return self._watchlist_symbols
        self._watchlist_symbols = syms
        self._sync_yahoo_subscriptions()
        return syms

    def start(self) -> None:
        self._stop_event.clear()
        if self.record_watchlist:
            self.reload_watchlist_symbols()
        if self._loop_task is None or self._loop_task.done():
            self._loop_task = asyncio.create_task(self._run_loop(), name="openview-streamer")
        if self.enable_yahoo_ws and self._yahoo_client is not None and (self._yahoo_task is None or self._yahoo_task.done()):
            self._yahoo_task = asyncio.create_task(self._yahoo_client.run(self._handle_yahoo_raw_message, self._handle_yahoo_status), name="openview-yahoo-live")
        if self.enable_okx_ws and self._okx_client is not None and (self._okx_task is None or self._okx_task.done()):
            self._okx_task = asyncio.create_task(self._okx_client.run(self._handle_okx_raw_tick, self._handle_yahoo_status), name="openview-okx-live")
        if self.enable_tv_ws and self._tv_client is not None and (self._tv_task is None or self._tv_task.done()):
            self._tv_task = asyncio.create_task(self._tv_client.run(self._handle_tv_raw_tick, self._handle_yahoo_status), name="openview-tv-live")
        if self.enable_yahoo_ws or self.enable_okx_ws or self.enable_tv_ws:
            if self._flush_task is None or self._flush_task.done():
                self._flush_task = asyncio.create_task(self._flush_loop(), name="openview-streamer-flush")
            if self._persist_task is None or self._persist_task.done():
                self._persist_task = asyncio.create_task(self._persist_loop(), name="openview-streamer-persist")

    async def stop(self) -> None:
        self._stop_event.set()
        if self._yahoo_client is not None:
            await self._yahoo_client.stop()
        if self._okx_client is not None:
            await self._okx_client.stop()
        if self._tv_client is not None:
            await self._tv_client.stop()
        for task in (
            self._loop_task,
            self._yahoo_task,
            self._okx_task,
            self._tv_task,
            self._flush_task,
            self._persist_task,
            self._overnight_fb_task,
            self._non_us_fb_task,
            *list(self._warmup_tasks),
        ):
            if task and not task.done():
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
        self._warmup_tasks.clear()
        await self.flush_persisted_bars()

    async def register(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients[ws] = {"symbols": set(), "active_panes": set()}
        await self._send_one(ws, self._build_status_payload())

    def _remove_client_indexes(self, ws: WebSocket, state: dict[str, Any]) -> None:
        for key, table in (("symbols", self._symbol_clients), ("active_panes", self._pair_clients)):
            for item in state.get(key, ()):
                if (bucket := table.get(item)) is not None:
                    bucket.discard(ws)
                    if not bucket:
                        table.pop(item, None)

    def unregister(self, ws: WebSocket) -> None:
        if (state := self._clients.pop(ws, None)):
            self._remove_client_indexes(ws, state)
        self._sync_yahoo_subscriptions()

    def _sync_yahoo_subscriptions(self) -> None:
        all_syms = set(self._symbol_clients.keys()) | self._watchlist_symbols
        if self.enable_okx_ws and self._okx_client is not None:
            okx_syms = {s for s in all_syms if is_crypto_symbol(s)}
            self._okx_client.set_subscriptions(okx_syms)
        else:
            okx_syms = set()
        if self.enable_tv_ws and self._tv_client is not None:
            tv_syms = {s for s in all_syms if is_tv_spot_symbol(s)}
            self._tv_client.set_subscriptions(tv_syms)
        else:
            tv_syms = set()
        yahoo_syms = all_syms - okx_syms - tv_syms
        if self.enable_yahoo_ws and self._yahoo_client is not None:
            self._yahoo_client.set_subscriptions(yahoo_syms)

    def _track_task(self, coro: Any, name: str) -> None:
        t = asyncio.create_task(coro, name=name)
        self._warmup_tasks.add(t)
        t.add_done_callback(self._warmup_tasks.discard)

    def _schedule_warmup(self, missing_symbols: list[str], missing_pairs: list[tuple[str, str]]) -> None:
        if not self._stop_event.is_set() and (missing_symbols or missing_pairs):
            try:
                if not asyncio.get_running_loop().is_closed():
                    self._track_task(self._fetch_and_broadcast(missing_symbols[:10], missing_pairs[:6], refresh_bars=False), "openview-streamer-warmup")
            except RuntimeError:
                pass

    def update_subscription(self, ws: WebSocket, symbols: list[str], active_symbol: str | None = None, interval: str | None = None, active_panes: list[tuple[str, str]] | None = None) -> None:
        state = self._clients.get(ws)
        if state is None:
            return
        self._remove_client_indexes(ws, state)
        norm_symbols = {s.strip().upper() for s in symbols if s and s.strip()}
        norm_active_sym = active_symbol.strip().upper() if active_symbol and active_symbol.strip() else None
        norm_interval = (interval or "5m").strip() or "5m"
        norm_panes: set[tuple[str, str]] = set()
        if active_panes:
            for s, iv in active_panes:
                if (sym_u := (s or "").strip().upper()):
                    norm_panes.add((sym_u, (iv or "5m").strip() or "5m"))
                    norm_symbols.add(sym_u)
        elif norm_active_sym:
            norm_panes.add((norm_active_sym, norm_interval))
        if norm_active_sym:
            norm_symbols.add(norm_active_sym)
        state["symbols"], state["active_panes"] = norm_symbols, norm_panes
        for sym in norm_symbols:
            self._symbol_clients.setdefault(sym, set()).add(ws)
        for pair in norm_panes:
            self._pair_clients.setdefault(pair, set()).add(ws)
        self._sync_yahoo_subscriptions()

        try:
            can_schedule = not asyncio.get_running_loop().is_closed()
        except RuntimeError:
            can_schedule = False
        missing_symbols: list[str] = []
        missing_pairs: list[tuple[str, str]] = []
        snapshots: list[dict[str, Any]] = []
        for sym in sorted(norm_symbols):
            if (q := self._latest_quotes.get(sym)) is not None:
                snapshots.append({"type": "quote", "data": q.model_dump()})
            else:
                missing_symbols.append(sym)
        for sym, iv in sorted(norm_panes):
            if (b := self._latest_bars.get((sym, iv))) is not None:
                snapshots.append({"type": "bar", "symbol": sym, "interval": iv, "bar": b.model_dump()})
            else:
                missing_pairs.append((sym, iv))
        if can_schedule and snapshots:
            async def _send_cached() -> None:
                for payload in snapshots:
                    if ws not in self._clients or not await self._send_one(ws, payload):
                        return
            self._track_task(_send_cached(), "openview-streamer-snapshot")
        if can_schedule and (missing_symbols or missing_pairs):
            self._schedule_warmup(missing_symbols, missing_pairs)

    async def _send_one(self, ws: WebSocket, payload: dict[str, Any], encoded: str | None = None) -> bool:
        try:
            if encoded is not None and hasattr(ws, "send_text"):
                await asyncio.wait_for(ws.send_text(encoded), timeout=2.0)
            else:
                await asyncio.wait_for(ws.send_json(payload), timeout=2.0)
            return True
        except Exception:
            return False

    async def _fanout(self, targets: list[WebSocket], payload: dict[str, Any]) -> None:
        if not targets:
            return
        encoded = json.dumps(payload, ensure_ascii=False)
        results = await asyncio.gather(*(self._send_one(ws, payload, encoded) for ws in targets))
        for ws, ok in zip(targets, results):
            if not ok:
                self.unregister(ws)

    async def broadcast_all(self, payload: dict[str, Any]) -> None:
        await self._fanout(list(self._clients.keys()), payload)

    async def _broadcast_symbol_update(self, sym: str, quote: QuoteModel | None, bars_to_send: dict[tuple[str, str], BarModel]) -> None:
        if not self._clients:
            return
        if quote is not None and (targets := list(self._symbol_clients.get(sym, ()))):
            await self._fanout(targets, {"type": "quote", "data": quote.model_dump()})
        for (b_sym, b_iv), bar in bars_to_send.items():
            if b_sym == sym and (pair_targets := list(self._pair_clients.get((b_sym, b_iv), ()))):
                await self._fanout(pair_targets, {"type": "bar", "symbol": b_sym, "interval": b_iv, "bar": bar.model_dump()})

    async def _set_mode(self, mode: str) -> None:
        if self._stream_mode != mode:
            self._stream_mode = mode
            await self.broadcast_all(self._build_status_payload())

    async def _handle_yahoo_status(self, status: str) -> None:
        if status == "live":
            self._reconnecting_since = None
            await self._set_mode("live")
        elif status == "reconnecting":
            if self._reconnecting_since is None:
                self._reconnecting_since = time.monotonic()
            if self._stream_mode == "live":
                await self._set_mode("reconnecting")

    async def _ingest_live_tick(self, quote: QuoteModel, tick_ts: int, volume_delta: float, prev_quote: QuoteModel | None = None) -> None:
        sym = quote.symbol
        if prev_quote and prev_quote.updated_at and tick_ts < prev_quote.updated_at:
            return
        if self._stream_mode != "live" or self._reconnecting_since is not None:
            self._reconnecting_since = None
            await self._set_mode("live")

        self._latest_quotes.set(sym, quote)
        self._quote_cached_at[sym] = time.monotonic()
        updated_bars: dict[tuple[str, str], BarModel] = {}
        active_ivs = {p_iv for p_sym, p_iv in list(self._pair_clients.keys()) if p_sym == sym}
        target_ivs = active_ivs | (set(LIVE_RECORD_INTERVALS) if (self.record_watchlist and sym in self._watchlist_symbols) else set())
        if quote.price is not None and target_ivs:
            for p_iv in sorted(target_ivs):
                has_client = p_iv in active_ivs
                seed_bar = self._latest_bars.get((sym, p_iv))
                if seed_bar is None and has_client and not self._missing_bar_pairs.get((sym, p_iv)):
                    try:
                        cached, _ = await asyncio.to_thread(self.bar_store.read_cached_bars, sym, p_iv, "eth", 1)
                        if cached:
                            seed_bar = cached[-1]
                            self._latest_bars.set((sym, p_iv), seed_bar)
                        else:
                            self._missing_bar_pairs.set((sym, p_iv), True)
                    except Exception:
                        self._missing_bar_pairs.set((sym, p_iv), True)
                next_bar = (
                    apply_tick_to_bar(seed_bar, sym, p_iv, quote.price, tick_ts, volume_delta)
                    if seed_bar is not None
                    else _seed_intraday_bar(sym, p_iv, quote.price, tick_ts, volume_delta)
                )
                if next_bar is None:
                    continue
                if seed_bar is not None and next_bar.ts > seed_bar.ts:
                    self._pending_persist.setdefault((sym, p_iv, seed_bar.ts), seed_bar)
                self._latest_bars.set((sym, p_iv), next_bar)
                self._pending_persist[(sym, p_iv, next_bar.ts)] = next_bar
                if has_client:
                    updated_bars[(sym, p_iv)] = next_bar

        now = time.monotonic()
        if self.throttle_sec <= 0 or (now - self._last_sent_at.get(sym, 0.0)) >= self.throttle_sec:
            self._dirty_symbols.discard(sym)
            self._last_sent_at[sym] = now
            await self._broadcast_symbol_update(sym, quote=quote, bars_to_send=updated_bars)
        else:
            self._dirty_symbols.add(sym)

    async def _handle_yahoo_raw_message(self, raw: dict[str, Any]) -> None:
        sym_hint = str(raw.get("id") or "").strip().upper()
        prev_quote = self._latest_quotes.get(sym_hint) if sym_hint else None
        normalized = normalize_yahoo_tick(raw, prev_quote=prev_quote)
        if normalized is None:
            return
        quote, tick_ts, day_volume = normalized
        sym = quote.symbol
        self._last_ws_tick_at[sym] = time.monotonic()
        volume_delta = 0.0
        if day_volume is not None:
            _, trade_date = classify_bar_session(sym, tick_ts, interval="1m")
            if (prev_rec := self._last_day_volume.get(sym)) is not None:
                prev_date, prev_vol = prev_rec
                volume_delta = (day_volume - prev_vol) if (prev_date == trade_date and day_volume >= prev_vol) else (day_volume if prev_date != trade_date else 0.0)
            self._last_day_volume[sym] = (trade_date, day_volume)
        await self._ingest_live_tick(quote, tick_ts, volume_delta, prev_quote=prev_quote)

    async def _handle_okx_raw_tick(self, orig_symbol: str, raw: dict[str, Any]) -> None:
        sym_hint = orig_symbol.strip().upper()
        prev_quote = self._latest_quotes.get(sym_hint) if sym_hint else None
        normalized = normalize_okx_ticker(raw, sym_hint, prev_quote=prev_quote)
        if normalized is None:
            return
        quote, tick_ts, vol_24h = normalized
        sym = quote.symbol
        volume_delta = 0.0
        if vol_24h is not None:
            if (prev_rec := self._last_day_volume.get(sym)) is not None and vol_24h >= prev_rec[1]:
                volume_delta = vol_24h - prev_rec[1]
            self._last_day_volume[sym] = ("okx_24h", vol_24h)
        await self._ingest_live_tick(quote, tick_ts, volume_delta, prev_quote=prev_quote)

    async def _handle_tv_raw_tick(self, orig_symbol: str, raw: dict[str, Any]) -> None:
        sym_hint = orig_symbol.strip().upper()
        prev_quote = self._latest_quotes.get(sym_hint) if sym_hint else None
        normalized = normalize_tv_spot_tick(raw, sym_hint, prev_quote=prev_quote)
        if normalized is None:
            return
        quote, tick_ts, _ = normalized
        self._last_ws_tick_at[quote.symbol] = time.monotonic()
        await self._ingest_live_tick(quote, tick_ts, 0.0, prev_quote=prev_quote)

    async def flush_persisted_bars(self) -> int:
        if not self._pending_persist:
            return 0
        snapshot = self._pending_persist
        self._pending_persist = {}
        entries = [(sym, iv, bar) for (sym, iv, _), bar in snapshot.items()]
        try:
            return await asyncio.to_thread(self.bar_store.save_live_bars_batch, entries)
        except Exception as exc:
            logger.debug("实时 K 线批量落库失败，稍后重试: %s", exc)
            for k, v in snapshot.items():
                self._pending_persist.setdefault(k, v)
            return 0

    def get_live_bars_overlay(self, symbol: str, interval: str) -> list[BarModel]:
        sym = symbol.strip().upper()
        merged: dict[int, BarModel] = {
            ts: b for (s, iv, ts), b in list(self._pending_persist.items()) if s == sym and iv == interval
        }
        if (latest := self._latest_bars.get((sym, interval))) is not None:
            merged[latest.ts] = latest
        return [merged[ts] for ts in sorted(merged)]

    async def _persist_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=self.persist_interval_sec)
                break
            except asyncio.TimeoutError:
                await self.flush_persisted_bars()

    async def _flush_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=self.flush_interval_sec)
                break
            except asyncio.TimeoutError:
                pass
            if not self._dirty_symbols:
                continue
            now = time.monotonic()
            for sym in [s for s in list(self._dirty_symbols) if (now - self._last_sent_at.get(s, 0.0)) >= self.throttle_sec]:
                self._dirty_symbols.discard(sym)
                self._last_sent_at[sym] = now
                bars_to_send = {pair: b for pair in list(self._pair_clients.keys()) if pair[0] == sym and (b := self._latest_bars.get(pair)) is not None}
                await self._broadcast_symbol_update(sym, quote=self._latest_quotes.get(sym), bars_to_send=bars_to_send)

    async def _fetch_and_broadcast(self, symbols: list[str], pairs: list[tuple[str, str]], *, refresh_bars: bool) -> None:
        sem = asyncio.Semaphore(4)

        async def _do_quote(sym: str) -> None:
            async with sem:
                try:
                    q = await self.provider.fetch_quote(sym)
                    self._latest_quotes.set(sym, q)
                    self._quote_cached_at[sym] = time.monotonic()
                    await self._broadcast_symbol_update(sym, quote=q, bars_to_send={})
                except Exception as exc:
                    logger.debug("报价拉取失败 %s: %s", sym, exc)

        async def _do_bar(sym: str, iv: str) -> None:
            async with sem:
                try:
                    resp = await self.bar_store.get_bars(sym, interval=iv, session_mode="eth", limit=2, refresh=refresh_bars)
                    if not resp.bars:
                        return
                    fetched_bar = resp.bars[-1]
                    cur_bar = self._latest_bars.get((sym, iv))
                    synced_quote: QuoteModel | None = None
                    if cur_bar is None or fetched_bar.ts >= cur_bar.ts:
                        self._latest_bars.set((sym, iv), fetched_bar)
                        self._missing_bar_pairs.delete((sym, iv))
                        now_mono = time.monotonic()
                        if fetched_bar.close > 0 and (now_mono - self._last_ws_tick_at.get(sym, 0.0)) >= 15.0:
                            cur_q = self._latest_quotes.get(sym)
                            if (
                                cur_q is not None
                                and cur_q.prev_close is not None
                                and cur_q.prev_close > 0
                                and fetched_bar.ts >= (cur_q.updated_at or 0)
                            ):
                                prev_close = float(cur_q.prev_close)
                                change = fetched_bar.close - prev_close
                                change_pct = (change / prev_close) * 100.0
                                cur_status = get_current_market_status(sym)
                                status = cur_status if cur_status["session"] == "closed" else get_current_market_status(sym, now_ts=fetched_bar.ts)
                                synced_quote = QuoteModel(
                                    symbol=sym,
                                    name=(cur_q.name if cur_q.name else sym),
                                    price=fetched_bar.close,
                                    prev_close=prev_close,
                                    change=change,
                                    change_percent=change_pct,
                                    market_type=status["market_type"],
                                    session=status["session"],
                                    session_label=status["session_label"],
                                    currency=(cur_q.currency if cur_q.currency else "USD"),
                                    updated_at=fetched_bar.ts,
                                )
                                self._latest_quotes.set(sym, synced_quote)
                                self._quote_cached_at[sym] = now_mono
                        await self._broadcast_symbol_update(sym, quote=synced_quote, bars_to_send={(sym, iv): fetched_bar})
                except Exception as exc:
                    logger.debug("K 线拉取失败 %s %s: %s", sym, iv, exc)

        if (tasks := [_do_quote(s) for s in symbols] + [_do_bar(s, iv) for s, iv in pairs]):
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _sync_bars_once(self) -> None:
        if self._clients:
            missing_q = [
                s
                for s in sorted(self._symbol_clients.keys())
                if (q := self._latest_quotes.get(s)) is None or q.prev_close is None
            ][:30]
            await self._fetch_and_broadcast(missing_q, list(self._pair_clients.keys())[:8], refresh_bars=True)

    async def _tick_once(self) -> None:
        if self._clients and self._symbol_clients:
            await self._fetch_and_broadcast(list(self._symbol_clients.keys())[:20], list(self._pair_clients.keys())[:6], refresh_bars=True)

    async def _poll_silent_overnight_symbols(self, *, include_watchlist: bool = False) -> None:
        """在美股夜盘期间，为 Yahoo WS 未推流的美股标的（活跃图表 + 自选全量）提供 Robinhood 15s 实时推送与基准修正。"""
        if not self.enable_yahoo_ws or not settings.openview_enable_overnight_backfill or not self._clients:
            return
        now_sec = int(time.time())
        if classify_us_equity_session(now_sec)[0] != "overnight":
            return
        now_mono = time.monotonic()
        active_us = {sym for sym, _iv in list(self._pair_clients.keys()) if is_us_equity_symbol(sym)}
        silent_active = sorted(s for s in active_us if (now_mono - self._last_ws_tick_at.get(s, 0.0)) >= 12.0)[:8]
        silent_watchlist: list[str] = []
        if include_watchlist:
            silent_watchlist = sorted(
                s
                for s in list(self._symbol_clients.keys())
                if is_us_equity_symbol(s) and s not in active_us and (now_mono - self._last_ws_tick_at.get(s, 0.0)) >= 12.0
            )
        target_syms = list(dict.fromkeys([*silent_active, *silent_watchlist]))
        if not target_syms:
            return
        try:
            raw_map = await fetch_overnight_batch_raw(target_syms, rh_interval="15second", span="hour", chunk_size=25)
        except Exception as exc:
            logger.debug("夜盘静默标的兜底拉取失败: %s", exc)
            return

        active_ov_syms = [sym for sym, raw_15s in raw_map.items() if raw_15s and (now_sec - raw_15s[-1].ts) <= 600]
        rh_quotes: dict[str, dict[str, Any]] = {}
        if active_ov_syms:
            try:
                rh_quotes = await fetch_robinhood_quotes_batch(active_ov_syms)
            except Exception:
                rh_quotes = {}

        active_set = set(silent_active)
        persist_entries: list[tuple[str, str, BarModel]] = []
        for sym in active_ov_syms:
            raw_15s = raw_map[sym]
            latest = raw_15s[-1]
            prev_q = self._latest_quotes.get(sym)
            rh_reg_close = (rh_quotes.get(sym) or {}).get("last_trade_price")
            if rh_reg_close is not None and float(rh_reg_close) > 0:
                prev_close: float | None = float(rh_reg_close)
            elif prev_q and prev_q.prev_close and prev_q.prev_close > 0:
                prev_close = float(prev_q.prev_close)
            else:
                prev_close = None
            change = (latest.close - prev_close) if prev_close else None
            change_pct = ((change / prev_close) * 100.0) if (change is not None and prev_close) else None
            status = get_current_market_status(sym, now_ts=latest.ts)
            quote = QuoteModel(
                symbol=sym,
                name=(prev_q.name if prev_q and prev_q.name else sym),
                price=latest.close,
                prev_close=prev_close,
                change=change,
                change_percent=change_pct,
                market_type=status["market_type"],
                session=status["session"],
                session_label=status["session_label"],
                currency=(prev_q.currency if prev_q and prev_q.currency else "USD"),
                updated_at=latest.ts,
            )
            self._latest_quotes.set(sym, quote)
            self._quote_cached_at[sym] = now_mono

            bars_to_send: dict[tuple[str, str], BarModel] = {}
            if sym in active_set:
                target_ivs = {p_iv for p_sym, p_iv in list(self._pair_clients.keys()) if p_sym == sym} | {"1m"}
                for p_iv in sorted(target_ivs):
                    step = INTRADAY_INTERVAL_SECONDS.get(p_iv)
                    if step is None:
                        continue
                    offset = 0
                    if step >= 3600:
                        cached_seed = self._latest_bars.get((sym, p_iv))
                        if cached_seed and cached_seed.ts % 3600 == 1800:
                            offset = 1800
                    agg_bars = aggregate_overnight_bars(raw_15s, step, offset=offset)
                    if not agg_bars:
                        continue
                    for ab in agg_bars:
                        persist_entries.append((sym, p_iv, ab))
                    newest_bar = agg_bars[-1]
                    self._latest_bars.set((sym, p_iv), newest_bar)
                    self._missing_bar_pairs.delete((sym, p_iv))
                    if (sym, p_iv) in self._pair_clients:
                        bars_to_send[(sym, p_iv)] = newest_bar

            await self._broadcast_symbol_update(sym, quote=quote, bars_to_send=bars_to_send)

        if persist_entries:
            try:
                await asyncio.to_thread(self.bar_store.save_overnight_bars_batch, persist_entries)
            except Exception as exc:
                logger.debug("夜盘实时兜底柱落库跳过: %s", exc)

    async def _poll_silent_us_session_symbols(self, *, include_watchlist: bool = False) -> None:
        """在美股盘前/盘中/盘后期间，为 Yahoo WS 未推流的静默美股标的提供报价与活跃图表柱兜底轮询。"""
        if not self.enable_yahoo_ws or not self._clients:
            return
        now_sec = int(time.time())
        if classify_us_equity_session(now_sec)[0] not in ("pre", "regular", "post"):
            return
        now_mono = time.monotonic()
        active_pairs_by_sym: dict[str, list[str]] = {}
        for p_sym, p_iv in list(self._pair_clients.keys()):
            if is_us_equity_symbol(p_sym):
                active_pairs_by_sym.setdefault(p_sym, []).append(p_iv)
        silent_active = sorted(s for s in active_pairs_by_sym if (now_mono - self._last_ws_tick_at.get(s, 0.0)) >= 15.0)[:8]
        silent_watchlist: list[str] = []
        if include_watchlist:
            candidates = [
                s
                for s in list(self._symbol_clients.keys())
                if is_us_equity_symbol(s)
                and s not in active_pairs_by_sym
                and (now_mono - self._last_ws_tick_at.get(s, 0.0)) >= 20.0
                and (now_mono - self._quote_cached_at.get(s, 0.0)) >= 20.0
            ]
            candidates.sort(key=lambda s: (self._quote_cached_at.get(s, 0.0), s))
            silent_watchlist = candidates[:20]
        target_syms = list(dict.fromkeys([*silent_active, *silent_watchlist]))
        if not target_syms:
            return

        sem = asyncio.Semaphore(5)
        active_set = set(silent_active)

        async def _refresh_us_one(sym: str) -> None:
            async with sem:
                try:
                    q = await self.provider.fetch_quote(sym)
                except Exception:
                    return
                if q.price is None or q.price <= 0:
                    return
                cur_q = self._latest_quotes.get(sym)
                if (
                    cur_q is not None
                    and cur_q.prev_close is not None
                    and cur_q.prev_close > 0
                    and cur_q.updated_at
                    and q.updated_at
                    and q.updated_at < cur_q.updated_at
                ):
                    return
                tick_ts = int(q.updated_at or time.time())
                self._latest_quotes.set(sym, q)
                self._quote_cached_at[sym] = time.monotonic()

                bars_to_send: dict[tuple[str, str], BarModel] = {}
                if sym in active_set:
                    for iv in active_pairs_by_sym.get(sym, ()):
                        seed_bar = self._latest_bars.get((sym, iv))
                        next_bar = (
                            apply_tick_to_bar(seed_bar, sym, iv, q.price, tick_ts, 0.0)
                            if seed_bar is not None
                            else _seed_intraday_bar(sym, iv, q.price, tick_ts, 0.0)
                        )
                        if next_bar is not None:
                            self._latest_bars.set((sym, iv), next_bar)
                            self._pending_persist[(sym, iv, next_bar.ts)] = next_bar
                            bars_to_send[(sym, iv)] = next_bar
                await self._broadcast_symbol_update(sym, quote=q, bars_to_send=bars_to_send)

        await asyncio.gather(*(_refresh_us_one(s) for s in target_syms), return_exceptions=True)

    async def _poll_silent_us_symbols(self, *, include_watchlist: bool = False) -> None:
        """按当前美股时段分派夜盘（Robinhood 15s）或盘前/盘中/盘后（Yahoo v8）静默美股轮询。"""
        sess = classify_us_equity_session(int(time.time()))[0]
        if sess == "overnight":
            await self._poll_silent_overnight_symbols(include_watchlist=include_watchlist)
        elif sess in ("pre", "regular", "post"):
            await self._poll_silent_us_session_symbols(include_watchlist=include_watchlist)

    async def _poll_silent_non_us_symbols(self) -> None:
        """每 15s 刷新未获 WS 推流的非美股/非加密标的（COMEX 期货、外汇、开市指数与亚太），休市跳过并公平轮转。"""
        if not (self.enable_yahoo_ws or self.enable_okx_ws or self.enable_tv_ws) or not self._clients:
            return
        now_mono = time.monotonic()
        now_sec = int(time.time())
        active_pairs_by_sym: dict[str, list[str]] = {}
        for p_sym, p_iv in list(self._pair_clients.keys()):
            active_pairs_by_sym.setdefault(p_sym, []).append(p_iv)
        active_syms = set(active_pairs_by_sym.keys())

        candidates: list[str] = []
        for s in list(self._symbol_clients.keys()):
            if is_crypto_symbol(s) or is_us_equity_symbol(s):
                continue
            if (now_mono - self._last_ws_tick_at.get(s, 0.0)) < 15.0:
                continue
            if get_current_market_status(s, now_ts=now_sec)["session"] == "closed":
                cur_q = self._latest_quotes.get(s)
                if cur_q is not None and cur_q.price is not None and cur_q.prev_close is not None and cur_q.session == "closed":
                    continue
            candidates.append(s)

        candidates.sort(key=lambda s: (0 if s in active_syms else 1, self._quote_cached_at.get(s, 0.0), s))
        silent_syms = candidates[:25]
        if not silent_syms:
            return

        sem = asyncio.Semaphore(6)

        async def _refresh_one(sym: str) -> None:
            async with sem:
                try:
                    q = await self.provider.fetch_quote(sym)
                except Exception:
                    return
                if q.price is None or q.price <= 0:
                    return
                cur_q = self._latest_quotes.get(sym)
                if (
                    cur_q is not None
                    and cur_q.prev_close is not None
                    and cur_q.prev_close > 0
                    and cur_q.updated_at
                    and q.updated_at
                    and q.updated_at < cur_q.updated_at
                    and cur_q.session == q.session
                ):
                    return
                tick_ts = int(q.updated_at or time.time())
                self._latest_quotes.set(sym, q)
                self._quote_cached_at[sym] = time.monotonic()

                bars_to_send: dict[tuple[str, str], BarModel] = {}
                for iv in active_pairs_by_sym.get(sym, ()):
                    seed_bar = self._latest_bars.get((sym, iv))
                    next_bar = (
                        apply_tick_to_bar(seed_bar, sym, iv, q.price, tick_ts, 0.0)
                        if seed_bar is not None
                        else _seed_intraday_bar(sym, iv, q.price, tick_ts, 0.0)
                    )
                    if next_bar is not None:
                        self._latest_bars.set((sym, iv), next_bar)
                        self._pending_persist[(sym, iv, next_bar.ts)] = next_bar
                        bars_to_send[(sym, iv)] = next_bar
                await self._broadcast_symbol_update(sym, quote=q, bars_to_send=bars_to_send)

        await asyncio.gather(*(_refresh_one(s) for s in silent_syms), return_exceptions=True)

    async def _run_loop(self) -> None:
        now_init = time.monotonic()
        last_bar_sync = last_wl_reload = now_init
        last_overnight_fb = last_wl_overnight = last_non_us_fb = now_init
        while not self._stop_event.is_set():
            try:
                now = time.monotonic()
                if self.record_watchlist and (now - last_wl_reload) >= 60.0:
                    await asyncio.to_thread(self.reload_watchlist_symbols)
                    last_wl_reload = now
                if self.enable_yahoo_ws or self.enable_okx_ws or self.enable_tv_ws:
                    if self._reconnecting_since is not None and (now - self._reconnecting_since) >= self.reconnect_grace_sec:
                        await self._set_mode("polling")
                        await self._tick_once()
                        wait_timeout = self.poll_interval_sec
                    elif self._stream_mode == "live":
                        if (now - last_bar_sync) >= self.bar_sync_interval_sec:
                            await self._sync_bars_once()
                            last_bar_sync = time.monotonic()
                        if (now - last_overnight_fb) >= 10.0 and (self._overnight_fb_task is None or self._overnight_fb_task.done()):
                            inc_wl = (now - last_wl_overnight) >= 15.0
                            self._overnight_fb_task = asyncio.create_task(
                                self._poll_silent_us_symbols(include_watchlist=inc_wl),
                                name="openview-streamer-us-fb",
                            )
                            last_overnight_fb = time.monotonic()
                            if inc_wl:
                                last_wl_overnight = last_overnight_fb
                        if (now - last_non_us_fb) >= 15.0 and (self._non_us_fb_task is None or self._non_us_fb_task.done()):
                            self._non_us_fb_task = asyncio.create_task(
                                self._poll_silent_non_us_symbols(),
                                name="openview-streamer-non-us-fb",
                            )
                            last_non_us_fb = time.monotonic()
                        wait_timeout = min(self.poll_interval_sec, 0.5 if self._reconnecting_since is not None else 2.0)
                    else:
                        wait_timeout = 1
                else:
                    await self._set_mode("polling")
                    await self._tick_once()
                    wait_timeout = self.poll_interval_sec
            except Exception as exc:
                logger.debug("WebSocket 广播循环异常: %s", exc)
                wait_timeout = self.poll_interval_sec
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=wait_timeout)
            except asyncio.TimeoutError:
                continue
