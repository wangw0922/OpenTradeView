import { create } from "zustand";
import { api } from "../services/api";
import { fetchGexLevelsCached, injectOpenViewGexData, needsOpenViewGexData } from "../utils/pineGexBridge";
import { extractPineInputs, runPineScript, terminatePineWorker } from "../utils/pineRunner";
import { isTabHidden } from "../utils/tabVisibility";
import type { MarketSessionPreference } from "../utils/marketSession";
import type { FocusedTradeHighlight } from "../chart/TradeHighlightPrimitive";
import type { ParsedAppRoute } from "../utils/urlRouter";
import { closeReplayPosition, createInitialReplayAccount, evaluateBarStopTake, openReplayPosition, type ReplayAccountState } from "../utils/replayEngine";
import type {
  AlertChannels, AlertCondition, AlertConditionKind, AlertLogItem, AlertRule, AlertToastPayload, BacktestRunRecord, Bar, ChartAppearanceSettings,
  ChartPaneState, ChartStyle, ColorScheme, CompareSymbolSeries, DrawingObject, DrawingPoint, DrawingStyle, DrawingTool, FundamentalsResponse,
  HeatmapPreset, IndicatorConfig, IndicatorTemplateRecord, Interval, LayoutRecord, MagnetMode, MarketEvent, MountedScriptOverlay,
  PaperAccountSnapshot, PersistableDrawingTool, Quote, RightPanelTab, ScriptEngine, ScriptOverlayState, ScriptRecord, SessionMode, SplitMode,
  SymbolSummary, SyncOptions, ThemeMode, TimezoneMode, VisibilityLayers, WatchlistFlagColor, WatchlistGroup, WatchlistItem,
} from "../types/market";
import { INDICATOR_TEMPLATES } from "../utils/indicatorCatalog";
import { DEFAULT_CHART_SETTINGS, DEFAULT_FAVORITE_INTERVALS, DEFAULT_FAVORITE_TOOLS, KEYS, lsGetJson, lsGetRaw, lsRemove, lsSet } from "./storage";

const COMPARE_COLORS = ["#f59e0b", "#a855f7", "#06b6d4", "#ec4899", "#22c55e"];
const DEFAULT_SYMBOLS_POOL = ["AAPL", "NVDA", "TSLA", "SPY", "GC=F", "BTC-USD", "ETH-USD", "QQQ"];
const SPLIT_COUNT_MAP: Record<SplitMode, number> = { "1": 1, "2h": 2, "2v": 2, "3": 3, "4": 4, "6": 6, "8": 8 };
const DEFAULT_INDICATORS: IndicatorConfig[] = [
  { id: "vol-default", kind: "VOL", name: "成交量 VOL", pane: "sub", visible: true, params: {} },
  { id: "ma-default", kind: "MA", name: "移动平均线 MA", pane: "main", visible: true, params: { p1: 5, p2: 10, p3: 20, p4: 60 } },
  { id: "macd-default", kind: "MACD", name: "MACD", pane: "sub", visible: true, params: { fast: 12, slow: 26, signal: 9 } },
];

export type DrawingCommand =
  | { kind: "add"; symbol: string; drawing: DrawingObject }
  | { kind: "update"; id: string; before: { points: DrawingPoint[]; style: DrawingStyle; locked: boolean; visible: boolean }; after: { points: DrawingPoint[]; style: DrawingStyle; locked: boolean; visible: boolean } }
  | { kind: "delete"; symbol: string; drawing: DrawingObject }
  | { kind: "clear"; symbol: string; layoutId: string; drawings: DrawingObject[] };

const paperEvalLastRun = new Map<string, number>(), securityBarsCache = new Map<string, { ts: number; promise: Promise<Bar[]> }>(), groupQuoteLastPrefetch = new Map<string, number>();
const paneAbortMap = new Map<string, AbortController>(), paneReqSeq = new Map<string, number>(), scriptRunSeq = new Map<string, number>();
const LIVE_PINE_THROTTLE_MS = 4000, LIVE_PINE_NEW_BAR_DELAY_MS = 300;
const MAX_PANE_BARS = 3000, HIBERNATE_KEEP_BARS = 120;
let pineRevisionSeq = 0, livePineTimer: ReturnType<typeof setTimeout> | null = null, livePineLastRunAt = 0, livePineRunning = false, livePinePending = false;
let hibernatedPanes = false, hibernatedPine = false, scriptsHydrated = false;

function readPersistedIndicators(): IndicatorConfig[] | undefined {
  const saved = lsGetJson<IndicatorConfig[] | null>(KEYS.paneIndicators, null, Array.isArray);
  return saved === null ? undefined : saved;
}

function clearLivePineSchedule() {
  if (livePineTimer) { clearTimeout(livePineTimer); livePineTimer = null; }
  livePinePending = false;
}

async function fetchBarsCached(symbol: string, interval: string, sessionMode: SessionMode): Promise<Bar[]> {
  const key = `${symbol}::${interval}::${sessionMode}`, now = Date.now(), cached = securityBarsCache.get(key);
  if (cached && now - cached.ts < 10_000) return cached.promise;
  if (securityBarsCache.size > 64) securityBarsCache.clear();
  const promise = api.getBars(symbol, interval, sessionMode, false).then((res) => res.bars);
  securityBarsCache.set(key, { ts: now, promise });
  return promise;
}

const makePane = (id: string, symbol: string, interval: Interval = "5m", indicators?: IndicatorConfig[]): ChartPaneState => ({
  id, symbol, interval, sessionMode: "eth", chartStyle: "candles",
  indicators: (indicators ?? DEFAULT_INDICATORS).map((i) => ({ ...i, params: { ...i.params } })),
  bars: [], barsLoading: false, loadingOlderBars: false, hasMoreHistory: true, barsError: null, cacheHit: false, marketType: "us_equity", drawings: [],
});

const emptyMountedOverlay = (id: string, scriptId: string | null, name: string, code: string, inputs: Record<string, unknown>, running: boolean): MountedScriptOverlay => ({
  id, scriptId, name, visible: true, overlay: true, running, error: null, inputs, inputMetas: extractPineInputs(code),
  plots: [], fills: [], bgcolors: [], barcolors: [], shapes: [], lines: [], labels: [], boxes: [], tables: [], markers: [],
});

interface AppState {
  layoutId: string; layoutName: string; savedLayouts: LayoutRecord[]; splitMode: SplitMode; syncOptions: SyncOptions; panes: ChartPaneState[]; activePaneId: string;
  showSessionHighlight: boolean; timezone: TimezoneMode; theme: ThemeMode; colorScheme: ColorScheme; activeTool: DrawingTool; magnetMode: MagnetMode;
  stayInDrawingMode: boolean; allDrawingsLocked: boolean; allDrawingsVisible: boolean; visibilityLayers: VisibilityLayers; favoriteTools: DrawingTool[];
  showFavoritesBar: boolean; drawingUndoStack: DrawingCommand[]; drawingRedoStack: DrawingCommand[]; selectedDrawingId: string | null;
  rightPanelTab: RightPanelTab; rightDrawerOpen: boolean; rightDrawerWidth: number; marketOverviewOpen: boolean; marketSessionPreference: MarketSessionPreference; heatmapFullscreen: boolean; quantFullscreen: boolean; ggFullscreen: boolean; quantRunningCount: number; quantUpdateSeq: number; activeHoverTs: number | null;
  showEventMarkers: boolean; eventsBySymbol: Record<string, MarketEvent[]>; fundamentals: FundamentalsResponse | null; fundamentalsPeriod: "annual" | "quarterly";
  fundamentalsLoading: boolean; fundamentalsError: string | null;
  replay: { active: boolean; selectingCutPoint: boolean; paneId: string | null; cutoffIndex: number | null; playing: boolean; speed: 1 | 2 | 5 | 10; account: ReplayAccountState };
  scripts: ScriptRecord[]; activeScriptId: string | null; mountedScripts: MountedScriptOverlay[]; editingInputsScriptId: string | null; pineImportModalOpen: boolean;
  scriptOverlay: ScriptOverlayState | null; backtestRuns: BacktestRunRecord[]; lastBacktestRun: BacktestRunRecord | null;
  alerts: AlertRule[]; alertLogs: AlertLogItem[]; alertToasts: AlertToastPayload[];
  alertDraft: { symbol: string; interval: Interval; kind: AlertConditionKind; value: number; drawingId: string | null } | null;
  watchlist: WatchlistItem[]; watchlistGroups: WatchlistGroup[]; activeWatchlistGroupId: string; activeFlagFilter: WatchlistFlagColor | "all";
  heatmapPresets: HeatmapPreset[]; quotes: Record<string, Quote>; quoteDirections: Record<string, { dir: "up" | "down"; ts: number }>;
  streamStatus: { connected: boolean; mode: "live" | "polling" | "reconnecting"; provider: string; lastTickAt: number };
  summary: SymbolSummary | null; searchModalOpen: boolean; indicatorModalOpen: boolean; chartSettingsModalOpen: boolean; compareModalOpen: boolean;
  bottomDrawerOpen: boolean; bottomTab: "pine" | "backtest" | "alerts" | "paper"; mobileSheet: "none" | "watchlist" | "market" | "fundamentals" | "objects" | "drawing";
  layoutToast: string | null; favoriteIntervals: Interval[]; chartSettings: ChartAppearanceSettings; compareSymbols: CompareSymbolSeries[];
  indicatorTemplates: IndicatorTemplateRecord[]; paperSnapshot: PaperAccountSnapshot | null; paperLoading: boolean;
  screenshotRequest: { id: number; mode: "download" | "copy" } | null; chartFocusRangeRequest: { id: number; symbol?: string; interval?: Interval; startTs: number; endTs: number } | null; focusedTrade: FocusedTradeHighlight | null; authRequired: boolean; authenticated: boolean; authChecked: boolean;

