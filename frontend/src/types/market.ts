export type Interval = "1m" | "2m" | "3m" | "5m" | "10m" | "15m" | "30m" | "1h" | "2h" | "4h" | "6h" | "12h" | "1d" | "1wk" | "1mo";
export type SessionMode = "eth" | "rth";
export type ChartStyle =
  | "bars" | "candles" | "hollow" | "volume_candles"
  | "line" | "line_markers" | "step_line"
  | "area" | "hlc_area" | "baseline"
  | "columns" | "high_low"
  | "volume_footprint" | "tpo" | "session_vp"
  | "heikin_ashi" | "renko" | "line_break" | "kagi" | "point_figure" | "range_bars";
export type TimezoneMode = "America/New_York" | "Asia/Shanghai" | "local";
export type ThemeMode = "dark" | "light";
export type ColorScheme = "intl" | "cn";
export type MagnetMode = "off" | "weak" | "strong";
export type SplitMode = "1" | "2h" | "2v" | "3" | "4" | "6" | "8";
export type SessionType = "overnight" | "pre" | "regular" | "post" | "maintenance" | "closed" | "24x7" | "futures";
export type WatchlistFlagColor = "red" | "orange" | "green" | "blue";
export type IndicatorKind =
  | "MA" | "EMA" | "BOLL" | "VWAP" | "VOL" | "MACD" | "RSI" | "KDJ" | "ATR"
  | "ALMA" | "WMA" | "HMA" | "DEMA" | "TEMA" | "VWMA"
  | "KC" | "DC" | "SUPERTREND" | "SAR" | "ICHIMOKU" | "PIVOT"
  | "AUTO_FIB" | "AUTO_TREND" | "ZIGZAG"
  | "VOL_24H" | "AD" | "OBV" | "CMF" | "MFI"
  | "AROON" | "ADX" | "AO" | "CCI" | "STOCH" | "STOCH_RSI" | "WILLR" | "MOM" | "ROC" | "CHOP" | "TRIX" | "BBW" | "STDDEV";
export type ScriptEngine = "pine" | "python";
export type PinePlotStyle = "line" | "linebr" | "stepline" | "histogram" | "columns" | "circles" | "cross" | "area" | "hline";
export type HeatmapWeightMode = "market_cap" | "dollar_volume" | "equal";
export type HeatmapPerfPeriod = "1d" | "1w" | "1m" | "3m" | "6m" | "ytd" | "1y";
export type RightPanelTab = "watchlist" | "data_window" | "alerts" | "news" | "calendar" | "screener" | "notes" | "heatmap" | "fundamentals" | "objects";

export type PersistableDrawingTool =
  | "trend_line" | "ray" | "info_line" | "extended_line" | "horizontal_line" | "horizontal_ray"
  | "vertical_line" | "parallel_channel" | "pitchfork" | "fib_retracement" | "fib_extension"
  | "fib_channel" | "fib_time_zone" | "fib_speed_fan" | "fib_trend_time" | "fib_circles"
  | "fib_spiral" | "fib_speed_arcs" | "fib_wedge" | "pitchfan" | "gann_box" | "gann_square_fixed"
  | "gann_square" | "gann_fan" | "brush" | "highlighter" | "rectangle" | "ellipse" | "triangle"
  | "path" | "arrow_line" | "arrow_up" | "arrow_down" | "text_note" | "price_label" | "callout"
  | "long_position" | "short_position" | "price_range" | "date_range" | "date_price_range"
  | "frvp" | "anchored_vwap" | "elliott_wave" | "harmonic_xabcd" | "head_shoulders" | "abcd_pattern"
  | "cypher_pattern" | "triangle_pattern" | "three_drives"
  | "elliott_correction" | "elliott_triangle" | "elliott_double_combo" | "elliott_triple_combo"
  | "cyclic_lines" | "time_cycles" | "sine_line"
  | "forecast" | "bars_pattern" | "ghost_feed" | "projection" | "anchored_vp";

export type DrawingTool = "crosshair" | "measure" | "zoom_box" | PersistableDrawingTool;

