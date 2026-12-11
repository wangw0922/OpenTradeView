"""Pydantic 数据模型定义（基于继承与共享类型收口重复字段）。"""

from typing import Annotated, Any, Literal
from pydantic import BaseModel, Field, model_validator

INTERVAL_REGEX = "^(1m|2m|3m|5m|10m|15m|30m|1h|2h|4h|6h|12h|1d|1wk|1mo)$"
SymbolStr = Annotated[str, Field(min_length=1, max_length=32)]
IntervalStr = Annotated[str, Field(pattern=INTERVAL_REGEX)]
FlagColor = Literal["red", "orange", "green", "blue"]
ScriptEngine = Literal["pine", "python"]
DrawingToolType = Literal[
    "trend_line", "ray", "info_line", "extended_line", "horizontal_line", "horizontal_ray",
    "vertical_line", "parallel_channel", "pitchfork", "fib_retracement", "fib_extension",
    "fib_channel", "fib_time_zone", "fib_speed_fan", "fib_trend_time", "fib_circles",
    "fib_spiral", "fib_speed_arcs", "fib_wedge", "pitchfan", "gann_box", "gann_square_fixed",
    "gann_square", "gann_fan", "brush", "highlighter", "rectangle", "ellipse", "triangle",
    "path", "arrow_line", "arrow_up", "arrow_down", "text_note", "price_label", "callout",
    "long_position", "short_position", "price_range", "date_range", "date_price_range",
    "frvp", "anchored_vwap", "elliott_wave", "harmonic_xabcd", "head_shoulders", "abcd_pattern",
    "cypher_pattern", "triangle_pattern", "three_drives",
    "elliott_correction", "elliott_triangle", "elliott_double_combo", "elliott_triple_combo",
    "cyclic_lines", "time_cycles", "sine_line",
    "forecast", "bars_pattern", "ghost_feed", "projection", "anchored_vp",
]
AlertConditionKind = Literal[
    "price_above", "price_below", "price_cross_up", "price_cross_down",
    "pct_change_above", "pct_change_below", "drawing_cross_up", "drawing_cross_down",
    "rsi_above", "rsi_below", "ma_cross_up", "ma_cross_down", "macd_cross_up", "macd_cross_down",
]


class BarModel(BaseModel):
    ts: int; open: float; high: float; low: float; close: float
    volume: float = 0.0; session: str = "regular"; trade_date: str = ""


class BarsResponse(BaseModel):
    symbol: str; interval: str; session_mode: Literal["eth", "rth"]; market_type: str
    cache_hit: bool; has_more: bool = False; bars: list[BarModel]


class QuoteModel(BaseModel):
    symbol: str; name: str = ""; price: float | None = None; prev_close: float | None = None
    change: float | None = None; change_percent: float | None = None
    market_type: str = "us_equity"; session: str = "regular"; session_label: str = "盘中"
    currency: str = "USD"; updated_at: int = 0


class SearchResultModel(BaseModel):
    symbol: str; name: str; exchange: str = ""; quote_type: str = ""; market_type: str = "us_equity"


class WatchlistItemModel(BaseModel):
    symbol: str; name: str; category: str = "美股/ETF"; sort_order: int = 0; added_at: int = 0
    group_id: str = "default"; flag_color: FlagColor | None = None


class WatchlistCreateRequest(BaseModel):
    symbol: SymbolStr; name: str = Field(default="", max_length=120)
    category: str = Field(default="自选", max_length=40); group_id: str = Field(default="default", max_length=40)
    flag_color: FlagColor | None = None


class WatchlistUpdateRequest(BaseModel):
    group_id: str | None = Field(default=None, max_length=40)
    flag_color: FlagColor | Literal[""] | None = None


class WatchlistReorderRequest(BaseModel):
    symbols: list[str]


class WatchlistGroupCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=40)


WatchlistGroupUpdateRequest = WatchlistGroupCreateRequest


