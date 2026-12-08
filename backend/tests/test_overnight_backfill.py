"""美股 24/5 夜盘历史回补与入库回归测试（全 Mock 零外网依赖）。"""

import json
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app.db import get_db, init_db
from app.models import BarModel
from app.providers.base import MarketDataProvider
from app.providers.yahoo import YahooProvider
from app.providers.overnight import (
    _BOATS_CACHE,
    _RAW_CACHE,
    aggregate_overnight_bars,
    fetch_boats_overnight_batch,
    fetch_symbol_overnight_bars,
    fetch_watchlist_overnight_entries,
    merge_bars_with_overnight,
    parse_boats_series_bars,
    parse_robinhood_overnight_bars,
    parse_tv_frames,
    to_robinhood_symbol,
)
from app.services.archiver import BackgroundArchiver
from app.services.bar_store import BarStoreService
from app.services.streamer import QuoteStreamer

ET = ZoneInfo("America/New_York")


class _NoopProvider(MarketDataProvider):
    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None):
        return []

    async def fetch_quote(self, symbol: str):
        raise NotImplementedError

    async def search_symbols(self, query: str):
        return []

    async def fetch_summary(self, symbol: str):
        return {}


def test_to_robinhood_symbol():
    assert to_robinhood_symbol("brk-b") == "BRK.B"
    assert to_robinhood_symbol(" SOXL ") == "SOXL"


def test_parse_robinhood_overnight_bars_filters_and_sets_trade_date():
    # 2026-12-03 20:05 ET = 2026-12-04T01:05:00Z -> trade_date 归属 2026-12-04
    raw = [
        {
            "begins_at": "2026-12-04T00:55:00Z",
            "open_price": "48.10",
            "high_price": "48.20",
            "low_price": "48.00",
            "close_price": "48.15",
            "volume": 1000,
            "session": "post",
            "interpolated": False,
        },
        {
            "begins_at": "2026-12-04T01:00:00Z",
            "open_price": "48.20",
            "high_price": "48.20",
            "low_price": "48.20",
            "close_price": "48.20",
            "volume": 0,
            "session": "overnight",
            "interpolated": True,
        },
        {
            "begins_at": "2026-12-04T01:05:00Z",
            "open_price": "48.50",
            "high_price": "49.10",
            "low_price": "48.40",
            "close_price": "49.00",
            "volume": 12345,
            "session": "overnight",
            "interpolated": False,
        },
        {
            "begins_at": "2026-12-04T05:30:00Z",  # 00:30 ET -> 归属 2026-12-04
            "open_price": "44.00",
            "high_price": "44.20",
            "low_price": "43.90",
            "close_price": "44.10",
            "volume": 2000,
            "session": "overnight",
            "interpolated": False,
        },
    ]
    bars = parse_robinhood_overnight_bars(raw)
    assert len(bars) == 2
    assert all(b.session == "overnight" for b in bars)
    assert bars[0].trade_date == "2026-12-04"
    assert bars[1].trade_date == "2026-12-04"
    assert bars[0].volume == 12345.0


def test_aggregate_15s_to_1m_and_merge_priority():
    t0 = int(datetime(2026, 12, 3, 21, 5, 0, tzinfo=ET).timestamp())
    bars_15s = [
        BarModel(ts=t0, open=43.0, high=43.2, low=42.9, close=43.1, volume=100, session="overnight", trade_date="2026-12-04"),
        BarModel(ts=t0 + 15, open=43.1, high=43.5, low=43.0, close=43.4, volume=200, session="overnight", trade_date="2026-12-04"),
        BarModel(ts=t0 + 30, open=43.4, high=43.4, low=42.8, close=42.95, volume=150, session="overnight", trade_date="2026-12-04"),
        BarModel(ts=t0 + 45, open=42.95, high=43.3, low=42.9, close=43.25, volume=250, session="overnight", trade_date="2026-12-04"),
    ]
    bars_1m = aggregate_overnight_bars(bars_15s, 60)
    assert len(bars_1m) == 1
    b = bars_1m[0]
    assert b.ts == t0 and b.ts % 60 == 0
    assert b.open == 43.0
    assert b.high == 43.5
    assert b.low == 42.8
    assert b.close == 43.25
    assert b.volume == 700.0
    assert b.session == "overnight"

    primary = [BarModel(ts=t0, open=43.01, high=43.6, low=42.7, close=43.28, volume=999, session="regular", trade_date="2026-12-04")]
    extra = BarModel(ts=t0 + 60, open=43.25, high=43.4, low=43.1, close=43.3, volume=300, session="overnight", trade_date="2026-12-04")
    merged = merge_bars_with_overnight(primary, [b, extra])
    assert [m.ts for m in merged] == [t0, t0 + 60]
    assert merged[0].close == 43.28 and merged[0].session == "regular"
    assert merged[1].session == "overnight"