export type AlertConditionKind =
  | "price_above" | "price_below" | "price_cross_up" | "price_cross_down"
  | "pct_change_above" | "pct_change_below" | "drawing_cross_up" | "drawing_cross_down"
  | "rsi_above" | "rsi_below" | "ma_cross_up" | "ma_cross_down" | "macd_cross_up" | "macd_cross_down";

export interface VisibilityLayers { drawings: boolean; indicators: boolean; scriptsAndPositions: boolean; }
export interface SyncOptions { symbol: boolean; interval: boolean; crosshair: boolean; timeRange: boolean; }
export interface Bar { ts: number; open: number; high: number; low: number; close: number; volume: number; session: SessionType | string; trade_date: string; }
export interface BarsResponse { symbol: string; interval: string; session_mode: SessionMode; market_type: string; cache_hit: boolean; has_more?: boolean; bars: Bar[]; }

export interface Quote {
  symbol: string; name: string; price: number | null; prev_close: number | null;
  change: number | null; change_percent: number | null; market_type: string;
  session: string; session_label: string; currency: string; updated_at: number;
}
export interface SearchResult { symbol: string; name: string; exchange: string; quote_type: string; market_type: string; }
export interface WatchlistItem { symbol: string; name: string; category: string; sort_order: number; added_at: number; group_id?: string; flag_color?: WatchlistFlagColor | null; }
export interface WatchlistGroup { id: string; name: string; sort_order: number; created_at: number; }

export interface SymbolSummary {
  symbol: string; name: string; exchange: string; sector: string; industry: string; currency: string;
  price: number | null; prev_close: number | null; day_high: number | null; day_low: number | null;
  year_high: number | null; year_low: number | null; market_cap: number | null;
  pe_ratio: number | null; forward_pe: number | null; dividend_yield: number | null;
  beta: number | null; avg_volume: number | null; market_type: string; session: string; session_label: string;
  inst_type?: string; okx_inst_id?: string; funding_rate?: number | null; next_funding_time?: number | null;
  mark_price?: number | null; open_interest_usd?: number | null; volume_24h_usd?: number | null;
}

export interface IndicatorConfig { id: string; kind: IndicatorKind; name: string; pane: "main" | "sub"; visible: boolean; params: Record<string, number>; }
export interface DrawingPoint { time: number; price: number; }
export interface DrawingStyle { color?: string; lineWidth?: number; lineStyle?: "solid" | "dashed" | "dotted"; fillColor?: string; text?: string; fontSize?: number; extendRight?: boolean; }
export interface DrawingObject {
  id: string; symbol: string; layout_id: string; tool_type: PersistableDrawingTool;
  points: DrawingPoint[]; style: DrawingStyle; locked: boolean; visible: boolean; created_at: number; updated_at: number;
}

export interface SerializedPaneConfig { id: string; symbol: string; interval: Interval; sessionMode: SessionMode; chartStyle: ChartStyle; indicators: IndicatorConfig[]; }
export interface ChartPaneState extends SerializedPaneConfig {
  bars: Bar[]; barsLoading: boolean; loadingOlderBars?: boolean; hasMoreHistory?: boolean;
  barsError: string | null; cacheHit: boolean; marketType: string; drawings: DrawingObject[];
}
export interface LayoutConfig { splitMode: SplitMode; syncOptions: SyncOptions; activePaneId: string; panes: SerializedPaneConfig[]; }
export interface LayoutRecord { id: string; name: string; config: LayoutConfig; updated_at: number; }

export interface MarketEvent { ts: number; date: string; event_type: "E" | "D" | "S"; title: string; detail: string; value: number | null; }
export interface FinancialPeriod { period: string; metrics: Record<string, number | null>; }
export interface AnalystRatings {
  strong_buy: number; buy: number; hold: number; sell: number; strong_sell: number;
  target_mean: number | null; target_high: number | null; target_low: number | null; recommendation: string;
}
export interface NewsItem { title: string; publisher: string; link: string; published_at: number; summary: string; }
export interface FundamentalsResponse {
  symbol: string; period_type: "annual" | "quarterly";
  income: FinancialPeriod[]; balance: FinancialPeriod[]; cashflow: FinancialPeriod[];
  ratings: AnalystRatings; news: NewsItem[];
}

