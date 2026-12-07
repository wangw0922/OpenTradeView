"""SQLite WAL 高性能连接池、部分索引清理与幂等 Schema 管理。"""

from __future__ import annotations

import os
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from app.config import settings
from app.core.defaults import load_defaults

_DEFAULTS = load_defaults()
DEFAULT_WATCHLIST: list[tuple[str, str, str]] = [tuple(x) for x in _DEFAULTS["default_watchlist"]]
DEFAULT_INDICATOR_TEMPLATES: list[tuple[str, str, str]] = [
    tuple(x) for x in _DEFAULTS["default_indicator_templates"]
]
SCHEMA_VERSION = 5

_MISALIGNED_PREDICATE = (
    "((interval='1m' AND ts%60!=0) OR (interval='2m' AND ts%120!=0) "
    "OR (interval='3m' AND ts%180!=0) OR (interval='5m' AND ts%300!=0) "
    "OR (interval='10m' AND ts%600!=0) OR (interval='15m' AND ts%900!=0) "
    "OR (interval='30m' AND ts%1800!=0) OR (interval='1h' AND ts%1800!=0))"
)

SCHEMA_SQL = f"""
CREATE TABLE IF NOT EXISTS bars (
    symbol TEXT NOT NULL, interval TEXT NOT NULL, ts INTEGER NOT NULL,
    open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
    volume REAL NOT NULL DEFAULT 0, session TEXT NOT NULL DEFAULT 'regular',
    trade_date TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
    PRIMARY KEY (symbol, interval, ts)
);
CREATE INDEX IF NOT EXISTS idx_bars_interval_ts ON bars(interval, ts);
CREATE INDEX IF NOT EXISTS idx_bars_misaligned ON bars(interval, ts) WHERE {_MISALIGNED_PREDICATE};
CREATE TABLE IF NOT EXISTS bar_sync_meta (
    symbol TEXT NOT NULL, interval TEXT NOT NULL,
    last_updated INTEGER NOT NULL DEFAULT 0, backfilled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (symbol, interval)
);
CREATE TABLE IF NOT EXISTS watchlist (
    symbol TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '自选',
    sort_order INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL,
    group_id TEXT NOT NULL DEFAULT 'default', flag_color TEXT
);
CREATE TABLE IF NOT EXISTS drawings (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, layout_id TEXT NOT NULL DEFAULT 'default',
    tool_type TEXT NOT NULL, points_json TEXT NOT NULL, style_json TEXT NOT NULL DEFAULT '{{}}',
    locked INTEGER NOT NULL DEFAULT 0, visible INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drawings_symbol_layout ON drawings(symbol, layout_id);
CREATE TABLE IF NOT EXISTS layouts (id TEXT PRIMARY KEY, name TEXT NOT NULL, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scripts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, engine TEXT NOT NULL, code TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{{}}', source_url TEXT NOT NULL DEFAULT '',
    inputs_json TEXT NOT NULL DEFAULT '{{}}', mounted INTEGER NOT NULL DEFAULT 0,
    mount_order INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backtest_runs (
    id TEXT PRIMARY KEY, script_id TEXT, symbol TEXT NOT NULL, interval TEXT NOT NULL,
    metrics_json TEXT NOT NULL, trades_json TEXT NOT NULL, equity_json TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backtest_runs_created ON backtest_runs(created_at DESC);
CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, interval TEXT NOT NULL,
    condition_json TEXT NOT NULL, channels_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', last_triggered_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
CREATE TABLE IF NOT EXISTS alert_logs (
    id TEXT PRIMARY KEY, alert_id TEXT NOT NULL, symbol TEXT NOT NULL,
    message TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{{}}', triggered_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_logs_triggered ON alert_logs(triggered_at DESC);
CREATE TABLE IF NOT EXISTS indicator_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, indicators_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS paper_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, initial_cash REAL NOT NULL, cash REAL NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS paper_positions (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
    qty REAL NOT NULL, avg_price REAL NOT NULL, stop_loss REAL, take_profit REAL, opened_at INTEGER NOT NULL,
    UNIQUE(account_id, symbol)
);
CREATE TABLE IF NOT EXISTS paper_orders (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
    order_type TEXT NOT NULL, qty REAL NOT NULL, limit_price REAL, stop_loss REAL, take_profit REAL,
    status TEXT NOT NULL, filled_price REAL, realized_pnl REAL, created_at INTEGER NOT NULL, filled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_paper_orders_lookup ON paper_orders(account_id, symbol, status, created_at);
CREATE TABLE IF NOT EXISTS watchlist_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS symbol_notes (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, title TEXT NOT NULL,
    content TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_symbol_notes_symbol ON symbol_notes(symbol, updated_at);
CREATE TABLE IF NOT EXISTS heatmap_presets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'custom',
    symbols_json TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS quant_credentials (
    env TEXT PRIMARY KEY,
    api_key_enc TEXT NOT NULL DEFAULT '',
    secret_key_enc TEXT NOT NULL DEFAULT '',
    passphrase_enc TEXT NOT NULL DEFAULT '',
    api_key_mask TEXT NOT NULL DEFAULT '',
    verified INTEGER NOT NULL DEFAULT 0,
    last_verified_at INTEGER,
    last_balance_usdt REAL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quant_bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    env TEXT NOT NULL DEFAULT 'simulated',
    strategy_type TEXT NOT NULL,
    instrument_mode TEXT NOT NULL DEFAULT 'swap',
    basket_id TEXT NOT NULL DEFAULT 'custom',
    symbols_json TEXT NOT NULL,
    interval TEXT NOT NULL DEFAULT '15m',
    budget_usdt REAL NOT NULL DEFAULT 10.0,
    leverage_mode TEXT NOT NULL DEFAULT 'volatility_target',
    max_leverage INTEGER NOT NULL DEFAULT 20,
    risk_per_trade_pct REAL NOT NULL DEFAULT 3.0,
    max_daily_loss_pct REAL NOT NULL DEFAULT 8.0,
    max_drawdown_pct REAL NOT NULL DEFAULT 15.0,
    params_json TEXT NOT NULL DEFAULT '{{}}',
    status TEXT NOT NULL DEFAULT 'paused',
    halt_reason TEXT NOT NULL DEFAULT '',
    state_json TEXT NOT NULL DEFAULT '{{}}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quant_bots_status ON quant_bots(status, env);
CREATE TABLE IF NOT EXISTS quant_orders (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    env TEXT NOT NULL,
    symbol TEXT NOT NULL,
    inst_type TEXT NOT NULL,
    side TEXT NOT NULL,
    pos_side TEXT NOT NULL DEFAULT 'net',
    action TEXT NOT NULL,
    ord_type TEXT NOT NULL DEFAULT 'market',
    leverage INTEGER NOT NULL DEFAULT 1,
    sz REAL NOT NULL,
    notional_usdt REAL NOT NULL DEFAULT 0.0,
    req_price REAL,
    fill_price REAL,
    fee_usdt REAL NOT NULL DEFAULT 0.0,
    realized_pnl_usdt REAL,
    okx_ord_id TEXT NOT NULL DEFAULT '',
    okx_algo_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    error_msg TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quant_orders_bot_ts ON quant_orders(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quant_orders_env_ts ON quant_orders(env, created_at DESC);
CREATE TABLE IF NOT EXISTS quant_equity_points (
    bot_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    equity_usdt REAL NOT NULL,
    realized_pnl_usdt REAL NOT NULL DEFAULT 0.0,
    unrealized_pnl_usdt REAL NOT NULL DEFAULT 0.0,
    PRIMARY KEY (bot_id, ts)
);
CREATE TABLE IF NOT EXISTS quant_funding_rates (
    symbol TEXT NOT NULL,
    ts INTEGER NOT NULL,
    funding_rate REAL NOT NULL,
    PRIMARY KEY (symbol, ts)
);
"""