class WatchlistGroupModel(WatchlistGroupCreateRequest):
    id: str; sort_order: int = 0; created_at: int = 0


class _DrawingBase(BaseModel):
    symbol: str; layout_id: str = "default"; points: list[dict[str, Any]]
    style: dict[str, Any] = Field(default_factory=dict); locked: bool = False; visible: bool = True


class DrawingCreateRequest(_DrawingBase):
    id: str | None = None; tool_type: DrawingToolType


class DrawingModel(_DrawingBase):
    id: str; tool_type: str; created_at: int; updated_at: int


class DrawingUpdateRequest(BaseModel):
    points: list[dict[str, Any]] | None = None; style: dict[str, Any] | None = None
    locked: bool | None = None; visible: bool | None = None


class LayoutSaveRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80); config: dict[str, Any]


class LayoutModel(LayoutSaveRequest):
    id: str; updated_at: int


class MarketEventModel(BaseModel):
    ts: int; date: str; event_type: Literal["E", "D", "S"]; title: str
    detail: str = ""; value: float | None = None


class FinancialPeriodModel(BaseModel):
    period: str; metrics: dict[str, float | None]


class AnalystRatingsModel(BaseModel):
    strong_buy: int = 0; buy: int = 0; hold: int = 0; sell: int = 0; strong_sell: int = 0
    target_mean: float | None = None; target_high: float | None = None; target_low: float | None = None
    recommendation: str = ""


class NewsItemModel(BaseModel):
    title: str; publisher: str = ""; link: str = ""; published_at: int = 0; summary: str = ""


class FundamentalsResponse(BaseModel):
    symbol: str; period_type: Literal["annual", "quarterly"]
    income: list[FinancialPeriodModel]; balance: list[FinancialPeriodModel]; cashflow: list[FinancialPeriodModel]
    ratings: AnalystRatingsModel; news: list[NewsItemModel]


class ScriptCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120); engine: ScriptEngine
    code: str = Field(..., min_length=1, max_length=200000); params: dict[str, Any] = Field(default_factory=dict)
    source_url: str = Field(default="", max_length=2000); inputs: dict[str, Any] = Field(default_factory=dict)
    mounted: bool = False; mount_order: int = 0


class ScriptModel(ScriptCreateRequest):
    id: str; updated_at: int


class ScriptUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    code: str | None = Field(default=None, min_length=1, max_length=200000)
    params: dict[str, Any] | None = None; source_url: str | None = Field(default=None, max_length=2000)
    inputs: dict[str, Any] | None = None; mounted: bool | None = None; mount_order: int | None = None


class ScriptImportUrlRequest(BaseModel):
    url: str = Field(..., min_length=8, max_length=2000)


class ScriptImportUrlResponse(BaseModel):
    name: str; source_url: str; raw_url: str; code: str; line_count: int


class BacktestRequest(BaseModel):
    symbol: SymbolStr; interval: IntervalStr = "1d"; session_mode: Literal["eth", "rth"] = "eth"
    script_id: str | None = None; code: str | None = None
    initial_cash: float = Field(default=100000.0, gt=0, le=100000000)
    commission: float = Field(default=0.001, ge=0.0, le=0.05)
    slippage_bps: float = Field(default=0.0, ge=0.0, le=200.0); params: dict[str, Any] = Field(default_factory=dict)


class BacktestTradeModel(BaseModel):
    side: Literal["long", "short"]; size: float; entry_time: int; exit_time: int
    entry_price: float; exit_price: float; pnl: float; return_pct: float


class BacktestEquityPointModel(BaseModel):
    time: int; equity: float


class BacktestMetricsModel(BaseModel):
    total_return_pct: float; annual_return_pct: float; win_rate_pct: float; profit_factor: float
    max_drawdown_pct: float; sharpe_ratio: float; total_trades: int; final_equity: float


class BacktestRunModel(BaseModel):
    id: str; script_id: str | None = None; symbol: str; interval: str
    metrics: BacktestMetricsModel; trades: list[BacktestTradeModel]
    equity_curve: list[BacktestEquityPointModel]; created_at: int