export interface ScriptRecord {
  id: string; name: string; engine: ScriptEngine; code: string; params: Record<string, unknown>;
  source_url?: string; inputs?: Record<string, unknown>; mounted?: boolean; mount_order?: number; updated_at: number;
}
export interface ScriptImportUrlResponse { name: string; source_url: string; raw_url: string; code: string; line_count: number; }

export interface BacktestTrade { side: "long" | "short"; size: number; entry_time: number; exit_time: number; entry_price: number; exit_price: number; pnl: number; return_pct: number; }
export interface BacktestEquityPoint { time: number; equity: number; }
export interface BacktestMetrics {
  total_return_pct: number; annual_return_pct: number; win_rate_pct: number; profit_factor: number;
  max_drawdown_pct: number; sharpe_ratio: number; total_trades: number; final_equity: number;
}
export interface BacktestRunRecord { id: string; script_id: string | null; symbol: string; interval: string; metrics: BacktestMetrics; trades: BacktestTrade[]; equity_curve: BacktestEquityPoint[]; created_at: number; }

export interface ScriptPlotSeries {
  title: string; color: string; pane: "main" | "sub"; style?: PinePlotStyle;
  lineWidth?: number; lineStyle?: "solid" | "dashed" | "dotted"; display?: string;
  data: Array<{ time: number; value: number | null }>;
}
export interface PineInputMeta {
  id: string; name: string; title: string; varId?: string;
  type: "int" | "float" | "bool" | "string" | "color" | "source" | "timeframe" | "session" | string;
  defval: unknown; group?: string; inline?: string; tooltip?: string;
  minval?: number; maxval?: number; step?: number; options?: Array<string | number>;
}
export interface PineFillPoint { time: number; top: number; bottom: number; color: string; }
export interface PineFillSpec { title: string; plot1: string; plot2: string; color: string; points: PineFillPoint[]; }
export interface PineBgColorPoint { time: number; color: string; }
export interface PineBarColorPoint { time: number; color: string; }
export interface PineShapePoint {
  title: string; time: number; location: "AboveBar" | "BelowBar" | "Top" | "Bottom" | "Absolute" | string;
  shape: string; char?: string; color: string; text: string; textcolor: string; size: "tiny" | "small" | "normal" | "large" | "auto" | string;
}
export interface PineLineDrawing { id: number; x1: number; y1: number; x2: number; y2: number; xloc: string; extend: string; color: string; style: string; width: number; }
export interface PineLabelDrawing { id: number; x: number; y: number; text: string; xloc: string; yloc: string; color: string; style: string; textcolor: string; size: string; textalign?: string; }
export interface PineBoxDrawing {
  id: number; left: number; top: number; right: number; bottom: number; xloc: string; extend?: string;
  border_color: string; border_style: string; border_width: number; bgcolor: string;
  text: string; text_color: string; text_size: string; text_halign?: string; text_valign?: string;
}
export interface PineTableCell {
  text: string; width?: number; height?: number; text_color?: string; text_halign?: string; text_valign?: string;
  text_size?: string; bgcolor?: string; tooltip?: string; _merged?: boolean;
  _merge_parent?: { row: number; col: number; colspan?: number; rowspan?: number } | null;
}
export interface PineTableDrawing { id: number; position: string; columns: number; rows: number; bgcolor: string; frame_color: string; frame_width: number; border_color: string; border_width: number; cells: PineTableCell[][]; }
export interface ScriptTradeMarker { time: number; position: "aboveBar" | "belowBar"; shape: "arrowUp" | "arrowDown" | "circle"; color: string; text: string; }
export interface ScriptOverlayState { name: string; visible: boolean; plots: ScriptPlotSeries[]; markers: ScriptTradeMarker[]; }
export interface MountedScriptOverlay {
  id: string; scriptId: string | null; name: string; shortTitle?: string; visible: boolean; overlay: boolean;
  running?: boolean; error?: string | null; revision?: number; inputs: Record<string, unknown>; inputMetas: PineInputMeta[];
  plots: ScriptPlotSeries[]; fills: PineFillSpec[]; bgcolors: PineBgColorPoint[]; barcolors: PineBarColorPoint[];
  shapes: PineShapePoint[]; lines: PineLineDrawing[]; labels: PineLabelDrawing[]; boxes: PineBoxDrawing[];
  tables: PineTableDrawing[]; markers: ScriptTradeMarker[]; warnings?: string[];
}

