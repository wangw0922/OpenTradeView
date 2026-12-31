import type {
  AggregatedNewsResponse, AlertChannels, AlertCondition, AlertLogItem, AlertRule,
  BacktestRunRecord, BarsResponse, CalendarResponse, DrawingObject, DrawingPoint, DrawingStyle,
  FundamentalsResponse, GexLevelsResponse, HeatmapPerfPeriod, HeatmapPreset, HeatmapResponse, HeatmapSparklinesResponse,
  IndicatorConfig, IndicatorTemplateRecord,
  LayoutConfig, LayoutRecord, MacroShieldResponse, MarketEvent, MarketOverviewResponse, MarketPositioningResponse,
  PaperAccountSnapshot, PersistableDrawingTool,
  QuantBacktestResponse, QuantBot, QuantCredentialStatus, QuantDashboardSnapshot, QuantEnv,
  QuantExecutionMode, QuantGlobalConfig, QuantGridRecommendation, QuantHistorySyncStatus,
  QuantInstrumentMode, QuantInstrumentRule, QuantLeverageMode, QuantStrategyType,
  QuantWalkForwardResponse, Quote, ScreenerResponse, ScriptEngine, ScriptImportUrlResponse,
  ScriptRecord, SearchResult, SignalScannerResponse, SymbolNote, SymbolSummary, WatchlistFlagColor, WatchlistGroup, WatchlistItem,
} from "../types/market";

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

const jsonReq = <T>(url: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown, signal?: AbortSignal, keepalive?: boolean) =>
  request<T>(url, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}), ...(keepalive ? { keepalive: true } : {}) });

const enc = encodeURIComponent;

