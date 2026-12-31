"""GG 选股器后端路由单元测试。"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, patch

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.routers import gg_screener


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    db_path = str(tmp_path / "openview_test.db")
    app = create_app(db_path=db_path, enable_background_tasks=False)
    with TestClient(app) as tc:
        yield tc


def _sample_df(multi_index: bool = False) -> pd.DataFrame:
    dates = pd.to_datetime(["2026-12-22", "2026-12-23", "2026-12-24"])
    if multi_index:
        cols = pd.MultiIndex.from_product(
            [["Open", "High", "Low", "Close", "Adj Close", "Volume"], ["NVDA"]]
        )
        data = [
            [130.0, 134.0, 129.0, 133.0, 132.5, 1000000],
            [133.0, 136.0, 132.0, 135.0, 134.5, 1200000],
            [135.0, 137.0, 133.5, 136.2, 136.2, 950000],
        ]
        return pd.DataFrame(data, index=dates, columns=cols)

    return pd.DataFrame(
        {
            "Open": [130.0, 133.0, 135.0],
            "High": [134.0, 136.0, 137.0],
            "Low": [129.0, 132.0, 133.5],
            "Close": [133.0, 135.0, 136.2],
            "Adj Close": [132.5, 134.5, 136.2],
            "Volume": [1000000, 1200000, 950000],
        },
        index=dates,
    )


def test_gg_pool_cache_and_refresh(client: TestClient) -> None:
    mock_pool = ["NVDA", "AAPL", "MSFT"]
    with patch.object(gg_screener, "_fetch_pool", new=AsyncMock(return_value=mock_pool)) as m:
        r1 = client.get("/api/gg/pool")
        assert r1.status_code == 200
        assert r1.json() == mock_pool
        assert m.await_count == 1

        r2 = client.get("/api/gg/pool")
        assert r2.status_code == 200
        assert m.await_count == 1

        r3 = client.get("/api/gg/pool?refresh=1")
        assert r3.status_code == 200
        assert m.await_count == 2


def test_gg_pool_fallback_on_error(client: TestClient) -> None:
    with (
        patch.object(gg_screener, "_fetch_nasdaq_pool_sync", side_effect=RuntimeError("nasdaq down")),
        patch.object(gg_screener, "_fetch_sp500_pool", new=AsyncMock(side_effect=RuntimeError("sp500 down"))),
    ):
        resp = client.get("/api/gg/pool")
        assert resp.status_code == 200
        data = resp.json()
        assert len(data) >= 100
        assert "NVDA" in data


def test_gg_bars_standard_multiindex_and_invalid(client: TestClient) -> None:
    with patch.object(gg_screener.yf, "Ticker") as mock_ticker:
        mock_ticker.return_value.history.return_value = _sample_df(multi_index=False)
        r1 = client.get("/api/gg/bars?symbol=NVDA")
        assert r1.status_code == 200
        bars = r1.json()["data"]
        assert len(bars) == 3
        assert [b["t"] for b in bars] == ["2026-12-22", "2026-12-23", "2026-12-24"]

        r2 = client.get("/api/gg/bars?symbol=ALT.NVDA")
        assert r2.status_code == 200
        assert r2.json()["data"] == bars
        assert mock_ticker.call_count == 1

    with patch.object(gg_screener.yf, "Ticker") as mock_ticker:
        mock_ticker.return_value.history.return_value = _sample_df(multi_index=True)
        r3 = client.get("/api/gg/bars?symbol=NVDA&refresh=1")
        assert r3.status_code == 200
        assert len(r3.json()["data"]) == 3

    bad = client.get("/api/gg/bars?symbol=BAD$$SYM!")
    assert bad.status_code == 400


def test_clean_nasdaq_rows_filters_preferred_and_warrants() -> None:
    rows = [
        {"symbol": "AAPL", "name": "Apple Inc. Common Stock", "marketCap": "5000000"},
        {"symbol": "TSM", "name": "Taiwan Semiconductor Manufacturing Company Ltd.", "marketCap": "1800000"},
        {"symbol": "BRK/B", "name": "Berkshire Hathaway Inc. Class B", "marketCap": "1000000"},
        {"symbol": "OXY.WS", "name": "Occidental Petroleum Corporation Warrants", "marketCap": "9999999"},
        {"symbol": "GOOGM", "name": "Alphabet Inc. Depositary Shares Series A Preferred Stock", "marketCap": "8888888"},
        {"symbol": "BAD^A", "name": "Some Preferred Stock", "marketCap": "7777777"},
    ]
    cleaned = gg_screener._clean_nasdaq_rows(rows)
    assert cleaned == ["AAPL", "TSM", "BRK-B"]


def test_gg_quotes_batch_extended_hours(client: TestClient) -> None:
    mock_rh = {
        "NVDA": {
            "last_trade_price": 141.83,
            "last_extended_hours_trade_price": 137.90,
            "updated_at": "2026-12-28T10:13:31Z",
        },
        "CRM": {
            "last_trade_price": 156.65,
            "last_extended_hours_trade_price": 155.35,
            "updated_at": "2026-12-28T10:13:31Z",
        },
    }
    with patch.object(gg_screener, "fetch_robinhood_quotes_batch", new=AsyncMock(return_value=mock_rh)):
        resp = client.post("/api/gg/quotes", json={"symbols": ["NVDA", "CRM", "BAD$$"]})
        assert resp.status_code == 200
        quotes = resp.json()["quotes"]
        assert quotes["NVDA"]["price"] == 137.9
        assert quotes["NVDA"]["is_extended"] is True
        assert quotes["NVDA"]["session"] == "pre"
        assert quotes["NVDA"]["trade_date"] == "2026-12-28"
        assert quotes["CRM"]["price"] == 155.35
        assert "BAD$$" not in quotes