export interface AlertCondition { kind: AlertConditionKind; value: number; drawing_id?: string | null; period: number; fast: number; slow: number; signal: number; once: boolean; cooldown_sec: number; note: string; }
export interface AlertChannels { popup: boolean; sound: boolean; feishu: boolean; feishu_webhook_url?: string; feishu_webhook_secret?: string; }
export interface AlertRule { id: string; symbol: string; interval: Interval | string; condition: AlertCondition; channels: AlertChannels; status: "active" | "paused" | "triggered"; last_triggered_at: number | null; created_at: number; }
export interface AlertLogItem { id: string; alert_id: string; symbol: string; message: string; payload: Record<string, unknown>; triggered_at: number; }
export interface AlertToastPayload { id: string; alert_id: string; symbol: string; interval: string; message: string; price?: number | null; sound?: boolean; triggered_at: number; new_status?: "active" | "paused" | "triggered"; }

export interface ChartAppearanceSettings {
  priceScaleMode: "normal" | "logarithmic" | "percentage"; invertScale: boolean;
  showBarCountdown: boolean; showQuickOrderBar: boolean; gridMode: "both" | "horz" | "none";
  crosshairStyle: "dashed" | "solid"; customUpColor?: string; customDownColor?: string;
}
export interface CompareSymbolSeries { symbol: string; color: string; bars: Bar[]; loading?: boolean; }
export interface IndicatorTemplateRecord { id: string; name: string; indicators: IndicatorConfig[]; updated_at: number; }

export interface PaperAccount { id: string; name: string; initial_cash: number; cash: number; updated_at: number; }
export interface PaperPosition { id: string; account_id: string; symbol: string; side: "long" | "short"; qty: number; avg_price: number; stop_loss: number | null; take_profit: number | null; opened_at: number; }
export interface PaperOrder {
  id: string; account_id: string; symbol: string; side: "buy" | "sell"; order_type: "market" | "limit";
  qty: number; limit_price: number | null; stop_loss: number | null; take_profit: number | null;
  status: "pending" | "filled" | "cancelled"; filled_price: number | null; realized_pnl: number | null; created_at: number; filled_at: number | null;
}
export interface PaperAccountSnapshot { account: PaperAccount; positions: PaperPosition[]; orders: PaperOrder[]; triggered_events: string[]; }

