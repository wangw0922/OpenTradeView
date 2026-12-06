"""SQLite 本地 K 线持久化缓存、O(1) 元数据表、热页缓存与保留期清理服务。"""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from typing import Literal

import numpy as np

from app.core.cache import TTLCache
from app.core.timeframes import (
    INCREMENTAL_PERIOD_MAP,
    RETENTION_DAYS_BY_INTERVAL,
    TTL_BY_INTERVAL,
    interval_to_seconds,
)
from app.db import get_db
from app.models import BarModel, BarsResponse
from app.providers.base import MarketDataProvider
from app.sessions import detect_market_type, is_us_equity_symbol


def _is_us_rth_filterable(symbol: str, interval: str) -> bool:
    return interval not in ("1d", "1wk", "1mo") and is_us_equity_symbol(symbol)


class BarStoreService:
    """负责本地 SQLite K 线读写、单标的并发锁防重、历史分页与热页缓存。"""

    def __init__(self, provider: MarketDataProvider, db_path: str | None = None) -> None:
        self.provider = provider
        self.db_path = db_path
        self._locks: OrderedDict[str, asyncio.Lock] = OrderedDict()
        self._backfilled_keys: set[tuple[str, str]] = set()
        self._page_cache: TTLCache[tuple[str, str, str, int, int | None], tuple[list[BarModel], int, bool]] = TTLCache(
            maxsize=256, default_ttl=15.0
        )

    def _get_lock(self, key: str) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
            while len(self._locks) > 512:
                k, lk = next(iter(self._locks.items()))
                if lk.locked():
                    break
                self._locks.pop(k)
        else:
            self._locks.move_to_end(key)
        return lock

    def _invalidate_symbol_pages(self, sym: str, interval: str) -> None:
        for k in [k for k in list(self._page_cache._data.keys()) if k[0] == sym and k[1] == interval]:
            self._page_cache.delete(k)

    def save_bars(self, symbol: str, interval: str, bars: list[BarModel]) -> int:
        if not bars:
            return 0
        sym = symbol.strip().upper()
        now_ts = int(time.time())
        rows = [(sym, interval, b.ts, b.open, b.high, b.low, b.close, b.volume, b.session, b.trade_date, now_ts) for b in bars]
        with get_db(self.db_path, write=True) as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO bars (symbol, interval, ts, open, high, low, close, volume, session, trade_date, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rows,
            )
            conn.execute(
                "INSERT INTO bar_sync_meta (symbol, interval, last_updated, backfilled) VALUES (?, ?, ?, 0) "
                "ON CONFLICT(symbol, interval) DO UPDATE SET last_updated = excluded.last_updated",
                (sym, interval, now_ts),
            )
        self._invalidate_symbol_pages(sym, interval)
        return len(rows)

    def _upsert_bars_batch(self, entries: list[tuple[str, str, BarModel]], on_conflict_sql: str) -> int:
        if not entries:
            return 0
        now_ts = int(time.time())
        dedup: dict[tuple[str, str, int], tuple[str, str, BarModel]] = {}
        for sym, iv, bar in entries:
            clean_sym = sym.strip().upper()
            dedup[(clean_sym, iv, bar.ts)] = (clean_sym, iv, bar)
        rows = [
            (s, iv, b.ts, b.open, b.high, b.low, b.close, b.volume, b.session, b.trade_date, now_ts)
            for s, iv, b in dedup.values()
        ]
        with get_db(self.db_path, write=True) as conn:
            conn.executemany(
                "INSERT INTO bars (symbol, interval, ts, open, high, low, close, volume, session, trade_date, updated_at) "
                f"VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) {on_conflict_sql}",
                rows,
            )
        for sym, iv in {(s, iv) for s, iv, _ in dedup.values()}:
            self._invalidate_symbol_pages(sym, iv)
        return len(rows)

    def save_live_bars_batch(self, entries: list[tuple[str, str, BarModel]]) -> int:
        """批量增量持久化实时合成 K 线，保留既有 open 与区间极值且不覆写 bar_sync_meta。"""
        return self._upsert_bars_batch(
            entries,
            on_conflict_sql=(
                "ON CONFLICT(symbol, interval, ts) DO UPDATE SET "
                "high = MAX(bars.high, excluded.high), low = MIN(bars.low, excluded.low), "
                "close = excluded.close, volume = MAX(bars.volume, excluded.volume), updated_at = excluded.updated_at"
            ),
        )

    def save_overnight_bars_batch(self, entries: list[tuple[str, str, BarModel]]) -> int:
        """批量写入夜盘回补 K 线；已存在实时柱保留原 open/close 并补齐高低极值与成交量。"""
        return self._upsert_bars_batch(
            entries,
            on_conflict_sql=(
                "ON CONFLICT(symbol, interval, ts) DO UPDATE SET "
                "high = MAX(bars.high, excluded.high), low = MIN(bars.low, excluded.low), "
                "volume = MAX(bars.volume, excluded.volume), session = excluded.session, updated_at = excluded.updated_at"
            ),
        )

    def _set_backfilled(self, symbol: str, interval: str) -> None:
        key = (symbol, interval)
        self._backfilled_keys.add(key)
        if len(self._backfilled_keys) > 2048:
            self._backfilled_keys.clear()
        with get_db(self.db_path, write=True) as conn:
            conn.execute(
                "INSERT INTO bar_sync_meta (symbol, interval, last_updated, backfilled) VALUES (?, ?, 0, 1) "
                "ON CONFLICT(symbol, interval) DO UPDATE SET backfilled = 1",
                key,
            )

    def _is_backfilled(self, symbol: str, interval: str) -> bool:
        key = (symbol, interval)
        if key in self._backfilled_keys:
            return True
        with get_db(self.db_path) as conn:
            row = conn.execute("SELECT backfilled FROM bar_sync_meta WHERE symbol = ? AND interval = ?", key).fetchone()
        if row and row["backfilled"]:
            self._backfilled_keys.add(key)
            return True
        return False

    def prune_old_bars(self, now_ts: int | None = None) -> int:
        ref_ts = int(now_ts if now_ts is not None else time.time())
        total_deleted = 0
        with get_db(self.db_path, write=True) as conn:
            for interval, days in RETENTION_DAYS_BY_INTERVAL.items():
                if days is not None:
                    cur = conn.execute("DELETE FROM bars WHERE interval = ? AND ts < ?", (interval, ref_ts - days * 86400))
                    if cur.rowcount and cur.rowcount > 0:
                        total_deleted += int(cur.rowcount)
        if total_deleted > 0:
            self._page_cache.clear()
        return total_deleted

    def read_cached_page(
        self,
        symbol: str,
        interval: str,
        session_mode: Literal["eth", "rth"] = "eth",
        limit: int = 800,
        before_ts: int | None = None,
    ) -> tuple[list[BarModel], int, bool]:
        sym = symbol.strip().upper()
        cache_key = (sym, interval, session_mode, limit, before_ts)
        if (hit := self._page_cache.get(cache_key)) is not None:
            return hit

        clauses = ["symbol = ?", "interval = ?"]
        params: list[object] = [sym, interval]
        if session_mode == "rth" and _is_us_rth_filterable(sym, interval):
            clauses.append("session = 'regular'")
        if before_ts is not None:
            clauses.append("ts < ?")
            params.append(int(before_ts))

        with get_db(self.db_path) as conn:
            meta_row = conn.execute("SELECT last_updated FROM bar_sync_meta WHERE symbol = ? AND interval = ?", (sym, interval)).fetchone()
            last_updated = int(meta_row["last_updated"]) if meta_row and meta_row["last_updated"] else 0
            rows = conn.execute(
                f"SELECT ts, open, high, low, close, volume, session, trade_date FROM bars WHERE {' AND '.join(clauses)} ORDER BY ts DESC LIMIT ?",
                (*params, limit + 1),
            ).fetchall()

        has_more_local = len(rows) > limit
        bars = [
            BarModel(ts=r[0], open=r[1], high=r[2], low=r[3], close=r[4], volume=r[5], session=r[6], trade_date=r[7])
            for r in reversed(rows[:limit])
        ]
        res = (bars, last_updated, has_more_local)
        self._page_cache.set(cache_key, res)
        return res

    def read_cached_bars(
        self,
        symbol: str,
        interval: str,
        session_mode: Literal["eth", "rth"] = "eth",
        limit: int = 800,
    ) -> tuple[list[BarModel], int]:
        bars, last_updated, _ = self.read_cached_page(symbol=symbol, interval=interval, session_mode=session_mode, limit=limit)
        return bars, last_updated

    def read_cached_range(
        self,
        symbol: str,
        interval: str,
        start_ts: int,
        end_ts: int,
        session_mode: Literal["eth", "rth"] = "eth",
        max_bars: int = 12000,
    ) -> list[BarModel]:
        """按起止时间从本地 SQLite 缓存升序读取 K 线区间。"""
        sym = symbol.strip().upper()
        clauses = ["symbol = ?", "interval = ?", "ts >= ?", "ts <= ?"]
        params: list[object] = [sym, interval, int(start_ts), int(end_ts)]
        if session_mode == "rth" and _is_us_rth_filterable(sym, interval):
            clauses.append("session = 'regular'")
        with get_db(self.db_path) as conn:
            rows = conn.execute(
                f"SELECT ts, open, high, low, close, volume, session, trade_date FROM bars WHERE {' AND '.join(clauses)} ORDER BY ts ASC LIMIT ?",
                (*params, max(1, int(max_bars))),
            ).fetchall()
        return [
            BarModel(ts=r[0], open=r[1], high=r[2], low=r[3], close=r[4], volume=r[5], session=r[6], trade_date=r[7])
            for r in rows
        ]

    async def get_bars_in_range(
        self,
        symbol: str,
        interval: str,
        start_ts: int,
        end_ts: int,
        *,
        warmup_bars: int = 60,
        session_mode: Literal["eth", "rth"] = "eth",
        max_pages: int = 35,
    ) -> list[BarModel]:
        """优先复用本地 SQLite 缓存读取指定时间段及前置预热 K 线，缺口时向数据源分页补拉。"""
        sym = symbol.strip().upper()
        step_sec = max(60, interval_to_seconds(interval))
        warmup_start_ts = max(0, int(start_ts) - max(0, int(warmup_bars)) * step_sec)
        eff_end_ts = min(int(end_ts), int(time.time()))
        if eff_end_ts <= int(start_ts):
            return []

        is_crypto = detect_market_type(sym) == "crypto"

        def _needs_fetch(rows: list[BarModel]) -> bool:
            if not rows:
                return True
            if rows[0].ts > warmup_start_ts + step_sec * 3:
                return True
            if rows[-1].ts < eff_end_ts - step_sec * 2:
                return True
            if is_crypto:
                expected = max(1, (eff_end_ts - warmup_start_ts) // step_sec)
                if expected <= max_pages * 100 and len(rows) < int(expected * 0.7):
                    return True
            return False

        cached = await asyncio.to_thread(
            self.read_cached_range, sym, interval, warmup_start_ts, eff_end_ts, session_mode
        )
        if _needs_fetch(cached):
            async with self._get_lock(f"{sym}:{interval}:range"):
                cached = await asyncio.to_thread(
                    self.read_cached_range, sym, interval, warmup_start_ts, eff_end_ts, session_mode
                )
                if _needs_fetch(cached):
                    try:
                        fetched = await self.provider.fetch_bars_range(
                            sym, interval, warmup_start_ts, eff_end_ts, max_pages=max_pages
                        )
                        if fetched:
                            await asyncio.to_thread(self.save_bars, sym, interval, fetched)
                            cached = await asyncio.to_thread(
                                self.read_cached_range, sym, interval, warmup_start_ts, eff_end_ts, session_mode
                            )
                    except Exception:
                        if not cached:
                            raise
        return cached

    def read_ohlcv_arrays(
        self,
        symbol: str,
        interval: str,
        start_ts: int | None = None,
        end_ts: int | None = None,
        session_mode: Literal["eth", "rth"] = "eth",
    ) -> dict[str, np.ndarray]:
        """直接从 SQLite 批量读取 K 线并转为 NumPy 数组，用于百万级快速向量化回测。"""
        sym = symbol.strip().upper()
        clauses = ["symbol = ?", "interval = ?"]
        params: list[object] = [sym, interval]
        if start_ts is not None:
            clauses.append("ts >= ?")
            params.append(int(start_ts))
        if end_ts is not None:
            clauses.append("ts <= ?")
            params.append(int(end_ts))
        if session_mode == "rth" and _is_us_rth_filterable(sym, interval):
            clauses.append("session = 'regular'")
        with get_db(self.db_path) as conn:
            rows = conn.execute(
                f"SELECT ts, open, high, low, close, volume FROM bars WHERE {' AND '.join(clauses)} ORDER BY ts ASC",
                tuple(params),
            ).fetchall()
        if not rows:
            return {
                "ts": np.empty(0, dtype=np.int64),
                "open": np.empty(0, dtype=np.float64),
                "high": np.empty(0, dtype=np.float64),
                "low": np.empty(0, dtype=np.float64),
                "close": np.empty(0, dtype=np.float64),
                "volume": np.empty(0, dtype=np.float64),
            }
        mat = np.asarray(rows, dtype=np.float64)
        return {
            "ts": mat[:, 0].astype(np.int64),
            "open": mat[:, 1],
            "high": mat[:, 2],
            "low": mat[:, 3],
            "close": mat[:, 4],
            "volume": mat[:, 5],
        }

    def get_range_coverage(self, symbol: str, interval: str) -> tuple[int | None, int | None, int]:
        """查询指定品种与周期在本地 SQLite 中的最早时间、最晚时间与总根数。"""
        sym = symbol.strip().upper()
        with get_db(self.db_path) as conn:
            row = conn.execute(
                "SELECT MIN(ts) AS min_ts, MAX(ts) AS max_ts, COUNT(*) AS cnt FROM bars WHERE symbol = ? AND interval = ?",
                (sym, interval),
            ).fetchone()
        if not row or not row["cnt"]:
            return None, None, 0
        return int(row["min_ts"]), int(row["max_ts"]), int(row["cnt"])

    def save_funding_rates(self, symbol: str, rates: list[tuple[int, float]]) -> int:
        """批量保存永续合约 8 小时历史资金费率到本地 SQLite。"""
        if not rates:
            return 0
        sym = symbol.strip().upper()
        rows = [(sym, int(ts), float(rate)) for ts, rate in rates]
        with get_db(self.db_path, write=True) as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO quant_funding_rates (symbol, ts, funding_rate) VALUES (?, ?, ?)",
                rows,
            )
        return len(rows)

    def read_funding_rates(
        self,
        symbol: str,
        start_ts: int | None = None,
        end_ts: int | None = None,
    ) -> dict[int, float]:
        """读取指定品种的本地历史资金费率字典 {ts_sec: rate}。"""
        sym = symbol.strip().upper()
        clauses = ["symbol = ?"]
        params: list[object] = [sym]
        if start_ts is not None:
            clauses.append("ts >= ?")
            params.append(int(start_ts))
        if end_ts is not None:
            clauses.append("ts <= ?")
            params.append(int(end_ts))
        with get_db(self.db_path) as conn:
            rows = conn.execute(
                f"SELECT ts, funding_rate FROM quant_funding_rates WHERE {' AND '.join(clauses)} ORDER BY ts ASC",
                tuple(params),
            ).fetchall()
        return {int(r[0]): float(r[1]) for r in rows}

    def get_funding_count(self, symbol: str) -> int:
        sym = symbol.strip().upper()
        with get_db(self.db_path) as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM quant_funding_rates WHERE symbol = ?",
                (sym,),
            ).fetchone()
        return int(row["cnt"]) if row and row["cnt"] else 0

    async def get_bars(
        self,
        symbol: str,
        interval: str = "5m",
        session_mode: Literal["eth", "rth"] = "eth",
        limit: int = 800,
        before_ts: int | None = None,
        refresh: bool = False,
    ) -> BarsResponse:
        sym = symbol.strip().upper()
        market_type = detect_market_type(sym)

        if before_ts is not None:
            cached_bars, _, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, before_ts)
            cache_hit = True
            if len(cached_bars) < limit and not self._is_backfilled(sym, interval):
                async with self._get_lock(f"{sym}:{interval}:deep"):
                    cached_bars, _, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, before_ts)
                    if len(cached_bars) < limit and not self._is_backfilled(sym, interval):
                        try:
                            if (fetched := await self.provider.fetch_bars_deep_history(sym, interval)):
                                await asyncio.to_thread(self.save_bars, sym, interval, fetched)
                                cached_bars, _, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, before_ts)
                                cache_hit = False
                            await asyncio.to_thread(self._set_backfilled, sym, interval)
                        except Exception:
                            pass
            return BarsResponse(symbol=sym, interval=interval, session_mode=session_mode, market_type=market_type, cache_hit=cache_hit, has_more=has_more_local, bars=cached_bars)

        cached_bars, last_updated, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, None)
        is_stale = refresh or not cached_bars or (time.time() - last_updated > TTL_BY_INTERVAL.get(interval, 60))
        cache_hit = bool(cached_bars) and not is_stale

        if is_stale:
            async with self._get_lock(f"{sym}:{interval}"):
                cached_bars, last_updated, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, None)
                if refresh or not cached_bars or (time.time() - last_updated > TTL_BY_INTERVAL.get(interval, 60)):
                    period = INCREMENTAL_PERIOD_MAP.get(interval, "1mo") if cached_bars else None
                    try:
                        if (fetched := await self.provider.fetch_bars(sym, interval, period=period)):
                            await asyncio.to_thread(self.save_bars, sym, interval, fetched)
                            cached_bars, _, has_more_local = await asyncio.to_thread(self.read_cached_page, sym, interval, session_mode, limit, None)
                            cache_hit = False
                    except Exception:
                        if not cached_bars:
                            raise

        return BarsResponse(
            symbol=sym, interval=interval, session_mode=session_mode, market_type=market_type,
            cache_hit=cache_hit, has_more=has_more_local or not self._is_backfilled(sym, interval), bars=cached_bars,
        )

    def get_cache_stats(self) -> dict[str, int]:
        with get_db(self.db_path) as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS total_bars, (SELECT COUNT(DISTINCT symbol) FROM bar_sync_meta) AS symbols_cached, "
                "(SELECT COALESCE(MAX(last_updated), 0) FROM bar_sync_meta) AS last_updated FROM bars"
            ).fetchone()
        return {
            "total_bars": int(row["total_bars"]) if row else 0,
            "symbols_cached": int(row["symbols_cached"]) if row else 0,
            "last_updated": int(row["last_updated"]) if row else 0,
        }