export const api = {
  authStatus: () => request<{ auth_required: boolean; authenticated: boolean }>("/api/auth/status"),
  login: (password: string) => jsonReq<{ authenticated: boolean; token: string }>("/api/auth/login", "POST", { password }),
  searchSymbols: (q: string) => request<SearchResult[]>(`/api/search?q=${enc(q)}`),
  getBars: (
    symbol: string, interval: string, sessionMode: "eth" | "rth", refresh = false,
    options?: { limit?: number; beforeTs?: number; signal?: AbortSignal }
  ) => {
    const sp = new URLSearchParams({ symbol, interval, session_mode: sessionMode, limit: String(options?.limit ?? 1200), refresh: String(refresh) });
    if (options?.beforeTs) sp.set("before_ts", String(options.beforeTs));
    return request<BarsResponse>(`/api/bars?${sp.toString()}`, options?.signal ? { signal: options.signal } : undefined);
  },
  getQuote: (symbol: string) => request<Quote>(`/api/quote?symbol=${enc(symbol)}`),
  getSummary: (symbol: string, signal?: AbortSignal) => request<SymbolSummary>(`/api/summary/${enc(symbol)}`, signal ? { signal } : undefined),
  getEvents: (symbol: string) => request<MarketEvent[]>(`/api/events/${enc(symbol)}`),
  getFundamentals: (symbol: string, periodType: "annual" | "quarterly" = "annual") =>
    request<FundamentalsResponse>(`/api/fundamentals/${enc(symbol)}?period_type=${enc(periodType)}`),
  getCacheStatus: () => request<{ total_bars: number; symbols_cached: number; last_updated: number; last_archive_run_at: number }>("/api/cache/status"),

  getWatchlist: () => request<WatchlistItem[]>("/api/watchlist"),
  addWatchlist: (symbol: string, name = "", category = "自选", group_id = "default") =>
    jsonReq<WatchlistItem>("/api/watchlist", "POST", { symbol, name, category, group_id }),
  patchWatchlistItem: (symbol: string, payload: { group_id?: string; flag_color?: WatchlistFlagColor | null }) =>
    jsonReq<WatchlistItem>(`/api/watchlist/${enc(symbol)}`, "PATCH", payload),
  deleteWatchlist: (symbol: string) => jsonReq<{ deleted: string }>(`/api/watchlist/${enc(symbol)}`, "DELETE"),
  reorderWatchlist: (symbols: string[]) => jsonReq<{ updated: number }>("/api/watchlist/reorder", "PUT", { symbols }),
  listWatchlistGroups: () => request<WatchlistGroup[]>("/api/watchlist/groups"),
  createWatchlistGroup: (name: string) => jsonReq<WatchlistGroup>("/api/watchlist/groups", "POST", { name }),
  updateWatchlistGroup: (id: string, name: string) => jsonReq<WatchlistGroup>(`/api/watchlist/groups/${enc(id)}`, "PUT", { name }),
  deleteWatchlistGroup: (id: string) => jsonReq<{ deleted: string }>(`/api/watchlist/groups/${enc(id)}`, "DELETE"),

  getDrawings: (symbol: string, layoutId = "default", signal?: AbortSignal) =>
    request<DrawingObject[]>(`/api/drawings?symbol=${enc(symbol)}&layout_id=${enc(layoutId)}`, signal ? { signal } : undefined),
  createDrawing: (payload: {
    id?: string; symbol: string; layout_id?: string; tool_type: PersistableDrawingTool;
    points: DrawingPoint[]; style?: DrawingStyle; locked?: boolean; visible?: boolean;
  }) => jsonReq<DrawingObject>("/api/drawings", "POST", payload),
  updateDrawing: (id: string, payload: { points?: DrawingPoint[]; style?: DrawingStyle; locked?: boolean; visible?: boolean }) =>
    jsonReq<DrawingObject>(`/api/drawings/${enc(id)}`, "PUT", payload),
  deleteDrawing: (id: string) => jsonReq<{ deleted: string }>(`/api/drawings/${enc(id)}`, "DELETE"),
  clearDrawings: (symbol: string, layoutId = "default") =>
    jsonReq<{ deleted_count: number }>(`/api/drawings?symbol=${enc(symbol)}&layout_id=${enc(layoutId)}`, "DELETE"),

  listLayouts: () => request<LayoutRecord[]>("/api/layouts"),
  getLayout: (id: string) => request<LayoutRecord>(`/api/layouts/${enc(id)}`),
  saveLayout: (id: string, name: string, config: LayoutConfig) => jsonReq<LayoutRecord>(`/api/layouts/${enc(id)}`, "PUT", { name, config }, undefined, true),
  deleteLayout: (id: string) => jsonReq<{ deleted: string }>(`/api/layouts/${enc(id)}`, "DELETE"),

  listScripts: () => request<ScriptRecord[]>("/api/scripts"),
  importScriptFromUrl: (url: string) => jsonReq<ScriptImportUrlResponse>("/api/scripts/import-url", "POST", { url }),
  createScript: (payload: {
    name: string; engine: ScriptEngine; code: string; params?: Record<string, unknown>;
    source_url?: string; inputs?: Record<string, unknown>; mounted?: boolean; mount_order?: number;
  }) => jsonReq<ScriptRecord>("/api/scripts", "POST", payload),
  updateScript: (id: string, payload: {
    name?: string; code?: string; params?: Record<string, unknown>;
    source_url?: string; inputs?: Record<string, unknown>; mounted?: boolean; mount_order?: number;
  }) => jsonReq<ScriptRecord>(`/api/scripts/${enc(id)}`, "PUT", payload, undefined, true),
  deleteScript: (id: string) => jsonReq<{ deleted: string }>(`/api/scripts/${enc(id)}`, "DELETE"),

  runBacktest: (payload: {
    symbol: string; interval: string; session_mode?: "eth" | "rth"; script_id?: string;
    code?: string; initial_cash?: number; commission?: number; slippage_bps?: number; params?: Record<string, unknown>;
  }) => jsonReq<BacktestRunRecord>("/api/backtest/run", "POST", payload),
  listBacktestRuns: (limit = 20) => request<BacktestRunRecord[]>(`/api/backtest/runs?limit=${limit}`),
  deleteBacktestRun: (id: string) => jsonReq<{ deleted: string }>(`/api/backtest/runs/${enc(id)}`, "DELETE"),

  listAlerts: () => request<AlertRule[]>("/api/alerts"),
  listAlertLogs: (limit = 50) => request<AlertLogItem[]>(`/api/alerts/logs?limit=${limit}`),
  createAlert: (payload: { symbol: string; interval: string; condition: AlertCondition; channels: AlertChannels }) =>
    jsonReq<AlertRule>("/api/alerts", "POST", payload),
  updateAlert: (id: string, payload: { status?: "active" | "paused" | "triggered"; condition?: AlertCondition; channels?: AlertChannels }) =>
    jsonReq<AlertRule>(`/api/alerts/${enc(id)}`, "PUT", payload),
  deleteAlert: (id: string) => jsonReq<{ deleted: string }>(`/api/alerts/${enc(id)}`, "DELETE"),
  evaluateAlertNow: (id: string) => jsonReq<{ triggered: boolean; detail: string; log: AlertLogItem | null }>(`/api/alerts/${enc(id)}/evaluate`, "POST"),
  testFeishu: (payload: { webhook_url?: string; secret?: string; message?: string }) =>
    jsonReq<{ ok: boolean; detail: string }>("/api/alerts/test-feishu", "POST", payload),

  listIndicatorTemplates: () => request<IndicatorTemplateRecord[]>("/api/indicator-templates"),
  createIndicatorTemplate: (name: string, indicators: IndicatorConfig[]) =>
    jsonReq<IndicatorTemplateRecord>("/api/indicator-templates", "POST", { name, indicators }),
  deleteIndicatorTemplate: (id: string) => jsonReq<{ deleted: string }>(`/api/indicator-templates/${enc(id)}`, "DELETE"),

  getPaperAccount: () => request<PaperAccountSnapshot>("/api/paper/account"),
  resetPaperAccount: (initial_cash = 100000) => jsonReq<PaperAccountSnapshot>("/api/paper/reset", "POST", { initial_cash }),
  createPaperOrder: (payload: {
    symbol: string; side: "buy" | "sell"; order_type: "market" | "limit"; qty: number;
    limit_price?: number; stop_loss?: number; take_profit?: number; reference_price?: number;
  }) => jsonReq<PaperAccountSnapshot>("/api/paper/orders", "POST", payload),
  cancelPaperOrder: (orderId: string) => jsonReq<PaperAccountSnapshot>(`/api/paper/orders/${enc(orderId)}`, "DELETE"),
  closePaperPosition: (symbol: string, reference_price?: number) =>
    jsonReq<PaperAccountSnapshot>(`/api/paper/positions/${enc(symbol)}/close`, "POST", { reference_price }),
  updatePaperPosition: (
    symbol: string,
    payload: { stop_loss?: number | null; take_profit?: number | null; clear_stop_loss?: boolean; clear_take_profit?: boolean }
  ) =>
    jsonReq<PaperAccountSnapshot>(`/api/paper/positions/${enc(symbol)}`, "PATCH", {
      stop_loss: payload.stop_loss ?? undefined, take_profit: payload.take_profit ?? undefined,
      clear_stop_loss: payload.clear_stop_loss ?? false, clear_take_profit: payload.clear_take_profit ?? false,
    }),
  evaluatePaperPrice: (symbol: string, price: number) => jsonReq<PaperAccountSnapshot>("/api/paper/evaluate", "POST", { symbol, price }),

  listNotes: (symbol?: string, q?: string) => {
    const sp = new URLSearchParams();
    if (symbol) sp.set("symbol", symbol);
    if (q) sp.set("q", q);
    const qs = sp.toString();
    return request<SymbolNote[]>(`/api/notes${qs ? `?${qs}` : ""}`);
  },
  createNote: (symbol: string, title: string, content: string) => jsonReq<SymbolNote>("/api/notes", "POST", { symbol, title, content }),
  updateNote: (id: string, payload: { title?: string; content?: string }) => jsonReq<SymbolNote>(`/api/notes/${enc(id)}`, "PUT", payload),
  deleteNote: (id: string) => jsonReq<{ deleted: string }>(`/api/notes/${enc(id)}`, "DELETE"),

  getMarketScreener: (params: { pool?: "sp_core" | "watchlist" | "all"; sort?: string; order?: "asc" | "desc"; q?: string; sector?: string; rsi_filter?: "all" | "overbought" | "oversold" }) => {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => { if (v) sp.set(k, v); });
    return request<ScreenerResponse>(`/api/market/screener?${sp.toString()}`);
  },
  getMarketCalendar: (scope: "watchlist" | "core" = "watchlist") => request<CalendarResponse>(`/api/market/calendar?scope=${enc(scope)}`),
  getMarketNews: (scope: "watchlist" | "symbol" = "watchlist", symbol = "AAPL") =>
    request<AggregatedNewsResponse>(`/api/market/news?scope=${enc(scope)}&symbol=${enc(symbol)}`),
  getMarketHeatmap: (preset = "sp500", groupId = "all", sessionMode: "eth" | "rth" = "eth") =>
    request<HeatmapResponse>(`/api/market/heatmap?preset=${enc(preset)}&group_id=${enc(groupId)}&session_mode=${enc(sessionMode)}`),
  getHeatmapSparklines: (symbols: string[], period: HeatmapPerfPeriod = "1d") =>
    request<HeatmapSparklinesResponse>(`/api/market/heatmap/sparklines?symbols=${enc(symbols.join(","))}&period=${enc(period)}`),
  getMarketOverview: (refresh = false, sessionMode: "eth" | "rth" = "eth") =>
    request<MarketOverviewResponse>(`/api/market/overview?session_mode=${enc(sessionMode)}${refresh ? "&refresh=true" : ""}`),
  getGexLevels: (symbol: string, refresh = false) =>
    request<GexLevelsResponse>(`/api/market/gex/${enc(symbol)}${refresh ? "?refresh=true" : ""}`),
  getMarketPositioning: (refresh = false) =>
    request<MarketPositioningResponse>(`/api/market/positioning${refresh ? "?refresh=true" : ""}`),
  getMacroShield: (refresh = false) =>
    request<MacroShieldResponse>(`/api/market/macro-shield${refresh ? "?refresh=true" : ""}`),
  getSignalScanner: (params: { pool?: "sp_core" | "watchlist" | "all"; grade?: "all" | "A" | "B" | "C"; side?: "all" | "left" | "right"; q?: string; refresh?: boolean }) => {
    const sp = new URLSearchParams();
    if (params.pool) sp.set("pool", params.pool);
    if (params.grade) sp.set("grade", params.grade);
    if (params.side) sp.set("side", params.side);
    if (params.q) sp.set("q", params.q);
    if (params.refresh) sp.set("refresh", "true");
    return request<SignalScannerResponse>(`/api/market/scanner/signals?${sp.toString()}`);
  },
  listHeatmapPresets: () => request<HeatmapPreset[]>("/api/heatmaps"),
  createHeatmapPreset: (name: string, symbols: string[]) => jsonReq<HeatmapPreset>("/api/heatmaps", "POST", { name, symbols }),
  updateHeatmapPreset: (id: string, payload: { name?: string; symbols?: string[] }) => jsonReq<HeatmapPreset>(`/api/heatmaps/${enc(id)}`, "PUT", payload),
  deleteHeatmapPreset: (id: string) => jsonReq<{ deleted: string }>(`/api/heatmaps/${enc(id)}`, "DELETE"),

  getQuantDashboard: () => request<QuantDashboardSnapshot>("/api/quant/dashboard"),
  patchQuantConfig: (payload: {
    active_env?: QuantEnv;
    unlock_confirm_phrase?: string;
    lock_live?: boolean;
    feishu_enabled?: boolean;
    feishu_webhook_url?: string;
    feishu_webhook_secret?: string;
    telegram_enabled?: boolean;
    telegram_bot_token?: string;
    telegram_chat_id?: string;
    telegram_api_base?: string;
    daily_report_enabled?: boolean;
    max_spread_bps?: number;
    macro_shield_enabled?: boolean;
  }) => jsonReq<QuantGlobalConfig>("/api/quant/config", "PATCH", payload),
  testQuantFeishu: () => jsonReq<{ ok: boolean; detail: string }>("/api/quant/config/test-feishu", "POST", {}),
  testQuantTelegram: () => jsonReq<{ ok: boolean; detail: string }>("/api/quant/config/test-telegram", "POST", {}),
  saveQuantCredentials: (payload: { env: QuantEnv; api_key: string; secret_key: string; passphrase: string }) =>
    jsonReq<QuantCredentialStatus>("/api/quant/credentials", "POST", payload),
  verifyQuantCredentials: (env: QuantEnv) =>
    jsonReq<QuantCredentialStatus>(`/api/quant/credentials/${enc(env)}/verify`, "POST", {}),
  deleteQuantCredentials: (env: QuantEnv) =>
    jsonReq<QuantCredentialStatus>(`/api/quant/credentials/${enc(env)}`, "DELETE"),
  listQuantInstruments: (env: QuantEnv = "simulated") =>
    request<QuantInstrumentRule[]>(`/api/quant/instruments?env=${enc(env)}`),
  recommendQuantGrid: (payload: { symbol: string; interval?: string; grid_count?: number }) =>
    jsonReq<QuantGridRecommendation>("/api/quant/grid-recommend", "POST", payload),
  runQuantBacktest: (payload: {
    strategy_type: QuantStrategyType;
    instrument_mode: QuantInstrumentMode;
    symbols: string[];
    interval: string;
    budget_usdt: number;
    leverage_mode: QuantLeverageMode;
    max_leverage: number;
    risk_per_trade_pct: number;
    max_daily_loss_pct: number;
    max_drawdown_pct: number;
    fee_rate?: number;
    slippage_bps?: number;
    execution_mode?: QuantExecutionMode;
    maker_fee_rate?: number;
    include_funding?: boolean;
    default_funding_rate_8h?: number;
    regime_filter?: boolean;
    use_local_only?: boolean;
    start_time?: number;
    end_time?: number;
    params?: Record<string, unknown>;
  }) => jsonReq<QuantBacktestResponse>("/api/quant/backtest", "POST", payload),
  runQuantWalkForward: (payload: {
    strategy_type: QuantStrategyType;
    instrument_mode: QuantInstrumentMode;
    symbols: string[];
    interval: string;
    budget_usdt: number;
    leverage_mode: QuantLeverageMode;
    max_leverage: number;
    risk_per_trade_pct: number;
    max_daily_loss_pct: number;
    max_drawdown_pct: number;
    execution_mode?: QuantExecutionMode;
    include_funding?: boolean;
    regime_filter?: boolean;
    use_local_only?: boolean;
    start_time?: number;
    end_time?: number;
    folds?: number;
    train_ratio?: number;
    params?: Record<string, unknown>;
  }) => jsonReq<QuantWalkForwardResponse>("/api/quant/backtest/walk-forward", "POST", payload),
  syncQuantHistory: (payload: {
    symbols: string[];
    interval: string;
    start_time: number;
    end_time?: number;
    include_funding?: boolean;
  }) => jsonReq<QuantHistorySyncStatus>("/api/quant/history/sync", "POST", payload),
  getQuantHistoryStatus: (symbols: string[], interval: string) =>
    request<QuantHistorySyncStatus>(
      `/api/quant/history/status?symbols=${enc(symbols.join(","))}&interval=${enc(interval)}`
    ),
  cancelQuantHistorySync: () => jsonReq<QuantHistorySyncStatus>("/api/quant/history/cancel", "POST", {}),
  createQuantBot: (payload: {
    name: string;
    env: QuantEnv;
    strategy_type: QuantStrategyType;
    instrument_mode: QuantInstrumentMode;
    basket_id?: string;
    symbols: string[];
    interval: string;
    budget_usdt: number;
    leverage_mode: QuantLeverageMode;
    max_leverage: number;
    risk_per_trade_pct: number;
    max_daily_loss_pct: number;
    max_drawdown_pct: number;
    params?: Record<string, unknown>;
    auto_start?: boolean;
  }) => jsonReq<QuantBot>("/api/quant/bots", "POST", payload),
  updateQuantBot: (botId: string, payload: Record<string, unknown>) =>
    jsonReq<QuantBot>(`/api/quant/bots/${enc(botId)}`, "PATCH", payload),
  deleteQuantBot: (botId: string) => jsonReq<{ deleted: string }>(`/api/quant/bots/${enc(botId)}`, "DELETE"),
  startQuantBot: (botId: string) => jsonReq<QuantBot>(`/api/quant/bots/${enc(botId)}/start`, "POST", {}),
  pauseQuantBot: (botId: string) => jsonReq<QuantBot>(`/api/quant/bots/${enc(botId)}/pause`, "POST", {}),
  closeQuantBotAll: (botId: string) => jsonReq<QuantBot>(`/api/quant/bots/${enc(botId)}/close-all`, "POST", {}),
  emergencyStopQuant: () => jsonReq<{ stopped_count: number; errors: string[] }>("/api/quant/emergency-stop", "POST", {}),

  getGGPool: (refresh = false) => request<string[]>(`/api/gg/pool${refresh ? "?refresh=1" : ""}`),
  getGGBars: (symbol: string, refresh = false) =>
    request<{ data: Array<{ t: string; o: number; h: number; l: number; c: number; v: number; a: number }> }>(
      `/api/gg/bars?symbol=${enc(symbol)}${refresh ? "&refresh=1" : ""}`
    ),
  getGGQuotes: (symbols: string[]) =>
    jsonReq<{
      quotes: Record<string, { price: number; session: string; trade_date: string; updated_at: string; is_extended: boolean }>;
    }>("/api/gg/quotes", "POST", { symbols }),
};