  setActivePane: (paneId: string) => void; setSplitMode: (mode: SplitMode) => void; setSyncOption: (key: keyof SyncOptions, value: boolean) => void;
  setRightPanelTab: (tab: RightPanelTab) => void; toggleRightPanelTab: (tab: RightPanelTab) => void; setRightDrawerOpen: (open: boolean) => void;
  setRightDrawerWidth: (width: number) => void; setMarketOverviewOpen: (open: boolean) => void; setMarketSessionPreference: (pref: MarketSessionPreference) => void; setHeatmapFullscreen: (open: boolean) => void; setQuantFullscreen: (open: boolean) => void; setGGFullscreen: (open: boolean) => void; setQuantRunningCount: (count: number) => void; bumpQuantUpdateSeq: () => void; jumpToChartWithMarkers: (symbol: string, interval?: Interval, overlay?: ScriptOverlayState | null) => void; setActiveHoverTs: (ts: number | null) => void;
  toggleEventMarkers: () => void; loadEvents: (symbol: string) => Promise<void>; loadFundamentals: (symbol?: string, periodType?: "annual" | "quarterly") => Promise<void>;
  setFundamentalsPeriod: (period: "annual" | "quarterly") => void; startReplaySelection: () => void; enterReplayAtIndex: (paneId: string, index: number) => void;
  stepReplay: () => void; toggleReplayPlay: () => void; setReplaySpeed: (speed: 1 | 2 | 5 | 10) => void; setReplayCutoffIndex: (index: number) => void; exitReplay: () => void;
  replayPlaceOrder: (side: "long" | "short", qty: number, slPct?: number, tpPct?: number) => void; replayClosePosition: () => void; resetReplayAccount: () => void;
  loadScripts: () => Promise<void>;
  createScript: (name: string, engine: ScriptEngine, code: string, extra?: { source_url?: string; inputs?: Record<string, unknown>; mounted?: boolean; mount_order?: number }) => Promise<ScriptRecord>;
  saveScript: (id: string, payload: { name?: string; code?: string; source_url?: string; inputs?: Record<string, unknown>; mounted?: boolean; mount_order?: number }) => Promise<ScriptRecord>;
  deleteScript: (id: string) => Promise<void>; setActiveScriptId: (id: string | null) => void; setEditingInputsScriptId: (id: string | null) => void;
  setPineImportModalOpen: (open: boolean) => void;
  mountScript: (scriptId: string, options?: { code?: string; name?: string; inputs?: Record<string, unknown>; persist?: boolean; silent?: boolean }) => Promise<MountedScriptOverlay | null>;
  unmountScript: (id: string) => Promise<void>; toggleMountedScriptVisible: (id: string) => void; moveMountedScript: (id: string, dir: "up" | "down") => void;
  updateScriptInputs: (id: string, inputs: Record<string, unknown>) => Promise<void>; rerunMountedScripts: (options?: { silent?: boolean }) => Promise<void>;
  importPineFromUrl: (url: string) => Promise<ScriptRecord>; importPineFromFile: (file: File) => Promise<ScriptRecord>;
  setScriptOverlay: (overlay: ScriptOverlayState | null) => void; toggleScriptOverlayVisible: () => void;
  loadBacktestRuns: () => Promise<void>; setLastBacktestRun: (run: BacktestRunRecord | null) => void; deleteBacktestRun: (id: string) => Promise<void>;
  loadAlerts: () => Promise<void>; createAlert: (payload: { symbol: string; interval: string; condition: AlertCondition; channels: AlertChannels }) => Promise<AlertRule>;
  updateAlert: (id: string, payload: { status?: "active" | "paused" | "triggered"; condition?: AlertCondition; channels?: AlertChannels }) => Promise<void>;
  deleteAlert: (id: string) => Promise<void>; evaluateAlertNow: (id: string) => Promise<{ triggered: boolean; detail: string }>;
  pushAlertToast: (toast: AlertToastPayload) => void; dismissAlertToast: (id: string) => void;
  openAlertCreator: (draft?: { symbol?: string; interval?: Interval; kind?: AlertConditionKind; value?: number; drawingId?: string | null }) => void;
  setSymbol: (symbol: string, targetPaneId?: string) => void; setInterval: (interval: Interval, targetPaneId?: string) => void;
  setSessionMode: (mode: SessionMode) => void; toggleSessionHighlight: () => void; setChartStyle: (style: ChartStyle) => void;
  setTimezone: (tz: TimezoneMode) => void; toggleTheme: () => void; toggleColorScheme: () => void; setActiveTool: (tool: DrawingTool) => void;
  cycleMagnetMode: () => void; toggleStayInDrawingMode: () => void; toggleAllDrawingsLocked: () => void; toggleAllDrawingsVisible: () => void;
  setVisibilityLayer: (layer: keyof VisibilityLayers, visible: boolean) => void; toggleHideAllLayers: () => void;
  toggleFavoriteTool: (tool: DrawingTool) => void; toggleFavoritesBar: () => void; undoDrawing: () => Promise<void>; redoDrawing: () => Promise<void>;
  setSelectedDrawingId: (id: string | null) => void; setSearchModalOpen: (open: boolean) => void; setIndicatorModalOpen: (open: boolean) => void;
  setChartSettingsModalOpen: (open: boolean) => void; setCompareModalOpen: (open: boolean) => void;
  setBottomDrawer: (open: boolean, tab?: "pine" | "backtest" | "alerts" | "paper") => void;
  setMobileSheet: (sheet: "none" | "watchlist" | "market" | "fundamentals" | "objects" | "drawing") => void;
  showToast: (msg: string) => void; toggleFavoriteInterval: (iv: Interval) => void; updateChartSettings: (patch: Partial<ChartAppearanceSettings>) => void;
  resetChartSettings: () => void; addCompareSymbol: (symbol: string) => Promise<void>; removeCompareSymbol: (symbol: string) => void;
  refreshCompareSymbols: () => Promise<void>; loadIndicatorTemplates: () => Promise<void>;
  saveIndicatorTemplate: (name: string) => Promise<IndicatorTemplateRecord>; applyIndicatorTemplate: (id: string) => void; deleteIndicatorTemplate: (id: string) => Promise<void>;
  loadPaperAccount: () => Promise<void>;
  placePaperOrder: (payload: { symbol: string; side: "buy" | "sell"; order_type: "market" | "limit"; qty: number; limit_price?: number; stop_loss?: number; take_profit?: number; reference_price?: number }) => Promise<void>;
  cancelPaperOrder: (orderId: string) => Promise<void>; closePaperPosition: (symbol: string, referencePrice?: number) => Promise<void>;
  updatePaperPositionSlTp: (symbol: string, payload: { stop_loss?: number | null; take_profit?: number | null; clear_stop_loss?: boolean; clear_take_profit?: boolean }) => Promise<void>;
  resetPaperAccount: (initialCash?: number) => Promise<void>; requestChartScreenshot: (mode: "download" | "copy") => void; focusChartTimeRange: (startTs: number, endTs: number, opts?: { symbol?: string; interval?: Interval; trade?: FocusedTradeHighlight | null }) => void; clearFocusedTrade: () => void;
  checkAuth: () => Promise<void>; login: (password: string) => Promise<boolean>; loadWatchlist: () => Promise<void>;
  addToWatchlist: (symbol: string, name?: string) => Promise<void>; removeFromWatchlist: (symbol: string) => Promise<void>;
  reorderWatchlist: (nextList: WatchlistItem[]) => Promise<void>; loadWatchlistGroups: () => Promise<void>;
  createWatchlistGroup: (name: string) => Promise<WatchlistGroup>; renameWatchlistGroup: (id: string, name: string) => Promise<void>;
  deleteWatchlistGroup: (id: string) => Promise<void>; patchWatchlistItem: (symbol: string, payload: { group_id?: string; flag_color?: WatchlistFlagColor | null }) => Promise<void>;
  setActiveWatchlistGroupId: (groupId: string) => void; setActiveFlagFilter: (flag: WatchlistFlagColor | "all") => void;
  loadHeatmapPresets: () => Promise<void>; createHeatmapPreset: (name: string, symbols: string[]) => Promise<HeatmapPreset>;
  updateHeatmapPreset: (id: string, payload: { name?: string; symbols?: string[] }) => Promise<HeatmapPreset>; deleteHeatmapPreset: (id: string) => Promise<void>;
  loadPaneData: (paneId: string, refresh?: boolean) => Promise<void>; loadOlderPaneBars: (paneId: string) => Promise<number>;
  loadAllPanesData: (refresh?: boolean) => Promise<void>; prefetchGroupQuotes: (symbols: string[]) => Promise<void>;
  upsertLiveBar: (symbol: string, interval: string, bar: Bar) => void; upsertQuote: (quote: Quote) => void; upsertQuotesBatch: (batch: Quote[]) => void;
  hibernateBackgroundTab: () => void; resumeForegroundTab: () => void;
  setStreamStatus: (patch: Partial<{ connected: boolean; mode: "live" | "polling" | "reconnecting"; provider: string; lastTickAt: number }>) => void;
  toggleIndicator: (id: string) => void; addIndicator: (kind: IndicatorConfig["kind"]) => void;
  updateIndicatorParams: (id: string, params: Record<string, number>) => void; removeIndicator: (id: string) => void;
  addDrawing: (paneId: string, toolType: PersistableDrawingTool, points: DrawingPoint[], style?: DrawingStyle) => Promise<void>;
  updateDrawing: (id: string, payload: { points?: DrawingPoint[]; style?: DrawingStyle; locked?: boolean; visible?: boolean }) => Promise<void>;
  deleteDrawing: (id: string) => Promise<void>; clearPaneDrawings: (paneId?: string) => Promise<void>;
  loadLayoutsList: () => Promise<void>; bootstrapDefaultLayout: (initialRoute?: ParsedAppRoute) => Promise<void>;
  saveCurrentLayout: (id?: string, name?: string) => Promise<void>; applyLayoutById: (id: string, opts?: { loadData?: boolean }) => Promise<void>; deleteLayoutById: (id: string) => Promise<void>;
}

const getActivePane = (s: Pick<AppState, "panes" | "activePaneId">) => s.panes.find((p) => p.id === s.activePaneId) ?? s.panes[0];
const buildCreateReq = (d: DrawingObject) => ({ id: d.id, symbol: d.symbol, layout_id: d.layout_id, tool_type: d.tool_type, points: d.points, style: d.style, locked: d.locked, visible: d.visible });

async function applyDrawingHistoryCmd(cmd: DrawingCommand, isUndo: boolean, set: (fn: (s: AppState) => Partial<AppState>) => void) {
  const effectiveKind = isUndo ? cmd.kind : cmd.kind === "add" ? "delete" : cmd.kind === "delete" ? "add" : cmd.kind;
  if (cmd.kind === "update") {
    const patch = isUndo ? cmd.before : cmd.after;
    await api.updateDrawing(cmd.id, patch);
    set((s) => ({ panes: s.panes.map((p) => ({ ...p, drawings: p.drawings.map((d) => (d.id === cmd.id ? { ...d, ...patch } : d)) })) }));
    return;
  }
  if (cmd.kind === "clear") {
    if (isUndo) {
      const restored = await Promise.all(cmd.drawings.map((item) => api.createDrawing(buildCreateReq(item))));
      set((s) => ({ panes: s.panes.map((p) => (p.symbol === cmd.symbol ? { ...p, drawings: restored } : p)) }));
    } else {
      await api.clearDrawings(cmd.symbol, cmd.layoutId);
      set((s) => ({ panes: s.panes.map((p) => (p.symbol === cmd.symbol ? { ...p, drawings: [] } : p)), selectedDrawingId: null }));
    }
    return;
  }
  if (effectiveKind === "add") {
    await api.deleteDrawing(cmd.drawing.id).catch(() => undefined);
    set((s) => ({ panes: s.panes.map((p) => (p.symbol === cmd.symbol ? { ...p, drawings: p.drawings.filter((d) => d.id !== cmd.drawing.id) } : p)), selectedDrawingId: s.selectedDrawingId === cmd.drawing.id ? null : s.selectedDrawingId }));
  } else {
    const recreated = await api.createDrawing(buildCreateReq(cmd.drawing));
    set((s) => ({ panes: s.panes.map((p) => (p.symbol === cmd.symbol ? { ...p, drawings: [...p.drawings, recreated] } : p)), selectedDrawingId: recreated.id }));
  }
}