class AlertConditionModel(BaseModel):
    kind: AlertConditionKind; value: float = 0.0; drawing_id: str | None = None
    period: int = 14; fast: int = 12; slow: int = 26; signal: int = 9
    once: bool = False; cooldown_sec: int = 60; note: str = ""


class AlertChannelsModel(BaseModel):
    popup: bool = True; sound: bool = True; feishu: bool = False
    feishu_webhook_url: str = ""; feishu_webhook_secret: str = ""


class AlertCreateRequest(BaseModel):
    symbol: SymbolStr; interval: IntervalStr = "5m"
    condition: AlertConditionModel; channels: AlertChannelsModel = Field(default_factory=AlertChannelsModel)


class AlertUpdateRequest(BaseModel):
    status: Literal["active", "paused", "triggered"] | None = None
    condition: AlertConditionModel | None = None; channels: AlertChannelsModel | None = None


class AlertModel(BaseModel):
    id: str; symbol: str; interval: str; condition: AlertConditionModel; channels: AlertChannelsModel
    status: Literal["active", "paused", "triggered"]; last_triggered_at: int | None = None; created_at: int


class AlertLogModel(BaseModel):
    id: str; alert_id: str; symbol: str; message: str
    payload: dict[str, Any] = Field(default_factory=dict); triggered_at: int


class FeishuTestRequest(BaseModel):
    webhook_url: str = ""; secret: str = ""; message: str = "OpenView 告警通道连通性测试通知"


class IndicatorTemplateCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80); indicators: list[dict[str, Any]] = Field(..., min_length=1)


class IndicatorTemplateModel(IndicatorTemplateCreateRequest):
    id: str; updated_at: int


class PaperAccountModel(BaseModel):
    id: str; name: str; initial_cash: float; cash: float; updated_at: int


class PaperPositionModel(BaseModel):
    id: str; account_id: str; symbol: str; side: Literal["long", "short"]; qty: float
    avg_price: float; stop_loss: float | None = None; take_profit: float | None = None; opened_at: int


class PaperOrderModel(BaseModel):
    id: str; account_id: str; symbol: str; side: Literal["buy", "sell"]
    order_type: Literal["market", "limit"]; qty: float
    limit_price: float | None = None; stop_loss: float | None = None; take_profit: float | None = None
    status: Literal["pending", "filled", "cancelled"]; filled_price: float | None = None
    realized_pnl: float | None = None; created_at: int; filled_at: int | None = None


class PaperOrderCreateRequest(BaseModel):
    symbol: SymbolStr; side: Literal["buy", "sell"]; order_type: Literal["market", "limit"] = "market"
    qty: float = Field(..., gt=0, le=1000000); limit_price: float | None = Field(default=None, gt=0)
    stop_loss: float | None = Field(default=None, gt=0); take_profit: float | None = Field(default=None, gt=0)
    reference_price: float | None = Field(default=None, gt=0)


class PaperPositionPatchRequest(BaseModel):
    stop_loss: float | None = Field(default=None, gt=0); take_profit: float | None = Field(default=None, gt=0)
    clear_stop_loss: bool = False; clear_take_profit: bool = False


class PaperCloseRequest(BaseModel):
    reference_price: float | None = Field(default=None, gt=0)


class PaperResetRequest(BaseModel):
    initial_cash: float = Field(default=100000.0, gt=0, le=100000000)


class PaperEvaluateRequest(BaseModel):
    symbol: SymbolStr; price: float = Field(..., gt=0)


class PaperAccountSnapshot(BaseModel):
    account: PaperAccountModel; positions: list[PaperPositionModel]; orders: list[PaperOrderModel]
    triggered_events: list[str] = Field(default_factory=list)


class SymbolNoteCreateRequest(BaseModel):
    symbol: SymbolStr; title: str = Field(..., min_length=1, max_length=120)
    content: str = Field(default="", max_length=20000)