def test_save_overnight_bars_batch_preserves_open_close_and_meta(tmp_path):
    db_path = str(tmp_path / "overnight.db")
    init_db(db_path)
    store = BarStoreService(provider=_NoopProvider(), db_path=db_path)

    ts1 = int(datetime(2026, 12, 3, 22, 35, 0, tzinfo=ET).timestamp())
    ts0 = ts1 - 60
    # 模拟实时录制先落库的 ts1（无成交量）
    live_bar = BarModel(ts=ts1, open=42.9, high=43.0, low=42.8, close=42.95, volume=0.0, session="overnight", trade_date="2026-12-04")
    store.save_live_bars_batch([("SOXL", "1m", live_bar)])

    # 设置初始 bar_sync_meta 时间戳，确认夜盘回补不覆盖 last_updated
    with get_db(db_path, write=True) as conn:
        conn.execute("INSERT INTO bar_sync_meta (symbol, interval, last_updated, backfilled) VALUES ('SOXL', '1m', 123456, 0)")

    backfill_bars = [
        ("SOXL", "1m", BarModel(ts=ts0, open=43.2, high=43.4, low=43.1, close=43.3, volume=5000.0, session="overnight", trade_date="2026-12-04")),
        ("SOXL", "1m", BarModel(ts=ts1, open=99.0, high=43.2, low=42.7, close=99.0, volume=8888.0, session="overnight", trade_date="2026-12-04")),
    ]
    saved = store.save_overnight_bars_batch(backfill_bars)
    assert saved == 2

    rows, last_upd = store.read_cached_bars("SOXL", "1m", "eth", limit=10)
    assert last_upd == 123456
    assert len(rows) == 2
    assert rows[0].ts == ts0 and rows[0].volume == 5000.0
    # ts1 保留原有的 live open=42.9, close=42.95，并合并极值与补齐 volume=8888
    assert rows[1].open == 42.9
    assert rows[1].close == 42.95
    assert rows[1].high == 43.2
    assert rows[1].low == 42.7
    assert rows[1].volume == 8888.0


@pytest.mark.asyncio
async def test_fetch_watchlist_overnight_entries_maps_brk_and_filters_non_us(monkeypatch):
    _RAW_CACHE.clear()

    class _FakeResp:
        status_code = 200

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    class _FakeClient:
        async def get(self, url, params=None, headers=None, timeout=12.0):
            syms = str((params or {}).get("symbols", "")).split(",")
            iv = (params or {}).get("interval")
            # 确保 ES=F / BTC-USD 不会发给 Robinhood，且 BRK-B 已映射为 BRK.B
            assert "ES=F" not in syms
            assert "BTC-USD" not in syms
            assert "BRK.B" in syms
            t_str = "2026-12-04T02:00:00Z" if iv != "15second" else "2026-12-04T02:00:00Z"
            results = [
                {
                    "symbol": s,
                    "historicals": [
                        {
                            "begins_at": t_str,
                            "open_price": "10.0",
                            "high_price": "11.0",
                            "low_price": "9.5",
                            "close_price": "10.5",
                            "volume": 120,
                            "session": "overnight",
                            "interpolated": False,
                        }
                    ],
                }
                for s in syms
            ]
            return _FakeResp({"results": results})

    async def _fake_empty_boats(*args, **kwargs):
        return {}

    monkeypatch.setattr("app.providers.overnight.get_http_client", lambda: _FakeClient())
    monkeypatch.setattr("app.providers.overnight.fetch_boats_overnight_batch", _fake_empty_boats)

    entries = await fetch_watchlist_overnight_entries(["SOXL", "BRK-B", "ES=F", "BTC-USD"], full_history=True)
    by_pair = {(sym, iv): bar for sym, iv, bar in entries}
    expected_intervals = {"1m", "2m", "3m", "5m", "10m", "15m", "30m", "1h"}
    for sym in ("SOXL", "BRK-B"):
        for iv in expected_intervals:
            assert (sym, iv) in by_pair
            assert by_pair[(sym, iv)].session == "overnight"
    assert all(sym in ("SOXL", "BRK-B") for sym, _, _ in entries)


def test_parse_tv_frames_and_boats_series_bars():
    m1 = json.dumps({"m": "timescale_update", "p": ["cs_1", {}]})
    m2 = json.dumps({"m": "du", "p": ["ok"]})
    raw = f"~m~4~m~~h~1~m~{len(m1)}~m~{m1}~m~{len(m2)}~m~{m2}"
    frames = parse_tv_frames(raw)
    assert len(frames) == 2
    assert frames[0]["m"] == "timescale_update"
    assert frames[1]["m"] == "du"

    ts_night = int(datetime(2026, 12, 3, 20, 15, 0, tzinfo=ET).timestamp())
    ts_reg = int(datetime(2026, 12, 3, 11, 0, 0, tzinfo=ET).timestamp())
    ts_unaligned = ts_night + 15
    pts = [
        {"v": [ts_reg, 45.0, 46.0, 44.0, 45.5, 1000]},        # 非夜盘时段应过滤
        {"v": [ts_unaligned, 48.0, 48.5, 47.9, 48.2, 500]},   # 非整分钟应过滤
        {"v": [ts_night, 48.5, 49.0, 48.1, 48.9, 2500]},      # 有效夜盘柱
    ]
    bars = parse_boats_series_bars(pts)
    assert len(bars) == 1
    assert bars[0].ts == ts_night
    assert bars[0].session == "overnight"
    assert bars[0].trade_date == "2026-12-04"
    assert bars[0].volume == 2500.0