export interface SymbolNote { id: string; symbol: string; title: string; content: string; created_at: number; updated_at: number; }
export interface HeatmapPreset { id: string; name: string; kind: string; symbols: string[]; updated_at: number; }
export interface HeatmapItem {
  symbol: string; name: string; sector: string; industry?: string;
  price: number | null; prev_close: number | null; change_percent: number; change_abs?: number | null;
  volume: number; dollar_volume: number; market_cap: number;
  perf_1w?: number | null; perf_1m?: number | null; perf_3m?: number | null;
  perf_6m?: number | null; perf_ytd?: number | null; perf_1y?: number | null;
}
export interface HeatmapIndustry {
  name: string; sector: string; total_market_cap: number; total_dollar_volume: number;
  avg_change_percent: number; items: HeatmapItem[];
}
export interface HeatmapSector {
  name: string; total_market_cap: number; total_dollar_volume: number;
  avg_change_percent: number; items: HeatmapItem[]; industries?: HeatmapIndustry[];
}
export interface HeatmapResponse { preset_id: string; preset_name: string; kind: string; updated_at: number; total_items: number; sectors: HeatmapSector[]; }
export interface HeatmapSparklineItem { symbol: string; prev_close: number | null; closes: number[]; }
export interface HeatmapSparklinesResponse { period: string; items: Record<string, HeatmapSparklineItem>; }
export interface MarketIndexCandle { ts: number; open: number; high: number; low: number; close: number; volume: number; }
export interface MarketIndexCard {
  symbol: string; etf_symbol: string; name: string; date_label: string;
  price: number | null; prev_close: number | null; change: number | null;
  change_percent: number; rel_volume: number | null; candles: MarketIndexCandle[];
}
export interface MarketBreadthPair { up_count: number; down_count: number; up_pct: number; down_pct: number; total: number; }
export interface MarketBreadth {
  advancing: MarketBreadthPair; new_high_low: MarketBreadthPair; sma50: MarketBreadthPair; sma200: MarketBreadthPair;
  bull_pct: number; bear_pct: number; sentiment_series: number[];
}
export interface MarketOverviewResponse { updated_at: number; indices: MarketIndexCard[]; breadth: MarketBreadth; }
export interface ScreenerRow { symbol: string; name: string; sector: string; price: number | null; change_percent: number | null; amplitude_pct: number | null; volume: number | null; dollar_volume: number | null; market_cap: number | null; pe_ratio: number | null; rsi14: number | null; }
export interface ScreenerResponse { pool: string; updated_at: number; items: ScreenerRow[]; }
export interface CalendarEventItem extends MarketEvent { symbol: string; name: string; }
export interface CalendarDayGroup { date: string; events: CalendarEventItem[]; }
export interface CalendarResponse { scope: string; updated_at: number; days: CalendarDayGroup[]; }
export interface AggregatedNewsItem extends NewsItem { symbol: string; }
export interface AggregatedNewsResponse { scope: string; updated_at: number; items: AggregatedNewsItem[]; }

export type QuantEnv = "simulated" | "live";
export type QuantStrategyType = "trend_breakout" | "spot_grid" | "momentum_rotation";
export type QuantInstrumentMode = "spot" | "swap";
export type QuantLeverageMode = "volatility_target" | "signal_strength" | "fixed";
export type QuantExecutionMode = "taker_market" | "maker_limit";
export type QuantBotStatus = "running" | "paused" | "halted" | "error";

export interface QuantCredentialStatus {
  env: QuantEnv;
  has_credentials: boolean;
  api_key_mask: string;
  verified: boolean;
  last_verified_at: number | null;
  last_balance_usdt: number | null;
  updated_at: number;
}

export interface QuantGlobalConfig {
  active_env: QuantEnv;
  live_unlocked: boolean;
  feishu_enabled: boolean;
  feishu_webhook_url: string;
  has_feishu_secret: boolean;
  telegram_enabled: boolean;
  telegram_chat_id: string;
  has_telegram_token: boolean;
  telegram_api_base: string;
  daily_report_enabled: boolean;
  max_spread_bps: number;
}

export interface QuantInstrumentRule {
  inst_id: string;
  inst_type: "SPOT" | "SWAP";
  base_ccy: string;
  quote_ccy: string;
  min_sz: number;
  lot_sz: number;
  tick_sz: number;
  ct_val: number;
  max_lever: number;
  last_price: number | null;
  min_notional_usdt: number | null;
  category: "us_stock_spot" | "us_stock_swap" | "crypto_spot" | "crypto_swap";
  display_name: string;
}

export interface QuantPresetBasket {
  id: string;
  name: string;
  description: string;
  spot_symbols: string[];
  swap_symbols: string[];
}

export interface QuantEquityPoint {
  ts: number;
  equity_usdt: number;
  realized_pnl_usdt: number;
  unrealized_pnl_usdt: number;
}