class SymbolNoteModel(SymbolNoteCreateRequest):
    id: str; created_at: int; updated_at: int


class SymbolNoteUpdateRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=120)
    content: str | None = Field(default=None, max_length=20000)


class HeatmapPresetCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    symbols: list[str] = Field(default_factory=list, max_length=200)


class HeatmapPresetModel(HeatmapPresetCreateRequest):
    id: str; kind: str = "custom"; updated_at: int


class HeatmapPresetUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    symbols: list[str] | None = Field(default=None, max_length=200)


class HeatmapItemModel(BaseModel):
    symbol: str; name: str; sector: str; industry: str = ""; price: float | None = None; prev_close: float | None = None
    change_percent: float = 0.0; change_abs: float | None = None; volume: float = 0.0; dollar_volume: float = 0.0; market_cap: float = 0.0
    perf_1w: float | None = None; perf_1m: float | None = None; perf_3m: float | None = None
    perf_6m: float | None = None; perf_ytd: float | None = None; perf_1y: float | None = None


class HeatmapIndustryModel(BaseModel):
    name: str; sector: str; total_market_cap: float; total_dollar_volume: float
    avg_change_percent: float; items: list[HeatmapItemModel]


class HeatmapSectorModel(BaseModel):
    name: str; total_market_cap: float; total_dollar_volume: float
    avg_change_percent: float; items: list[HeatmapItemModel]
    industries: list[HeatmapIndustryModel] = Field(default_factory=list)


class HeatmapResponse(BaseModel):
    preset_id: str; preset_name: str; kind: str; updated_at: int
    total_items: int; sectors: list[HeatmapSectorModel]


class HeatmapSparklineItemModel(BaseModel):
    symbol: str; prev_close: float | None = None; closes: list[float] = Field(default_factory=list)


class HeatmapSparklinesResponse(BaseModel):
    period: str; items: dict[str, HeatmapSparklineItemModel]


class MarketIndexCandleModel(BaseModel):
    ts: int; open: float; high: float; low: float; close: float; volume: float = 0.0


class MarketIndexCardModel(BaseModel):
    symbol: str; etf_symbol: str; name: str; date_label: str = ""
    price: float | None = None; prev_close: float | None = None
    change: float | None = None; change_percent: float = 0.0; rel_volume: float | None = None
    candles: list[MarketIndexCandleModel] = Field(default_factory=list)


class MarketBreadthPairModel(BaseModel):
    up_count: int = 0; down_count: int = 0; up_pct: float = 0.0; down_pct: float = 0.0; total: int = 0


class MarketBreadthModel(BaseModel):
    advancing: MarketBreadthPairModel = Field(default_factory=MarketBreadthPairModel)
    new_high_low: MarketBreadthPairModel = Field(default_factory=MarketBreadthPairModel)
    sma50: MarketBreadthPairModel = Field(default_factory=MarketBreadthPairModel)
    sma200: MarketBreadthPairModel = Field(default_factory=MarketBreadthPairModel)
    bull_pct: float = 50.0; bear_pct: float = 50.0
    sentiment_series: list[float] = Field(default_factory=list)


class MarketOverviewResponse(BaseModel):
    updated_at: int
    indices: list[MarketIndexCardModel]
    breadth: MarketBreadthModel


class ScreenerRowModel(BaseModel):
    symbol: str; name: str; sector: str; price: float | None = None; change_percent: float | None = None
    amplitude_pct: float | None = None; volume: float | None = None; dollar_volume: float | None = None
    market_cap: float | None = None; pe_ratio: float | None = None; rsi14: float | None = None


class ScreenerResponse(BaseModel):
    pool: str; updated_at: int; items: list[ScreenerRowModel]


class CalendarEventItemModel(MarketEventModel):
    symbol: str; name: str


class CalendarDayGroupModel(BaseModel):
    date: str; events: list[CalendarEventItemModel]


