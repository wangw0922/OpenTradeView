"""欧易（OKX）v5 实盘与模拟盘统一交易执行器（HMAC-SHA256 签名 + 精度规整 + 强制逐仓）。"""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
import hashlib
import hmac
import json
from typing import Any, Literal

from app.config import settings
from app.core.cache import TTLCache
from app.core.http_safe import get_http_client
from app.core.indicators import clean_float
from app.models import QuantEnv, QuantInstrumentRuleModel

US_STOCK_BASES: tuple[str, ...] = (
    "NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "QQQ", "SPY",
    "COIN", "MSTR", "AMD", "NFLX", "PLTR", "INTC", "HOOD", "ARM", "SMCI",
)
CRYPTO_BASES: tuple[str, ...] = (
    "BTC", "ETH", "SOL", "DOGE", "XRP", "BNB", "SUI", "PEPE", "AVAX", "ADA", "LINK", "OKB",
)

_US_STOCK_SET = set(US_STOCK_BASES)
_CRYPTO_SET = set(CRYPTO_BASES)

_DISPLAY_NAME_MAP: dict[str, str] = {
    "NVDA": "英伟达",
    "TSLA": "特斯拉",
    "AAPL": "苹果",
    "MSFT": "微软",
    "AMZN": "亚马逊",
    "META": "Meta",
    "GOOGL": "谷歌",
    "QQQ": "纳指100 ETF",
    "SPY": "标普500 ETF",
    "COIN": "Coinbase",
    "MSTR": "MicroStrategy",
    "AMD": "AMD",
    "NFLX": "奈飞",
    "PLTR": "Palantir",
    "INTC": "英特尔",
    "HOOD": "Robinhood",
    "ARM": "Arm",
    "SMCI": "超微电脑",
    "BTC": "比特币",
    "ETH": "以太坊",
    "SOL": "Solana",
    "DOGE": "狗狗币",
    "XRP": "瑞波币",
    "BNB": "币安币",
    "SUI": "Sui",
    "PEPE": "Pepe",
    "AVAX": "雪崩",
    "ADA": "艾达币",
    "LINK": "Chainlink",
    "OKB": "OKB",
}


