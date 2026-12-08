"""TradingView 零延迟现货贵金属数据源、路由及实时 WebSocket 推流单元测试。"""

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest

from datetime import datetime
from zoneinfo import ZoneInfo

from app.db import init_db
from app.providers.composite import CompositeMarketDataProvider
from app.providers.overnight import _pack_tv_msg, parse_tv_frames
from app.providers.tv_spot import TvSpotProvider
from app.providers.yahoo import YahooProvider
from app.services.bar_store import BarStoreService
from app.services.streamer import QuoteStreamer, apply_tick_to_bar
from app.services.tv_live import TvSpotLiveClient, normalize_tv_spot_tick
from app.sessions import detect_market_type, is_tv_spot_symbol, to_tv_spot_symbol


def test_tv_spot_symbol_mapping_and_market_type():
    assert is_tv_spot_symbol("XAUUSD")
    assert is_tv_spot_symbol("XAUUSD=X")
    assert is_tv_spot_symbol("XAGUSD")
    assert is_tv_spot_symbol("XAGUSD=X")
    # 短词 GOLD / SILVER 不应劫持同名美股（如 Gold.com, Inc.）
    assert not is_tv_spot_symbol("GOLD")
    assert not is_tv_spot_symbol("gold")
    assert not is_tv_spot_symbol("SILVER")
    assert detect_market_type("GOLD") == "us_equity"
    assert not is_tv_spot_symbol("GC=F")
    assert to_tv_spot_symbol("XAUUSD") == "TVC:GOLD"
    assert to_tv_spot_symbol("XAGUSD") == "TVC:SILVER"
    assert detect_market_type("XAUUSD") == "futures"
    assert detect_market_type("XAGUSD") == "futures"


@pytest.mark.asyncio
async def test_tv_spot_provider_quote_and_search(monkeypatch):
    from app.providers import tv_spot as tv_mod

    class _Resp:
        def raise_for_status(self):
            return None

        def json(self):
            return {
                "totalCount": 1,
                "data": [
                    {
                        "s": "TVC:GOLD",
                        "d": [3786.53, 0.1706, 6.45, 3780.08, 3795.43, 3761.675, "Gold"],
                    }
                ],
            }

    class _FakeHttp:
        async def post(self, url, json=None, headers=None, timeout=6.0):
            assert json["symbols"]["tickers"] == ["TVC:GOLD"]
            return _Resp()

    monkeypatch.setattr(tv_mod, "get_http_client", lambda: _FakeHttp())
    prov = TvSpotProvider()
    q = await prov.fetch_quote("XAUUSD")
    assert q.price == 3786.53
    assert round(q.prev_close or 0.0, 2) == 3780.08
    assert q.change == 6.45
    assert q.market_type == "futures"
    assert q.session == "futures"

    hits = await prov.search_symbols("黄金")
    assert any(h.symbol == "XAUUSD" and h.exchange == "TVC" for h in hits)


@pytest.mark.asyncio
async def test_tv_spot_provider_fetch_bars_alignment_and_macro_date(monkeypatch):
    from app.providers import tv_spot as tv_mod

    ts_5m_unaligned = 1796713215  # 应向 300s 对齐到 1796713200
    ts_1d_ny_open = 1796684400  # 2026-12-07 23:00 UTC -> +4h = 2026-12-08

    class _FakeChartWS:
        def __init__(self) -> None:
            self._queue: list[str] = []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def send(self, msg: str):
            for obj in parse_tv_frames(msg):
                if obj.get("m") == "create_series":
                    tv_res = obj["p"][4]
                    pts = (
                        [{"v": [ts_1d_ny_open, 3780.0, 3795.0, 3761.0, 3787.0, 0]}]
                        if tv_res == "1D"
                        else [{"v": [ts_5m_unaligned, 3785.0, 3788.0, 3784.0, 3786.5, 10]}]
                    )
                    self._queue.append(_pack_tv_msg("timescale_update", ["cs_1", {"s_1": {"s": pts}}]))
                    self._queue.append(_pack_tv_msg("series_completed", ["cs_1", "s_1", "ok"]))

        async def recv(self) -> str:
            return self._queue.pop(0)

    monkeypatch.setattr(tv_mod, "async_ws_connect", lambda *args, **kwargs: _FakeChartWS())
    prov = TvSpotProvider()

    bars_5m = await prov.fetch_bars("XAUUSD", "5m")
    assert len(bars_5m) == 1
    assert bars_5m[0].ts == 1796713200
    assert bars_5m[0].close == 3786.5
    assert bars_5m[0].session == "futures"

    bars_1d = await prov.fetch_bars("XAUUSD", "1d")
    assert len(bars_1d) == 1
    assert bars_1d[0].trade_date == "2026-12-08"