class CalendarResponse(BaseModel):
    scope: str; updated_at: int; days: list[CalendarDayGroupModel]


class AggregatedNewsItemModel(NewsItemModel):
    symbol: str


class AggregatedNewsResponse(BaseModel):
    scope: str; updated_at: int; items: list[AggregatedNewsItemModel]


QuantEnv = Literal["simulated", "live"]
QuantStrategyType = Literal["trend_breakout", "spot_grid", "momentum_rotation"]
QuantInstrumentMode = Literal["spot", "swap"]
QuantLeverageMode = Literal["volatility_target", "signal_strength", "fixed"]
QuantExecutionMode = Literal["taker_market", "maker_limit"]
QuantBotStatus = Literal["running", "paused", "halted", "error"]


class QuantCredentialStatusModel(BaseModel):
    env: QuantEnv
    has_credentials: bool = False
    api_key_mask: str = ""
    verified: bool = False
    last_verified_at: int | None = None
    last_balance_usdt: float | None = None
    updated_at: int = 0


class QuantCredentialSaveRequest(BaseModel):
    env: QuantEnv
    api_key: str = Field(..., min_length=4, max_length=200)
    secret_key: str = Field(..., min_length=4, max_length=200)
    passphrase: str = Field(..., min_length=1, max_length=200)


class QuantGlobalConfigModel(BaseModel):
    active_env: QuantEnv = "simulated"
    live_unlocked: bool = False
    feishu_enabled: bool = True
    feishu_webhook_url: str = ""
    has_feishu_secret: bool = False
    telegram_enabled: bool = False
    telegram_chat_id: str = ""
    has_telegram_token: bool = False
    telegram_api_base: str = ""
    daily_report_enabled: bool = True
    max_spread_bps: float = 25.0


class QuantGlobalConfigPatchRequest(BaseModel):
    active_env: QuantEnv | None = None
    unlock_confirm_phrase: str = ""
    lock_live: bool = False
    feishu_enabled: bool | None = None
    feishu_webhook_url: str | None = None
    feishu_webhook_secret: str | None = None
    telegram_enabled: bool | None = None
    telegram_bot_token: str | None = None
    telegram_chat_id: str | None = None
    telegram_api_base: str | None = None
    daily_report_enabled: bool | None = None
    max_spread_bps: float | None = Field(default=None, ge=1.0, le=500.0)


class QuantInstrumentRuleModel(BaseModel):
    inst_id: str
    inst_type: Literal["SPOT", "SWAP"]
    base_ccy: str = ""
    quote_ccy: str = "USDT"
    min_sz: float = 0.01
    lot_sz: float = 0.01
    tick_sz: float = 0.01
    ct_val: float = 1.0
    max_lever: int = 1
    last_price: float | None = None
    min_notional_usdt: float | None = None
    category: Literal["us_stock_spot", "us_stock_swap", "crypto_spot", "crypto_swap"] = "crypto_spot"
    display_name: str = ""


class QuantPresetBasketModel(BaseModel):
    id: str
    name: str
    description: str
    spot_symbols: list[str]
    swap_symbols: list[str]


class QuantBotCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    env: QuantEnv = "simulated"
    strategy_type: QuantStrategyType
    instrument_mode: QuantInstrumentMode = "swap"
    basket_id: str = Field(default="balanced_allstar", max_length=40)
    symbols: list[SymbolStr] = Field(..., min_length=1, max_length=20)
    interval: IntervalStr = "15m"
    budget_usdt: float = Field(default=10.0, ge=1.0, le=1000000.0)
    leverage_mode: QuantLeverageMode = "volatility_target"
    max_leverage: int = Field(default=20, ge=1, le=50)
    risk_per_trade_pct: float = Field(default=3.0, ge=0.5, le=25.0)
    max_daily_loss_pct: float = Field(default=8.0, ge=1.0, le=80.0)
    max_drawdown_pct: float = Field(default=15.0, ge=2.0, le=90.0)
    params: dict[str, Any] = Field(default_factory=dict)
    auto_start: bool = False


class QuantBotUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    symbols: list[SymbolStr] | None = Field(default=None, min_length=1, max_length=20)
    interval: IntervalStr | None = None
    budget_usdt: float | None = Field(default=None, ge=1.0, le=1000000.0)
    leverage_mode: QuantLeverageMode | None = None
    max_leverage: int | None = Field(default=None, ge=1, le=50)
    risk_per_trade_pct: float | None = Field(default=None, ge=0.5, le=25.0)
    max_daily_loss_pct: float | None = Field(default=None, ge=1.0, le=80.0)
    max_drawdown_pct: float | None = Field(default=None, ge=2.0, le=90.0)
    params: dict[str, Any] | None = None


class QuantOrderModel(BaseModel):
    id: str
    bot_id: str
    env: QuantEnv
    symbol: str
    inst_type: str
    side: str
    pos_side: str = "net"
    action: str
    ord_type: str = "market"
    leverage: int = 1
    sz: float
    notional_usdt: float = 0.0
    req_price: float | None = None
    fill_price: float | None = None
    fee_usdt: float = 0.0
    realized_pnl_usdt: float | None = None
    okx_ord_id: str = ""
    okx_algo_id: str = ""
    status: str
    reason: str = ""
    error_msg: str = ""
    created_at: int


class QuantEquityPointModel(BaseModel):
    ts: int
    equity_usdt: float
    realized_pnl_usdt: float = 0.0
    unrealized_pnl_usdt: float = 0.0


class QuantBotModel(BaseModel):
    id: str
    name: str
    env: QuantEnv
    strategy_type: QuantStrategyType
    instrument_mode: QuantInstrumentMode
    basket_id: str = "custom"
    symbols: list[str]
    interval: str
    budget_usdt: float
    leverage_mode: QuantLeverageMode
    max_leverage: int
    risk_per_trade_pct: float
    max_daily_loss_pct: float
    max_drawdown_pct: float
    params: dict[str, Any] = Field(default_factory=dict)
    status: QuantBotStatus
    halt_reason: str = ""
    state: dict[str, Any] = Field(default_factory=dict)
    equity_curve: list[QuantEquityPointModel] = Field(default_factory=list)
    created_at: int
    updated_at: int


class QuantBacktestRequest(BaseModel):
    strategy_type: QuantStrategyType
    instrument_mode: QuantInstrumentMode = "swap"
    symbols: list[SymbolStr] = Field(..., min_length=1, max_length=12)
    interval: IntervalStr = "15m"
    budget_usdt: float = Field(default=10.0, ge=1.0, le=1000000.0)
    leverage_mode: QuantLeverageMode = "volatility_target"
    max_leverage: int = Field(default=20, ge=1, le=50)
    risk_per_trade_pct: float = Field(default=3.0, ge=0.5, le=25.0)
    max_daily_loss_pct: float = Field(default=8.0, ge=1.0, le=80.0)
    max_drawdown_pct: float = Field(default=15.0, ge=2.0, le=90.0)
    fee_rate: float = Field(default=0.001, ge=0.0, le=0.02)
    slippage_bps: float = Field(default=2.0, ge=0.0, le=100.0)
    execution_mode: QuantExecutionMode = "taker_market"
    maker_fee_rate: float = Field(default=0.0002, ge=0.0, le=0.01)
    include_funding: bool = True
    default_funding_rate_8h: float = Field(default=0.0001, ge=-0.02, le=0.02)
    regime_filter: bool = True
    use_local_only: bool = False
    start_time: int | None = Field(default=None, ge=0)
    end_time: int | None = Field(default=None, ge=0)
    params: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _validate_time_range(self) -> "QuantBacktestRequest":
        if self.start_time is not None and self.end_time is not None and self.end_time <= self.start_time:
            raise ValueError("回测结束时间必须晚于开始时间")
        return self