export interface QuantBot {
  id: string;
  name: string;
  env: QuantEnv;
  strategy_type: QuantStrategyType;
  instrument_mode: QuantInstrumentMode;
  basket_id: string;
  symbols: string[];
  interval: Interval | string;
  budget_usdt: number;
  leverage_mode: QuantLeverageMode;
  max_leverage: number;
  risk_per_trade_pct: number;
  max_daily_loss_pct: number;
  max_drawdown_pct: number;
  params: Record<string, unknown>;
  status: QuantBotStatus;
  halt_reason: string;
  state: Record<string, unknown>;
  equity_curve: QuantEquityPoint[];
  created_at: number;
  updated_at: number;
}

export interface QuantOrder {
  id: string;
  bot_id: string;
  env: QuantEnv;
  symbol: string;
  inst_type: string;
  side: string;
  pos_side: string;
  action: string;
  ord_type: string;
  leverage: number;
  sz: number;
  notional_usdt: number;
  req_price: number | null;
  fill_price: number | null;
  fee_usdt: number;
  realized_pnl_usdt: number | null;
  okx_ord_id: string;
  okx_algo_id: string;
  status: string;
  reason: string;
  error_msg: string;
  created_at: number;
}

export interface QuantBacktestTrade {
  symbol: string;
  side: "long" | "short";
  leverage: number;
  qty: number;
  notional_usdt: number;
  entry_time: number;
  exit_time: number;
  entry_price: number;
  exit_price: number;
  fee_usdt: number;
  funding_usdt?: number;
  pnl_usdt: number;
  return_pct: number;
  reason: string;
}

export interface QuantBacktestResponse {
  strategy_type: QuantStrategyType;
  symbols: string[];
  interval: string;
  budget_usdt: number;
  start_time?: number | null;
  end_time?: number | null;
  bar_count?: number;
  execution_mode?: QuantExecutionMode;
  total_fee_usdt?: number;
  total_funding_usdt?: number;
  regime_skips?: number;
  metrics: BacktestMetrics;
  trades: QuantBacktestTrade[];
  equity_curve: BacktestEquityPoint[];
  warnings: string[];
}

export interface QuantWalkForwardFold {
  fold_index: number;
  train_start: number;
  train_end: number;
  test_start: number;
  test_end: number;
  best_params: Record<string, unknown>;
  in_sample_return_pct: number;
  out_sample_return_pct: number;
  out_sample_max_dd_pct: number;
  out_sample_win_rate_pct: number;
  out_sample_trades: number;
  out_sample_funding_usdt: number;
}

export interface QuantWalkForwardResponse {
  strategy_type: QuantStrategyType;
  symbols: string[];
  interval: string;
  budget_usdt: number;
  start_time?: number | null;
  end_time?: number | null;
  bar_count?: number;
  folds: QuantWalkForwardFold[];
  oos_metrics: BacktestMetrics;
  oos_equity_curve: BacktestEquityPoint[];
  avg_in_sample_return_pct: number;
  avg_out_sample_return_pct: number;
  wfe_ratio: number;
  overfit_risk: "low" | "medium" | "high";
  summary: string;
  warnings: string[];
}

export interface QuantHistoryCoverage {
  symbol: string;
  interval: string;
  min_ts: number | null;
  max_ts: number | null;
  bar_count: number;
  funding_count: number;
  earliest_exchange_ts: number | null;
}

export interface QuantHistorySyncStatus {
  job_id: string;
  status: "idle" | "running" | "completed" | "cancelled" | "error";
  symbols: string[];
  interval: string;
  target_start_ts: number | null;
  target_end_ts: number | null;
  current_symbol: string;
  fetched_bars: number;
  fetched_funding: number;
  pages_done: number;
  estimated_total_pages: number;
  progress_pct: number;
  message: string;
  error: string;
  started_at: number;
  updated_at: number;
  coverage: QuantHistoryCoverage[];
}

export interface QuantDashboardSnapshot {
  global_config: QuantGlobalConfig;
  credentials: Record<QuantEnv, QuantCredentialStatus>;
  baskets: QuantPresetBasket[];
  bots: QuantBot[];
  recent_orders: QuantOrder[];
}

export interface QuantGridRecommendation {
  last_price: number;
  lower_price: number;
  upper_price: number;
  grid_count: number;
  step_price: number;
  profit_per_grid_pct: number;
  levels: number[];
}