export const useAppStore = create<AppState>((set, get) => {
  const patchPane = (paneId: string, fn: (p: ChartPaneState) => ChartPaneState) => set((s) => ({ panes: s.panes.map((p) => (p.id === paneId ? fn(p) : p)) }));
  const patchActivePane = (fn: (p: ChartPaneState) => ChartPaneState) => set((s) => ({ panes: s.panes.map((p) => (p.id === s.activePaneId ? fn(p) : p)) }));
  const curReplayBar = () => {
    const { replay, panes } = get();
    return replay.active && replay.paneId && replay.cutoffIndex !== null ? panes.find((p) => p.id === replay.paneId)?.bars[replay.cutoffIndex] : undefined;
  };
  const affectedPaneIds = (syncKey: "symbol" | "interval", targetPaneId?: string) => {
    const { syncOptions, activePaneId, panes, replay } = get();
    const ids = syncOptions[syncKey] ? panes.map((p) => p.id) : [targetPaneId ?? activePaneId];
    if (replay.paneId && ids.includes(replay.paneId)) get().exitReplay();
    return ids;
  };
  const pushDrawCmd = (cmd: DrawingCommand, patch: Partial<AppState> = {}) =>
    set((s) => ({ ...patch, drawingUndoStack: [...s.drawingUndoStack, cmd].slice(-50), drawingRedoStack: [] }));

  const scheduleLivePineRerun = (isNewBar: boolean) => {
    const st = get(), pane = getActivePane(st);
    if (isTabHidden() || st.heatmapFullscreen || st.quantFullscreen || st.ggFullscreen) return;
    if (!pane || pane.bars.length === 0 || (st.replay.active && st.replay.paneId === pane.id)) return;
    if (!st.mountedScripts.some((m) => m.visible && m.id !== "backtest-overlay")) return;
    if (livePineRunning) { livePinePending = true; return; }
    const elapsed = Date.now() - livePineLastRunAt;
    const delay = isNewBar ? LIVE_PINE_NEW_BAR_DELAY_MS : Math.max(250, LIVE_PINE_THROTTLE_MS - elapsed);
    if (livePineTimer) {
      if (!isNewBar) return;
      clearTimeout(livePineTimer);
    }
    livePineTimer = setTimeout(async () => {
      livePineTimer = null; livePineRunning = true; livePinePending = false; livePineLastRunAt = Date.now();
      try { await get().rerunMountedScripts({ silent: true }); }
      finally {
        livePineRunning = false;
        if (livePinePending) { livePinePending = false; scheduleLivePineRerun(false); }
      }
    }, delay);
  };

  return {
    layoutId: "default", layoutName: "默认工作区", savedLayouts: [], splitMode: "1",
    syncOptions: { symbol: false, interval: false, crosshair: true, timeRange: false },
    panes: [makePane("pane-1", "AAPL", "5m", readPersistedIndicators())], activePaneId: "pane-1",
    showSessionHighlight: true, timezone: "America/New_York", theme: "dark", colorScheme: "intl",
    activeTool: "crosshair", magnetMode: "off", stayInDrawingMode: false, allDrawingsLocked: false, allDrawingsVisible: true,
    visibilityLayers: { drawings: true, indicators: true, scriptsAndPositions: true },
    favoriteTools: lsGetJson<DrawingTool[]>(KEYS.favoriteTools, DEFAULT_FAVORITE_TOOLS, Array.isArray),
    showFavoritesBar: true, drawingUndoStack: [], drawingRedoStack: [], selectedDrawingId: null, rightPanelTab: "watchlist",
    rightDrawerOpen: lsGetRaw(KEYS.rightDrawerOpen, "true") === "true",
    rightDrawerWidth: (() => { const n = Number(lsGetRaw(KEYS.rightDrawerWidth, "304")); return Number.isFinite(n) && n >= 260 && n <= 520 ? n : 304; })(),
    heatmapFullscreen: false, marketOverviewOpen: false, marketSessionPreference: "auto", quantFullscreen: false, ggFullscreen: false, quantRunningCount: 0, quantUpdateSeq: 0, activeHoverTs: null, showEventMarkers: true, eventsBySymbol: {},
    fundamentals: null, fundamentalsPeriod: "annual", fundamentalsLoading: false, fundamentalsError: null,
    replay: { active: false, selectingCutPoint: false, paneId: null, cutoffIndex: null, playing: false, speed: 1, account: createInitialReplayAccount(100000) },
    scripts: [], activeScriptId: null, mountedScripts: [], editingInputsScriptId: null, pineImportModalOpen: false,
    scriptOverlay: null, backtestRuns: [], lastBacktestRun: null, alerts: [], alertLogs: [], alertToasts: [], alertDraft: null,
    watchlist: [], watchlistGroups: [], activeWatchlistGroupId: "all", activeFlagFilter: "all", heatmapPresets: [], quotes: {}, quoteDirections: {},
    streamStatus: { connected: false, mode: "reconnecting", provider: "yahoo_ws", lastTickAt: 0 },
    summary: null, searchModalOpen: false, indicatorModalOpen: false, chartSettingsModalOpen: false, compareModalOpen: false,
    bottomDrawerOpen: false, bottomTab: "pine", mobileSheet: "none", layoutToast: null,
    favoriteIntervals: lsGetJson<Interval[]>(KEYS.favoriteIntervals, DEFAULT_FAVORITE_INTERVALS, (v) => Array.isArray(v) && v.length > 0),
    chartSettings: { ...DEFAULT_CHART_SETTINGS, ...lsGetJson<Partial<ChartAppearanceSettings>>(KEYS.chartSettings, {}) },
    compareSymbols: [], indicatorTemplates: [], paperSnapshot: null, paperLoading: false, screenshotRequest: null, chartFocusRangeRequest: null, focusedTrade: null,
    authRequired: false, authenticated: true, authChecked: false,

    setActivePane: (paneId) => {
      const pane = get().panes.find((p) => p.id === paneId);
      if (!pane || get().activePaneId === paneId) return;
      if (get().replay.active && get().replay.paneId !== paneId) get().exitReplay();
      set({ activePaneId: paneId, selectedDrawingId: null });
      const reqSymbol = pane.symbol;
      api.getSummary(reqSymbol).then((sum) => { if (get().activePaneId === paneId && getActivePane(get())?.symbol === reqSymbol) set({ summary: sum }); }).catch(() => undefined);
      if (get().rightPanelTab === "fundamentals") void get().loadFundamentals(reqSymbol, get().fundamentalsPeriod);
      void get().rerunMountedScripts();
    },
    setSplitMode: (mode) => {
      const targetCount = SPLIT_COUNT_MAP[mode], current = get().panes, nextPanes = current.length >= targetCount ? current.slice(0, targetCount) : [...current];
      const baseInterval = current[0]?.interval ?? "5m";
      while (nextPanes.length < targetCount) { const idx = nextPanes.length; nextPanes.push(makePane(`pane-${idx + 1}`, DEFAULT_SYMBOLS_POOL[idx % DEFAULT_SYMBOLS_POOL.length], baseInterval)); }
      set({ splitMode: mode, panes: nextPanes, activePaneId: nextPanes.some((p) => p.id === get().activePaneId) ? get().activePaneId : nextPanes[0].id, selectedDrawingId: null });
      nextPanes.forEach((p) => { if (p.bars.length === 0) void get().loadPaneData(p.id, false); });
    },
    setSyncOption: (key, value) => set((s) => ({ syncOptions: { ...s.syncOptions, [key]: value } })),
    setRightPanelTab: (rightPanelTab) => {
      set({ rightPanelTab, rightDrawerOpen: true }); lsSet(KEYS.rightDrawerOpen, "true");
      if (rightPanelTab === "fundamentals") { const pane = getActivePane(get()); if (pane) void get().loadFundamentals(pane.symbol, get().fundamentalsPeriod); }
    },
    toggleRightPanelTab: (tab) => (get().rightDrawerOpen && get().rightPanelTab === tab ? get().setRightDrawerOpen(false) : get().setRightPanelTab(tab)),
    setRightDrawerOpen: (open) => { set({ rightDrawerOpen: open }); lsSet(KEYS.rightDrawerOpen, String(open)); },
    setRightDrawerWidth: (width) => { const c = Math.max(260, Math.min(520, Math.round(width))); set({ rightDrawerWidth: c }); lsSet(KEYS.rightDrawerWidth, String(c)); },
    setMarketOverviewOpen: (marketOverviewOpen) => set({ marketOverviewOpen }),
    setMarketSessionPreference: (marketSessionPreference) => set({ marketSessionPreference }),
    setHeatmapFullscreen: (heatmapFullscreen) => set({ heatmapFullscreen, ...(heatmapFullscreen ? { quantFullscreen: false, ggFullscreen: false } : {}) }),
    setQuantFullscreen: (quantFullscreen) => set({ quantFullscreen, ...(quantFullscreen ? { heatmapFullscreen: false, ggFullscreen: false, mobileSheet: "none" } : {}) }),
    setGGFullscreen: (ggFullscreen) => set({ ggFullscreen, ...(ggFullscreen ? { heatmapFullscreen: false, quantFullscreen: false, mobileSheet: "none" } : {}) }),
    setQuantRunningCount: (quantRunningCount) => set({ quantRunningCount }),
    bumpQuantUpdateSeq: () => set((s) => ({ quantUpdateSeq: s.quantUpdateSeq + 1 })),
    jumpToChartWithMarkers: (symbol, interval, overlay) => {
      set({ quantFullscreen: false, heatmapFullscreen: false, ggFullscreen: false, mobileSheet: "none" });
      get().setSymbol(symbol);
      if (interval) get().setInterval(interval);
      if (overlay) get().setScriptOverlay(overlay);
    },
    setActiveHoverTs: (ts) => { if (get().activeHoverTs !== ts) set({ activeHoverTs: ts }); },
    toggleEventMarkers: () => set((s) => ({ showEventMarkers: !s.showEventMarkers })),
    loadEvents: async (symbol) => {
      const clean = symbol.trim().toUpperCase(); if (!clean) return;
      try { const events = await api.getEvents(clean); set((s) => ({ eventsBySymbol: { ...s.eventsBySymbol, [clean]: events } })); } catch { /* ignore */ }
    },
    loadFundamentals: async (symbol, periodType) => {
      const targetSymbol = (symbol || getActivePane(get())?.symbol || "").trim().toUpperCase(); if (!targetSymbol) return;
      const targetPeriod = periodType ?? get().fundamentalsPeriod;
      set({ fundamentalsLoading: true, fundamentalsError: null });
      try {
        const data = await api.getFundamentals(targetSymbol, targetPeriod);
        set(getActivePane(get())?.symbol === targetSymbol && get().fundamentalsPeriod === targetPeriod ? { fundamentals: data, fundamentalsLoading: false } : { fundamentalsLoading: false });
      } catch (err) { set({ fundamentalsLoading: false, fundamentalsError: err instanceof Error ? err.message : "加载财务数据失败" }); }
    },
    setFundamentalsPeriod: (fundamentalsPeriod) => { set({ fundamentalsPeriod }); const p = getActivePane(get()); if (p) void get().loadFundamentals(p.symbol, fundamentalsPeriod); },

    startReplaySelection: () => set((s) => ({ activeTool: "crosshair", replay: { ...s.replay, active: false, selectingCutPoint: true, paneId: s.activePaneId, playing: false } })),
    enterReplayAtIndex: (paneId, index) => {
      const pane = get().panes.find((p) => p.id === paneId); if (!pane || pane.bars.length === 0) return;
      set((s) => ({ activeTool: "crosshair", replay: { ...s.replay, active: true, selectingCutPoint: false, paneId, cutoffIndex: Math.max(0, Math.min(index, pane.bars.length - 1)), playing: false, account: createInitialReplayAccount(100000) } }));
    },
    stepReplay: () => {
      const { replay, panes } = get();
      if (!replay.active || !replay.paneId || replay.cutoffIndex === null) return;
      const pane = panes.find((p) => p.id === replay.paneId); if (!pane || pane.bars.length === 0) return;
      if (replay.cutoffIndex >= pane.bars.length - 1) { set((s) => ({ replay: { ...s.replay, playing: false } })); return; }
      const nextIdx = replay.cutoffIndex + 1;
      set((s) => ({ replay: { ...s.replay, cutoffIndex: nextIdx, playing: nextIdx >= pane.bars.length - 1 ? false : s.replay.playing, account: evaluateBarStopTake(replay.account, pane.bars[nextIdx]) } }));
    },
    toggleReplayPlay: () => set((s) => (s.replay.active ? { replay: { ...s.replay, playing: !s.replay.playing } } : s)),
    setReplaySpeed: (speed) => set((s) => ({ replay: { ...s.replay, speed } })),
    setReplayCutoffIndex: (index) => {
      const pane = get().panes.find((p) => p.id === get().replay.paneId); if (!pane || pane.bars.length === 0) return;
      set((s) => ({ replay: { ...s.replay, cutoffIndex: Math.max(0, Math.min(index, pane.bars.length - 1)), playing: false } }));
    },
    exitReplay: () => set((s) => ({ replay: { ...s.replay, active: false, selectingCutPoint: false, paneId: null, cutoffIndex: null, playing: false } })),
    replayPlaceOrder: (side, qty, slPct, tpPct) => { const bar = curReplayBar(); if (bar) set((s) => ({ replay: { ...s.replay, account: openReplayPosition(s.replay.account, side, qty, bar, slPct, tpPct) } })); },
    replayClosePosition: () => { const bar = curReplayBar(); if (bar) set((s) => ({ replay: { ...s.replay, account: closeReplayPosition(s.replay.account, bar) } })); },
    resetReplayAccount: () => set((s) => ({ replay: { ...s.replay, account: createInitialReplayAccount(100000) } })),

    loadScripts: async () => {
      const list = await api.listScripts();
      set((s) => ({ scripts: list, activeScriptId: s.activeScriptId && list.some((x) => x.id === s.activeScriptId) ? s.activeScriptId : list[0]?.id ?? null }));
      if (!scriptsHydrated) {
        scriptsHydrated = true;
        const mountedList = list.filter((sc) => sc.engine === "pine" && sc.mounted).sort((a, b) => (a.mount_order ?? 0) - (b.mount_order ?? 0));
        if (mountedList.length > 0 && get().mountedScripts.length === 0) {
          const hasBars = Boolean(getActivePane(get())?.bars.length);
          set({ mountedScripts: mountedList.map((sc) => emptyMountedOverlay(sc.id, sc.id, sc.name, sc.code, sc.inputs ?? {}, hasBars)) });
          if (hasBars) void get().rerunMountedScripts();
        }
      }
    },
    createScript: async (name, engine, code, extra) => { const c = await api.createScript({ name, engine, code, ...extra }); set((s) => ({ scripts: [c, ...s.scripts], activeScriptId: c.id })); return c; },
    saveScript: async (id, payload) => { const u = await api.updateScript(id, payload); set((s) => ({ scripts: s.scripts.map((sc) => (sc.id === id ? u : sc)) })); return u; },
    deleteScript: async (id) => {
      await api.deleteScript(id);
      set((s) => { const rem = s.scripts.filter((sc) => sc.id !== id); return { scripts: rem, activeScriptId: s.activeScriptId === id ? rem[0]?.id ?? null : s.activeScriptId, mountedScripts: s.mountedScripts.filter((m) => m.id !== id && m.scriptId !== id) }; });
    },
    setActiveScriptId: (activeScriptId) => set({ activeScriptId }), setEditingInputsScriptId: (editingInputsScriptId) => set({ editingInputsScriptId }), setPineImportModalOpen: (pineImportModalOpen) => set({ pineImportModalOpen }),
    mountScript: async (scriptId, options) => {
      const pane = getActivePane(get()), saved = get().scripts.find((s) => s.id === scriptId);
      const code = options?.code ?? saved?.code ?? "", name = options?.name ?? saved?.name ?? "Pine 脚本", inputs = options?.inputs ?? saved?.inputs ?? {};
      if (!code.trim()) return null;
      const existing = get().mountedScripts.find((m) => m.id === scriptId);
      const silent = Boolean(options?.silent && existing);
      const placeholder = emptyMountedOverlay(scriptId, saved?.id ?? null, name, code, inputs, Boolean(pane?.bars.length));
      if (!silent) {
        set((s) => {
          const next = [...s.mountedScripts], idx = next.findIndex((m) => m.id === scriptId);
          if (idx >= 0) next[idx] = { ...next[idx], ...placeholder, visible: next[idx].visible }; else next.push(placeholder);
          return { mountedScripts: next };
        });
      }
      if (options?.persist !== false && saved) void get().saveScript(saved.id, { mounted: true, mount_order: Math.max(0, existing ? get().mountedScripts.indexOf(existing) : get().mountedScripts.length - 1), ...(options?.inputs ? { inputs: options.inputs } : {}) });
      if (!pane || pane.bars.length === 0) return existing ?? placeholder;
      const runSeq = (scriptRunSeq.get(scriptId) ?? 0) + 1;
      scriptRunSeq.set(scriptId, runSeq);
      const reqSymbol = pane.symbol, reqInterval = pane.interval, reqSession = pane.sessionMode;
      try {
        let execCode = code;
        if (needsOpenViewGexData(code) && inputs.autoFetch !== false && inputs["自动拉取实时期权链 GEX"] !== false) {
          const gex = await fetchGexLevelsCached(pane.symbol, api.getGexLevels);
          execCode = injectOpenViewGexData(code, gex);
        }
        const res = await runPineScript(execCode, pane.bars, pane.symbol, pane.interval, {
          inputs,
          fetchBars: (sym, iv) => {
            const cur = getActivePane(get());
            if (cur && cur.symbol === sym.trim().toUpperCase() && cur.interval === iv && cur.bars.length > 0) return Promise.resolve(cur.bars);
            return fetchBarsCached(sym, iv, reqSession);
          },
        });
        const curSt = get(), curPane = getActivePane(curSt), curMounted = curSt.mountedScripts.find((m) => m.id === scriptId);
        if (scriptRunSeq.get(scriptId) !== runSeq || !curMounted || !curPane || curPane.symbol !== reqSymbol || curPane.interval !== reqInterval || curPane.sessionMode !== reqSession || (curSt.replay.active && curSt.replay.paneId === curPane.id)) {
          return curMounted ?? null;
        }
        const prevMetas = curMounted.inputMetas.length > 0 ? curMounted.inputMetas : placeholder.inputMetas;
        const done: MountedScriptOverlay = {
          id: scriptId, scriptId: saved?.id ?? null, name: res.title || name, shortTitle: res.shortTitle || res.title || name,
          visible: curMounted.visible, overlay: res.overlay, running: false, error: null, revision: ++pineRevisionSeq,
          computedSymbol: reqSymbol, computedInterval: reqInterval, inputs,
          inputMetas: res.inputMetas.length > 0 ? res.inputMetas : prevMetas,
          plots: res.plots, fills: res.fills, bgcolors: res.bgcolors, barcolors: res.barcolors, shapes: res.shapes, lines: res.lines, labels: res.labels, boxes: res.boxes, tables: res.tables, markers: res.markers, warnings: res.warnings,
        };
        set((s) => ({ mountedScripts: s.mountedScripts.map((m) => (m.id === scriptId ? done : m)) }));
        return done;
      } catch (err) {
        if (!silent) {
          set((s) => ({ mountedScripts: s.mountedScripts.map((m) => (m.id === scriptId ? { ...m, running: false, error: err instanceof Error ? err.message : "Pine 脚本编译或运行失败" } : m)) }));
          throw err;
        }
        return get().mountedScripts.find((m) => m.id === scriptId) ?? null;
      }
    },
    unmountScript: async (id) => {
      scriptsHydrated = true;
      const target = get().mountedScripts.find((m) => m.id === id);
      const persistId = target?.scriptId ?? (get().scripts.some((s) => s.id === id) ? id : null);
      scriptRunSeq.set(id, (scriptRunSeq.get(id) ?? 0) + 1);
      set((s) => ({
        mountedScripts: s.mountedScripts.filter((m) => m.id !== id),
        scripts: persistId ? s.scripts.map((sc) => (sc.id === persistId ? { ...sc, mounted: false } : sc)) : s.scripts,
        scriptOverlay: id === "backtest-overlay" ? null : s.scriptOverlay,
        editingInputsScriptId: s.editingInputsScriptId === id ? null : s.editingInputsScriptId,
      }));
      if (persistId) await get().saveScript(persistId, { mounted: false });
    },
    toggleMountedScriptVisible: (id) => set((s) => ({
      mountedScripts: s.mountedScripts.map((m) => (m.id === id ? { ...m, visible: !m.visible } : m)),
      scriptOverlay: id === "backtest-overlay" && s.scriptOverlay ? { ...s.scriptOverlay, visible: !s.scriptOverlay.visible } : s.scriptOverlay,
    })),
    moveMountedScript: (id, dir) => set((s) => {
      const idx = s.mountedScripts.findIndex((m) => m.id === id), target = dir === "up" ? idx - 1 : idx + 1;
      if (idx < 0 || target < 0 || target >= s.mountedScripts.length) return s;
      const next = [...s.mountedScripts]; next.splice(target, 0, next.splice(idx, 1)[0]);
      next.forEach((m, order) => { if (m.scriptId) void api.updateScript(m.scriptId, { mount_order: order }).catch(() => undefined); });
      return { mountedScripts: next };
    }),
    updateScriptInputs: async (id, inputs) => {
      if (get().scripts.some((s) => s.id === id)) await get().saveScript(id, { inputs });
      if (get().mountedScripts.some((m) => m.id === id)) await get().mountScript(id, { inputs, persist: false });
    },
    rerunMountedScripts: async (options) => {
      const pane = getActivePane(get()); if (!pane || pane.bars.length === 0) return;
      const silent = Boolean(options?.silent);
      const targets = get().mountedScripts.filter((m) => m.id !== "backtest-overlay" && (!silent || m.visible));
      for (const t of targets) {
        const saved = t.scriptId ? get().scripts.find((s) => s.id === t.scriptId) : null;
        const code = saved?.code ?? "", name = saved?.name ?? t.name;
        if (code.trim()) await get().mountScript(t.id, { code, name, inputs: t.inputs, persist: false, silent }).catch(() => undefined);
      }
    },
    importPineFromUrl: async (url) => {
      const imp = await api.importScriptFromUrl(url);
      const created = await get().createScript(imp.name, "pine", imp.code, { source_url: imp.source_url, mounted: true, mount_order: get().mountedScripts.length });
      await get().mountScript(created.id, { code: created.code, name: created.name, persist: false });
      return created;
    },
    importPineFromFile: async (file) => {
      const cleaned = (await file.text()).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
      const name = /^\s*(?:indicator|strategy|library)\s*\(\s*(?:title\s*=\s*)?(["'])([^"'\r\n]+)\1/m.exec(cleaned)?.[2]?.trim() || file.name.replace(/\.(pine|txt|pinescript)$/i, "") || "本地导入脚本";
      const created = await get().createScript(name, "pine", cleaned, { mounted: true, mount_order: get().mountedScripts.length });
      await get().mountScript(created.id, { code: created.code, name: created.name, persist: false });
      return created;
    },
    setScriptOverlay: (scriptOverlay) => set((s) => {
      const withoutBt = s.mountedScripts.filter((m) => m.id !== "backtest-overlay");
      const activePane = getActivePane(s);
      return scriptOverlay ? { scriptOverlay, mountedScripts: [...withoutBt, { ...emptyMountedOverlay("backtest-overlay", null, scriptOverlay.name, "", {}, false), shortTitle: scriptOverlay.name, visible: scriptOverlay.visible, computedSymbol: activePane?.symbol, computedInterval: activePane?.interval, plots: scriptOverlay.plots, markers: scriptOverlay.markers }] } : { scriptOverlay: null, mountedScripts: withoutBt };
    }),
    toggleScriptOverlayVisible: () => set((s) => s.scriptOverlay ? {
      scriptOverlay: { ...s.scriptOverlay, visible: !s.scriptOverlay.visible },
      mountedScripts: s.mountedScripts.map((m) => (m.id === "backtest-overlay" ? { ...m, visible: !s.scriptOverlay!.visible } : m)),
    } : s),
    loadBacktestRuns: async () => set({ backtestRuns: await api.listBacktestRuns(20) }),
    setLastBacktestRun: (lastBacktestRun) => set((s) => ({ lastBacktestRun, backtestRuns: lastBacktestRun ? [lastBacktestRun, ...s.backtestRuns.filter((r) => r.id !== lastBacktestRun.id)].slice(0, 20) : s.backtestRuns })),
    deleteBacktestRun: async (id) => { await api.deleteBacktestRun(id); set((s) => ({ backtestRuns: s.backtestRuns.filter((r) => r.id !== id), lastBacktestRun: s.lastBacktestRun?.id === id ? null : s.lastBacktestRun })); },

    loadAlerts: async () => { const [alerts, alertLogs] = await Promise.all([api.listAlerts(), api.listAlertLogs(50)]); set({ alerts, alertLogs }); },
    createAlert: async (payload) => { const c = await api.createAlert(payload); set((s) => ({ alerts: [c, ...s.alerts] })); return c; },
    updateAlert: async (id, payload) => { const u = await api.updateAlert(id, payload); set((s) => ({ alerts: s.alerts.map((a) => (a.id === id ? u : a)) })); },
    deleteAlert: async (id) => { await api.deleteAlert(id); set((s) => ({ alerts: s.alerts.filter((a) => a.id !== id) })); },
    evaluateAlertNow: async (id) => { const res = await api.evaluateAlertNow(id); if (res.triggered) await get().loadAlerts(); return { triggered: res.triggered, detail: res.detail }; },
    pushAlertToast: (toast) => {
      set((s) => ({ alertToasts: [toast, ...s.alertToasts.filter((t) => t.id !== toast.id)].slice(0, 5), alerts: toast.new_status ? s.alerts.map((a) => (a.id === toast.alert_id ? { ...a, status: toast.new_status!, last_triggered_at: toast.triggered_at } : a)) : s.alerts }));
      void get().loadAlerts();
    },
    dismissAlertToast: (id) => set((s) => ({ alertToasts: s.alertToasts.filter((t) => t.id !== id) })),
    openAlertCreator: (draft) => {
      const pane = getActivePane(get()), lastClose = pane?.bars.length ? pane.bars[pane.bars.length - 1].close : 100;
      set({ bottomDrawerOpen: true, bottomTab: "alerts", mobileSheet: "none", alertDraft: { symbol: draft?.symbol ?? pane?.symbol ?? "AAPL", interval: draft?.interval ?? pane?.interval ?? "5m", kind: draft?.kind ?? "price_cross_up", value: draft?.value ?? Number(lastClose.toFixed(2)), drawingId: draft?.drawingId ?? null } });
    },

    setSymbol: (symbol, targetPaneId) => {
      const clean = symbol.trim().toUpperCase(); if (!clean) return;
      const ids = affectedPaneIds("symbol", targetPaneId);
      set((s) => ({ panes: s.panes.map((p) => (ids.includes(p.id) ? { ...p, symbol: clean } : p)), selectedDrawingId: null }));
      ids.forEach((id) => void get().loadPaneData(id, false));
      if (get().rightPanelTab === "fundamentals") void get().loadFundamentals(clean, get().fundamentalsPeriod);
    },
    setInterval: (interval, targetPaneId) => {
      const ids = affectedPaneIds("interval", targetPaneId);
      set((s) => ({ panes: s.panes.map((p) => (ids.includes(p.id) ? { ...p, interval } : p)) }));
      ids.forEach((id) => void get().loadPaneData(id, false));
    },
    setSessionMode: (sessionMode) => { const pid = get().activePaneId; patchPane(pid, (p) => ({ ...p, sessionMode })); void get().loadPaneData(pid, false); },
    toggleSessionHighlight: () => set((s) => ({ showSessionHighlight: !s.showSessionHighlight })),
    setChartStyle: (chartStyle) => patchActivePane((p) => ({ ...p, chartStyle })),
    setTimezone: (timezone) => set({ timezone }),
    toggleTheme: () => set((s) => { const next = s.theme === "dark" ? "light" : "dark"; document.documentElement.classList.toggle("theme-light", next === "light"); document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next === "dark" ? "#131722" : "#f8f9fd"); return { theme: next }; }),
    toggleColorScheme: () => set((s) => ({ colorScheme: s.colorScheme === "intl" ? "cn" : "intl" })),
    setActiveTool: (activeTool) => set({ activeTool }),
    cycleMagnetMode: () => set((s) => ({ magnetMode: s.magnetMode === "off" ? "weak" : s.magnetMode === "weak" ? "strong" : "off" })),
    toggleStayInDrawingMode: () => set((s) => ({ stayInDrawingMode: !s.stayInDrawingMode })),
    toggleAllDrawingsLocked: () => set((s) => ({ allDrawingsLocked: !s.allDrawingsLocked })),
    toggleAllDrawingsVisible: () => set((s) => ({ allDrawingsVisible: !s.allDrawingsVisible, visibilityLayers: { ...s.visibilityLayers, drawings: !s.allDrawingsVisible } })),
    setVisibilityLayer: (layer, visible) => set((s) => { const nextLayers = { ...s.visibilityLayers, [layer]: visible }; return { visibilityLayers: nextLayers, allDrawingsVisible: nextLayers.drawings }; }),
    toggleHideAllLayers: () => set((s) => { const v = !(s.visibilityLayers.drawings || s.visibilityLayers.indicators || s.visibilityLayers.scriptsAndPositions); return { allDrawingsVisible: v, visibilityLayers: { drawings: v, indicators: v, scriptsAndPositions: v } }; }),
    toggleFavoriteTool: (tool) => set((s) => { const next = s.favoriteTools.includes(tool) ? s.favoriteTools.filter((t) => t !== tool) : [...s.favoriteTools, tool]; lsSet(KEYS.favoriteTools, next); return { favoriteTools: next, showFavoritesBar: next.length > 0 ? s.showFavoritesBar : false }; }),
    toggleFavoritesBar: () => set((s) => ({ showFavoritesBar: !s.showFavoritesBar })),
    setSelectedDrawingId: (selectedDrawingId) => set({ selectedDrawingId }), setSearchModalOpen: (searchModalOpen) => set({ searchModalOpen }),
    setIndicatorModalOpen: (indicatorModalOpen) => set({ indicatorModalOpen }), setChartSettingsModalOpen: (chartSettingsModalOpen) => set({ chartSettingsModalOpen }),
    setCompareModalOpen: (compareModalOpen) => set({ compareModalOpen }),
    setBottomDrawer: (open, tab) => set((s) => ({ bottomDrawerOpen: open, bottomTab: tab ?? s.bottomTab, mobileSheet: open ? "none" : s.mobileSheet })),
    showToast: (msg) => { set({ layoutToast: msg }); window.setTimeout(() => { if (get().layoutToast === msg) set({ layoutToast: null }); }, 2800); },
    toggleFavoriteInterval: (iv) => set((s) => { const next = s.favoriteIntervals.includes(iv) ? (s.favoriteIntervals.length > 1 ? s.favoriteIntervals.filter((i) => i !== iv) : s.favoriteIntervals) : [...s.favoriteIntervals, iv]; lsSet(KEYS.favoriteIntervals, next); return { favoriteIntervals: next }; }),
    updateChartSettings: (patch) => set((s) => { const next = { ...s.chartSettings, ...patch }; lsSet(KEYS.chartSettings, next); return { chartSettings: next }; }),
    resetChartSettings: () => { lsRemove(KEYS.chartSettings); set({ chartSettings: DEFAULT_CHART_SETTINGS }); },

    addCompareSymbol: async (symbol) => {
      const clean = symbol.trim().toUpperCase(), pane = getActivePane(get());
      if (!clean || !pane || clean === pane.symbol || get().compareSymbols.some((c) => c.symbol === clean)) return;
      const color = COMPARE_COLORS[get().compareSymbols.length % COMPARE_COLORS.length];
      set((s) => ({ compareSymbols: [...s.compareSymbols, { symbol: clean, color, bars: [], loading: true }] }));
      try {
        const res = await api.getBars(clean, pane.interval, pane.sessionMode, false);
        set((s) => ({ compareSymbols: s.compareSymbols.map((c) => (c.symbol === clean ? { ...c, bars: res.bars, loading: false } : c)), chartSettings: s.chartSettings.priceScaleMode === "normal" ? { ...s.chartSettings, priceScaleMode: "percentage" } : s.chartSettings }));
      } catch { set((s) => ({ compareSymbols: s.compareSymbols.map((c) => (c.symbol === clean ? { ...c, loading: false } : c)) })); }
    },
    removeCompareSymbol: (symbol) => set((s) => ({ compareSymbols: s.compareSymbols.filter((c) => c.symbol !== symbol) })),
    refreshCompareSymbols: async () => {
      const list = get().compareSymbols, pane = getActivePane(get()); if (list.length === 0 || !pane) return;
      set({ compareSymbols: await Promise.all(list.map(async (c) => { try { return { ...c, bars: (await api.getBars(c.symbol, pane.interval, pane.sessionMode, false)).bars, loading: false }; } catch { return { ...c, loading: false }; } })) });
    },

    loadIndicatorTemplates: async () => { try { set({ indicatorTemplates: await api.listIndicatorTemplates() }); } catch { /* ignore */ } },
    saveIndicatorTemplate: async (name) => { const c = await api.createIndicatorTemplate(name, getActivePane(get())?.indicators ?? []); set((s) => ({ indicatorTemplates: [c, ...s.indicatorTemplates] })); get().showToast(`已保存指标模板「${c.name}」`); return c; },
    applyIndicatorTemplate: (id) => {
      const tpl = get().indicatorTemplates.find((t) => t.id === id); if (!tpl) return;
      patchActivePane((p) => ({ ...p, indicators: tpl.indicators.map((ind, idx) => ({ ...ind, id: `${ind.kind.toLowerCase()}-tpl-${Date.now()}-${idx}`, params: { ...ind.params } })) }));
      get().showToast(`已应用指标模板「${tpl.name}」`);
    },
    deleteIndicatorTemplate: async (id) => {
      const tpl = get().indicatorTemplates.find((t) => t.id === id);
      await api.deleteIndicatorTemplate(id);
      set((s) => ({ indicatorTemplates: s.indicatorTemplates.filter((t) => t.id !== id) }));
      get().showToast(tpl ? `已删除指标模板「${tpl.name}」` : "已删除指标模板");
    },

    loadPaperAccount: async () => { try { set({ paperSnapshot: await api.getPaperAccount() }); } catch { /* ignore */ } },
    placePaperOrder: async (payload) => {
      set({ paperLoading: true });
      try {
        set({ paperSnapshot: await api.createPaperOrder(payload), paperLoading: false });
        get().showToast(`${payload.symbol} ${payload.order_type === "limit" ? "挂限价单" : payload.side === "buy" ? "市价买入" : "市价卖出"} ${payload.qty} 股已提交`);
      } catch (err) { set({ paperLoading: false }); throw err; }
    },
    cancelPaperOrder: async (orderId) => { set({ paperSnapshot: await api.cancelPaperOrder(orderId) }); get().showToast("已撤回限价挂单"); },
    closePaperPosition: async (symbol, referencePrice) => { set({ paperSnapshot: await api.closePaperPosition(symbol, referencePrice) }); get().showToast(`已一键平仓 ${symbol}`); },
    updatePaperPositionSlTp: async (symbol, payload) => { set({ paperSnapshot: await api.updatePaperPosition(symbol, payload) }); get().showToast(`已更新 ${symbol} 止损止盈`); },
    resetPaperAccount: async (initialCash = 100000) => { set({ paperSnapshot: await api.resetPaperAccount(initialCash) }); get().showToast(`模拟盘已重置（初始 $${initialCash.toLocaleString()}）`); },
    requestChartScreenshot: (mode) => set({ screenshotRequest: { id: Date.now(), mode } }),
    focusChartTimeRange: (startTs, endTs, opts) => {
      const cur = getActivePane(get());
      if (opts?.symbol && cur && cur.symbol !== opts.symbol) get().setSymbol(opts.symbol);
      if (opts?.interval && cur && cur.interval !== opts.interval) get().setInterval(opts.interval);
      set({
        chartFocusRangeRequest: { id: Date.now() + Math.random(), symbol: opts?.symbol, interval: opts?.interval, startTs, endTs },
        ...(opts && "trade" in opts ? { focusedTrade: opts.trade ?? null } : {}),
      });
    },
    clearFocusedTrade: () => set({ focusedTrade: null }),

    setMobileSheet: (sheet) => {
      if (sheet === "watchlist" || sheet === "fundamentals" || sheet === "objects") {
        set({ mobileSheet: sheet, rightPanelTab: sheet, bottomDrawerOpen: false });
        if (sheet === "fundamentals") { const pane = getActivePane(get()); if (pane) void get().loadFundamentals(pane.symbol, get().fundamentalsPeriod); }
        return;
      }
      if (sheet === "market") {
        const nextTab: RightPanelTab = get().rightPanelTab === "watchlist" ? "heatmap" : get().rightPanelTab;
        set({ mobileSheet: "market", rightPanelTab: nextTab, bottomDrawerOpen: false });
        if (nextTab === "fundamentals") { const pane = getActivePane(get()); if (pane) void get().loadFundamentals(pane.symbol, get().fundamentalsPeriod); }
        return;
      }
      set((s) => ({ mobileSheet: sheet, bottomDrawerOpen: sheet === "none" ? s.bottomDrawerOpen : false }));
    },

    checkAuth: async () => { try { const r = await api.authStatus(); set({ authRequired: r.auth_required, authenticated: r.authenticated, authChecked: true }); } catch { set({ authChecked: true }); } },
    login: async (password) => { try { await api.login(password); set({ authenticated: true }); return true; } catch { return false; } },

    loadWatchlist: async () => {
      const list = await api.getWatchlist(); set({ watchlist: list });
      list.slice(0, 8).forEach((item) => { api.getQuote(item.symbol).then((q) => get().upsertQuote(q)).catch(() => undefined); });
    },
    prefetchGroupQuotes: async (symbols) => {
      const now = Date.now(), candidates: string[] = [];
      for (const raw of symbols) {
        const sym = raw.trim().toUpperCase();
        if (!sym || now - (groupQuoteLastPrefetch.get(sym) ?? 0) < 60_000) continue;
        groupQuoteLastPrefetch.set(sym, now); candidates.push(sym);
        if (candidates.length >= 150) break;
      }
      if (candidates.length === 0) return;
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, async () => { while (cursor < candidates.length) { try { get().upsertQuote(await api.getQuote(candidates[cursor++])); } catch { /* ignore */ } } }));
    },
    addToWatchlist: async (symbol, name = "") => { const g = get().activeWatchlistGroupId; await api.addWatchlist(symbol, name, "自选", g && g !== "all" ? g : "default"); await get().loadWatchlist(); },
    removeFromWatchlist: async (symbol) => { await api.deleteWatchlist(symbol); set((s) => ({ watchlist: s.watchlist.filter((w) => w.symbol !== symbol) })); },
    reorderWatchlist: async (nextList) => { const prev = get().watchlist; set({ watchlist: nextList }); try { await api.reorderWatchlist(nextList.map((w) => w.symbol)); } catch { set({ watchlist: prev }); get().showToast("保存自选排序失败，已恢复原顺序"); } },
    loadWatchlistGroups: async () => { try { set({ watchlistGroups: await api.listWatchlistGroups() }); } catch { /* ignore */ } },
    createWatchlistGroup: async (name) => { const c = await api.createWatchlistGroup(name); await get().loadWatchlistGroups(); set({ activeWatchlistGroupId: c.id }); get().showToast(`已新建自选分组「${c.name}」`); return c; },
    renameWatchlistGroup: async (id, name) => { await api.updateWatchlistGroup(id, name); await get().loadWatchlistGroups(); get().showToast(`已重命名分组为「${name}」`); },
    deleteWatchlistGroup: async (id) => { await api.deleteWatchlistGroup(id); if (get().activeWatchlistGroupId === id) set({ activeWatchlistGroupId: "all" }); await Promise.all([get().loadWatchlistGroups(), get().loadWatchlist()]); get().showToast("已删除自定义分组，所属标的已归回默认分组"); },
    patchWatchlistItem: async (symbol, payload) => { const u = await api.patchWatchlistItem(symbol, payload); set((s) => ({ watchlist: s.watchlist.map((w) => (w.symbol === u.symbol ? u : w)) })); },
    setActiveWatchlistGroupId: (activeWatchlistGroupId) => set({ activeWatchlistGroupId }),
    setActiveFlagFilter: (activeFlagFilter) => set({ activeFlagFilter }),
    loadHeatmapPresets: async () => { try { set({ heatmapPresets: await api.listHeatmapPresets() }); } catch { /* ignore */ } },
    createHeatmapPreset: async (name, symbols) => { const c = await api.createHeatmapPreset(name, symbols); await get().loadHeatmapPresets(); get().showToast(`已保存自定义云图「${c.name}」`); return c; },
    updateHeatmapPreset: async (id, payload) => { const u = await api.updateHeatmapPreset(id, payload); await get().loadHeatmapPresets(); get().showToast(`已更新云图「${u.name}」`); return u; },
    deleteHeatmapPreset: async (id) => { await api.deleteHeatmapPreset(id); await get().loadHeatmapPresets(); get().showToast("已删除自定义云图预设"); },

    loadPaneData: async (paneId, refresh = false) => {
      const pane = get().panes.find((p) => p.id === paneId); if (!pane) return;
      if (get().activePaneId === paneId) clearLivePineSchedule();
      const { symbol, interval, sessionMode } = pane, layoutId = get().layoutId;
      paneAbortMap.get(paneId)?.abort();
      const ac = new AbortController(); paneAbortMap.set(paneId, ac);
      const seq = (paneReqSeq.get(paneId) ?? 0) + 1; paneReqSeq.set(paneId, seq);
      patchPane(paneId, (p) => ({ ...p, barsLoading: true, barsError: null }));
      try {
        const [barsRes, drawingsRes] = await Promise.all([api.getBars(symbol, interval, sessionMode, refresh, { signal: ac.signal }), api.getDrawings(symbol, layoutId, ac.signal)]);
        if (paneReqSeq.get(paneId) !== seq) return;
        patchPane(paneId, (p) => p.symbol === symbol && p.interval === interval && p.sessionMode === sessionMode ? { ...p, bars: barsRes.bars, cacheHit: barsRes.cache_hit, hasMoreHistory: barsRes.has_more ?? false, marketType: barsRes.market_type, drawings: drawingsRes, barsLoading: false, loadingOlderBars: false } : p);
        if (get().activePaneId === paneId) {
          api.getSummary(symbol, ac.signal).then((sum) => { if (get().activePaneId === paneId && getActivePane(get())?.symbol === symbol && paneReqSeq.get(paneId) === seq) set({ summary: sum }); }).catch(() => undefined);
          void get().rerunMountedScripts();
          void get().refreshCompareSymbols();
        }
        if (!get().eventsBySymbol[symbol]) void get().loadEvents(symbol);
      } catch (err) {
        if ((err instanceof DOMException && err.name === "AbortError") || paneReqSeq.get(paneId) !== seq) return;
        patchPane(paneId, (p) => ({ ...p, barsLoading: false, barsError: err instanceof Error ? err.message : "加载 K 线失败" }));
      }
    },
    loadOlderPaneBars: async (paneId) => {
      const pane = get().panes.find((p) => p.id === paneId);
      if (!pane || pane.loadingOlderBars || pane.hasMoreHistory === false || pane.bars.length === 0 || get().replay.active) return 0;
      const { symbol, interval, sessionMode } = pane, beforeTs = pane.bars[0].ts;
      patchPane(paneId, (p) => ({ ...p, loadingOlderBars: true }));
      try {
        const res = await api.getBars(symbol, interval, sessionMode, false, { limit: 1200, beforeTs });
        let addedCount = 0;
        patchPane(paneId, (p) => {
          if (p.symbol !== symbol || p.interval !== interval || p.sessionMode !== sessionMode) return { ...p, loadingOlderBars: false };
          const firstTs = p.bars[0]?.ts ?? beforeTs, older = res.bars.filter((b) => b.ts < firstTs);
          addedCount = older.length;
          if (older.length === 0) return { ...p, hasMoreHistory: Boolean(res.has_more), loadingOlderBars: false };
          const merged = [...older, ...p.bars];
          const trimmed = merged.length > MAX_PANE_BARS;
          return {
            ...p,
            bars: trimmed ? merged.slice(-MAX_PANE_BARS) : merged,
            hasMoreHistory: trimmed ? false : Boolean(res.has_more),
            loadingOlderBars: false,
          };
        });
        if (addedCount > 0 && get().activePaneId === paneId) {
          if (get().mountedScripts.length > 0) void get().rerunMountedScripts();
          if (get().compareSymbols.length > 0) void get().refreshCompareSymbols();
        }
        return addedCount;
      } catch { patchPane(paneId, (p) => ({ ...p, loadingOlderBars: false })); return 0; }
    },
    loadAllPanesData: async (refresh = false) => { await Promise.all(get().panes.map((p) => get().loadPaneData(p.id, refresh))); },

    upsertLiveBar: (symbol, interval, bar) => {
      const sym = symbol.trim().toUpperCase(), before = get(), active = getActivePane(before);
      let shouldRerun = false, isNewBar = false;
      if (active && active.symbol === sym && active.interval === interval && !(before.replay.active && before.replay.paneId === active.id) && !(active.sessionMode === "rth" && active.marketType === "us_equity" && bar.session !== "regular")) {
        const last = active.bars[active.bars.length - 1];
        if (!last || bar.ts > last.ts) { shouldRerun = true; isNewBar = true; }
        else if (bar.ts === last.ts && (bar.open !== last.open || bar.high !== last.high || bar.low !== last.low || bar.close !== last.close || bar.volume !== last.volume || bar.session !== last.session)) shouldRerun = true;
      }
      set((s) => ({
        panes: s.panes.map((p) => {
          if (p.symbol !== sym || p.interval !== interval || (s.replay.active && s.replay.paneId === p.id)) return p;
          if (p.sessionMode === "rth" && p.marketType === "us_equity" && bar.session !== "regular") return p;
          const prev = p.bars; if (prev.length === 0) return { ...p, bars: [bar] };
          const last = prev[prev.length - 1];
          if (last.ts === bar.ts) { const next = prev.slice(); next[next.length - 1] = bar; return { ...p, bars: next }; }
          if (bar.ts > last.ts) {
            const next = prev.length >= MAX_PANE_BARS ? [...prev.slice(prev.length - MAX_PANE_BARS + 1), bar] : [...prev, bar];
            return { ...p, bars: next };
          }
          return p;
        }),
      }));
      if (shouldRerun) scheduleLivePineRerun(isNewBar);
    },
    setStreamStatus: (patch) => set((s) => ({ streamStatus: { ...s.streamStatus, ...patch } })),
    upsertQuotesBatch: (batch) => {
      if (batch.length === 0) return;
      const now = Date.now();
      const acceptedQuotes: Quote[] = [];
      set((s) => {
        let nextQuotes: Record<string, Quote> | null = null;
        let nextDirections: Record<string, { dir: "up" | "down"; ts: number }> | null = null;

        for (const quote of batch) {
          const curMap = nextQuotes ?? s.quotes;
          const existing = curMap[quote.symbol];
          if (existing?.updated_at && quote.updated_at && quote.updated_at < existing.updated_at) continue;
          if (
            existing &&
            existing.price === quote.price &&
            existing.change === quote.change &&
            existing.change_percent === quote.change_percent &&
            existing.session === quote.session &&
            existing.session_label === quote.session_label &&
            existing.prev_close === quote.prev_close
          ) {
            continue;
          }
          if (!nextQuotes) nextQuotes = { ...s.quotes };
          nextQuotes[quote.symbol] = quote;
          acceptedQuotes.push(quote);

          const prevPrice = existing?.price, nextPrice = quote.price;
          if (prevPrice != null && nextPrice != null && prevPrice !== nextPrice) {
            if (!nextDirections) nextDirections = { ...s.quoteDirections };
            nextDirections[quote.symbol] = { dir: nextPrice > prevPrice ? "up" : "down", ts: now };
          }
        }

        if (!nextQuotes) return s;
        return {
          quotes: nextQuotes,
          ...(nextDirections ? { quoteDirections: nextDirections } : {}),
          streamStatus: { ...s.streamStatus, lastTickAt: now },
        };
      });

      if (acceptedQuotes.length === 0) return;
      const snap = get().paperSnapshot;
      if (!snap) return;
      for (const quote of acceptedQuotes) {
        const price = quote.price;
        if (price === null || price <= 0) continue;
        const hasActive = snap.positions.some((p) => p.symbol === quote.symbol) || snap.orders.some((o) => o.symbol === quote.symbol && o.status === "pending");
        if (!hasActive || now - (paperEvalLastRun.get(quote.symbol) ?? 0) < 3000) continue;
        paperEvalLastRun.set(quote.symbol, now);
        api.evaluatePaperPrice(quote.symbol, price).then((nextSnap) => { set({ paperSnapshot: nextSnap }); if (nextSnap.triggered_events.length > 0) get().showToast(nextSnap.triggered_events[0]); }).catch(() => undefined);
      }
    },
    upsertQuote: (quote) => get().upsertQuotesBatch([quote]),
    hibernateBackgroundTab: () => {
      clearLivePineSchedule();
      securityBarsCache.clear();
      groupQuoteLastPrefetch.clear();
      terminatePineWorker("background_hibernate");

      const st = get();
      const activeSymbols = new Set(st.panes.map((p) => p.symbol));
      let nextEvents: Record<string, MarketEvent[]> | undefined;
      for (const sym of Object.keys(st.eventsBySymbol)) {
        if (!activeSymbols.has(sym)) {
          if (!nextEvents) {
            nextEvents = {};
            for (const keep of activeSymbols) {
              if (st.eventsBySymbol[keep]) nextEvents[keep] = st.eventsBySymbol[keep];
            }
          }
        }
      }

      let trimmedAnyPane = false;
      const nextPanes = st.panes.map((p) => {
        if (p.bars.length <= HIBERNATE_KEEP_BARS) return p;
        trimmedAnyPane = true;
        return { ...p, bars: p.bars.slice(-HIBERNATE_KEEP_BARS) };
      });
      if (trimmedAnyPane) hibernatedPanes = true;

      let trimmedAnyPine = false;
      const nextScripts = st.mountedScripts.map((sc) => {
        const hasHeavy = sc.plots.length > 0 || sc.fills.length > 0 || sc.bgcolors.length > 0 || sc.barcolors.length > 0 || sc.shapes.length > 0 || sc.lines.length > 0 || sc.labels.length > 0 || sc.boxes.length > 0 || sc.tables.length > 0 || sc.markers.length > 0;
        if (!hasHeavy) return sc;
        trimmedAnyPine = true;
        return { ...sc, plots: [], fills: [], bgcolors: [], barcolors: [], shapes: [], lines: [], labels: [], boxes: [], tables: [], markers: [] };
      });
      if (trimmedAnyPine) hibernatedPine = true;

      if (trimmedAnyPane || trimmedAnyPine || nextEvents) {
        set({
          ...(trimmedAnyPane ? { panes: nextPanes } : {}),
          ...(trimmedAnyPine ? { mountedScripts: nextScripts } : {}),
          ...(nextEvents ? { eventsBySymbol: nextEvents } : {}),
        });
      }
    },
    resumeForegroundTab: () => {
      if (!hibernatedPanes && !hibernatedPine) return;
      hibernatedPanes = false;
      hibernatedPine = false;
      void get().loadAllPanesData(false);
    },

    toggleIndicator: (id) => {
      patchActivePane((p) => ({ ...p, indicators: p.indicators.map((ind) => (ind.id === id ? { ...ind, visible: !ind.visible } : ind)) }));
      const st = get(), active = getActivePane(st);
      if (active) {
        lsSet(KEYS.paneIndicators, JSON.stringify(active.indicators));
        if (st.savedLayouts.some((l) => l.id === st.layoutId)) {
          void api.saveLayout(st.layoutId, st.layoutName, { splitMode: st.splitMode, syncOptions: st.syncOptions, activePaneId: st.activePaneId, panes: st.panes.map((p) => ({ id: p.id, symbol: p.symbol, interval: p.interval, sessionMode: p.sessionMode, chartStyle: p.chartStyle, indicators: p.indicators })) }).catch(() => undefined);
        }
      }
    },
    addIndicator: (kind) => {
      patchActivePane((p) => {
        const tpl = INDICATOR_TEMPLATES[kind], existing = p.indicators.find((i) => i.kind === kind);
        return { ...p, indicators: existing ? p.indicators.map((i) => (i.id === existing.id ? { ...i, visible: true } : i)) : [...p.indicators, { id: `${kind.toLowerCase()}-${Date.now()}`, kind, name: tpl.name, pane: tpl.pane, visible: true, params: { ...tpl.params } }] };
      });
      const st = get(), active = getActivePane(st);
      if (active) {
        lsSet(KEYS.paneIndicators, JSON.stringify(active.indicators));
        if (st.savedLayouts.some((l) => l.id === st.layoutId)) {
          void api.saveLayout(st.layoutId, st.layoutName, { splitMode: st.splitMode, syncOptions: st.syncOptions, activePaneId: st.activePaneId, panes: st.panes.map((p) => ({ id: p.id, symbol: p.symbol, interval: p.interval, sessionMode: p.sessionMode, chartStyle: p.chartStyle, indicators: p.indicators })) }).catch(() => undefined);
        }
      }
    },
    updateIndicatorParams: (id, params) => {
      patchActivePane((p) => ({ ...p, indicators: p.indicators.map((ind) => (ind.id === id ? { ...ind, params: { ...ind.params, ...params } } : ind)) }));
      const st = get(), active = getActivePane(st);
      if (active) {
        lsSet(KEYS.paneIndicators, JSON.stringify(active.indicators));
        if (st.savedLayouts.some((l) => l.id === st.layoutId)) {
          void api.saveLayout(st.layoutId, st.layoutName, { splitMode: st.splitMode, syncOptions: st.syncOptions, activePaneId: st.activePaneId, panes: st.panes.map((p) => ({ id: p.id, symbol: p.symbol, interval: p.interval, sessionMode: p.sessionMode, chartStyle: p.chartStyle, indicators: p.indicators })) }).catch(() => undefined);
        }
      }
    },
    removeIndicator: (id) => {
      patchActivePane((p) => ({ ...p, indicators: p.indicators.filter((ind) => ind.id !== id) }));
      const st = get(), active = getActivePane(st);
      if (active) {
        lsSet(KEYS.paneIndicators, JSON.stringify(active.indicators));
        if (st.savedLayouts.some((l) => l.id === st.layoutId)) {
          void api.saveLayout(st.layoutId, st.layoutName, { splitMode: st.splitMode, syncOptions: st.syncOptions, activePaneId: st.activePaneId, panes: st.panes.map((p) => ({ id: p.id, symbol: p.symbol, interval: p.interval, sessionMode: p.sessionMode, chartStyle: p.chartStyle, indicators: p.indicators })) }).catch(() => undefined);
        }
      }
    },

    addDrawing: async (paneId, toolType, points, style) => {
      const pane = get().panes.find((p) => p.id === paneId); if (!pane) return;
      const created = await api.createDrawing({ symbol: pane.symbol, layout_id: get().layoutId, tool_type: toolType, points, style: style ?? { color: "#2962ff", lineWidth: 2, lineStyle: "solid" } });
      pushDrawCmd({ kind: "add", symbol: pane.symbol, drawing: created }, {
        panes: get().panes.map((p) => (p.symbol === pane.symbol ? { ...p, drawings: [...p.drawings, created] } : p)),
        activeTool: get().stayInDrawingMode ? get().activeTool : "crosshair", selectedDrawingId: created.id,
      });
    },
    updateDrawing: async (id, payload) => {
      const prevTarget = get().panes.flatMap((p) => p.drawings).find((d) => d.id === id); if (!prevTarget) return;
      const snap = (d: DrawingObject) => ({ points: d.points.map((p) => ({ ...p })), style: { ...d.style }, locked: d.locked, visible: d.visible });
      const before = snap(prevTarget);
      set((s) => ({ panes: s.panes.map((p) => ({ ...p, drawings: p.drawings.map((d) => (d.id === id ? { ...d, points: payload.points ?? d.points, style: payload.style ? { ...d.style, ...payload.style } : d.style, locked: payload.locked ?? d.locked, visible: payload.visible ?? d.visible } : d)) })) }));
      const target = get().panes.flatMap((p) => p.drawings).find((d) => d.id === id); if (!target) return;
      pushDrawCmd({ kind: "update", id, before, after: snap(target) });
      await api.updateDrawing(id, { points: payload.points, style: payload.style ? target.style : undefined, locked: payload.locked, visible: payload.visible });
    },
    deleteDrawing: async (id) => {
      const target = get().panes.flatMap((p) => p.drawings).find((d) => d.id === id);
      await api.deleteDrawing(id);
      const nextPanes = get().panes.map((p) => ({ ...p, drawings: p.drawings.filter((d) => d.id !== id) }));
      const nextSel = get().selectedDrawingId === id ? null : get().selectedDrawingId;
      if (target) pushDrawCmd({ kind: "delete", symbol: target.symbol, drawing: target }, { panes: nextPanes, selectedDrawingId: nextSel });
      else set({ panes: nextPanes, selectedDrawingId: nextSel });
    },
    clearPaneDrawings: async (paneId) => {
      const pane = get().panes.find((p) => p.id === (paneId ?? get().activePaneId)); if (!pane || pane.drawings.length === 0) return;
      const layoutId = get().layoutId, snapshot = pane.drawings.map((d) => ({ ...d, points: d.points.map((pt) => ({ ...pt })), style: { ...d.style } }));
      await api.clearDrawings(pane.symbol, layoutId);
      pushDrawCmd({ kind: "clear", symbol: pane.symbol, layoutId, drawings: snapshot }, { panes: get().panes.map((p) => (p.symbol === pane.symbol ? { ...p, drawings: [] } : p)), selectedDrawingId: null });
    },
    undoDrawing: async () => {
      const stack = get().drawingUndoStack; if (stack.length === 0) return;
      const cmd = stack[stack.length - 1];
      set((s) => ({ drawingUndoStack: s.drawingUndoStack.slice(0, -1), drawingRedoStack: [...s.drawingRedoStack, cmd].slice(-50) }));
      await applyDrawingHistoryCmd(cmd, true, set);
    },
    redoDrawing: async () => {
      const stack = get().drawingRedoStack; if (stack.length === 0) return;
      const cmd = stack[stack.length - 1];
      set((s) => ({ drawingRedoStack: s.drawingRedoStack.slice(0, -1), drawingUndoStack: [...s.drawingUndoStack, cmd].slice(-50) }));
      await applyDrawingHistoryCmd(cmd, false, set);
    },

    loadLayoutsList: async () => { try { set({ savedLayouts: await api.listLayouts() }); } catch { /* ignore */ } },
    bootstrapDefaultLayout: async (initialRoute) => {
      await get().loadLayoutsList();
      const hasExplicit = Boolean(initialRoute?.hasExplicitRoute);
      try {
        if (get().savedLayouts.some((l) => l.id === "default")) {
          await get().applyLayoutById("default", { loadData: !hasExplicit });
        }
      } catch { /* ignore */ }

      if (hasExplicit && initialRoute) {
        if (initialRoute.splitMode && initialRoute.splitMode !== get().splitMode) {
          const targetCount = SPLIT_COUNT_MAP[initialRoute.splitMode], current = get().panes, nextPanes = current.length >= targetCount ? current.slice(0, targetCount) : [...current];
          const baseInterval = current[0]?.interval ?? "5m";
          while (nextPanes.length < targetCount) { const idx = nextPanes.length; nextPanes.push(makePane(`pane-${idx + 1}`, DEFAULT_SYMBOLS_POOL[idx % DEFAULT_SYMBOLS_POOL.length], baseInterval)); }
          set({ splitMode: initialRoute.splitMode, panes: nextPanes, activePaneId: nextPanes.some((p) => p.id === get().activePaneId) ? get().activePaneId : nextPanes[0].id });
        }
        const activeId = get().activePaneId;
        set((s) => ({
          ...(initialRoute.view === "heatmap" ? { heatmapFullscreen: true, quantFullscreen: false, ggFullscreen: false } : {}),
          ...(initialRoute.view === "quant" ? { quantFullscreen: true, heatmapFullscreen: false, ggFullscreen: false } : {}),
          ...(initialRoute.view === "gg" ? { ggFullscreen: true, heatmapFullscreen: false, quantFullscreen: false } : {}),
          ...(initialRoute.view === "chart" ? { heatmapFullscreen: false, quantFullscreen: false, ggFullscreen: false } : {}),
          ...(typeof initialRoute.overview === "boolean" ? { marketOverviewOpen: initialRoute.overview } : {}),
          panes: s.panes.map((p) => {
            if (p.id !== activeId && !(s.syncOptions.symbol && initialRoute.symbol) && !(s.syncOptions.interval && initialRoute.interval)) return p;
            return {
              ...p,
              ...(initialRoute.symbol && (p.id === activeId || s.syncOptions.symbol) ? { symbol: initialRoute.symbol } : {}),
              ...(initialRoute.interval && (p.id === activeId || s.syncOptions.interval) ? { interval: initialRoute.interval } : {}),
              ...(initialRoute.sessionMode && p.id === activeId ? { sessionMode: initialRoute.sessionMode } : {}),
            };
          }),
        }));
        await get().loadAllPanesData(false);
        return;
      }

      if (!get().savedLayouts.some((l) => l.id === "default") || get().panes.every((p) => p.bars.length === 0)) {
        await get().loadAllPanesData(false);
      }
    },
    saveCurrentLayout: async (id, name) => {
      const s = get();
      const saved = await api.saveLayout(id || s.layoutId || "default", name || s.layoutName || "默认工作区", { splitMode: s.splitMode, syncOptions: s.syncOptions, activePaneId: s.activePaneId, panes: s.panes.map((p) => ({ id: p.id, symbol: p.symbol, interval: p.interval, sessionMode: p.sessionMode, chartStyle: p.chartStyle, indicators: p.indicators })) });
      await get().loadLayoutsList(); set({ layoutId: saved.id, layoutName: saved.name }); get().showToast(`已保存布局「${saved.name}」`);
    },
    applyLayoutById: async (id, opts) => {
      const layout = await api.getLayout(id), cfg = layout.config;
      const restored = cfg.panes.map((pc) => { const p = makePane(pc.id, pc.symbol, pc.interval, Array.isArray(pc.indicators) ? pc.indicators : undefined); p.sessionMode = pc.sessionMode ?? "eth"; p.chartStyle = pc.chartStyle ?? "candles"; return p; });
      const activeRestored = restored.find((p) => p.id === cfg.activePaneId) ?? restored[0];
      if (activeRestored) lsSet(KEYS.paneIndicators, JSON.stringify(activeRestored.indicators));
      set({ layoutId: layout.id, layoutName: layout.name, splitMode: cfg.splitMode, syncOptions: cfg.syncOptions, panes: restored, activePaneId: restored.some((p) => p.id === cfg.activePaneId) ? cfg.activePaneId : restored[0]?.id || "pane-1", selectedDrawingId: null });
      if (opts?.loadData !== false) await get().loadAllPanesData(false);
    },
    deleteLayoutById: async (id) => { await api.deleteLayout(id); await get().loadLayoutsList(); if (get().layoutId === id) await get().applyLayoutById("default"); },
  };
});

export function useActivePane(): ChartPaneState {
  return useAppStore((s) => s.panes.find((p) => p.id === s.activePaneId) ?? s.panes[0]);
}
