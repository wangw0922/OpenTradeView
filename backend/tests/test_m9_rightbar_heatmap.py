"""M9 右侧工具栏后端测试：多分组自选色标、交易笔记、市场筛选器、日历、聚合新闻与大盘云图 Treemap。"""

import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.config import settings
from app.main import create_app
from app.models import (
    AnalystRatingsModel,
    BarModel,
    FundamentalsResponse,
    MarketEventModel,
    NewsItemModel,
    QuoteModel,
    SearchResultModel,
)
from app.providers.base import MarketDataProvider


class DummyM9Provider(MarketDataProvider):
    async def fetch_bars(self, symbol: str, interval: str, period: str | None = None) -> list[BarModel]:
        return []

    async def fetch_quote(self, symbol: str) -> QuoteModel:
        sym = symbol.upper()
        base = 200.0 if sym in {"NVDA", "AAPL", "MSFT"} else 95.0
        pct = 3.25 if sym in {"NVDA", "MSFT"} else (-1.8 if sym == "TSLA" else 0.75)
        return QuoteModel(symbol=sym, name=sym, price=base, prev_close=base / (1 + pct / 100.0), change_percent=pct)

    async def search_symbols(self, query: str) -> list[SearchResultModel]:
        return []

    async def fetch_summary(self, symbol: str) -> dict[str, Any]:
        return {"symbol": symbol}

    async def fetch_events(self, symbol: str) -> list[MarketEventModel]:
        now = int(time.time())
        return [
            MarketEventModel(
                ts=now + 86400,
                date="2026-12-04",
                event_type="E",
                title=f"{symbol} 财报发布",
                detail="预期 EPS: 2.10",
                value=2.10,
            ),
            MarketEventModel(
                ts=now + 2 * 86400,
                date="2026-12-05",
                event_type="D",
                title=f"{symbol} 现金分红",
                detail="每股 $0.25",
                value=0.25,
            ),
        ]

    async def fetch_fundamentals(self, symbol: str, period_type: str = "annual") -> FundamentalsResponse:
        now = int(time.time())
        return FundamentalsResponse(
            symbol=symbol,
            period_type="annual",
            income=[],
            balance=[],
            cashflow=[],
            ratings=AnalystRatingsModel(),
            news=[
                NewsItemModel(
                    title=f"{symbol} 季度业绩表现超预期",
                    publisher="Reuters",
                    link=f"https://example.com/{symbol.lower()}",
                    published_at=now - 120,
                    summary="摘要内容",
                )
            ],
        )