@pytest.mark.asyncio
async def test_fetch_boats_overnight_batch_heartbeat_and_retry(monkeypatch):
    _BOATS_CACHE.clear()
    ts_night = int(datetime(2026, 12, 3, 20, 30, 0, tzinfo=ET).timestamp())
    state = {"attempts": 0, "heartbeats": 0}

    class _FakeWS:
        def __init__(self, fail_first: bool) -> None:
            self.fail_first = fail_first
            self.sent: list[str] = []
            self.current_ser = "s_1"
            self.current_sym = "SOXL"
            self.queue: list[str] = []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def send(self, msg: str):
            self.sent.append(msg)
            if "~h~" in msg:
                state["heartbeats"] += 1
                return
            for obj in parse_tv_frames(msg):
                if obj.get("m") == "resolve_symbol":
                    spec = json.loads(obj["p"][2].lstrip("="))
                    self.current_sym = spec["symbol"].split(":")[-1]
                elif obj.get("m") == "create_series":
                    self.current_ser = obj["p"][1]
                    if self.fail_first:
                        raise ConnectionError("simulated drop")
                    self.queue.append("~m~4~m~~h~1")
                    payload = json.dumps({
                        "m": "timescale_update",
                        "p": ["cs_x", {self.current_ser: {"s": [{"v": [ts_night, 48.0, 48.4, 47.9, 48.2, 999]}]}}],
                    })
                    self.queue.append(f"~m~{len(payload)}~m~{payload}")

        async def recv(self) -> str:
            return self.queue.pop(0)

    def _fake_connect(*args, **kwargs):
        state["attempts"] += 1
        return _FakeWS(fail_first=(state["attempts"] == 1))

    monkeypatch.setattr("app.providers.overnight.async_ws_connect", _fake_connect)

    res = await fetch_boats_overnight_batch(["SOXL", "ES=F"], count=300, chunk_size=4, concurrency=2)
    assert state["attempts"] == 2  # 首次失败自动触发重连补拉
    assert state["heartbeats"] >= 1
    assert "SOXL" in res and len(res["SOXL"]) == 1
    assert "ES=F" not in res