class QuantBacktestTradeModel(BaseModel):
    symbol: str
    side: Literal["long", "short"]
    leverage: int = 1
    qty: float
    notional_usdt: float
    entry_time: int
    exit_time: int
    entry_price: float
    exit_price: float
    fee_usdt: float
    funding_usdt: float = 0.0
    pnl_usdt: float
    return_pct: float
    reason: str = ""


class QuantBacktestResponse(BaseModel):
    strategy_type: QuantStrategyType
    symbols: list[str]
    interval: str
    budget_usdt: float
    start_time: int | None = None
    end_time: int | None = None
    bar_count: int = 0
    execution_mode: QuantExecutionMode = "taker_market"
    total_fee_usdt: float = 0.0
    total_funding_usdt: float = 0.0
    regime_skips: int = 0
    metrics: BacktestMetricsModel
    trades: list[QuantBacktestTradeModel]
    equity_curve: list[BacktestEquityPointModel]
    warnings: list[str] = Field(default_factory=list)


class QuantWalkForwardRequest(QuantBacktestRequest):
    folds: int = Field(default=4, ge=2, le=8)
    train_ratio: float = Field(default=0.7, ge=0.5, le=0.85)


class QuantWalkForwardFoldModel(BaseModel):
    fold_index: int
    train_start: int
    train_end: int
    test_start: int
    test_end: int
    best_params: dict[str, Any] = Field(default_factory=dict)
    in_sample_return_pct: float = 0.0
    out_sample_return_pct: float = 0.0
    out_sample_max_dd_pct: float = 0.0
    out_sample_win_rate_pct: float = 0.0
    out_sample_trades: int = 0
    out_sample_funding_usdt: float = 0.0


class QuantWalkForwardResponse(BaseModel):
    strategy_type: QuantStrategyType
    symbols: list[str]
    interval: str
    budget_usdt: float
    start_time: int | None = None
    end_time: int | None = None
    bar_count: int = 0
    folds: list[QuantWalkForwardFoldModel]
    oos_metrics: BacktestMetricsModel
    oos_equity_curve: list[BacktestEquityPointModel]
    avg_in_sample_return_pct: float = 0.0
    avg_out_sample_return_pct: float = 0.0
    wfe_ratio: float = 0.0
    overfit_risk: Literal["low", "medium", "high"] = "medium"
    summary: str = ""
    warnings: list[str] = Field(default_factory=list)


class QuantHistorySyncRequest(BaseModel):
    symbols: list[SymbolStr] = Field(..., min_length=1, max_length=12)
    interval: IntervalStr = "5m"
    start_time: int = Field(..., ge=0)
    end_time: int | None = Field(default=None, ge=0)
    include_funding: bool = True


class QuantHistoryCoverageModel(BaseModel):
    symbol: str
    interval: str
    min_ts: int | None = None
    max_ts: int | None = None
    bar_count: int = 0
    funding_count: int = 0
    earliest_exchange_ts: int | None = None


class QuantHistorySyncStatusModel(BaseModel):
    job_id: str = ""
    status: Literal["idle", "running", "completed", "cancelled", "error"] = "idle"
    symbols: list[str] = Field(default_factory=list)
    interval: str = "5m"
    target_start_ts: int | None = None
    target_end_ts: int | None = None
    current_symbol: str = ""
    fetched_bars: int = 0
    fetched_funding: int = 0
    pages_done: int = 0
    estimated_total_pages: int = 0
    progress_pct: float = 0.0
    message: str = ""
    error: str = ""
    started_at: int = 0
    updated_at: int = 0
    coverage: list[QuantHistoryCoverageModel] = Field(default_factory=list)


class QuantDashboardSnapshotModel(BaseModel):
    global_config: QuantGlobalConfigModel
    credentials: dict[QuantEnv, QuantCredentialStatusModel]
    baskets: list[QuantPresetBasketModel]
    bots: list[QuantBotModel]
    recent_orders: list[QuantOrderModel]