class OkxApiError(RuntimeError):
    """欧易 v5 API 调用异常。"""

    def __init__(self, message: str, *, code: str = "", status_code: int = 0, payload: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.payload = payload


@dataclass(frozen=True, slots=True)
class OkxCredentials:
    """欧易 API 凭证，严格绑定环境标识。"""

    api_key: str
    secret_key: str
    passphrase: str
    env: QuantEnv = "simulated"


def okx_iso_timestamp(now: datetime | None = None) -> str:
    """生成 OKX v5 规范的 UTC ISO8601 毫秒时间戳。"""
    dt = now.astimezone(timezone.utc) if now is not None else datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def build_okx_auth_headers(
    creds: OkxCredentials,
    method: str,
    request_path: str,
    body_str: str = "",
    timestamp: str | None = None,
) -> dict[str, str]:
    """构建 OKX v5 HMAC-SHA256 签名请求头；仅模拟盘注入 x-simulated-trading: 1。"""
    ts = timestamp or okx_iso_timestamp()
    prehash = f"{ts}{method.upper()}{request_path}{body_str}"
    digest = hmac.new(
        creds.secret_key.encode("utf-8"),
        prehash.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    sign = base64.b64encode(digest).decode("ascii")
    headers = {
        "OK-ACCESS-KEY": creds.api_key,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        "Content-Type": "application/json",
    }
    if creds.env == "simulated":
        headers["x-simulated-trading"] = "1"
    return headers


def _to_decimal(value: Any, default: Decimal = Decimal("0")) -> Decimal:
    try:
        d = Decimal(str(value))
        return d if d.is_finite() else default
    except Exception:
        return default


def _format_decimal_str(val: Decimal) -> str:
    if val == 0:
        return "0"
    norm = val.normalize()
    s = format(norm, "f")
    return s.rstrip("0").rstrip(".") if "." in s else s


def quantize_size(raw_sz: float | Decimal, lot_sz: float | Decimal, min_sz: float | Decimal) -> float:
    """按 lot_sz 向下取整下单数量，低于 min_sz 返回 0.0。"""
    d_raw = _to_decimal(raw_sz)
    d_lot = _to_decimal(lot_sz, Decimal("0.01"))
    d_min = _to_decimal(min_sz, Decimal("0.01"))
    if d_raw <= 0 or d_lot <= 0 or d_min <= 0:
        return 0.0
    steps = (d_raw / d_lot).to_integral_value(rounding=ROUND_DOWN)
    quantized = steps * d_lot
    if quantized < d_min or quantized <= 0:
        return 0.0
    return float(quantized)


def quantize_price(raw_px: float | Decimal, tick_sz: float | Decimal) -> float:
    """按 tick_sz 四舍五入价格精度，保证为正数。"""
    d_px = _to_decimal(raw_px)
    d_tick = _to_decimal(tick_sz, Decimal("0.01"))
    if d_px <= 0:
        return 0.0
    if d_tick <= 0:
        return float(d_px)
    steps = (d_px / d_tick).to_integral_value(rounding=ROUND_HALF_UP)
    quantized = steps * d_tick
    if quantized <= 0:
        quantized = d_tick
    return float(quantized)


def _classify_instrument(inst_id: str, inst_type: Literal["SPOT", "SWAP"]) -> tuple[
    Literal["us_stock_spot", "us_stock_swap", "crypto_spot", "crypto_swap"],
    str,
    bool,
]:
    """识别品种分类、中文展示名以及是否属于本次量化预设关注范围。"""
    upper = inst_id.upper()
    parts = upper.split("-")
    base = parts[0] if parts else upper
    if inst_type == "SPOT":
        if base.startswith("X") and base[1:] in _US_STOCK_SET:
            stock = base[1:]
            cn = _DISPLAY_NAME_MAP.get(stock, stock)
            return "us_stock_spot", f"{cn} 代币化美股 ({upper})", True
        if base in _US_STOCK_SET:
            cn = _DISPLAY_NAME_MAP.get(base, base)
            return "us_stock_spot", f"{cn} 现货 ({upper})", True
        cn = _DISPLAY_NAME_MAP.get(base, base)
        return "crypto_spot", f"{cn} 现货 ({upper})", base in _CRYPTO_SET

    # SWAP
    stock_key = base[1:] if base.startswith("X") and base[1:] in _US_STOCK_SET else base
    if stock_key in _US_STOCK_SET:
        cn = _DISPLAY_NAME_MAP.get(stock_key, stock_key)
        return "us_stock_swap", f"{cn} 美股永续 ({upper})", True
    cn = _DISPLAY_NAME_MAP.get(base, base)
    return "crypto_swap", f"{cn} 永续 ({upper})", base in _CRYPTO_SET


def _extract_okx_error(payload: Any, status_code: int, path: str) -> str:
    if isinstance(payload, dict):
        code = str(payload.get("code", ""))
        msg = str(payload.get("msg") or "").strip()
        data = payload.get("data")
        sub_msg = ""
        sub_code = ""
        if isinstance(data, list) and data and isinstance(data[0], dict):
            sub_code = str(data[0].get("sCode") or "")
            sub_msg = str(data[0].get("sMsg") or "").strip()
        detail = sub_msg or msg or "欧易接口返回未知错误"
        tag = sub_code or code
        return f"欧易接口错误 ({path}, HTTP {status_code}, code={tag}): {detail}"
    return f"欧易接口响应无效 ({path}, HTTP {status_code})"


class OkxTrader:
    """欧易 v5 交易与行情精度适配器。"""

    def __init__(self, base_url: str | None = None, max_concurrency: int = 8) -> None:
        self.base_url = (base_url or settings.openview_okx_base_url).rstrip("/")
        self._sem = asyncio.Semaphore(max(1, max_concurrency))
        self._inst_cache: TTLCache[tuple[QuantEnv, str], dict[str, dict[str, Any]]] = TTLCache(
            maxsize=16, default_ttl=600.0
        )
        self._ticker_cache: TTLCache[tuple[QuantEnv, str], dict[str, dict[str, Any]]] = TTLCache(
            maxsize=16, default_ttl=5.0
        )

    def _client(self):
        return get_http_client()

    async def _public_get(
        self,
        env: QuantEnv,
        path: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = 10.0,
    ) -> list[dict[str, Any]]:
        headers = {"x-simulated-trading": "1"} if env == "simulated" else {}
        async with self._sem:
            resp = await self._client().get(
                f"{self.base_url}{path}",
                params=params,
                headers=headers,
                timeout=timeout,
            )
        try:
            payload = resp.json()
        except Exception as exc:
            raise OkxApiError(f"欧易接口响应解析失败 ({path}, HTTP {resp.status_code})", status_code=resp.status_code) from exc

        if resp.status_code >= 400 or not isinstance(payload, dict) or str(payload.get("code", "0")) != "0":
            code = str(payload.get("code", "")) if isinstance(payload, dict) else ""
            raise OkxApiError(_extract_okx_error(payload, resp.status_code, path), code=code, status_code=resp.status_code, payload=payload)
        data = payload.get("data")
        return data if isinstance(data, list) else []

    async def _private_request(
        self,
        creds: OkxCredentials,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | list[dict[str, Any]] | None = None,
        timeout: float = 12.0,
    ) -> list[dict[str, Any]]:
        method_up = method.upper()
        query_str = ""
        if params:
            pairs = [f"{k}={v}" for k, v in params.items() if v is not None]
            if pairs:
                query_str = "?" + "&".join(pairs)
        request_path = f"{path}{query_str}"
        body_str = json.dumps(body, separators=(",", ":"), ensure_ascii=False) if body is not None else ""
        headers = build_okx_auth_headers(creds, method_up, request_path, body_str)

        async with self._sem:
            resp = await self._client().request(
                method_up,
                f"{self.base_url}{request_path}",
                content=body_str.encode("utf-8") if body_str else None,
                headers=headers,
                timeout=timeout,
            )

        try:
            payload = resp.json()
        except Exception as exc:
            raise OkxApiError(f"欧易私有接口响应解析失败 ({path}, HTTP {resp.status_code})", status_code=resp.status_code) from exc

        if resp.status_code >= 400 or not isinstance(payload, dict) or str(payload.get("code", "0")) != "0":
            code = str(payload.get("code", "")) if isinstance(payload, dict) else ""
            raise OkxApiError(_extract_okx_error(payload, resp.status_code, path), code=code, status_code=resp.status_code, payload=payload)

        data = payload.get("data")
        if isinstance(data, list) and data and isinstance(data[0], dict):
            s_code = str(data[0].get("sCode") or "0")
            if s_code not in ("0", ""):
                raise OkxApiError(_extract_okx_error(payload, resp.status_code, path), code=s_code, status_code=resp.status_code, payload=payload)
        return data if isinstance(data, list) else []

    async def _load_instruments_map(self, env: QuantEnv, inst_type: Literal["SPOT", "SWAP"]) -> dict[str, dict[str, Any]]:
        key = (env, inst_type)
        if (cached := self._inst_cache.get(key)) is not None:
            return cached
        rows = await self._public_get(env, "/api/v5/public/instruments", {"instType": inst_type})
        mapping: dict[str, dict[str, Any]] = {}
        for row in rows:
            inst_id = str(row.get("instId") or "").upper()
            if not inst_id or str(row.get("state") or "live") not in ("live", ""):
                continue
            mapping[inst_id] = row
        self._inst_cache.set(key, mapping)
        return mapping

    async def _load_tickers_map(self, env: QuantEnv, inst_type: Literal["SPOT", "SWAP"]) -> dict[str, dict[str, Any]]:
        key = (env, inst_type)
        if (cached := self._ticker_cache.get(key)) is not None:
            return cached
        rows = await self._public_get(env, "/api/v5/market/tickers", {"instType": inst_type})
        mapping = {str(r.get("instId") or "").upper(): r for r in rows if r.get("instId")}
        self._ticker_cache.set(key, mapping)
        return mapping

    def _build_rule_model(
        self,
        raw_inst: dict[str, Any],
        inst_type: Literal["SPOT", "SWAP"],
        ticker: dict[str, Any] | None = None,
    ) -> QuantInstrumentRuleModel:
        inst_id = str(raw_inst.get("instId") or "").upper()
        base_ccy = str(raw_inst.get("baseCcy") or inst_id.split("-")[0]).upper()
        quote_ccy = str(raw_inst.get("quoteCcy") or raw_inst.get("settleCcy") or "USDT").upper()
        min_sz = clean_float(raw_inst.get("minSz"), 0.01) or 0.01
        lot_sz = clean_float(raw_inst.get("lotSz"), min_sz) or min_sz
        tick_sz = clean_float(raw_inst.get("tickSz"), 0.01) or 0.01
        ct_val = clean_float(raw_inst.get("ctVal"), 1.0) or 1.0
        raw_lever = clean_float(raw_inst.get("lever"), 1.0) or 1.0
        max_lever = 1 if inst_type == "SPOT" else max(1, min(50, int(raw_lever)))
        last_price = clean_float(ticker.get("last")) if ticker else None
        if last_price is not None and last_price > 0:
            min_notional = min_sz * last_price if inst_type == "SPOT" else min_sz * ct_val * last_price
            min_notional = round(min_notional, 4)
        else:
            min_notional = None
        cat, disp, _ = _classify_instrument(inst_id, inst_type)
        return QuantInstrumentRuleModel(
            inst_id=inst_id,
            inst_type=inst_type,
            base_ccy=base_ccy,
            quote_ccy=quote_ccy,
            min_sz=min_sz,
            lot_sz=lot_sz,
            tick_sz=tick_sz,
            ct_val=ct_val,
            max_lever=max_lever,
            last_price=last_price,
            min_notional_usdt=min_notional,
            category=cat,
            display_name=disp,
        )

    async def get_instrument_rule(self, env: QuantEnv, inst_id: str) -> QuantInstrumentRuleModel:
        """获取指定品种在模拟盘或实盘下的真实精度与杠杆上限规则。"""
        upper = inst_id.strip().upper()
        inst_type: Literal["SPOT", "SWAP"] = "SWAP" if upper.endswith("-SWAP") else "SPOT"
        insts, tickers = await asyncio.gather(
            self._load_instruments_map(env, inst_type),
            self._load_tickers_map(env, inst_type),
        )
        raw = insts.get(upper)
        if raw is None:
            raise OkxApiError(f"欧易{'模拟盘' if env == 'simulated' else '实盘'}当前未上线交易对: {upper}")
        return self._build_rule_model(raw, inst_type, tickers.get(upper))

    async def list_supported_instruments(self, env: QuantEnv) -> list[QuantInstrumentRuleModel]:
        """汇总欧易当前支持的全部代币化美股、美股永续与主流加密货币规则与最小门槛。"""
        spot_map, swap_map, spot_tickers, swap_tickers = await asyncio.gather(
            self._load_instruments_map(env, "SPOT"),
            self._load_instruments_map(env, "SWAP"),
            self._load_tickers_map(env, "SPOT"),
            self._load_tickers_map(env, "SWAP"),
        )
        results: list[QuantInstrumentRuleModel] = []
        for inst_type, inst_map, tick_map in (
            ("SPOT", spot_map, spot_tickers),
            ("SWAP", swap_map, swap_tickers),
        ):
            for inst_id, raw in inst_map.items():
                parts = inst_id.split("-")
                if len(parts) < 2:
                    continue
                quote_or_settle = str(raw.get("quoteCcy") or raw.get("settleCcy") or parts[1]).upper()
                if quote_or_settle != "USDT":
                    continue
                _, _, is_supported = _classify_instrument(inst_id, inst_type)  # type: ignore[arg-type]
                if not is_supported:
                    continue
                results.append(self._build_rule_model(raw, inst_type, tick_map.get(inst_id)))  # type: ignore[arg-type]

        cat_order = {"us_stock_swap": 0, "us_stock_spot": 1, "crypto_swap": 2, "crypto_spot": 3}
        results.sort(key=lambda item: (cat_order.get(item.category, 9), item.inst_id))
        return results

    async def fetch_ticker_spread(self, env: QuantEnv, inst_id: str) -> dict[str, float | None]:
        """查询当前最新价与买卖盘口点差（单位 bps）。"""
        upper = inst_id.strip().upper()
        rows = await self._public_get(env, "/api/v5/market/ticker", {"instId": upper})
        if not rows:
            return {"last": None, "bid": None, "ask": None, "spread_bps": None}
        row = rows[0]
        last = clean_float(row.get("last"))
        bid = clean_float(row.get("bidPx"))
        ask = clean_float(row.get("askPx"))
        spread_bps: float | None = None
        if last and last > 0 and bid and ask and ask >= bid:
            spread_bps = round(((ask - bid) / last) * 10000.0, 2)
        return {"last": last, "bid": bid, "ask": ask, "spread_bps": spread_bps}

    async def test_connection_and_balance(self, creds: OkxCredentials) -> dict[str, float]:
        """验证欧易 API 密钥连通性并返回当前 USDT 可用/总权益。"""
        rows = await self._private_request(creds, "GET", "/api/v5/account/balance", params={"ccy": "USDT"})
        total_eq = 0.0
        usdt_available = 0.0
        usdt_equity = 0.0
        if rows:
            first = rows[0]
            total_eq = clean_float(first.get("totalEq"), 0.0) or 0.0
            for det in first.get("details") or []:
                if str(det.get("ccy") or "").upper() == "USDT":
                    usdt_available = clean_float(det.get("availBal") or det.get("availEq"), 0.0) or 0.0
                    usdt_equity = clean_float(det.get("eq"), usdt_available) or usdt_available
                    break
        return {
            "usdt_available": round(usdt_available, 4),
            "usdt_equity": round(usdt_equity, 4),
            "total_eq": round(total_eq, 4),
        }

    async def fetch_spot_balance(self, creds: OkxCredentials, ccy: str) -> float:
        """查询现货指定币种可用余额。"""
        target = ccy.strip().upper()
        rows = await self._private_request(creds, "GET", "/api/v5/account/balance", params={"ccy": target})
        if not rows:
            return 0.0
        for det in rows[0].get("details") or []:
            if str(det.get("ccy") or "").upper() == target:
                return clean_float(det.get("availBal") or det.get("cashBal"), 0.0) or 0.0
        return 0.0

    async def fetch_positions(self, creds: OkxCredentials, inst_id: str | None = None) -> list[dict[str, Any]]:
        """查询欧易永续合约持仓列表。"""
        params: dict[str, Any] = {"instType": "SWAP"}
        if inst_id:
            params["instId"] = inst_id.strip().upper()
        rows = await self._private_request(creds, "GET", "/api/v5/account/positions", params=params)
        out: list[dict[str, Any]] = []
        for r in rows:
            pos = clean_float(r.get("pos"), 0.0) or 0.0
            if abs(pos) <= 0:
                continue
            out.append(
                {
                    "inst_id": str(r.get("instId") or "").upper(),
                    "pos_side": str(r.get("posSide") or "net"),
                    "mgn_mode": str(r.get("mgnMode") or "isolated"),
                    "pos": pos,
                    "avg_px": clean_float(r.get("avgPx"), 0.0) or 0.0,
                    "mark_px": clean_float(r.get("markPx"), 0.0) or 0.0,
                    "lever": int(clean_float(r.get("lever"), 1.0) or 1),
                    "upl": clean_float(r.get("upl"), 0.0) or 0.0,
                    "liq_px": clean_float(r.get("liqPx")),
                }
            )
        return out

    async def set_isolated_leverage(self, creds: OkxCredentials, inst_id: str, lever: int) -> int:
        """强制设置逐仓杠杆倍数（mgnMode=isolated），防止连累其他仓位。"""
        rule = await self.get_instrument_rule(creds.env, inst_id)
        if rule.inst_type != "SWAP":
            return 1
        eff_lever = max(1, min(int(lever), rule.max_lever, 50))
        await self._private_request(
            creds,
            "POST",
            "/api/v5/account/set-leverage",
            body={
                "instId": rule.inst_id,
                "lever": str(eff_lever),
                "mgnMode": "isolated",
            },
        )
        return eff_lever

    async def place_order(
        self,
        creds: OkxCredentials,
        inst_id: str,
        side: Literal["buy", "sell"],
        sz: float,
        *,
        ord_type: Literal["market", "limit", "post_only"] = "market",
        px: float | None = None,
        reduce_only: bool = False,
        sl_trigger_px: float | None = None,
        tp_trigger_px: float | None = None,
        client_ord_id: str = "",
    ) -> dict[str, Any]:
        """提交现货（cash）或合约（isolated）委托，并在开仓时同步挂载服务端硬止损/止盈单。"""
        rule = await self.get_instrument_rule(creds.env, inst_id)
        q_sz = quantize_size(sz, rule.lot_sz, rule.min_sz)
        if q_sz <= 0:
            raise OkxApiError(
                f"{rule.inst_id} 下单数量 {sz} 低于最小下单门槛 {rule.min_sz}"
            )

        body: dict[str, Any] = {
            "instId": rule.inst_id,
            "tdMode": "cash" if rule.inst_type == "SPOT" else "isolated",
            "side": side,
            "ordType": ord_type,
            "sz": _format_decimal_str(_to_decimal(q_sz)),
        }
        if client_ord_id:
            body["clOrdId"] = client_ord_id[:32]

        if rule.inst_type == "SPOT":
            if ord_type == "market":
                body["tgtCcy"] = "base_ccy"
        else:
            if reduce_only:
                body["reduceOnly"] = True

        if ord_type in ("limit", "post_only"):
            if px is None or px <= 0:
                raise OkxApiError("限价单必须提供有效价格")
            q_px = quantize_price(px, rule.tick_sz)
            body["px"] = _format_decimal_str(_to_decimal(q_px))

        if rule.inst_type == "SWAP" and (sl_trigger_px or tp_trigger_px) and not reduce_only:
            algo: dict[str, Any] = {}
            if sl_trigger_px and sl_trigger_px > 0:
                q_sl = quantize_price(sl_trigger_px, rule.tick_sz)
                algo["slTriggerPx"] = _format_decimal_str(_to_decimal(q_sl))
                algo["slOrdPx"] = "-1"
            if tp_trigger_px and tp_trigger_px > 0:
                q_tp = quantize_price(tp_trigger_px, rule.tick_sz)
                algo["tpTriggerPx"] = _format_decimal_str(_to_decimal(q_tp))
                algo["tpOrdPx"] = "-1"
            if algo:
                body["attachAlgoOrds"] = [algo]

        rows = await self._private_request(creds, "POST", "/api/v5/trade/order", body=body)
        first = rows[0] if rows else {}
        return {
            "inst_id": rule.inst_id,
            "inst_type": rule.inst_type,
            "ord_id": str(first.get("ordId") or ""),
            "cl_ord_id": str(first.get("clOrdId") or client_ord_id),
            "sz": q_sz,
            "raw": first,
        }

    async def place_algo_sl(
        self,
        creds: OkxCredentials,
        inst_id: str,
        side: Literal["buy", "sell"],
        sz: float,
        sl_trigger_px: float,
    ) -> str:
        """为合约持仓挂设服务端条件止损单（用于移动止损上移/下移）。"""
        rule = await self.get_instrument_rule(creds.env, inst_id)
        if rule.inst_type != "SWAP":
            return ""
        q_sz = quantize_size(sz, rule.lot_sz, rule.min_sz)
        q_sl = quantize_price(sl_trigger_px, rule.tick_sz)
        if q_sz <= 0 or q_sl <= 0:
            return ""
        body = {
            "instId": rule.inst_id,
            "tdMode": "isolated",
            "side": side,
            "ordType": "conditional",
            "sz": _format_decimal_str(_to_decimal(q_sz)),
            "slTriggerPx": _format_decimal_str(_to_decimal(q_sl)),
            "slOrdPx": "-1",
            "reduceOnly": True,
        }
        rows = await self._private_request(creds, "POST", "/api/v5/trade/order-algo", body=body)
        return str(rows[0].get("algoId") or "") if rows else ""

    async def cancel_algo_orders(self, creds: OkxCredentials, inst_id: str, algo_ids: list[str]) -> None:
        """撤销指定的合约条件止损单。"""
        clean_ids = [aid for aid in algo_ids if aid]
        if not clean_ids:
            return
        body = [{"instId": inst_id.strip().upper(), "algoId": aid} for aid in clean_ids]
        await self._private_request(creds, "POST", "/api/v5/trade/cancel-algos", body=body)

    async def cancel_pending_algos_for_inst(self, creds: OkxCredentials, inst_id: str) -> int:
        """查询并撤销指定合约标的在欧易挂起的条件止损单（含 conditional/oco），防止重复留单。"""
        upper = inst_id.strip().upper()
        if not upper.endswith("-SWAP"):
            return 0
        found_ids: list[str] = []
        for ord_type in ("conditional", "oco"):
            try:
                rows = await self._private_request(
                    creds,
                    "GET",
                    "/api/v5/trade/orders-algo-pending",
                    params={"instType": "SWAP", "instId": upper, "ordType": ord_type},
                )
                for row in rows:
                    if (aid := str(row.get("algoId") or "")):
                        found_ids.append(aid)
            except Exception:
                continue
        unique_ids = list(dict.fromkeys(found_ids))
        if unique_ids:
            await self.cancel_algo_orders(creds, upper, unique_ids)
        return len(unique_ids)

    async def close_swap_position(self, creds: OkxCredentials, inst_id: str) -> dict[str, Any]:
        """市价全平指定永续合约逐仓仓位。"""
        upper = inst_id.strip().upper()
        rows = await self._private_request(
            creds,
            "POST",
            "/api/v5/trade/close-position",
            body={"instId": upper, "mgnMode": "isolated", "autoCxl": True},
        )
        return rows[0] if rows else {}

    async def sell_spot_balance(self, creds: OkxCredentials, base_ccy: str, inst_id: str, qty: float | None = None) -> dict[str, Any] | None:
        """市价卖出现货持仓（按可卖数量与最小步长规整）。"""
        avail = await self.fetch_spot_balance(creds, base_ccy)
        target_qty = avail if qty is None else min(avail, float(qty))
        rule = await self.get_instrument_rule(creds.env, inst_id)
        q_sz = quantize_size(target_qty, rule.lot_sz, rule.min_sz)
        if q_sz <= 0:
            return None
        return await self.place_order(creds, rule.inst_id, "sell", q_sz, ord_type="market")

    async def cancel_order(self, creds: OkxCredentials, inst_id: str, ord_id: str) -> None:
        """撤回普通限价委托。"""
        await self._private_request(
            creds,
            "POST",
            "/api/v5/trade/cancel-order",
            body={"instId": inst_id.strip().upper(), "ordId": ord_id},
        )

    async def fetch_open_orders(self, creds: OkxCredentials, inst_id: str) -> list[dict[str, Any]]:
        """查询指定标的当前未成交挂单列表。"""
        upper = inst_id.strip().upper()
        rows = await self._private_request(
            creds,
            "GET",
            "/api/v5/trade/orders-pending",
            params={"instId": upper},
        )
        return [
            {
                "ord_id": str(r.get("ordId") or ""),
                "side": str(r.get("side") or ""),
                "ord_type": str(r.get("ordType") or ""),
                "px": clean_float(r.get("px"), 0.0) or 0.0,
                "sz": clean_float(r.get("sz"), 0.0) or 0.0,
                "state": str(r.get("state") or ""),
            }
            for r in rows
            if r.get("ordId")
        ]

    async def fetch_funding_rate_history(
        self,
        env: QuantEnv,
        inst_id: str,
        start_ts: int,
        end_ts: int,
        *,
        max_pages: int = 40,
    ) -> list[tuple[int, float]]:
        """分页拉取欧易永续合约 8 小时结算资金费率历史 [(ts_sec, rate)]。"""
        upper = inst_id.strip().upper()
        if not upper.endswith("-SWAP") or end_ts <= start_ts:
            return []
        cursor_ms = (int(end_ts) + 28800) * 1000
        collected: dict[int, float] = {}

        for _ in range(max(1, int(max_pages))):
            rows: list[dict[str, Any]] | None = None
            for attempt in range(2):
                try:
                    rows = await self._public_get(
                        env,
                        "/api/v5/public/funding-rate-history",
                        {"instId": upper, "after": str(cursor_ms), "limit": "100"},
                    )
                    break
                except Exception:
                    if attempt == 0:
                        await asyncio.sleep(0.4)
                    else:
                        rows = None
            if not rows:
                break
            oldest_ms: int | None = None
            for r in rows:
                ft_raw = r.get("fundingTime")
                if not ft_raw:
                    continue
                try:
                    ft_ms = int(float(ft_raw))
                except (TypeError, ValueError):
                    continue
                oldest_ms = ft_ms if oldest_ms is None else min(oldest_ms, ft_ms)
                ts_sec = (round((ft_ms // 1000) / 3600) * 3600)
                raw_rate = r.get("realizedRate") or r.get("fundingRate")
                rate_val = clean_float(raw_rate, 0.0)
                if rate_val is not None and start_ts - 28800 <= ts_sec <= end_ts + 28800:
                    collected[ts_sec] = float(rate_val)
            if oldest_ms is None or oldest_ms == cursor_ms:
                break
            cursor_ms = oldest_ms
            if oldest_ms // 1000 <= start_ts:
                break
            await asyncio.sleep(0.06)

        return sorted(collected.items())

    async def get_order(self, creds: OkxCredentials, inst_id: str, ord_id: str) -> dict[str, Any]:
        """查询订单成交详情（含均价、成交量与手续费）。"""
        rows = await self._private_request(
            creds,
            "GET",
            "/api/v5/trade/order",
            params={"instId": inst_id.strip().upper(), "ordId": ord_id},
        )
        if not rows:
            return {}
        r = rows[0]
        return {
            "ord_id": str(r.get("ordId") or ord_id),
            "state": str(r.get("state") or ""),
            "avg_px": clean_float(r.get("avgPx")),
            "acc_fill_sz": clean_float(r.get("accFillSz"), 0.0) or 0.0,
            "fee": abs(clean_float(r.get("fee"), 0.0) or 0.0),
            "pnl": clean_float(r.get("pnl")),
        }
