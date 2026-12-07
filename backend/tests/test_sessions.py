"""美股 23/5 交易时段分类、跨日归属与夏冬令时单测。"""

from datetime import datetime
from zoneinfo import ZoneInfo

from app.sessions import classify_bar_session, classify_us_equity_session, detect_market_type

ET = ZoneInfo("America/New_York")


def _ts_et(year: int, month: int, day: int, hour: int, minute: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=ET).timestamp())


def test_detect_market_type():
    assert detect_market_type("AAPL") == "us_equity"
    assert detect_market_type("ES=F") == "futures"
    assert detect_market_type("GC=F") == "futures"
    assert detect_market_type("EURUSD=X") == "forex"
    assert detect_market_type("BTC-USD") == "crypto"


def test_us_equity_23_5_overnight_and_trade_date_winter_est():
    # 2026-12-06 是周日（冬令时 EST），20:00 ET 开夜盘，trade_date 应归属周一 2026-12-07
    assert classify_us_equity_session(_ts_et(2026, 12, 6, 19, 59)) == ("closed", "2026-12-06")
    assert classify_us_equity_session(_ts_et(2026, 12, 6, 20, 0)) == ("overnight", "2026-12-07")
    assert classify_us_equity_session(_ts_et(2026, 12, 6, 23, 30)) == ("overnight", "2026-12-07")

    # 周一 00:00-04:00 ET 仍为夜盘且归属周一 2026-12-07
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 1, 15)) == ("overnight", "2026-12-07")
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 4, 0)) == ("pre", "2026-12-07")
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 9, 30)) == ("regular", "2026-12-07")
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 16, 0)) == ("post", "2026-12-07")
    # 周一 20:00 ET 直接衔接周二夜盘（24/5 无缝夜盘）
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 19, 59)) == ("post", "2026-12-07")
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 20, 0)) == ("overnight", "2026-12-08")
    assert classify_us_equity_session(_ts_et(2026, 12, 7, 21, 0)) == ("overnight", "2026-12-08")


def test_us_equity_weekend_close_and_summer_edt():
    # 周五 20:00 ET 起进入周末休市（2026-12-11 为周五）
    assert classify_us_equity_session(_ts_et(2026, 12, 11, 19, 55)) == ("post", "2026-12-11")
    assert classify_us_equity_session(_ts_et(2026, 12, 11, 20, 0)) == ("closed", "2026-12-11")
    assert classify_us_equity_session(_ts_et(2026, 12, 12, 12, 0)) == ("closed", "2026-12-12")

    # 夏令时 EDT（2026-07-08 周三）校验 ZoneInfo 自动切换
    assert classify_us_equity_session(_ts_et(2026, 7, 8, 9, 30)) == ("regular", "2026-07-08")
    assert classify_us_equity_session(_ts_et(2026, 7, 8, 20, 5)) == ("overnight", "2026-07-09")


def test_non_equity_sessions():
    ts = _ts_et(2026, 12, 6, 12, 0)
    assert classify_bar_session("BTC-USD", ts, "5m")[0] == "24x7"
    # 周日 12:00 ET 期货未开盘，18:00 ET 后开盘
    assert classify_bar_session("GC=F", _ts_et(2026, 12, 6, 12, 0), "5m")[0] == "closed"
    assert classify_bar_session("GC=F", _ts_et(2026, 12, 6, 18, 30), "5m")[0] == "futures"