_POOL_LOCK = threading.Lock()
_CONN_POOL: OrderedDict[tuple[int, str], list[Any]] = OrderedDict()  # [conn, threading.RLock(), closed_bool]
_MAX_POOL_CONNS = 32


def _norm_key(db_path: str | None) -> str:
    return os.path.abspath(db_path or settings.openview_db_path)


def _open_connection(abs_path: str) -> sqlite3.Connection:
    Path(abs_path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(abs_path, check_same_thread=False, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA temp_store=MEMORY;")
    conn.execute("PRAGMA cache_size=-32000;")
    return conn


def _close_entry(entry: list[Any]) -> None:
    with entry[1]:
        if not entry[2]:
            entry[2] = True
            try:
                entry[0].close()
            except Exception:
                pass


def _get_pooled_entry(db_path: str | None) -> list[Any]:
    abs_path = _norm_key(db_path)
    key = (threading.get_ident(), abs_path)
    evicted: list[Any] | None = None
    with _POOL_LOCK:
        if (entry := _CONN_POOL.get(key)) is not None and not entry[2]:
            _CONN_POOL.move_to_end(key)
            return entry
        entry = [_open_connection(abs_path), threading.RLock(), False]
        _CONN_POOL[key] = entry
        if len(_CONN_POOL) > _MAX_POOL_CONNS:
            _, evicted = _CONN_POOL.popitem(last=False)
    if evicted is not None:
        _close_entry(evicted)
    return entry


def close_db_connections(db_path: str | None = None) -> None:
    target = _norm_key(db_path) if db_path is not None else None
    to_close: list[list[Any]] = []
    with _POOL_LOCK:
        for key in list(_CONN_POOL.keys()):
            if target is None or key[1] == target:
                to_close.append(_CONN_POOL.pop(key))
    for entry in to_close:
        _close_entry(entry)


@contextmanager
def get_db(db_path: str | None = None, *, write: bool = False) -> Iterator[sqlite3.Connection]:
    """线程复用 SQLite 连接；写事务使用 BEGIN IMMEDIATE，纯读零 commit 开销，关闭受互斥锁保护。"""
    while True:
        entry = _get_pooled_entry(db_path)
        entry[1].acquire()
        if not entry[2]:
            break
        entry[1].release()
    conn: sqlite3.Connection = entry[0]
    try:
        if write:
            if conn.in_transaction:
                conn.commit()
            conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
            if conn.in_transaction:
                conn.commit()
        except Exception:
            if conn.in_transaction:
                conn.rollback()
            raise
    finally:
        entry[1].release()


def _migrate_schema(conn: sqlite3.Connection) -> None:
    conn.execute("DROP INDEX IF EXISTS idx_bars_symbol_interval_ts")
    conn.execute(f"DELETE FROM bars INDEXED BY idx_bars_misaligned WHERE {_MISALIGNED_PREDICATE}")
    ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
    if ver >= SCHEMA_VERSION:
        return
    if ver < 2:
        for table, specs in (
            ("scripts", [("source_url", "TEXT NOT NULL DEFAULT ''"), ("inputs_json", "TEXT NOT NULL DEFAULT '{}'"), ("mounted", "INTEGER NOT NULL DEFAULT 0"), ("mount_order", "INTEGER NOT NULL DEFAULT 0")]),
            ("watchlist", [("group_id", "TEXT NOT NULL DEFAULT 'default'"), ("flag_color", "TEXT")]),
        ):
            cols = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
            for col_name, col_def in specs:
                if col_name not in cols:
                    conn.execute(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_def}")
        conn.execute(
            "INSERT OR IGNORE INTO bar_sync_meta (symbol, interval, last_updated, backfilled) "
            "SELECT symbol, interval, COALESCE(MAX(updated_at), 0), 0 FROM bars GROUP BY symbol, interval"
        )
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


def init_db(db_path: str | None = None) -> None:
    """初始化 WAL 模式、表结构、部分索引与默认数据。"""
    abs_path = _norm_key(db_path)
    if not os.path.exists(abs_path):
        close_db_connections(abs_path)
    with get_db(abs_path, write=False) as conn:
        if int(conn.execute("PRAGMA user_version").fetchone()[0]) < SCHEMA_VERSION:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.executescript(SCHEMA_SQL)
    with get_db(abs_path, write=True) as conn:
        _migrate_schema(conn)
        now_ts = int(time.time())
        cnt_row = conn.execute("SELECT COUNT(*) AS cnt FROM watchlist").fetchone()
        if cnt_row and cnt_row["cnt"] == 0:
            conn.executemany(
                "INSERT OR IGNORE INTO watchlist (symbol, name, category, sort_order, added_at) VALUES (?, ?, ?, ?, ?)",
                [(sym, name, cat, idx, now_ts) for idx, (sym, name, cat) in enumerate(DEFAULT_WATCHLIST)],
            )
        conn.execute("INSERT OR IGNORE INTO watchlist_groups (id, name, sort_order, created_at) VALUES ('default', '默认自选', 0, ?)", (now_ts,))
        conn.execute("INSERT OR IGNORE INTO paper_accounts (id, name, initial_cash, cash, updated_at) VALUES ('default', '默认模拟账户', 100000.0, 100000.0, ?)", (now_ts,))
        seeded = conn.execute("SELECT 1 FROM app_meta WHERE key = 'seeded_indicator_templates'").fetchone()
        if not seeded:
            tpl_row = conn.execute("SELECT COUNT(*) AS cnt FROM indicator_templates").fetchone()
            if tpl_row and tpl_row["cnt"] == 0:
                conn.executemany(
                    "INSERT OR IGNORE INTO indicator_templates (id, name, indicators_json, updated_at) VALUES (?, ?, ?, ?)",
                    [(tid, name, cfg, now_ts) for tid, name, cfg in DEFAULT_INDICATOR_TEMPLATES],
                )
            conn.execute("INSERT OR IGNORE INTO app_meta (key, value) VALUES ('seeded_indicator_templates', '1')")