@pytest.mark.asyncio
async def test_composite_routes_tv_spot_and_streamer_live_ticks(tmp_path: Path):
    comp = CompositeMarketDataProvider(yahoo=YahooProvider(), tv_spot=TvSpotProvider())
    assert comp._pick("XAUUSD") is comp.tv_spot
    assert comp._pick("XAGUSD") is comp.tv_spot
    assert comp._pick("GC=F") is comp.yahoo

    norm = normalize_tv_spot_tick(
        {"lp": 3787.685, "ch": 7.605, "chp": 0.2, "prev_close_price": 3780.08, "lp_time": 1796713281},
        "XAUUSD",
    )
    assert norm is not None
    q, tick_ts, _ = norm
    assert q.symbol == "XAUUSD" and q.price == 3787.685 and q.prev_close == 3780.08
    assert tick_ts == 1796713281

    class _FakeLiveWS:
        def __init__(self, frames: list[str]) -> None:
            self._q: asyncio.Queue[str] = asyncio.Queue()
            for f in frames:
                self._q.put_nowait(f)
            self.sent: list[str] = []

        async def send(self, msg: str) -> None:
            self.sent.append(msg)

        async def close(self) -> None:
            self._q.put_nowait("")

        def __aiter__(self):
            return self

        async def __anext__(self) -> str:
            item = await self._q.get()
            if not item:
                raise StopAsyncIteration
            return item

    frames = [
        _pack_tv_msg(
            "qsd",
            ["qs_1", {"n": "TVC:GOLD", "v": {"lp": 3786.53, "ch": 6.45, "chp": 0.17, "prev_close_price": 3780.08, "lp_time": 1796713205}}],
        ),
        # 增量 qsd 不带 prev_close_price 时，客户端应自动保留同连接状态里的 prev_close_price
        _pack_tv_msg(
            "qsd",
            ["qs_1", {"n": "TVC:GOLD", "v": {"lp": 3788.10, "ch": 8.02, "chp": 0.21, "lp_time": 1796713220}}],
        ),
    ]

    @asynccontextmanager
    async def mock_tv_connect(_url: str):
        yield _FakeLiveWS(frames)

    db_file = str(tmp_path / "tv_stream.db")
    init_db(db_file)
    store = BarStoreService(provider=comp, db_path=db_file)
    tv_cli = TvSpotLiveClient(ws_connect=mock_tv_connect)
    yahoo_seen: list[set[str]] = []

    class _StubYahooClient:
        def set_subscriptions(self, syms: set[str]) -> None:
            yahoo_seen.append(set(syms))

        async def run(self, *args, **kwargs):
            await asyncio.sleep(10)

        async def stop(self):
            return None

    streamer = QuoteStreamer(
        provider=comp,
        bar_store=store,
        enable_yahoo_ws=True,
        yahoo_client=_StubYahooClient(),  # type: ignore[arg-type]
        tv_client=tv_cli,
        throttle_sec=0.0,
        db_path=db_file,
    )

    class _ClientWS:
        def __init__(self) -> None:
            self.sent: list[dict[str, Any]] = []

        async def accept(self) -> None:
            return None

        async def send_text(self, text: str) -> None:
            self.sent.append(json.loads(text))

    cws = _ClientWS()
    streamer.start()
    try:
        await streamer.register(cws)  # type: ignore[arg-type]
        streamer.update_subscription(cws, symbols=["XAUUSD", "GC=F"], active_symbol="XAUUSD", interval="5m")  # type: ignore[arg-type]
        for _ in range(30):
            if any(m.get("type") == "quote" and m["data"]["price"] == 3788.10 for m in cws.sent):
                break
            await asyncio.sleep(0.05)
    finally:
        await streamer.stop()

    assert any("GC=F" in s and "XAUUSD" not in s for s in yahoo_seen)
    gold_quotes = [m["data"] for m in cws.sent if m.get("type") == "quote" and m["data"]["symbol"] == "XAUUSD"]
    assert any(q["price"] == 3788.10 and q["prev_close"] == 3780.08 for q in gold_quotes)
    gold_bars = [m["bar"] for m in cws.sent if m.get("type") == "bar" and m.get("symbol") == "XAUUSD"]
    assert any(b["close"] == 3788.10 and b["ts"] == 1796713200 for b in gold_bars)


def test_tv_spot_1d_live_tick_ny17_rollover_no_duplicate_bar():
    et = ZoneInfo("America/New_York")
    prov = TvSpotProvider()
    # 周一 2026-12-07 18:00 ET 开盘日线柱，按 NY 17:00 日切归属周二 2026-12-08
    ts_mon_18et = int(datetime(2026, 12, 7, 18, 0, tzinfo=et).timestamp())
    hist_bars = prov._parse_series_bars("XAUUSD", "1d", [[ts_mon_18et, 3780.0, 3790.0, 3775.0, 3785.0, 0]])
    assert len(hist_bars) == 1
    hist_bar = hist_bars[0]
    assert hist_bar.session == "futures"
    assert hist_bar.trade_date == "2026-12-08"

    # 同交易日美东周一 19:30 ET 实时 Tick 必须原地合并，不能新开错位日线柱
    ts_mon_1930et = int(datetime(2026, 12, 7, 19, 30, tzinfo=et).timestamp())
    merged_bar = apply_tick_to_bar(hist_bar, "XAUUSD", "1d", 3792.0, ts_mon_1930et)
    assert merged_bar is not None
    assert merged_bar.ts == hist_bar.ts
    assert merged_bar.trade_date == "2026-12-08"
    assert merged_bar.high == 3792.0
    assert merged_bar.close == 3792.0

    # 跨过周二 17:00 ET 日切，周二 17:30 ET 实时 Tick 正确开启 2026-12-09 新日线柱
    ts_tue_1730et = int(datetime(2026, 12, 8, 17, 30, tzinfo=et).timestamp())
    next_bar = apply_tick_to_bar(merged_bar, "XAUUSD", "1d", 3795.0, ts_tue_1730et)
    assert next_bar is not None
    assert next_bar.trade_date == "2026-12-09"
    assert next_bar.ts > hist_bar.ts