@pytest.mark.asyncio
async def test_fetch_symbol_overnight_bars_prefers_boats_and_fallbacks(monkeypatch):
    import time as _t
    _BOATS_CACHE.clear()
    _RAW_CACHE.clear()
    ts_night = (int(_t.time()) // 60) * 60
    boats_bar = BarModel(ts=ts_night, open=44.0, high=44.5, low=43.8, close=44.2, volume=1000, session="overnight", trade_date="2026-12-07")

    async def _boats_ok(syms, **kwargs):
        return {syms[0]: [boats_bar]}

    async def _rh_empty(syms, **kwargs):
        return {}

    monkeypatch.setattr("app.providers.overnight.fetch_boats_overnight_batch", _boats_ok)
    monkeypatch.setattr("app.providers.overnight.fetch_overnight_batch_raw", _rh_empty)
    res1 = await fetch_symbol_overnight_bars("SOXL", "1m")
    assert len(res1) == 1 and res1[0].close == 44.2

    _BOATS_CACHE.clear()

    async def _boats_empty(syms, **kwargs):
        return {}

    rh_bar = BarModel(ts=ts_night + 60, open=45.0, high=45.2, low=44.9, close=45.1, volume=500, session="overnight", trade_date="2026-12-07")

    async def _rh_ok(syms, **kwargs):
        return {syms[0]: [rh_bar]}

    monkeypatch.setattr("app.providers.overnight.fetch_boats_overnight_batch", _boats_empty)
    monkeypatch.setattr("app.providers.overnight.fetch_overnight_batch_raw", _rh_ok)
    res2 = await fetch_symbol_overnight_bars("SOXL", "1m")
    assert len(res2) == 1 and res2[0].close == 45.1


@pytest.mark.asyncio
async def test_fetch_symbol_overnight_bars_supplements_stale_boats_with_robinhood(monkeypatch):
    _BOATS_CACHE.clear()
    _RAW_CACHE.clear()
    # 模拟美东周日 20:30 ET 夜盘实时交易中，但 BOATS 滞后卡在 2 天前
    now_night = int(datetime(2026, 12, 6, 20, 30, 0, tzinfo=ET).timestamp())
    stale_boats_ts = int(datetime(2026, 12, 4, 3, 55, 0, tzinfo=ET).timestamp())
    stale_bar = BarModel(ts=stale_boats_ts, open=40.0, high=40.5, low=39.8, close=40.2, volume=900, session="overnight", trade_date="2026-12-04")
    fresh_rh_bars = [
        BarModel(ts=now_night - 60, open=38.0, high=38.1, low=37.9, close=38.05, volume=500, session="overnight", trade_date="2026-12-07"),
        BarModel(ts=now_night - 45, open=38.05, high=38.2, low=38.0, close=38.15, volume=600, session="overnight", trade_date="2026-12-07"),
    ]

    async def _boats_stale(syms, **kwargs):
        return {syms[0]: [stale_bar]}

    async def _rh_fresh(syms, **kwargs):
        return {syms[0]: fresh_rh_bars}

    monkeypatch.setattr("app.providers.overnight.fetch_boats_overnight_batch", _boats_stale)
    monkeypatch.setattr("app.providers.overnight.fetch_overnight_batch_raw", _rh_fresh)
    monkeypatch.setattr("app.providers.overnight._time.time", lambda: float(now_night))

    res = await fetch_symbol_overnight_bars("SOXL", "1m")
    assert len(res) == 2
    assert res[0].ts == stale_boats_ts
    assert res[-1].ts == now_night - 60
    assert res[-1].close == 38.15


@pytest.mark.asyncio
async def test_streamer_overnight_fallback_pushes_silent_us_equity(tmp_path, monkeypatch):
    from app.models import QuoteModel
    from app.services import streamer as st_mod
    from app.services.streamer import QuoteStreamer

    db_path = str(tmp_path / "ov_stream.db")
    init_db(db_path)
    store = BarStoreService(provider=_NoopProvider(), db_path=db_path)
    qs = QuoteStreamer(provider=_NoopProvider(), bar_store=store, enable_yahoo_ws=True, db_path=db_path)

    now_night = int(datetime(2026, 12, 6, 20, 35, 0, tzinfo=ET).timestamp())
    monkeypatch.setattr(st_mod.time, "time", lambda: float(now_night))
    monkeypatch.setattr(st_mod.settings, "openview_enable_overnight_backfill", True)

    # 预先放入一个旧的 closed 报价与活跃订阅客户端
    qs._latest_quotes.set("SOXL", QuoteModel(symbol="SOXL", price=36.10, prev_close=40.0, session="closed", session_label="休市", updated_at=now_night))
    sent_payloads: list[dict] = []

    class _FakeWS:
        async def send_text(self, text: str):
            sent_payloads.append(json.loads(text))

    fake_ws = _FakeWS()
    qs._clients[fake_ws] = {"symbols": {"SOXL"}, "active_panes": {("SOXL", "1m")}}
    qs._symbol_clients["SOXL"] = {fake_ws}
    qs._pair_clients[("SOXL", "1m")] = {fake_ws}

    rh_15s = [
        BarModel(ts=now_night - 15, open=38.00, high=38.10, low=37.95, close=38.08, volume=1200, session="overnight", trade_date="2026-12-07"),
    ]

    async def _fake_rh_batch(syms, **kwargs):
        assert "SOXL" in syms
        return {"SOXL": rh_15s}

    monkeypatch.setattr(st_mod, "fetch_overnight_batch_raw", _fake_rh_batch)

    async def _empty_rh_quotes(syms, **kwargs):
        return {}

    monkeypatch.setattr(st_mod, "fetch_robinhood_quotes_batch", _empty_rh_quotes)
    await qs._poll_silent_overnight_symbols()

    q_after = qs._latest_quotes.get("SOXL")
    assert q_after is not None
    assert q_after.price == 38.08
    assert q_after.session == "overnight"
    assert q_after.session_label == "夜盘"
    b_after = qs._latest_bars.get(("SOXL", "1m"))
    assert b_after is not None and b_after.close == 38.08
    assert any(p.get("type") == "quote" and p["data"]["price"] == 38.08 for p in sent_payloads)
    assert any(p.get("type") == "bar" and p["symbol"] == "SOXL" and p["bar"]["close"] == 38.08 for p in sent_payloads)


@pytest.mark.asyncio
async def test_archiver_sync_active_non_us_markets(tmp_path):
    db_path = str(tmp_path / "arch_24h.db")
    init_db(db_path)

    ts0 = 1796346000  # aligned 5m & 1m

    class _Fake24hProvider(_NoopProvider):
        def __init__(self) -> None:
            self.called: list[tuple[str, str]] = []

        async def fetch_bars(self, symbol: str, interval: str, period: str | None = None):
            self.called.append((symbol, interval))
            if interval == "1m":
                return [
                    BarModel(ts=ts0 + 60 * i, open=80 + i, high=81 + i, low=79 + i, close=80.5 + i, volume=100, session="futures", trade_date="2026-12-04")
                    for i in range(4)
                ]
            return [
                BarModel(ts=ts0 + 300 * i, open=80, high=82, low=78, close=81, volume=300, session="futures", trade_date="2026-12-04")
                for i in range(3)
            ]

    provider = _Fake24hProvider()
    store = BarStoreService(provider=provider, db_path=db_path)
    archiver = BackgroundArchiver(bar_store=store, interval_sec=300, db_path=db_path)
    saved = await archiver.sync_active_non_us_markets()
    assert saved > 0
    assert any(sym == "CL=F" for sym, _ in provider.called)
    assert all(sym not in ("SPY", "QQQ", "NVDA") for sym, _ in provider.called)
    bars_2m, _ = store.read_cached_bars("CL=F", "2m", "eth", limit=10)
    bars_15m, _ = store.read_cached_bars("CL=F", "15m", "eth", limit=10)
    assert len(bars_2m) == 2
    assert len(bars_15m) == 1


@pytest.mark.asyncio
async def test_streamer_overnight_fallback_updates_watchlist_and_uses_rh_reg_close(tmp_path, monkeypatch):
    from app.models import QuoteModel
    from app.services import streamer as st_mod
    from app.services.streamer import QuoteStreamer

    db_path = str(tmp_path / "ov_wl.db")
    init_db(db_path)
    store = BarStoreService(provider=_NoopProvider(), db_path=db_path)
    qs = QuoteStreamer(provider=_NoopProvider(), bar_store=store, enable_yahoo_ws=True, db_path=db_path)

    now_night = int(datetime(2026, 12, 6, 21, 10, 0, tzinfo=ET).timestamp())
    monkeypatch.setattr(st_mod.time, "time", lambda: float(now_night))
    monkeypatch.setattr(st_mod.settings, "openview_enable_overnight_backfill", True)

    # 预先写入带有跨日旧昨收(40.0)的报价，应被 Robinhood last_trade_price(33.35) 覆盖
    qs._latest_quotes.set("SOXL", QuoteModel(symbol="SOXL", price=33.35, prev_close=40.0, session="post", session_label="盘后", updated_at=now_night - 3600))
    sent_payloads: list[dict] = []

    class _FakeWS:
        async def send_text(self, text: str):
            sent_payloads.append(json.loads(text))

    fake_ws = _FakeWS()
    qs._clients[fake_ws] = {"symbols": {"SOXL", "QQQ"}, "active_panes": {("SOXL", "5m")}}
    qs._symbol_clients["SOXL"] = {fake_ws}
    qs._symbol_clients["QQQ"] = {fake_ws}
    qs._pair_clients[("SOXL", "5m")] = {fake_ws}

    async def _fake_rh_batch(syms, **kwargs):
        assert {"SOXL", "QQQ"}.issubset(set(syms))
        return {
            "SOXL": [BarModel(ts=now_night - 15, open=35.5, high=35.7, low=35.4, close=35.67, volume=100, session="overnight", trade_date="2026-12-07")],
            "QQQ": [BarModel(ts=now_night - 15, open=649.0, high=649.3, low=648.9, close=649.14, volume=200, session="overnight", trade_date="2026-12-07")],
        }

    async def _fake_rh_quotes(syms, **kwargs):
        return {
            "SOXL": {"last_trade_price": 33.35, "previous_close": 38.20},
            "QQQ": {"last_trade_price": 644.16, "previous_close": 654.41},
        }

    monkeypatch.setattr(st_mod, "fetch_overnight_batch_raw", _fake_rh_batch)
    monkeypatch.setattr(st_mod, "fetch_robinhood_quotes_batch", _fake_rh_quotes)

    await qs._poll_silent_overnight_symbols(include_watchlist=True)

    soxl_q = qs._latest_quotes.get("SOXL")
    qqq_q = qs._latest_quotes.get("QQQ")
    assert soxl_q is not None and soxl_q.price == 35.67 and soxl_q.prev_close == 33.35
    assert soxl_q.change_percent is not None and soxl_q.change_percent > 6.5
    assert qqq_q is not None and qqq_q.price == 649.14 and qqq_q.prev_close == 644.16
    assert any(p.get("type") == "quote" and p["data"]["symbol"] == "QQQ" for p in sent_payloads)
    assert any(p.get("type") == "bar" and p["symbol"] == "SOXL" for p in sent_payloads)


@pytest.mark.asyncio
async def test_yahoo_v8_quote_si_f_snxx_post_and_soxl_overnight(monkeypatch):
    from app.providers import overnight as ov_mod
    from app.providers import yahoo as yh_mod
    from app.providers.yahoo import YahooProvider

    ov_mod._RAW_CACHE.clear()
    now_night = int(datetime(2026, 12, 7, 21, 5, 0, tzinfo=ET).timestamp())  # 美东 21:05 夜盘
    reg_ts = int(datetime(2026, 12, 7, 16, 0, 0, tzinfo=ET).timestamp())
    post_ts = int(datetime(2026, 12, 7, 19, 59, 0, tzinfo=ET).timestamp())

    monkeypatch.setattr(yh_mod.time, "time", lambda: float(now_night))

    class _Resp:
        def __init__(self, body: dict):
            self._body = body

        def raise_for_status(self):
            return None

        def json(self):
            return self._body

    class _FakeHttp:
        async def get(self, url: str, params=None, headers=None, timeout=8.0):
            sym = url.rsplit("/", 1)[-1]
            if sym == "SI=F":
                return _Resp({
                    "chart": {
                        "result": [{
                            "meta": {
                                "symbol": "SI=F",
                                "regularMarketPrice": 46.07,
                                "regularMarketTime": now_night - 300,
                                "previousClose": 45.062,
                                "shortName": "Silver Mar 27",
                                "currency": "USD",
                            },
                            "timestamp": [now_night - 60],
                            "indicators": {"quote": [{"close": [46.12]}]},
                        }]
                    }
                })
            if sym == "SNXX":
                return _Resp({
                    "chart": {
                        "result": [{
                            "meta": {
                                "symbol": "SNXX",
                                "regularMarketPrice": 2.10,
                                "regularMarketTime": reg_ts,
                                "previousClose": 2.70,
                                "shortName": "Tradr 2X Long SNDK Daily ETF",
                                "currency": "USD",
                            },
                            "timestamp": [post_ts],
                            "indicators": {"quote": [{"close": [2.05]}]},
                        }]
                    }
                })
            return _Resp({
                "chart": {
                    "result": [{
                        "meta": {
                            "symbol": "SOXL",
                            "regularMarketPrice": 33.36,
                            "regularMarketTime": reg_ts,
                            "previousClose": 38.20,
                            "shortName": "Direxion Daily Semi Bull",
                            "currency": "USD",
                        },
                        "timestamp": [post_ts],
                        "indicators": {"quote": [{"close": [33.20]}]},
                    }]
                }
            })

    async def _fake_rh(syms, **kwargs):
        if syms[0] == "SOXL":
            return {"SOXL": [BarModel(ts=now_night - 15, open=35.6, high=35.7, low=35.5, close=35.67, volume=50, session="overnight", trade_date="2026-12-08")]}
        return {}

    monkeypatch.setattr(yh_mod, "get_http_client", lambda: _FakeHttp())
    monkeypatch.setattr(yh_mod, "fetch_overnight_batch_raw", _fake_rh)

    prov = YahooProvider(enable_overnight_backfill=True)
    q_si = await prov.fetch_quote("SI=F")
    assert q_si.price == 46.12
    assert q_si.prev_close == 45.062
    assert abs((q_si.change_percent or 0.0) - ((46.12 - 45.062) / 45.062) * 100.0) < 0.01

    q_snxx = await prov.fetch_quote("SNXX")
    assert q_snxx.price == 2.05
    assert q_snxx.prev_close == 2.10
    assert q_snxx.session == "post" and q_snxx.session_label == "盘后"

    q_soxl = await prov.fetch_quote("SOXL")
    assert q_soxl.price == 35.67
    assert q_soxl.prev_close == 33.36
    assert q_soxl.session == "overnight" and q_soxl.session_label == "夜盘"


@pytest.mark.asyncio
async def test_streamer_poll_silent_non_us_symbols_updates_futures_quote_and_bar(tmp_path):
    from app.models import QuoteModel
    from app.services.streamer import QuoteStreamer

    class _FutProvider(_NoopProvider):
        async def fetch_quote(self, symbol: str):
            return QuoteModel(
                symbol=symbol,
                name="COMEX 黄金期货",
                price=3812.5,
                prev_close=3784.8,
                change=27.7,
                change_percent=0.73,
                market_type="futures",
                session="futures",
                session_label="连续交易",
                updated_at=1796710200,
            )

    db_path = str(tmp_path / "fut_stream.db")
    init_db(db_path)
    prov = _FutProvider()
    store = BarStoreService(provider=prov, db_path=db_path)
    qs = QuoteStreamer(provider=prov, bar_store=store, enable_yahoo_ws=True, db_path=db_path)

    sent: list[dict] = []

    class _FakeWS:
        async def send_text(self, text: str):
            sent.append(json.loads(text))

    ws = _FakeWS()
    qs._clients[ws] = {"symbols": {"GC=F", "SOXL", "BTC-USD"}, "active_panes": {("GC=F", "5m")}}
    qs._symbol_clients["GC=F"] = {ws}
    qs._symbol_clients["SOXL"] = {ws}
    qs._symbol_clients["BTC-USD"] = {ws}
    qs._pair_clients[("GC=F", "5m")] = {ws}

    await qs._poll_silent_non_us_symbols()

    q_gc = qs._latest_quotes.get("GC=F")
    b_gc = qs._latest_bars.get(("GC=F", "5m"))
    assert q_gc is not None and q_gc.price == 3812.5 and q_gc.prev_close == 3784.8
    assert b_gc is not None and b_gc.close == 3812.5 and b_gc.ts == 1796710200
    assert any(p.get("type") == "quote" and p["data"]["symbol"] == "GC=F" for p in sent)
    assert any(p.get("type") == "bar" and p["symbol"] == "GC=F" and p["bar"]["close"] == 3812.5 for p in sent)


@pytest.mark.asyncio
async def test_yahoo_v8_quote_open_0932_does_not_zero_change_and_weekend_shows_closed(monkeypatch):
    from app.providers import yahoo as yahoo_mod

    prov = YahooProvider(enable_overnight_backfill=False)
    ts_open_0932 = int(datetime(2026, 12, 7, 9, 32, tzinfo=ET).timestamp())
    ts_reg_lag = int(datetime(2026, 12, 7, 9, 30, tzinfo=ET).timestamp())
    ts_sat_noon = int(datetime(2026, 12, 12, 12, 0, tzinfo=ET).timestamp())
    ts_fri_post = int(datetime(2026, 12, 11, 17, 15, tzinfo=ET).timestamp())
    ts_fri_close = int(datetime(2026, 12, 11, 16, 0, tzinfo=ET).timestamp())

    fake_payload: dict = {}

    class _Resp:
        def raise_for_status(self):
            return None

        def json(self):
            return fake_payload

    class _FakeHttp:
        async def get(self, url, params=None, headers=None, timeout=8.0):
            return _Resp()

    monkeypatch.setattr(yahoo_mod, "get_http_client", lambda: _FakeHttp())

    # 场景 1：美东周一 09:32 开盘瞬间，1m 柱比 regularMarketTime 新 > 60s，prev_close 必须保持昨收 previousClose，不能错用 reg_px 导致归零
    monkeypatch.setattr(yahoo_mod.time, "time", lambda: ts_open_0932)
    fake_payload = {
        "chart": {
            "result": [
                {
                    "meta": {
                        "regularMarketPrice": 102.0,
                        "regularMarketTime": ts_reg_lag,
                        "previousClose": 100.0,
                        "shortName": "NVIDIA Corp",
                        "currency": "USD",
                    },
                    "timestamp": [ts_open_0932],
                    "indicators": {"quote": [{"close": [103.5]}]},
                }
            ]
        }
    }
    q_open = await prov._fetch_v8_chart_quote("NVDA")
    assert q_open is not None
    assert q_open.price == 103.5
    assert q_open.prev_close == 100.0
    assert q_open.change == pytest.approx(3.5)
    assert q_open.session == "regular"

    # 场景 2：周六休市时，即使最后 1m 柱来自周五盘后，session 也必须显示 closed（休市）
    monkeypatch.setattr(yahoo_mod.time, "time", lambda: ts_sat_noon)
    fake_payload = {
        "chart": {
            "result": [
                {
                    "meta": {
                        "regularMarketPrice": 2.10,
                        "regularMarketTime": ts_fri_close,
                        "previousClose": 2.00,
                        "shortName": "Tradr 2X Long SNDK Daily ETF",
                        "currency": "USD",
                    },
                    "timestamp": [ts_fri_post],
                    "indicators": {"quote": [{"close": [2.05]}]},
                }
            ]
        }
    }
    q_wknd = await prov._fetch_v8_chart_quote("SNXX")
    assert q_wknd is not None
    assert q_wknd.price == 2.05
    assert q_wknd.prev_close == 2.10
    assert q_wknd.session == "closed"
    assert q_wknd.session_label == "休市"


@pytest.mark.asyncio
async def test_streamer_polls_silent_us_premarket_and_avoids_cold_start_null_prev_close(tmp_path, monkeypatch):
    from app.models import QuoteModel
    from app.services import streamer as streamer_mod

    ts_pre_0610 = int(datetime(2026, 12, 7, 6, 10, tzinfo=ET).timestamp())
    monkeypatch.setattr(streamer_mod.time, "time", lambda: ts_pre_0610)

    fetched_quotes: list[str] = []

    class _PreProvider(_NoopProvider):
        async def fetch_bars(self, symbol: str, interval: str, period: str | None = None):
            return [BarModel(ts=ts_pre_0610 - 300, open=34.0, high=35.0, low=33.8, close=34.5, volume=100, session="pre", trade_date="2026-12-07")]

        async def fetch_quote(self, symbol: str):
            fetched_quotes.append(symbol)
            return QuoteModel(
                symbol=symbol,
                name=symbol,
                price=35.2,
                prev_close=33.35,
                change=1.85,
                change_percent=5.55,
                market_type="us_equity",
                session="pre",
                session_label="盘前",
                updated_at=ts_pre_0610,
            )

    db_path = str(tmp_path / "us_pre.db")
    init_db(db_path)
    prov = _PreProvider()
    store = BarStoreService(provider=prov, db_path=db_path)
    qs = QuoteStreamer(provider=prov, bar_store=store, enable_yahoo_ws=True, db_path=db_path)

    sent: list[dict] = []

    class _FakeWS:
        async def send_text(self, text: str):
            sent.append(json.loads(text))

    ws = _FakeWS()
    qs._clients[ws] = {"symbols": {"SOXL", "SNXX"}, "active_panes": {("SOXL", "5m")}}
    qs._symbol_clients["SOXL"] = {ws}
    qs._symbol_clients["SNXX"] = {ws}
    qs._pair_clients[("SOXL", "5m")] = {ws}

    # 验证冷启动先拉 K 线时不写入 prev_close=None 的残缺报价污染缓存
    await qs._fetch_and_broadcast([], [("SOXL", "5m")], refresh_bars=False)
    assert qs._latest_quotes.get("SOXL") is None
    qs.seed_quote(QuoteModel(symbol="NVDA", name="NVDA", price=100.0, prev_close=None, updated_at=ts_pre_0610))
    assert qs.get_fresh_quote("NVDA", max_age_sec=30.0) is None

    # 验证盘前时段能同时刷新静默活跃美股与静默自选美股
    await qs._poll_silent_us_symbols(include_watchlist=True)
    assert set(fetched_quotes) == {"SOXL", "SNXX"}
    assert qs.get_fresh_quote("SOXL", max_age_sec=30.0) is not None
    assert qs._latest_quotes.get("SNXX") is not None and qs._latest_quotes.get("SNXX").prev_close == 33.35
    assert any(p.get("type") == "bar" and p["symbol"] == "SOXL" and p["bar"]["close"] == 35.2 for p in sent)


@pytest.mark.asyncio
async def test_streamer_non_us_skips_closed_and_rotates_over_25_and_summary_overlays_live(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.models import QuoteModel
    from app.routers.market import router as market_router
    from app.services import streamer as streamer_mod

    # 2026-12-06 周日 18:10 ET：期货已于 18:00 ET 开市，东京(08:10)/香港(07:10)/美股指数全部休市
    ts_sun_1810 = int(datetime(2026, 12, 6, 18, 10, tzinfo=ET).timestamp())
    monkeypatch.setattr(streamer_mod.time, "time", lambda: ts_sun_1810)

    polled: list[str] = []

    class _MixedProvider(_NoopProvider):
        async def fetch_quote(self, symbol: str):
            polled.append(symbol)
            return QuoteModel(
                symbol=symbol,
                name=symbol,
                price=100.5,
                prev_close=100.0,
                change=0.5,
                change_percent=0.5,
                market_type="futures",
                session="futures",
                session_label="连续交易",
                updated_at=ts_sun_1810,
            )

        async def fetch_summary(self, symbol: str):
            return {
                "symbol": symbol,
                "name": "现货黄金 / 国际金价 (GOLD)",
                "exchange": "TVC",
                "price": 3700.0,
                "prev_close": 3690.0,
                "day_high": 3710.0,
                "day_low": 3685.0,
                "market_type": "futures",
                "session": "closed",
                "session_label": "休市",
            }

    db_path = str(tmp_path / "non_us.db")
    init_db(db_path)
    prov = _MixedProvider()
    store = BarStoreService(provider=prov, db_path=db_path)
    qs = QuoteStreamer(provider=prov, bar_store=store, enable_yahoo_ws=True, db_path=db_path)

    class _FakeWS:
        async def send_text(self, text: str):
            return None

    ws = _FakeWS()
    # 放入已缓存闭市的 2800.HK（字典序最靠前）与 ^N225，再加 27 个连续交易期货，验证跳过休市且两轮覆盖全 27 个
    fut_syms = [f"C{i:02d}=F" for i in range(27)]
    qs._clients[ws] = {"symbols": {"2800.HK", "^N225", *fut_syms}, "active_panes": set()}
    for s in ["2800.HK", "^N225", *fut_syms]:
        qs._symbol_clients[s] = {ws}
    for closed_sym, closed_px in (("2800.HK", 21.5), ("^N225", 39000.0)):
        qs._latest_quotes.set(
            closed_sym,
            QuoteModel(symbol=closed_sym, name=closed_sym, price=closed_px, prev_close=closed_px - 0.1, session="closed", session_label="休市", updated_at=ts_sun_1810 - 3600),
        )

    await qs._poll_silent_non_us_symbols()
    assert "2800.HK" not in polled and "^N225" not in polled
    assert len(polled) == 25
    first_round = set(polled)

    polled.clear()
    await qs._poll_silent_non_us_symbols()
    assert "2800.HK" not in polled and "^N225" not in polled
    assert len(set(polled) | first_round) == 27

    # 检验 /api/summary/{symbol} 自动叠加 streamer 实时报价与最高价
    qs.seed_quote(
        QuoteModel(
            symbol="XAUUSD",
            name="现货黄金",
            price=3789.5,
            prev_close=3780.0,
            market_type="futures",
            session="futures",
            session_label="连续交易",
            updated_at=ts_sun_1810,
        )
    )
    app = FastAPI()
    app.include_router(market_router)
    app.state.provider = prov
    app.state.streamer = qs
    client = TestClient(app)
    resp = client.get("/api/summary/XAUUSD")
    assert resp.status_code == 200
    body = resp.json()
    assert body["price"] == 3789.5
    assert body["prev_close"] == 3780.0
    assert body["day_high"] == 3789.5
    assert body["session"] == "futures"
