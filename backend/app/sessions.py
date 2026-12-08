"""美股 23/5 全天候交易时段与多市场分类器（含非美股后缀与 CME 每日休市维护窗）。"""

from datetime import datetime, time, timedelta, timezone
from typing import Literal
from zoneinfo import ZoneInfo

ET_TZ = ZoneInfo("America/New_York")

MarketType = Literal["us_equity", "futures", "forex", "crypto"]
SessionType = Literal["overnight", "pre", "regular", "post", "maintenance", "closed", "24x7", "futures"]

CRYPTO_SWAP_SUFFIXES = ("-USDT-SWAP", "-USD-SWAP", "-USDC-SWAP")
CRYPTO_SUFFIXES = ("-USD", "-USDT", "-USDC", "-BTC", "-ETH", "-EUR", *CRYPTO_SWAP_SUFFIXES)
TV_SPOT_SYMBOL_MAP: dict[str, tuple[str, str, str]] = {
    "XAUUSD": ("TVC:GOLD", "现货黄金 / 国际金价 (GOLD)", "USD"),
    "GOLD": ("TVC:GOLD", "现货黄金 / 国际金价 (GOLD)", "USD"),
    "XAUUSD=X": ("TVC:GOLD", "现货黄金 / 国际金价 (GOLD)", "USD"),
    "XAGUSD": ("TVC:SILVER", "现货白银 / 国际银价 (SILVER)", "USD"),
    "SILVER": ("TVC:SILVER", "现货白银 / 国际银价 (SILVER)", "USD"),
    "XAGUSD=X": ("TVC:SILVER", "现货白银 / 国际银价 (SILVER)", "USD"),
    "XPTUSD": ("TVC:PLATINUM", "现货铂金 (PLATINUM)", "USD"),
    "XPDUSD": ("TVC:PALLADIUM", "现货钯金 (PALLADIUM)", "USD"),
}
NON_US_EXCHANGE_SUFFIXES = (
    ".HK", ".SS", ".SZ", ".BJ", ".TW", ".TWO", ".KS", ".KQ", ".T",
    ".L", ".DE", ".F", ".PA", ".AS", ".BR", ".SW", ".MI", ".MC",
    ".TO", ".V", ".AX", ".NZ", ".SI", ".NS", ".BO", ".SA", ".MX",
)


def detect_market_type(symbol: str) -> MarketType:
    """根据标的代码前缀/后缀识别市场类别。"""
    upper = symbol.strip().upper()
    if upper in TV_SPOT_SYMBOL_MAP or upper.endswith("=F"):
        return "futures"
    if upper.endswith("=X"):
        return "forex"
    if any(upper.endswith(suffix) for suffix in CRYPTO_SUFFIXES):
        return "crypto"
    return "us_equity"


def is_tv_spot_symbol(symbol: str) -> bool:
    return symbol.strip().upper() in TV_SPOT_SYMBOL_MAP


def to_tv_spot_symbol(symbol: str) -> str:
    upper = symbol.strip().upper()
    entry = TV_SPOT_SYMBOL_MAP.get(upper)
    return entry[0] if entry else upper


def is_us_equity_symbol(symbol: str) -> bool:
    upper = symbol.strip().upper()
    if upper.startswith("^") or upper.endswith(NON_US_EXCHANGE_SUFFIXES):
        return False
    return detect_market_type(upper) == "us_equity"


def is_crypto_symbol(symbol: str) -> bool:
    return detect_market_type(symbol) == "crypto"


def is_crypto_swap_symbol(symbol: str) -> bool:
    return symbol.strip().upper().endswith(CRYPTO_SWAP_SUFFIXES)


def to_okx_inst_id(symbol: str) -> str:
    """将 OpenView 加密货币代码规整为欧易 instId（BTC-USD -> BTC-USDT；BTC-USDT-SWAP 原样保留）。"""
    upper = symbol.strip().upper()
    if upper.endswith(CRYPTO_SWAP_SUFFIXES) or upper.endswith(("-USDT", "-USDC", "-BTC", "-ETH", "-EUR")):
        return upper
    if upper.endswith("-USD"):
        return f"{upper[:-4]}-USDT"
    return upper


def classify_us_equity_session(ts_utc: int) -> tuple[SessionType, str]:
    """将 UTC Unix 秒级时间戳映射为美股 23/5 时段与交易日归属。"""
    dt_et = datetime.fromtimestamp(ts_utc, tz=timezone.utc).astimezone(ET_TZ)
    weekday = dt_et.weekday()
    t = dt_et.time()
    date_str = dt_et.date().isoformat()
    next_date_str = (dt_et.date() + timedelta(days=1)).isoformat()

    if weekday == 5:
        return "closed", date_str
    if weekday == 6:
        return ("overnight", next_date_str) if t >= time(20, 0) else ("closed", date_str)
    if weekday == 4 and t >= time(20, 0):
        return "closed", date_str
    if weekday in (0, 1, 2, 3) and t >= time(20, 0):
        return "overnight", next_date_str
    if t < time(4, 0):
        return "overnight", date_str
    if t < time(9, 30):
        return "pre", date_str
    if t < time(16, 0):
        return "regular", date_str
    return "post", date_str


def classify_bar_session(symbol: str, ts_utc: int, interval: str = "5m") -> tuple[SessionType, str]:
    """按标的类型与周期对 K 线时段分类。日线及以上使用 UTC 交易日避免午夜偏移 1 天。"""
    market_type = detect_market_type(symbol)
    dt_utc = datetime.fromtimestamp(ts_utc, tz=timezone.utc)
    if market_type == "crypto":
        return "24x7", dt_utc.date().isoformat()

    dt_et = dt_utc.astimezone(ET_TZ)
    et_date = dt_et.date().isoformat()

    if market_type in ("futures", "forex"):
        weekday = dt_et.weekday()
        t = dt_et.time()
        # 周六全休；周日 18:00 前休；周五 17:00 后休；周一至周四 17:00-18:00 ET 每日维护窗
        if (
            weekday == 5
            or (weekday == 6 and t < time(18, 0))
            or (weekday == 4 and t >= time(17, 0))
            or (market_type == "futures" and weekday in (0, 1, 2, 3) and time(17, 0) <= t < time(18, 0))
        ):
            return "closed", et_date
        return "futures", et_date

    if interval in ("1d", "1wk", "1mo"):
        # 日线时间戳常落在 00:00 UTC，直接按 UTC 自然日避免转为 ET 时提前 1 天
        utc_date = dt_utc.date().isoformat() if dt_utc.hour < 4 else et_date
        return "regular", utc_date

    if not is_us_equity_symbol(symbol):
        return "regular", et_date

    return classify_us_equity_session(ts_utc)


def get_current_market_status(symbol: str, now_ts: int | None = None) -> dict[str, str]:
    """返回当前时刻的市场状态和中文标签。"""
    ts = now_ts if now_ts is not None else int(datetime.now(timezone.utc).timestamp())
    market_type = detect_market_type(symbol)
    session, trade_date = classify_bar_session(symbol, ts, interval="1m")
    label_map = {
        "overnight": "夜盘",
        "pre": "盘前",
        "regular": "盘中",
        "post": "盘后",
        "maintenance": "每日维护",
        "closed": "休市",
        "24x7": "7×24",
        "futures": "连续交易",
    }
    return {
        "market_type": market_type,
        "session": session,
        "session_label": label_map.get(session, session),
        "trade_date": trade_date,
    }