export function createQuoteSocket(
  onMessage: (msg: { type: string; data?: Quote; symbol?: string; interval?: string; bar?: unknown; mode?: "live" | "polling" | "reconnecting"; provider?: string; connected?: boolean }) => void,
  onConnectionChange?: (connected: boolean) => void
) {
  const wsUrl = `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws/quotes`;
  let ws: WebSocket | null = null;
  let closedByUser = false;
  let paused = false;
  let attempt = 0;
  let lastSub: { symbols: string[]; active_symbol: string; interval: string; active_panes?: Array<{ symbol: string; interval: string }> } | null = null;
  let reconnectTimer: number | undefined;
  let pingTimer: number | undefined;
  let lastPongAt = Date.now();

  const clearTimers = () => {
    if (reconnectTimer) window.clearTimeout(reconnectTimer);
    if (pingTimer) window.clearInterval(pingTimer);
    reconnectTimer = undefined;
    pingTimer = undefined;
  };

  const connect = () => {
    if (closedByUser || paused) return;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      attempt = 0;
      lastPongAt = Date.now();
      onConnectionChange?.(true);
      if (lastSub) ws?.send(JSON.stringify({ action: "subscribe", ...lastSub }));
      pingTimer = window.setInterval(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastPongAt > 45_000) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ action: "ping" }));
      }, 20_000);
    };
    ws.onmessage = (ev) => {
      lastPongAt = Date.now();
      try { onMessage(JSON.parse(ev.data)); } catch { /* ignore */ }
    };
    ws.onclose = (ev) => {
      clearTimers();
      onConnectionChange?.(false);
      // 1008 鉴权拒绝或主动休眠暂停时不重连
      if (!closedByUser && !paused && ev.code !== 1008) {
        const delay = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt++, 4)));
        reconnectTimer = window.setTimeout(connect, delay);
      }
    };
  };

  connect();
  return {
    subscribe(symbols: string[], activeSymbol: string, interval: string, activePanes?: Array<{ symbol: string; interval: string }>) {
      lastSub = { symbols, active_symbol: activeSymbol, interval, ...(activePanes?.length ? { active_panes: activePanes } : {}) };
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: "subscribe", ...lastSub }));
    },
    pause() {
      if (paused || closedByUser) return;
      paused = true;
      clearTimers();
      const cur = ws;
      ws = null;
      cur?.close();
    },
    resume() {
      if (!paused || closedByUser) return;
      paused = false;
      attempt = 0;
      connect();
    },
    isPaused() {
      return paused;
    },
    close() {
      closedByUser = true;
      paused = false;
      clearTimers();
      const cur = ws;
      ws = null;
      cur?.close();
    },
  };
}
