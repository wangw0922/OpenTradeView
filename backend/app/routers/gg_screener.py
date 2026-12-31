"""Top 500 GG 美股选股器后端路由（复用 OpenView SQLite 缓存）。"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import math
import re
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

import httpx
import pandas as pd
import yfinance as yf
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.providers.overnight import fetch_robinhood_quotes_batch
from app.sessions import classify_us_equity_session

router = APIRouter(prefix="/api/gg", tags=["gg-screener"])

POOL_CACHE_KEY = "pool:top500"
POOL_TTL_SECONDS = 12 * 3600
BARS_TTL_SECONDS = 4 * 3600

NASDAQ_SCREENER_URL = (
    "https://api.nasdaq.com/api/screener/stocks"
    "?tableonly=true&limit=650&offset=0&download=true"
)
SP500_CSV_URL = (
    "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv"
)
SYMBOL_PATTERN = re.compile(r"^[A-Z0-9.\-]{1,12}$")

FALLBACK_POOL: list[str] = [
    "NVDA", "AAPL", "MSFT", "AMZN", "GOOGL", "GOOG", "META", "AVGO", "TSLA", "BRK-B",
    "LLY", "JPM", "WMT", "V", "UNH", "XOM", "ORCL", "MA", "COST", "HD",
    "PG", "NFLX", "JNJ", "BAC", "ABBV", "CRM", "CVX", "KO", "MRK", "AMD",
    "PEP", "TMO", "LIN", "ACN", "CSCO", "MCD", "ADBE", "WFC", "IBM", "GE",
    "ABT", "QCOM", "TXN", "INTU", "AMGN", "ISRG", "AMAT", "NOW", "CAT", "GS",
    "MS", "RTX", "BKNG", "PM", "SPGI", "BLK", "PGR", "T", "LOW", "HON",
    "UNP", "SYK", "LRCX", "KLAC", "MU", "PANW", "SNPS", "CDNS", "CRWD", "PLTR",
    "APP", "COIN", "MSTR", "SCHW", "AXP", "C", "TJX", "DHR", "BSX", "VRTX",
    "PFE", "TMUS", "CMCSA", "VZ", "NEE", "UBER", "BX", "ETN", "ADP", "DE",
    "FI", "GILD", "BMY", "ADI", "CB", "MMC", "SBUX", "LMT", "BA", "SO",
    "DUK", "MDT", "CI", "ELV", "REGN", "MO", "ICE", "CME", "APH", "INTC",
    "DELL", "ARM", "MRVL", "ANET", "NXPI", "FTNT", "SHOP", "MELI", "ASML", "TSM",
]

_db_lock = threading.Lock()
_initialized_dbs: set[str] = set()
_fetch_semaphore: asyncio.Semaphore | None = None


def _get_semaphore() -> asyncio.Semaphore:
    global _fetch_semaphore
    if _fetch_semaphore is None:
        _fetch_semaphore = asyncio.Semaphore(6)
    return _fetch_semaphore


def _ensure_cache_table(db_path: str) -> None:
    if db_path in _initialized_dbs:
        return
    with _db_lock:
        if db_path in _initialized_dbs:
            return
        conn = sqlite3.connect(db_path, timeout=10)
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS gg_cache (
                    key TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            conn.commit()
            _initialized_dbs.add(db_path)
        finally:
            conn.close()


def _cache_get(db_path: str, key: str, ttl_seconds: float) -> Any | None:
    _ensure_cache_table(db_path)
    now = time.time()
    with _db_lock:
        conn = sqlite3.connect(db_path, timeout=10)
        try:
            row = conn.execute(
                "SELECT payload, updated_at FROM gg_cache WHERE key = ?",
                (key,),
            ).fetchone()
        finally:
            conn.close()
    if not row:
        return None
    payload, updated_at = row
    if now - float(updated_at) > ttl_seconds:
        return None
    try:
        return json.loads(payload)
    except json.JSONDecodeError:
        return None


def _cache_set(db_path: str, key: str, value: Any) -> None:
    _ensure_cache_table(db_path)
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    now = time.time()
    with _db_lock:
        conn = sqlite3.connect(db_path, timeout=10)
        try:
            conn.execute(
                """
                INSERT INTO gg_cache (key, payload, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    payload = excluded.payload,
                    updated_at = excluded.updated_at
                """,
                (key, encoded, now),
            )
            conn.commit()
        finally:
            conn.close()


def _normalize_symbol(raw: str) -> str:
    sym = raw.strip().upper()
    if sym.startswith("ALT."):
        sym = sym[4:].strip()
    return sym.replace("/", "-")


def _parse_market_cap(raw: Any) -> float:
    if raw is None:
        return 0.0
    text = str(raw).replace("$", "").replace(",", "").strip()
    if not text or text in {"N/A", "-"}:
        return 0.0
    try:
        return float(text)
    except ValueError:
        return 0.0


_NON_COMMON_SUFFIXES = (".WS", ".WT", ".RT", ".U")
_NON_COMMON_NAME_KEYWORDS = (
    "warrant",
    "preferred",
    "depositary shares",
    "debenture",
    "senior notes",
    "subordinated notes",
    " notes due",
    "units",
    "rights",
)


def _clean_nasdaq_rows(rows: list[dict[str, Any]]) -> list[str]:
    candidates: list[tuple[float, str]] = []
    seen: set[str] = set()
    for row in rows:
        raw_sym = str(row.get("symbol", "")).strip().upper()
        if not raw_sym or "^" in raw_sym or raw_sym.endswith(_NON_COMMON_SUFFIXES):
            continue
        name_lower = str(row.get("name", "")).lower()
        if any(kw in name_lower for kw in _NON_COMMON_NAME_KEYWORDS):
            continue
        sym = raw_sym.replace("/", "-")
        if not SYMBOL_PATTERN.match(sym) or sym in seen:
            continue
        seen.add(sym)
        candidates.append((_parse_market_cap(row.get("marketCap")), sym))
    candidates.sort(key=lambda item: item[0], reverse=True)
    return [sym for _, sym in candidates[:500]]


def _fetch_nasdaq_pool_sync() -> list[str]:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        ),
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Origin": "https://www.nasdaq.com",
        "Referer": "https://www.nasdaq.com/",
    }
    try:
        from curl_cffi import requests as creq

        resp = creq.get(NASDAQ_SCREENER_URL, impersonate="chrome", timeout=15)
        resp.raise_for_status()
        payload = resp.json()
    except ImportError:
        with httpx.Client(timeout=15.0, follow_redirects=True) as client:
            resp = client.get(NASDAQ_SCREENER_URL, headers=headers)
            resp.raise_for_status()
            payload = resp.json()

    data = (payload or {}).get("data") or {}
    rows = data.get("rows") or (data.get("table") or {}).get("rows") or []
    return _clean_nasdaq_rows(rows)


async def _fetch_sp500_pool() -> list[str]:
    async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
        resp = await client.get(SP500_CSV_URL)
        resp.raise_for_status()
        text = resp.text.strip()
    if not text:
        return []
    reader = csv.DictReader(io.StringIO(text))
    symbols: list[str] = []
    seen: set[str] = set()
    for row in reader:
        raw_sym = str(row.get("Symbol") or "").strip().upper()
        if not raw_sym:
            continue
        sym = raw_sym.replace(".", "-").replace("/", "-")
        if not SYMBOL_PATTERN.match(sym) or sym in seen:
            continue
        seen.add(sym)
        symbols.append(sym)
        if len(symbols) >= 500:
            break
    return symbols


async def _fetch_pool() -> list[str]:
    try:
        cleaned = await asyncio.to_thread(_fetch_nasdaq_pool_sync)
        if len(cleaned) >= 50:
            return cleaned
    except Exception:
        pass
    try:
        sp500 = await _fetch_sp500_pool()
        if len(sp500) >= 50:
            return sp500
    except Exception:
        pass
    return list(FALLBACK_POOL)


def _flatten_columns(df: pd.DataFrame) -> pd.DataFrame:
    if isinstance(df.columns, pd.MultiIndex):
        out = df.copy()
        out.columns = [
            str(col[0]).strip() if isinstance(col, tuple) else str(col).strip()
            for col in out.columns
        ]
        return out
    return df


def _to_finite_float(val: Any) -> float | None:
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _history_df_to_bars(df: pd.DataFrame) -> list[dict[str, Any]]:
    if df is None or df.empty:
        return []
    frame = _flatten_columns(df)
    if not {"Open", "High", "Low", "Close"}.issubset(set(frame.columns)):
        return []

    has_adj = "Adj Close" in frame.columns
    has_vol = "Volume" in frame.columns
    frame = frame.copy()
    frame.index = pd.to_datetime(frame.index, utc=False)
    if getattr(frame.index, "tz", None) is not None:
        frame.index = frame.index.tz_convert(None)
    frame = frame.sort_index()

    bars: list[dict[str, Any]] = []
    seen_dates: set[str] = set()
    for idx, row in frame.iterrows():
        date_str = idx.strftime("%Y-%m-%d")
        if date_str in seen_dates:
            continue
        o = _to_finite_float(row["Open"])
        h = _to_finite_float(row["High"])
        l = _to_finite_float(row["Low"])
        c = _to_finite_float(row["Close"])
        if None in (o, h, l, c) or c <= 0 or o <= 0 or h <= 0 or l <= 0:
            continue
        a = _to_finite_float(row["Adj Close"]) if has_adj else c
        if a is None or a <= 0:
            a = c
        v_raw = _to_finite_float(row["Volume"]) if has_vol else 0.0
        v = max(0, int(round(v_raw))) if v_raw is not None else 0
        seen_dates.add(date_str)
        bars.append(
            {
                "t": date_str,
                "o": round(o, 4),
                "h": round(h, 4),
                "l": round(l, 4),
                "c": round(c, 4),
                "v": v,
                "a": round(a, 4),
            }
        )
    return bars


def _fetch_bars_sync(symbol: str) -> list[dict[str, Any]]:
    df = yf.Ticker(symbol).history(period="2y", interval="1d", auto_adjust=False)
    return _history_df_to_bars(df)


async def _fetch_bars_stooq(symbol: str) -> list[dict[str, Any]]:
    url = f"https://stooq.com/q/d/l/?s={symbol.lower()}.us&i=d"
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        ),
    }
    cutoff = (date.today() - timedelta(days=760)).isoformat()
    async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
        resp = await client.get(url, headers=headers)
        resp.raise_for_status()
        text = resp.text.strip()
    if not text or text.lower().startswith("no data"):
        return []
    reader = csv.DictReader(io.StringIO(text))
    bars: list[dict[str, Any]] = []
    seen_dates: set[str] = set()
    for row in reader:
        date_str = str(row.get("Date") or "").strip()[:10]
        if not date_str or date_str < cutoff or date_str in seen_dates:
            continue
        o = _to_finite_float(row.get("Open"))
        h = _to_finite_float(row.get("High"))
        l = _to_finite_float(row.get("Low"))
        c = _to_finite_float(row.get("Close"))
        if None in (o, h, l, c) or o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        v_raw = _to_finite_float(row.get("Volume"))
        v = max(0, int(round(v_raw))) if v_raw is not None else 0
        seen_dates.add(date_str)
        bars.append(
            {
                "t": date_str,
                "o": round(o, 4),
                "h": round(h, 4),
                "l": round(l, 4),
                "c": round(c, 4),
                "v": v,
                "a": round(c, 4),
            }
        )
    bars.sort(key=lambda item: item["t"])
    return bars


@router.get("/pool")
async def get_gg_pool(
    request: Request,
    refresh: int = Query(0, ge=0, le=1, description="1 to bypass cache"),
) -> list[str]:
    db_path = str(request.app.state.db_path)
    if not refresh:
        cached = _cache_get(db_path, POOL_CACHE_KEY, POOL_TTL_SECONDS)
        if isinstance(cached, list) and cached:
            return cached
    pool = await _fetch_pool()
    _cache_set(db_path, POOL_CACHE_KEY, pool)
    return pool


@router.get("/bars")
async def get_gg_bars(
    request: Request,
    symbol: str = Query(..., description="Stock ticker symbol"),
    refresh: int = Query(0, ge=0, le=1, description="1 to bypass cache"),
) -> dict[str, Any]:
    norm = _normalize_symbol(symbol)
    if not norm or not SYMBOL_PATTERN.match(norm):
        raise HTTPException(status_code=400, detail=f"Invalid symbol: {symbol}")

    db_path = str(request.app.state.db_path)
    cache_key = f"bars:{norm}"
    if not refresh:
        cached = _cache_get(db_path, cache_key, BARS_TTL_SECONDS)
        if isinstance(cached, dict) and cached.get("data"):
            return cached

    bars: list[dict[str, Any]] = []
    last_err: Exception | None = None
    async with _get_semaphore():
        try:
            bars = await asyncio.to_thread(_fetch_bars_sync, norm)
        except Exception as exc:
            last_err = exc
        if not bars:
            try:
                bars = await _fetch_bars_stooq(norm)
            except Exception as exc:
                if last_err is None:
                    last_err = exc

    if not bars:
        detail = (
            f"Failed to fetch market data for {norm}: {last_err}"
            if last_err
            else f"No daily bars returned for {norm}"
        )
        raise HTTPException(status_code=502, detail=detail)

    payload = {"data": bars}
    _cache_set(db_path, cache_key, payload)
    return payload


class GGQuotesRequest(BaseModel):
    symbols: list[str] = Field(default_factory=list, max_length=600)


def _parse_iso_utc_ts(raw: Any) -> int:
    if not raw:
        return int(time.time())
    try:
        text = str(raw).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except Exception:
        return int(time.time())


@router.post("/quotes")
async def get_gg_quotes(body: GGQuotesRequest) -> dict[str, Any]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in body.symbols:
        sym = _normalize_symbol(raw)
        if not sym or sym in seen or not SYMBOL_PATTERN.match(sym):
            continue
        seen.add(sym)
        cleaned.append(sym)
    if not cleaned:
        return {"quotes": {}}

    raw_quotes = await fetch_robinhood_quotes_batch(cleaned, chunk_size=100)
    out: dict[str, dict[str, Any]] = {}
    for sym, info in raw_quotes.items():
        ts_utc = _parse_iso_utc_ts(info.get("updated_at"))
        session, trade_date = classify_us_equity_session(ts_utc)
        reg_p = _to_finite_float(info.get("last_trade_price"))
        ext_p = _to_finite_float(info.get("last_extended_hours_trade_price"))

        is_extended = False
        price: float | None = None
        if session in ("overnight", "pre", "post") and ext_p and ext_p > 0:
            price = ext_p
            is_extended = True
        elif reg_p and reg_p > 0:
            price = reg_p
        elif ext_p and ext_p > 0:
            price = ext_p
            is_extended = True

        if price is None or price <= 0:
            continue
        out[sym] = {
            "price": round(price, 4),
            "session": session,
            "trade_date": trade_date,
            "updated_at": str(info.get("updated_at") or ""),
            "is_extended": is_extended,
        }
    return {"quotes": out}