def test_watchlist_groups_and_flags(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    app = create_app(db_path=str(tmp_path / "m9_wl.db"), provider=DummyM9Provider(), enable_background_tasks=False)

    with TestClient(app) as client:
        groups = client.get("/api/watchlist/groups").json()
        assert any(g["id"] == "default" for g in groups)

        # 不能删除默认分组
        assert client.delete("/api/watchlist/groups/default").status_code == 400

        # 创建自定义分组并重命名
        g_res = client.post("/api/watchlist/groups", json={"name": "AI 核心"})
        assert g_res.status_code == 200
        gid = g_res.json()["id"]
        assert client.put(f"/api/watchlist/groups/{gid}", json={"name": "AI 龙头"}).json()["name"] == "AI 龙头"

        # 绑定自选股分组与四色旗标
        p1 = client.patch("/api/watchlist/NVDA", json={"group_id": gid, "flag_color": "red"})
        assert p1.status_code == 200
        assert p1.json()["group_id"] == gid
        assert p1.json()["flag_color"] == "red"

        filtered = client.get(f"/api/watchlist?group_id={gid}&flag_color=red").json()
        assert [i["symbol"] for i in filtered] == ["NVDA"]

        # 清空旗标
        p2 = client.patch("/api/watchlist/NVDA", json={"flag_color": None})
        assert p2.status_code == 200
        assert p2.json()["flag_color"] is None

        # 删除分组后标的回到 default
        assert client.delete(f"/api/watchlist/groups/{gid}").status_code == 200
        wl = {i["symbol"]: i for i in client.get("/api/watchlist").json()}
        assert wl["NVDA"]["group_id"] == "default"


def test_notes_and_market_hub_heatmap(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "openview_access_password", "")
    app = create_app(db_path=str(tmp_path / "m9_hub.db"), provider=DummyM9Provider(), enable_background_tasks=False)

    with TestClient(app) as client:
        # 1. 复盘交易笔记 CRUD 与搜索
        n1 = client.post("/api/notes", json={"symbol": "aapl", "title": "突破前高计划", "content": "放量回踩入场"})
        assert n1.status_code == 200
        nid = n1.json()["id"]
        assert n1.json()["symbol"] == "AAPL"
        assert len(client.get("/api/notes?symbol=AAPL&q=前高").json()) == 1
        assert client.put(f"/api/notes/{nid}", json={"title": "突破前高计划(已复盘)"}).json()["title"].endswith("(已复盘)")
        assert client.delete(f"/api/notes/{nid}").status_code == 200
        assert client.get("/api/notes?symbol=AAPL").json() == []

        # 2. 自定义大盘云图预设 CRUD + Treemap 拉取
        hm_create = client.post("/api/heatmaps", json={"name": "我的半导体云图", "symbols": ["NVDA", "AVGO", "AMD"]})
        assert hm_create.status_code == 200
        pid = hm_create.json()["id"]
        assert len(client.get("/api/heatmaps").json()) == 1

        hm_custom = client.get(f"/api/market/heatmap?preset={pid}")
        assert hm_custom.status_code == 200
        hm_data = hm_custom.json()
        assert hm_data["preset_name"] == "我的半导体云图"
        assert hm_data["total_items"] == 3
        assert hm_data["sectors"][0]["name"] == "半导体"

        hm_sp = client.get("/api/market/heatmap?preset=sp_core")
        assert hm_sp.status_code == 200
        assert hm_sp.json()["total_items"] >= 50
        assert len(hm_sp.json()["sectors"]) >= 5

        assert client.put(f"/api/heatmaps/{pid}", json={"symbols": ["NVDA", "MSFT"]}).status_code == 200
        assert client.get(f"/api/market/heatmap?preset={pid}").json()["total_items"] == 2
        assert client.delete(f"/api/heatmaps/{pid}").status_code == 200

        # 3. 筛选器、日历、聚合新闻
        scr = client.get("/api/market/screener?pool=watchlist&sort=change_percent&order=desc")
        assert scr.status_code == 200
        assert len(scr.json()["items"]) >= 5

        cal = client.get("/api/market/calendar?scope=watchlist")
        assert cal.status_code == 200
        assert len(cal.json()["days"]) >= 1

        news = client.get("/api/market/news?scope=watchlist")
        assert news.status_code == 200
        assert len(news.json()["items"]) >= 1


def test_full_market_map_sp500_gics_and_sparklines(tmp_path: Path, monkeypatch):
    from app.providers import market_map as mm_mod

    monkeypatch.setattr(settings, "openview_access_password", "")

    calls = {"post": 0, "get": 0}
    fail_post = False

    class _Resp:
        def __init__(self, payload: dict) -> None:
            self._payload = payload

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return self._payload

    class _FakeHttp:
        async def post(self, url, json=None, headers=None, timeout=10.0):
            calls["post"] += 1
            if fail_post:
                raise RuntimeError("network down")
            return _Resp(
                {
                    "totalCount": 6,
                    "data": [
                        {"d": ["NVDA", "NVIDIA Corp", 126.2, 1.5, 1.87, 3.1e12, 5e7, 6.3e9, "Electronic Technology", "Semiconductors", 3.2, 8.1, 15.0, 22.0, 45.0, 38.0]},
                        {"d": ["AMAT", "Applied Materials", 190.0, 2.1, 3.9, 1.6e11, 8e6, 1.5e9, "Producer Manufacturing", "Industrial Machinery", 2.4, 5.0, 10.0, 12.0, 20.0, 18.0]},
                        {"d": ["AAPL", "Apple Inc.", 240.0, -0.4, -0.96, 3.6e12, 4e7, 9.6e9, "Electronic Technology", "Telecommunications Equipment", 0.5, 2.0, 6.0, 14.0, 22.0, 19.0]},
                        {"d": ["GOOGL", "Alphabet Inc", 180.0, -1.2, -2.18, 2.2e12, 2e7, 3.6e9, "Technology Services", "Internet Software/Services", -0.8, 4.1, 9.2, 11.5, 30.0, 24.0]},
                        {"d": ["BRK.B", "Berkshire Hathaway", 460.0, -0.35, -1.61, 9.9e11, 3e6, 1.4e9, "Finance", "Multi-Line Insurance", 1.1, 2.5, 5.5, 8.0, 18.0, 16.0]},
                        {"d": ["WELL", "Welltower Inc", 130.0, 0.9, 1.16, 8.0e10, 2e6, 2.6e8, "Finance", "Real Estate Investment Trusts", 0.4, 1.2, 3.3, 6.6, 15.0, 12.0]},
                    ],
                }
            )

        async def get(self, url, params=None, headers=None, timeout=8.0):
            calls["get"] += 1
            long_series = [120.0 + i * 0.1 for i in range(80)]
            return _Resp(
                {
                    "NVDA": {"close": [*long_series, None, 126.2], "chartPreviousClose": 124.33},
                    "BRK-B": {"close": [461.0, 460.5, 460.0], "chartPreviousClose": 461.61},
                }
            )

    monkeypatch.setattr(mm_mod, "get_http_client", lambda: _FakeHttp())
    app = create_app(db_path=str(tmp_path / "full_map.db"), provider=DummyM9Provider(), enable_background_tasks=False)

    with TestClient(app) as client:
        r_sp = client.get("/api/market/heatmap?preset=sp500")
        assert r_sp.status_code == 200
        body = r_sp.json()
        assert body["total_items"] == 6
        assert body["kind"] == "market_map"
        by_sec = {s["name"]: s for s in body["sectors"]}
        assert "Technology" in by_sec and "Communication Services" in by_sec and "Real Estate" in by_sec
        tech_inds = {i["name"]: i for i in by_sec["Technology"]["industries"]}
        assert "Semiconductors" in tech_inds and "Semiconductor Equipment" in tech_inds
        assert any(it["symbol"] == "BRK-B" for it in by_sec["Financial"]["items"])
        nvda = next(it for it in tech_inds["Semiconductors"]["items"] if it["symbol"] == "NVDA")
        assert nvda["perf_1w"] == 3.2 and nvda["perf_ytd"] == 38.0
        # 缓存命中不重复拉取
        assert client.get("/api/market/heatmap?preset=sp500").json()["total_items"] == 6
        assert calls["post"] == 1

        # Sparkline 批量拉取、降采样 <=48 点、及缓存命中
        r_sp1 = client.get("/api/market/heatmap/sparklines?symbols=NVDA,BRK.B&period=1d")
        assert r_sp1.status_code == 200
        sp_items = r_sp1.json()["items"]
        assert len(sp_items["NVDA"]["closes"]) == 48
        assert sp_items["NVDA"]["prev_close"] == 124.33
        assert sp_items["BRK-B"]["closes"] == [461.0, 460.5, 460.0]
        assert client.get("/api/market/heatmap/sparklines?symbols=NVDA,BRK-B&period=1d").status_code == 200
        assert calls["get"] == 1

        # 外网失败时 nasdaq100 自动降级为本地核心股票池而不报 502
        fail_post = True
        r_fallback = client.get("/api/market/heatmap?preset=nasdaq100")
        assert r_fallback.status_code == 200
        assert r_fallback.json()["total_items"] >= 10


def test_market_overview_indices_and_breadth(tmp_path: Path, monkeypatch):
    from app.providers import market_map as mm_mod

    monkeypatch.setattr(settings, "openview_access_password", "")
    calls = {"get": 0, "post": 0}

    class _Resp:
        def __init__(self, payload: dict) -> None:
            self._payload = payload

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return self._payload

    class _FakeHttp:
        async def get(self, url, params=None, headers=None, timeout=8.0):
            calls["get"] += 1
            base_px = 7100.0 if "^GSPC" in url else (23600.0 if "^IXIC" in url else (49300.0 if "^DJI" in url else 266.0))
            return _Resp(
                {
                    "chart": {
                        "result": [
                            {
                                "meta": {
                                    "regularMarketPrice": base_px + 25.0,
                                    "chartPreviousClose": base_px,
                                    "regularMarketTime": 1797010200,
                                },
                                "timestamp": [1797004200, 1797005100, 1797006000],
                                "indicators": {
                                    "quote": [
                                        {
                                            "open": [base_px + 2.0, base_px + 10.0, base_px + 18.0],
                                            "high": [base_px + 12.0, base_px + 20.0, base_px + 28.0],
                                            "low": [base_px - 1.0, base_px + 8.0, base_px + 15.0],
                                            "close": [base_px + 10.0, base_px + 18.0, base_px + 25.0],
                                            "volume": [1000, 1200, 1500],
                                        }
                                    ]
                                },
                            }
                        ]
                    }
                }
            )

        async def post(self, url, json=None, headers=None, timeout=8.0):
            calls["post"] += 1
            body = json or {}
            if "symbols" in body:
                return _Resp(
                    {
                        "data": [
                            {"s": "AMEX:SPY", "d": ["SPY", 0.62]},
                            {"s": "NASDAQ:QQQ", "d": ["QQQ", 0.75]},
                            {"s": "AMEX:DIA", "d": ["DIA", 0.58]},
                            {"s": "AMEX:IWM", "d": ["IWM", 0.81]},
                        ]
                    }
                )
            flts = body.get("filter") or []
            if len(flts) == 2:
                return _Resp({"totalCount": 6000})
            last = flts[-1]
            left, op = last.get("left"), last.get("operation")
            cnt_map = {
                ("change", "greater"): 3240,
                ("change", "less"): 2580,
                ("price_52_week_high", "eless"): 120,
                ("price_52_week_low", "egreater"): 380,
                ("close", "greater"): 2100,
                ("close", "less"): 3600,
            }
            if left == "close" and last.get("right") == "SMA200":
                return _Resp({"totalCount": 1800 if op == "greater" else 3900})
            return _Resp({"totalCount": cnt_map.get((left, op), 0)})

    monkeypatch.setattr(mm_mod, "get_http_client", lambda: _FakeHttp())
    app = create_app(db_path=str(tmp_path / "overview.db"), provider=DummyM9Provider(), enable_background_tasks=False)

    with TestClient(app) as client:
        r1 = client.get("/api/market/overview")
        assert r1.status_code == 200
        data = r1.json()
        assert len(data["indices"]) == 4
        sp = data["indices"][0]
        assert sp["symbol"] == "^GSPC" and sp["name"] == "S&P 500"
        assert sp["rel_volume"] == 0.62 and len(sp["candles"]) == 3
        assert data["indices"][3]["symbol"] == "^RUT" and data["indices"][3]["rel_volume"] == 0.81
        b = data["breadth"]
        assert b["advancing"]["total"] == 6000 and b["advancing"]["up_count"] == 3240 and b["advancing"]["up_pct"] == 54.0
        assert b["new_high_low"]["up_count"] == 120 and b["new_high_low"]["down_count"] == 380
        assert b["sma50"]["up_count"] == 2100 and b["sma200"]["down_count"] == 3900
        assert round(b["bull_pct"] + b["bear_pct"], 1) == 100.0
        assert len(b["sentiment_series"]) == 3

        # 命中 45s 缓存，不再触发外网请求
        first_calls = dict(calls)
        r2 = client.get("/api/market/overview")
        assert r2.status_code == 200
        assert calls == first_calls
