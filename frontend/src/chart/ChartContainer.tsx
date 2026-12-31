import {
  AreaSeries, BarSeries, BaselineSeries, CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries,
  LineStyle, LineType, PriceScaleMode, createChart, createSeriesMarkers, type IChartApi, type IPriceLine,
  type ISeriesApi, type ISeriesMarkersPluginApi, type MouseEventParams, type SeriesMarker, type SeriesType, type Time,
} from "lightweight-charts";
import { ChevronDown, ChevronUp, Eye, EyeOff, RotateCcw, Settings, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { PineTableOverlay } from "../components/PineTableOverlay";
import { useAppStore } from "../store/useAppStore";
import type { Bar, ChartStyle, DrawingPoint, DrawingTool, PersistableDrawingTool } from "../types/market";
import { toKagiPoints, toLineBreakBars, toPointFigureColumns, toRangeBars, toRenkoBars } from "../utils/chartTransforms";
import { DRAWING_TOOL_LABELS, getRequiredPoints, snapToBar } from "../utils/drawingMath";
import { computeIndicatorOutputs } from "../utils/extendedIndicators";
import { IncrementalIndicatorSession, calcATR, calcBollinger, calcEMA, calcKDJ, calcMACD, calcRSI, calcSMA, calcVWAP, toHeikinAshi, type PointValue, type TailIndicatorSnapshot } from "../utils/indicators";
import { sliceReplayBars } from "../utils/replayEngine";
import { useTabHidden } from "../utils/tabVisibility";
import { computeBarCountdown, formatAxisTickMark, formatBarVolume, formatPrice, formatUnixTime, isVolumeUnavailable } from "../utils/time";
import { computeTradeFocusLogicalRange } from "./chartFocusRange";
import { ChartStylePrimitive } from "./ChartStylePrimitive";
import { chartSyncBus } from "./chartSyncBus";
import { DrawingPrimitive } from "./DrawingPrimitive";
import { PineDrawingPrimitive } from "./PineDrawingPrimitive";
import { toPineSeriesPoints } from "./pineSeriesPoints";
import { SessionHighlightPrimitive } from "./SessionHighlightPrimitive";
import { TradeHighlightPrimitive } from "./TradeHighlightPrimitive";

const INCREMENTAL_STYLES = new Set<ChartStyle>(["candles", "hollow", "bars", "line", "line_markers", "step_line", "area", "baseline", "columns", "high_low"]);
const CORE_INDICATOR_KINDS = new Set(["MA", "EMA", "BOLL", "VWAP", "VOL", "MACD", "RSI", "KDJ", "ATR"]);

const SESSION_BADGE_MAP: Record<string, string> = { overnight: "夜盘", pre: "盘前", regular: "盘中", post: "盘后", maintenance: "维护", closed: "休市", "24x7": "7×24", futures: "期货连续" };
const MA_COLORS = ["#f59e0b", "#38bdf8", "#a855f7", "#ec4899"];
const EMA_COLORS = ["#22c55e", "#eab308", "#f97316"];
const toLinePts = (pts: PointValue[]) => pts.map((p) => ({ time: p.time as Time, value: p.value }));

function readTailLegendCols(ind: { id: string; kind: string; visible: boolean }, snap: TailIndicatorSnapshot | null): Array<{ color: string; value: number }> {
  if (!snap || !ind.visible) return [];
  if (ind.kind === "MA") return (snap.ma[ind.id] ?? []).map((pt, i) => ({ color: MA_COLORS[i % MA_COLORS.length], value: pt.value }));
  if (ind.kind === "EMA") return (snap.ema[ind.id] ?? []).map((pt, i) => ({ color: EMA_COLORS[i % EMA_COLORS.length], value: pt.value }));
  if (ind.kind === "BOLL") {
    const b = snap.boll[ind.id];
    return b ? [{ color: "#06b6d4", value: b.upper.value }, { color: "#f59e0b", value: b.middle.value }, { color: "#06b6d4", value: b.lower.value }] : [];
  }
  if (ind.kind === "VWAP") {
    const pt = snap.vwap[ind.id];
    return pt ? [{ color: "#eab308", value: pt.value }] : [];
  }
  if (ind.kind === "MACD") {
    const m = snap.macd[ind.id];
    return m ? [{ color: "#38bdf8", value: m.dif.value }, { color: "#f59e0b", value: m.dea.value }, { color: "#26a69a", value: m.hist.value }] : [];
  }
  if (ind.kind === "RSI") {
    const pt = snap.rsi[ind.id];
    return pt ? [{ color: "#a855f7", value: pt.value }] : [];
  }
  if (ind.kind === "KDJ") {
    const k = snap.kdj[ind.id];
    return k ? [{ color: "#facc15", value: k.k.value }, { color: "#38bdf8", value: k.d.value }, { color: "#ec4899", value: k.j.value }] : [];
  }
  if (ind.kind === "ATR") {
    const pt = snap.atr[ind.id];
    return pt ? [{ color: "#f97316", value: pt.value }] : [];
  }
  return [];
}

function buildStructKey(
  p: { symbol: string; interval: string; chartStyle: string; upColor: string; downColor: string; splitMode: string; isPaneActive: boolean; replayCutoff: number | null; firstTs: number | null },
  indicators: Array<{ id: string; kind: string; pane: string; visible: boolean; params: Record<string, number> }>,
  scripts: Array<{ id: string; visible: boolean; plots: Array<{ pane?: string; style?: string; color?: string; lineWidth?: number; lineStyle?: string; display?: string; data: unknown[] }>; barcolors: unknown[] }>,
  vis: { indicators: boolean; drawings: boolean; scriptsAndPositions: boolean },
  cmp: Array<{ symbol: string; color: string; bars: unknown[] }>
): string {
  const indStr = indicators.map((i) => `${i.id}:${i.kind}:${i.pane}:${i.visible ? 1 : 0}:${Object.values(i.params).join(",")}`).join(";");
  const scStr = scripts.map((s) => `${s.id}:${s.visible ? 1 : 0}:${s.barcolors.length > 0 ? 1 : 0}:${s.plots.map((pt) => `${pt.pane ?? "main"}-${pt.style ?? "line"}-${pt.color ?? ""}-${pt.lineWidth ?? 2}-${pt.lineStyle ?? "solid"}-${pt.display ?? ""}-${pt.data.length > 0 ? 1 : 0}`).join(",")}`).join(";");
  const cmpStr = cmp.map((c) => `${c.symbol}:${c.color}:${c.bars.length}`).join(";");
  return `${p.symbol}|${p.interval}|${p.chartStyle}|${p.upColor}|${p.downColor}|${p.splitMode}|${p.isPaneActive ? 1 : 0}|${p.replayCutoff ?? ""}|${p.firstTs ?? ""}|${vis.indicators ? 1 : 0}${vis.drawings ? 1 : 0}${vis.scriptsAndPositions ? 1 : 0}|${indStr}|${scStr}|${cmpStr}`;
}

const buildPineRevKey = (scripts: Array<{ id: string; visible: boolean; revision?: number }>) =>
  scripts.map((s) => `${s.id}:${s.visible ? 1 : 0}:${s.revision ?? 0}`).join(";");

function downloadPng(canvas: HTMLCanvasElement, name: string) {
  const link = document.createElement("a"); link.download = name; link.href = canvas.toDataURL("image/png"); link.click();
}

export function ChartContainer({ paneId }: { paneId: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null), chartRef = useRef<IChartApi | null>(null);
  const mainSeriesRef = useRef<ISeriesApi<SeriesType, Time> | null>(null), markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const extraSeriesRef = useRef<Array<ISeriesApi<SeriesType, Time>>>([]);
  const sessionPrimRef = useRef(new SessionHighlightPrimitive()), stylePrimRef = useRef(new ChartStylePrimitive());
  const drawingPrimRef = useRef(new DrawingPrimitive()), pinePrimRef = useRef(new PineDrawingPrimitive());
  const tradeHighlightPrimRef = useRef(new TradeHighlightPrimitive());
  const draftPointsRef = useRef<DrawingPoint[]>([]), measurePointsRef = useRef<DrawingPoint[]>([]), activePointersRef = useRef<Set<number>>(new Set());
  const pointerInsideRef = useRef(false);
  const draggingRef = useRef<{ id: string; pointerId: number; anchorIndex: number | null; startPoint: DrawingPoint; origPoints: DrawingPoint[] } | null>(null);
  const freehandRef = useRef<{ pointerId: number; tool: "brush" | "highlighter"; points: DrawingPoint[]; lastX: number; lastY: number } | null>(null);
  const zoomBoxRef = useRef<{ pointerId: number; startPt: DrawingPoint; curPt: DrawingPoint } | null>(null);
  const paperPriceLinesRef = useRef<IPriceLine[]>([]), lastScreenshotIdRef = useRef(0), lastFocusRangeIdRef = useRef(0), seriesStructKeyRef = useRef("");
  const lastBarCountRef = useRef(0), lastBarTsRef = useRef<number | null>(null), prevHistoryKeyRef = useRef(""), prevFirstTsRef = useRef<number | null>(null), prevTotalCountRef = useRef(0), olderLoadAtRef = useRef(0);
  const indSessionRef = useRef<IncrementalIndicatorSession | null>(null), tailUpdatersRef = useRef<Array<(snap: TailIndicatorSnapshot, lastBar: Bar, currentBars: Bar[]) => void>>([]);
  const tailSnapRef = useRef<TailIndicatorSnapshot | null>(null);
  const barMapRef = useRef<Map<number, Bar>>(new Map()), barMapMetaRef = useRef<{ len: number; firstTs: number; lastTs: number }>({ len: 0, firstTs: 0, lastTs: 0 });
  const pinePlotEntriesRef = useRef<Array<{ scriptId: string; plotIdx: number; style: string; series: ISeriesApi<SeriesType, Time> }>>([]), pineRevKeyRef = useRef("");

  const tabHidden = useTabHidden();
  const pane = useAppStore((s) => s.panes.find((p) => p.id === paneId) ?? s.panes[0]);
  const liveQuote = useAppStore((s) => s.quotes[pane.symbol]);
  const {
    activePaneId, splitMode, syncOptions, timezone, theme, colorScheme, showSessionHighlight, activeTool, magnetMode, stayInDrawingMode,
    allDrawingsLocked, allDrawingsVisible, visibilityLayers, selectedDrawingId, showEventMarkers, eventsBySymbol, replay, mountedScripts,
    chartSettings, compareSymbols, paperSnapshot, screenshotRequest, chartFocusRangeRequest, focusedTrade, heatmapFullscreen, quantFullscreen, ggFullscreen, removeCompareSymbol, placePaperOrder, closePaperPosition, showToast,
    toggleMountedScriptVisible, unmountScript, setEditingInputsScriptId, importPineFromFile, setActivePane, setActiveTool, setSelectedDrawingId,
    addDrawing, updateDrawing, enterReplayAtIndex, exitReplay, loadOlderPaneBars, toggleIndicator, removeIndicator, setIndicatorModalOpen,
  } = useAppStore(useShallow((s) => ({
    activePaneId: s.activePaneId, splitMode: s.splitMode, syncOptions: s.syncOptions, timezone: s.timezone, theme: s.theme, colorScheme: s.colorScheme,
    showSessionHighlight: s.showSessionHighlight, activeTool: s.activeTool, magnetMode: s.magnetMode, stayInDrawingMode: s.stayInDrawingMode,
    allDrawingsLocked: s.allDrawingsLocked, allDrawingsVisible: s.allDrawingsVisible, visibilityLayers: s.visibilityLayers, selectedDrawingId: s.selectedDrawingId,
    showEventMarkers: s.showEventMarkers, eventsBySymbol: s.eventsBySymbol, replay: s.replay, mountedScripts: s.mountedScripts, chartSettings: s.chartSettings,
    compareSymbols: s.compareSymbols, paperSnapshot: s.paperSnapshot, screenshotRequest: s.screenshotRequest, chartFocusRangeRequest: s.chartFocusRangeRequest, focusedTrade: s.focusedTrade, heatmapFullscreen: s.heatmapFullscreen, quantFullscreen: s.quantFullscreen, ggFullscreen: s.ggFullscreen,
    removeCompareSymbol: s.removeCompareSymbol,
    placePaperOrder: s.placePaperOrder, closePaperPosition: s.closePaperPosition, showToast: s.showToast, toggleMountedScriptVisible: s.toggleMountedScriptVisible,
    unmountScript: s.unmountScript, setEditingInputsScriptId: s.setEditingInputsScriptId, importPineFromFile: s.importPineFromFile, setActivePane: s.setActivePane,
    setActiveTool: s.setActiveTool, setSelectedDrawingId: s.setSelectedDrawingId, addDrawing: s.addDrawing, updateDrawing: s.updateDrawing,
    enterReplayAtIndex: s.enterReplayAtIndex, exitReplay: s.exitReplay, loadOlderPaneBars: s.loadOlderPaneBars,
    toggleIndicator: s.toggleIndicator, removeIndicator: s.removeIndicator, setIndicatorModalOpen: s.setIndicatorModalOpen,
  })));

  const [hoverBar, setHoverBar] = useState<Bar | null>(null), [draftCount, setDraftCount] = useState(0), [fileDropActive, setFileDropActive] = useState(false);
  const [isBoxZoomed, setIsBoxZoomed] = useState(false), [quickQty, setQuickQty] = useState("10"), [countdownText, setCountdownText] = useState<string | null>(null);
  const [legendCollapsed, setLegendCollapsed] = useState(false);

  const isPaneActive = activePaneId === paneId;
  const { symbol, interval, bars: rawBars, barsLoading, loadingOlderBars, hasMoreHistory, barsError, chartStyle, indicators, drawings } = pane;
  const isReplayPane = replay.active && replay.paneId === paneId && replay.cutoffIndex !== null;
  const bars = useMemo(() => (isReplayPane && replay.cutoffIndex !== null ? sliceReplayBars(rawBars, replay.cutoffIndex) : rawBars), [rawBars, isReplayPane, replay.cutoffIndex]);
  const upColor = chartSettings.customUpColor || (colorScheme === "intl" ? "#26a69a" : "#ef5350");
  const downColor = chartSettings.customDownColor || (colorScheme === "intl" ? "#ef5350" : "#26a69a");
  const barMap = useMemo(() => {
    const m = barMapRef.current;
    const prev = barMapMetaRef.current;
    const len = bars.length;
    const firstTs = len > 0 ? bars[0].ts : 0;
    const lastBar = len > 0 ? bars[len - 1] : null;
    const lastTs = lastBar ? lastBar.ts : 0;
    const isIncremental =
      len > 0 &&
      prev.len > 0 &&
      firstTs === prev.firstTs &&
      (len === prev.len || len === prev.len + 1) &&
      lastTs >= prev.lastTs;
    if (isIncremental && lastBar) {
      m.set(lastBar.ts, lastBar);
    } else {
      m.clear();
      for (const b of bars) m.set(b.ts, b);
    }
    barMapMetaRef.current = { len, firstTs, lastTs };
    return m;
  }, [bars]);
  const pfColumns = useMemo(() => (chartStyle === "point_figure" ? toPointFigureColumns(bars) : []), [bars, chartStyle]);
  const kagiPoints = useMemo(() => (chartStyle === "kagi" ? toKagiPoints(bars) : []), [bars, chartStyle]);
  const displayBars = useMemo(() => {
    if (chartStyle === "heikin_ashi") return toHeikinAshi(bars);
    if (chartStyle === "renko") return toRenkoBars(bars);
    if (chartStyle === "line_break") return toLineBreakBars(bars);
    if (chartStyle === "range_bars") return toRangeBars(bars);
    if (chartStyle === "point_figure") return pfColumns;
    return bars;
  }, [bars, chartStyle, pfColumns]);
  const activeMountedScripts = useMemo(
    () => mountedScripts.filter((sc) => !sc.computedSymbol || (sc.computedSymbol === symbol && (!sc.computedInterval || sc.computedInterval === interval))),
    [mountedScripts, symbol, interval]
  );
  const activeScriptIdSet = useMemo(() => new Set(activeMountedScripts.map((sc) => sc.id)), [activeMountedScripts]);
  const barColorMap = useMemo(() => {
    const m = new Map<number, string>();
    if (isPaneActive && visibilityLayers.scriptsAndPositions) for (const sc of activeMountedScripts) if (sc.visible) for (const bc of sc.barcolors) m.set(bc.time, bc.color);
    return m;
  }, [isPaneActive, visibilityLayers.scriptsAndPositions, activeMountedScripts]);

  const liveStateRef = useRef({ barMap, bars, drawings, selectedDrawingId, allDrawingsVisible, activeTool, magnetMode, syncOptions, isPaneActive, isReplayPane, loadingOlderBars: Boolean(loadingOlderBars), hasMoreHistory: hasMoreHistory ?? true });
  liveStateRef.current = { barMap, bars, drawings, selectedDrawingId, allDrawingsVisible, activeTool, magnetMode, syncOptions, isPaneActive, isReplayPane, loadingOlderBars: Boolean(loadingOlderBars), hasMoreHistory: hasMoreHistory ?? true };

  const syncDrawingPrim = (override?: { drawings?: typeof drawings; draftTool?: DrawingTool; draftPoints?: DrawingPoint[]; measurePoints?: DrawingPoint[] }) => {
    const st = liveStateRef.current;
    drawingPrimRef.current.setState({ drawings: override?.drawings ?? st.drawings, bars: st.bars, selectedId: st.selectedDrawingId, allVisible: st.allDrawingsVisible, draftTool: override?.draftTool ?? st.activeTool, draftPoints: override?.draftPoints ?? draftPointsRef.current, measurePoints: override?.measurePoints ?? measurePointsRef.current });
  };

  useEffect(() => { draftPointsRef.current = []; measurePointsRef.current = []; setDraftCount(0); syncDrawingPrim({ draftTool: activeTool, draftPoints: [], measurePoints: [] }); }, [activeTool, paneId]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter" && liveStateRef.current.isPaneActive && liveStateRef.current.activeTool === "path" && draftPointsRef.current.length >= 2) {
        const pts = [...draftPointsRef.current]; draftPointsRef.current = []; setDraftCount(0); void addDrawing(paneId, "path", pts);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [addDrawing, paneId]);

  useEffect(() => {
    const el = containerRef.current; if (!el) return;
    const isDark = theme === "dark";
    const chart = createChart(el, {
      autoSize: true, layout: { background: { type: ColorType.Solid, color: isDark ? "#131722" : "#ffffff" }, textColor: isDark ? "#d1d4dc" : "#131722" },
      grid: { vertLines: { color: isDark ? "rgba(42,46,57,0.55)" : "rgba(224,227,235,0.8)" }, horzLines: { color: isDark ? "rgba(42,46,57,0.55)" : "rgba(224,227,235,0.8)" } },
      crosshair: { mode: CrosshairMode.Normal }, rightPriceScale: { borderColor: isDark ? "#2a2e39" : "#e0e3eb" },
      timeScale: { borderColor: isDark ? "#2a2e39" : "#e0e3eb", timeVisible: true, secondsVisible: false, tickMarkFormatter: (t: Time, tickType: number) => (typeof t === "number" ? formatAxisTickMark(t, timezone, tickType) : String(t)) },
    });
    const resolveTargetPrice = (time: Time): number | null => {
      if (typeof time !== "number") return null;
      const { bars: curBars, barMap: curBarMap } = liveStateRef.current;
      if (curBars.length === 0 || time < curBars[0].ts || time > curBars[curBars.length - 1].ts) return null;
      const exact = curBarMap.get(time);
      if (exact) return exact.close;
      let lo = 0, hi = curBars.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (curBars[mid].ts <= time) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans >= 0 ? curBars[ans].close : null;
    };
    chartRef.current = chart; chartSyncBus.register(paneId, chart, null, resolveTargetPrice);

    const onCrosshairMove = (param: MouseEventParams<Time>) => {
      const st = liveStateRef.current;
      const isUserPointer = Boolean(param.sourceEvent);
      const isOnMainPane = param.paneIndex === undefined || param.paneIndex === 0;
      const targetBar = (typeof param.time === "number" ? st.barMap.get(param.time) : undefined) ?? st.bars[st.bars.length - 1];
      if (isUserPointer || (param.point && pointerInsideRef.current)) {
        if (targetBar) { setHoverBar(targetBar); if (st.isPaneActive) useAppStore.getState().setActiveHoverTs(targetBar.ts); }
      }
      if (st.syncOptions.crosshair && pointerInsideRef.current && isUserPointer) {
        if (param.point && mainSeriesRef.current && param.time !== undefined) {
          const p = isOnMainPane ? mainSeriesRef.current.coordinateToPrice(param.point.y) : (targetBar?.close ?? null);
          if (p !== null) chartSyncBus.broadcastCrosshair(paneId, param.time, p);
        } else if (!param.point) {
          chartSyncBus.broadcastCrosshair(paneId, undefined, undefined);
        }
      }
      if (st.isPaneActive && isOnMainPane && param.point && mainSeriesRef.current) {
        const rawT = chart.timeScale().coordinateToTime(param.point.x), rawP = mainSeriesRef.current.coordinateToPrice(param.point.y);
        if (typeof rawT === "number" && rawP !== null) {
          const snapped = snapToBar(st.bars, rawT, rawP, st.magnetMode, (p) => mainSeriesRef.current?.priceToCoordinate(p) ?? null, param.point.y);
          if (st.activeTool === "measure" && measurePointsRef.current.length === 1) syncDrawingPrim({ measurePoints: [measurePointsRef.current[0], snapped] });
          else if (draftPointsRef.current.length > 0) syncDrawingPrim({ draftPoints: [...draftPointsRef.current, snapped] });
        }
      }
    };
    const onVisibleTimeRange = (range: { from: Time; to: Time } | null) => { if (liveStateRef.current.syncOptions.timeRange) chartSyncBus.broadcastVisibleRange(paneId, range); };
    const onVisibleLogicalRange = (range: { from: number; to: number } | null) => {
      const st = liveStateRef.current;
      if (!range || range.from >= 60 || st.isReplayPane || !st.hasMoreHistory || st.loadingOlderBars || st.bars.length === 0) return;
      const now = Date.now(); if (now - olderLoadAtRef.current < 600) return;
      olderLoadAtRef.current = now; void loadOlderPaneBars(paneId);
    };

    chart.subscribeCrosshairMove(onCrosshairMove);
    chart.timeScale().subscribeVisibleTimeRangeChange(onVisibleTimeRange);
    chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleLogicalRange);
    return () => {
      chart.unsubscribeCrosshairMove(onCrosshairMove); chart.timeScale().unsubscribeVisibleTimeRangeChange(onVisibleTimeRange); chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleLogicalRange);
      chartSyncBus.unregister(paneId); chart.remove(); chartRef.current = null; mainSeriesRef.current = null; extraSeriesRef.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId]);

  useEffect(() => {
    const chart = chartRef.current; if (!chart) return;
    const isDark = theme === "dark", gridColor = isDark ? "rgba(42,46,57,0.55)" : "rgba(224,227,235,0.8)";
    const scaleMode = chartSettings.priceScaleMode === "logarithmic" ? PriceScaleMode.Logarithmic : chartSettings.priceScaleMode === "percentage" ? PriceScaleMode.Percentage : PriceScaleMode.Normal;
    const crossLineStyle = chartSettings.crosshairStyle === "solid" ? LineStyle.Solid : LineStyle.Dashed;
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: isDark ? "#131722" : "#ffffff" }, textColor: isDark ? "#d1d4dc" : "#131722" },
      grid: { vertLines: { color: gridColor, visible: chartSettings.gridMode === "both" }, horzLines: { color: gridColor, visible: chartSettings.gridMode !== "none" } },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { style: crossLineStyle }, horzLine: { style: crossLineStyle } },
      rightPriceScale: { borderColor: isDark ? "#2a2e39" : "#e0e3eb", mode: scaleMode, invertScale: chartSettings.invertScale },
      timeScale: { borderColor: isDark ? "#2a2e39" : "#e0e3eb", timeVisible: !["1d", "1wk", "1mo"].includes(interval), tickMarkFormatter: (t: Time, tickType: number) => (typeof t === "number" ? formatAxisTickMark(t, timezone, tickType) : String(t)) },
      localization: { timeFormatter: (t: Time) => (typeof t === "number" ? formatUnixTime(t, timezone, true) : String(t)) },
    });
  }, [theme, timezone, interval, chartSettings]);

  useEffect(() => {
    if (!isPaneActive || !chartSettings.showBarCountdown || tabHidden || heatmapFullscreen || quantFullscreen || ggFullscreen) {
      if (!chartSettings.showBarCountdown || !isPaneActive) setCountdownText(null);
      return;
    }
    const tick = () => setCountdownText(computeBarCountdown(interval, Date.now()));
    tick(); const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isPaneActive, interval, chartSettings.showBarCountdown, tabHidden, heatmapFullscreen, quantFullscreen, ggFullscreen]);

  useEffect(() => {
    if (!isPaneActive || !screenshotRequest || screenshotRequest.id === lastScreenshotIdRef.current) return;
    lastScreenshotIdRef.current = screenshotRequest.id;
    const chart = chartRef.current; if (!chart) return;
    try {
      const raw = chart.takeScreenshot(), out = document.createElement("canvas"), headerH = 38;
      out.width = raw.width; out.height = raw.height + headerH;
      const c2d = out.getContext("2d"); if (!c2d) return;
      c2d.fillStyle = theme === "dark" ? "#131722" : "#ffffff"; c2d.fillRect(0, 0, out.width, out.height);
      c2d.fillStyle = theme === "dark" ? "#1e222d" : "#f1f5f9"; c2d.fillRect(0, 0, out.width, headerH);
      c2d.fillStyle = theme === "dark" ? "#e2e8f0" : "#0f172a"; c2d.font = "bold 14px -apple-system, BlinkMacSystemFont, sans-serif";
      c2d.fillText(`OpenTradeView · ${symbol} (${interval})  最新 ${bars.length > 0 ? formatPrice(bars[bars.length - 1].close) : "--"}`, 14, 24);
      c2d.fillStyle = "#64748b"; c2d.font = "12px ui-monospace, SFMono-Regular, monospace"; c2d.fillText(new Date().toLocaleString("zh-CN"), Math.max(16, out.width - 185), 23);
      c2d.drawImage(raw, 0, headerH);
      const fname = `openview_${symbol}_${interval}_${Date.now()}.png`;
      if (screenshotRequest.mode === "copy" && navigator.clipboard && typeof ClipboardItem !== "undefined") {
        out.toBlob(async (blob) => {
          if (!blob) return;
          try { await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]); showToast("图表高清快照已复制到剪贴板"); }
          catch { downloadPng(out, fname); showToast("剪贴板受限，已自动下载 PNG 截图"); }
        }, "image/png");
      } else { downloadPng(out, fname); showToast("已导出高清 PNG 截图"); }
    } catch { showToast("图表截图导出失败"); }
  }, [isPaneActive, screenshotRequest, symbol, interval, bars, theme, showToast]);

  useEffect(() => {
    if (!isPaneActive || !chartFocusRangeRequest || chartFocusRangeRequest.id === lastFocusRangeIdRef.current || bars.length === 0) return;
    if (chartFocusRangeRequest.symbol && chartFocusRangeRequest.symbol !== symbol) return;
    if (chartFocusRangeRequest.interval && chartFocusRangeRequest.interval !== interval) return;
    const chart = chartRef.current; if (!chart) return;
    const range = computeTradeFocusLogicalRange(bars, chartFocusRangeRequest.startTs, chartFocusRangeRequest.endTs);
    if (!range) return;
    lastFocusRangeIdRef.current = chartFocusRangeRequest.id;
    try {
      chart.timeScale().setVisibleLogicalRange(range);
      chart.priceScale("right").applyOptions({ autoScale: true });
    } catch { /* ignore */ }
  }, [isPaneActive, chartFocusRangeRequest, symbol, interval, bars]);

  useEffect(() => {
    const chart = chartRef.current; if (!chart) return;
    const prevLogicalRange = chart.timeScale().getVisibleLogicalRange(), historyKey = `${symbol}:${interval}`;
    const isPrepended = prevHistoryKeyRef.current === historyKey && prevFirstTsRef.current !== null && bars.length > prevTotalCountRef.current && bars.length > 0 && bars[0].ts < prevFirstTsRef.current;
    const prependedCount = isPrepended ? bars.length - prevTotalCountRef.current : 0;
    const structKey = buildStructKey({ symbol, interval, chartStyle, upColor, downColor, splitMode, isPaneActive, replayCutoff: isReplayPane ? replay.cutoffIndex : null, firstTs: bars[0]?.ts ?? null }, indicators, activeMountedScripts, visibilityLayers, compareSymbols);
    const pineRevKey = buildPineRevKey(activeMountedScripts);
    const prevCount = lastBarCountRef.current, prevLastTs = lastBarTsRef.current, lastBar = bars[bars.length - 1] ?? null, lastDisplay = displayBars[displayBars.length - 1] ?? null;

    if (mainSeriesRef.current && indSessionRef.current && seriesStructKeyRef.current === structKey && INCREMENTAL_STYLES.has(chartStyle) && lastBar && lastDisplay && prevCount > 0 && prevLastTs !== null && (bars.length === prevCount || bars.length === prevCount + 1) && lastBar.ts >= prevLastTs) {
      try {
        const ms = mainSeriesRef.current;
        if (chartStyle === "line" || chartStyle === "line_markers" || chartStyle === "step_line" || chartStyle === "area" || chartStyle === "baseline") {
          (ms as ISeriesApi<"Line" | "Area" | "Baseline", Time>).update({ time: lastDisplay.ts as Time, value: lastDisplay.close });
        } else if (chartStyle === "columns") {
          (ms as ISeriesApi<"Histogram", Time>).update({ time: lastDisplay.ts as Time, value: lastDisplay.close, color: lastDisplay.close >= lastDisplay.open ? upColor : downColor });
        } else if (chartStyle === "bars") {
          (ms as ISeriesApi<"Bar", Time>).update({ time: lastDisplay.ts as Time, open: lastDisplay.open, high: lastDisplay.high, low: lastDisplay.low, close: lastDisplay.close });
        } else if (chartStyle === "high_low") {
          (ms as ISeriesApi<"Candlestick", Time>).update({ time: lastDisplay.ts as Time, open: lastDisplay.low, high: lastDisplay.high, low: lastDisplay.low, close: lastDisplay.high });
        } else {
          const ov = barColorMap.get(lastDisplay.ts), isHollow = chartStyle === "hollow";
          (ms as ISeriesApi<"Candlestick", Time>).update({ time: lastDisplay.ts as Time, open: lastDisplay.open, high: lastDisplay.high, low: lastDisplay.low, close: lastDisplay.close, ...(ov ? { color: isHollow ? "transparent" : ov, borderColor: ov, wickColor: ov } : {}) });
        }
        const snap = indSessionRef.current.updateTail(lastBar);
        tailSnapRef.current = snap;
        for (const fn of tailUpdatersRef.current) fn(snap, lastBar, bars);
        if (pineRevKey !== pineRevKeyRef.current && isPaneActive && visibilityLayers.scriptsAndPositions && bars.length > 0) {
          const firstTs = bars[0].ts, lastTs = lastBar.ts;
          const scriptMap = new Map(activeMountedScripts.map((s) => [s.id, s]));
          for (const entry of pinePlotEntriesRef.current) {
            const plt = scriptMap.get(entry.scriptId)?.plots[entry.plotIdx];
            if (!plt) continue;
            const filtered = plt.data.filter((pt) => pt.time >= firstTs && pt.time <= lastTs);
            if (!filtered.length) continue;
            const lastPt = filtered[filtered.length - 1], showLast = Boolean(lastPt && lastPt.time === lastTs && lastPt.value !== null);
            entry.series.applyOptions({ lastValueVisible: showLast });
            entry.series.setData(toPineSeriesPoints(entry.style, filtered));
          }
          pineRevKeyRef.current = pineRevKey;
        }
        lastBarCountRef.current = bars.length; lastBarTsRef.current = lastBar.ts; prevHistoryKeyRef.current = historyKey; prevFirstTsRef.current = bars[0]?.ts ?? null; prevTotalCountRef.current = bars.length;
        setHoverBar((prev) => (!prev || prev.ts === prevLastTs || prev.ts === lastBar.ts ? lastBar : prev));
        return;
      } catch { /* fallback full rebuild */ }
    }

    for (const s of extraSeriesRef.current) { try { chart.removeSeries(s); } catch { /* ignore */ } }
    extraSeriesRef.current = []; tailUpdatersRef.current = [];
    if (mainSeriesRef.current) {
      paperPriceLinesRef.current = [];
      try { markersPluginRef.current?.detach(); } catch { /* ignore */ }
      markersPluginRef.current = null;
      try { mainSeriesRef.current.detachPrimitive(sessionPrimRef.current); mainSeriesRef.current.detachPrimitive(stylePrimRef.current); mainSeriesRef.current.detachPrimitive(drawingPrimRef.current); mainSeriesRef.current.detachPrimitive(pinePrimRef.current); mainSeriesRef.current.detachPrimitive(tradeHighlightPrimRef.current); chart.removeSeries(mainSeriesRef.current); } catch { /* ignore */ }
      mainSeriesRef.current = null;
    }

    let mainSeries: ISeriesApi<SeriesType, Time>;
    if (chartStyle === "bars") {
      mainSeries = chart.addSeries(BarSeries, { upColor, downColor }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, open: b.open, high: b.high, low: b.low, close: b.close })));
    } else if (chartStyle === "line" || chartStyle === "line_markers" || chartStyle === "step_line" || chartStyle === "hlc_area" || chartStyle === "kagi") {
      mainSeries = chart.addSeries(LineSeries, {
        color: chartStyle === "hlc_area" ? "#94a3b8" : "#2962ff",
        lineWidth: 2,
        lineType: chartStyle === "step_line" || chartStyle === "kagi" ? LineType.WithSteps : LineType.Simple,
        pointMarkersVisible: chartStyle === "line_markers",
        pointMarkersRadius: 3,
      }, 0);
      if (chartStyle === "kagi") {
        mainSeries.setData(kagiPoints.map((pt) => ({ time: pt.time as Time, value: pt.value, color: pt.yang ? upColor : downColor })));
      } else {
        mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, value: b.close })));
      }
    } else if (chartStyle === "area") {
      mainSeries = chart.addSeries(AreaSeries, { lineColor: "#2962ff", topColor: "rgba(41,98,255,0.35)", bottomColor: "rgba(41,98,255,0.02)", lineWidth: 2 }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, value: b.close })));
    } else if (chartStyle === "baseline") {
      const basePrice = displayBars.length ? displayBars[Math.floor(displayBars.length / 2)].close : 0;
      mainSeries = chart.addSeries(BaselineSeries, { baseValue: { type: "price", price: basePrice }, topLineColor: upColor, bottomLineColor: downColor, lineWidth: 2 }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, value: b.close })));
    } else if (chartStyle === "columns") {
      mainSeries = chart.addSeries(HistogramSeries, { priceLineVisible: false }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, value: b.close, color: b.close >= b.open ? upColor : downColor })));
    } else if (chartStyle === "high_low") {
      mainSeries = chart.addSeries(CandlestickSeries, { upColor: "#38bdf866", downColor: "#38bdf866", borderUpColor: "#38bdf8", borderDownColor: "#38bdf8", wickVisible: false }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, open: b.low, high: b.high, low: b.low, close: b.high })));
    } else if (chartStyle === "point_figure") {
      mainSeries = chart.addSeries(CandlestickSeries, { upColor: "transparent", downColor: "transparent", borderVisible: false, wickVisible: false }, 0);
      mainSeries.setData(displayBars.map((b) => ({ time: b.ts as Time, open: b.open, high: b.high, low: b.low, close: b.close })));
    } else if (chartStyle === "volume_candles") {
      const avgV = displayBars.length ? displayBars.slice(-50).reduce((a, b) => a + Math.max(0, b.volume), 0) / Math.min(50, displayBars.length) : 1;
      mainSeries = chart.addSeries(CandlestickSeries, { upColor, downColor, borderUpColor: upColor, borderDownColor: downColor, wickUpColor: upColor, wickDownColor: downColor }, 0);
      mainSeries.setData(displayBars.map((b) => {
        const strong = b.volume >= Math.max(1, avgV * 1.15);
        const baseC = b.close >= b.open ? upColor : downColor;
        const c = strong ? baseC : `${baseC}55`;
        return { time: b.ts as Time, open: b.open, high: b.high, low: b.low, close: b.close, color: c, borderColor: baseC, wickColor: baseC };
      }));
    } else {
      const isHollow = chartStyle === "hollow";
      mainSeries = chart.addSeries(CandlestickSeries, { upColor: isHollow ? "transparent" : upColor, downColor, borderUpColor: upColor, borderDownColor: downColor, wickUpColor: upColor, wickDownColor: downColor }, 0);
      mainSeries.setData(displayBars.map((b) => { const ov = barColorMap.get(b.ts); return { time: b.ts as Time, open: b.open, high: b.high, low: b.low, close: b.close, ...(ov ? { color: isHollow ? "transparent" : ov, borderColor: ov, wickColor: ov } : {}) }; }));
    }

    mainSeries.attachPrimitive(sessionPrimRef.current); mainSeries.attachPrimitive(stylePrimRef.current); mainSeries.attachPrimitive(drawingPrimRef.current); mainSeries.attachPrimitive(pinePrimRef.current); mainSeries.attachPrimitive(tradeHighlightPrimRef.current);
    markersPluginRef.current = createSeriesMarkers(mainSeries, []); mainSeriesRef.current = mainSeries; chartSyncBus.updateSeries(paneId, mainSeries);
    sessionPrimRef.current.setData(bars, showSessionHighlight);
    stylePrimRef.current.setData({ style: chartStyle, bars, pfColumns, upColor, downColor });
    syncDrawingPrim();

    const added: Array<ISeriesApi<SeriesType, Time>> = [], updaters: Array<(snap: TailIndicatorSnapshot, lastBar: Bar, currentBars: Bar[]) => void> = [];
    const pineEntries: Array<{ scriptId: string; plotIdx: number; style: string; series: ISeriesApi<SeriesType, Time> }> = [];
    const visibleIndicators = visibilityLayers.indicators ? indicators.filter((i) => i.visible) : [];
    indSessionRef.current = new IncrementalIndicatorSession(bars, visibleIndicators);
    tailSnapRef.current = bars.length > 0 ? indSessionRef.current.updateTail(bars[bars.length - 1]) : null;
    const addLine = (pi: number, color: string, data: PointValue[], lw = 1) => { const s = chart.addSeries(LineSeries, { color, lineWidth: lw as 1 | 2, priceLineVisible: false }, pi); s.setData(toLinePts(data)); added.push(s); return s; };

    for (const ind of visibleIndicators.filter((i) => i.pane === "main")) {
      if (ind.kind === "MA" || ind.kind === "EMA") {
        const isMa = ind.kind === "MA", palette = isMa ? MA_COLORS : EMA_COLORS;
        const sl = Object.values(ind.params).map((p, idx) => addLine(0, palette[idx % palette.length], isMa ? calcSMA(bars, p) : calcEMA(bars, p)));
        updaters.push((snap) => (isMa ? snap.ma[ind.id] : snap.ema[ind.id])?.forEach((pt, idx) => { if (Number.isFinite(pt.value)) sl[idx]?.update({ time: pt.time as Time, value: pt.value }); }));
      } else if (ind.kind === "BOLL") {
        const boll = calcBollinger(bars, ind.params.period ?? 20, ind.params.mult ?? 2), sU = addLine(0, "#06b6d4", boll.upper), sM = addLine(0, "#f59e0b", boll.middle), sL = addLine(0, "#06b6d4", boll.lower);
        updaters.push((snap) => { const b = snap.boll[ind.id]; if (b) { sU.update({ time: b.upper.time as Time, value: b.upper.value }); sM.update({ time: b.middle.time as Time, value: b.middle.value }); sL.update({ time: b.lower.time as Time, value: b.lower.value }); } });
      } else if (ind.kind === "VWAP") {
        const s = addLine(0, "#eab308", calcVWAP(bars), 2);
        updaters.push((snap) => { const pt = snap.vwap[ind.id]; if (pt) s.update({ time: pt.time as Time, value: pt.value }); });
      } else if (!CORE_INDICATOR_KINDS.has(ind.kind)) {
        const extSeries: Array<ISeriesApi<SeriesType, Time>> = [];
        for (const out of computeIndicatorOutputs(ind, bars, upColor, downColor)) {
          if (!out.data.length) continue;
          const s = chart.addSeries(LineSeries, {
            color: out.color, lineWidth: (out.lineWidth ?? 1) as 1 | 2, priceLineVisible: false,
            lineType: out.style === "stepline" ? LineType.WithSteps : LineType.Simple,
            lineVisible: out.style !== "dots", pointMarkersVisible: out.style === "dots", pointMarkersRadius: 2,
          }, 0);
          s.setData(out.data.map((pt) => ({ time: pt.time as Time, value: pt.value, ...(pt.color ? { color: pt.color } : {}) })));
          added.push(s); extSeries.push(s);
        }
        if (extSeries.length) {
          updaters.push((_, __, currentBars) => {
            const outs = computeIndicatorOutputs(ind, currentBars, upColor, downColor);
            for (let oi = 0; oi < extSeries.length; oi++) {
              const o = outs[oi];
              if (o?.data.length) extSeries[oi].setData(o.data.map((pt) => ({ time: pt.time as Time, value: pt.value, ...(pt.color ? { color: pt.color } : {}) })));
            }
          });
        }
      }
    }

    let nextPane = 1; const subHeight = splitMode === "1" ? 110 : 72;
    for (const ind of visibleIndicators.filter((i) => i.pane === "sub")) {
      const pi = nextPane++;
      if (ind.kind === "VOL") {
        const s = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false }, pi);
        const mk = (b: Bar) => isVolumeUnavailable(b) ? { time: b.ts as Time } : { time: b.ts as Time, value: b.volume, color: b.close >= b.open ? `${upColor}99` : `${downColor}99` };
        s.setData(bars.map(mk)); added.push(s); updaters.push((_, lb) => s.update(mk(lb)));
      } else if (ind.kind === "MACD") {
        const macd = calcMACD(bars, ind.params.fast ?? 12, ind.params.slow ?? 26, ind.params.signal ?? 9), hist = chart.addSeries(HistogramSeries, { priceLineVisible: false }, pi);
        hist.setData(macd.hist.map((pt) => ({ time: pt.time as Time, value: pt.value, color: pt.value >= 0 ? `${upColor}aa` : `${downColor}aa` }))); added.push(hist);
        const dif = addLine(pi, "#38bdf8", macd.dif), dea = addLine(pi, "#f59e0b", macd.dea);
        updaters.push((snap) => { const m = snap.macd[ind.id]; if (m) { hist.update({ time: m.hist.time as Time, value: m.hist.value, color: m.hist.value >= 0 ? `${upColor}aa` : `${downColor}aa` }); dif.update({ time: m.dif.time as Time, value: m.dif.value }); dea.update({ time: m.dea.time as Time, value: m.dea.value }); } });
      } else if (ind.kind === "RSI") {
        const s = addLine(pi, "#a855f7", calcRSI(bars, ind.params.period ?? 14), 2); updaters.push((snap) => { const pt = snap.rsi[ind.id]; if (pt) s.update({ time: pt.time as Time, value: pt.value }); });
      } else if (ind.kind === "KDJ") {
        const kdj = calcKDJ(bars, ind.params.n ?? 9, ind.params.m1 ?? 3, ind.params.m2 ?? 3), sk = addLine(pi, "#facc15", kdj.k), sd = addLine(pi, "#38bdf8", kdj.d), sj = addLine(pi, "#ec4899", kdj.j);
        updaters.push((snap) => { const k = snap.kdj[ind.id]; if (k) { sk.update({ time: k.k.time as Time, value: k.k.value }); sd.update({ time: k.d.time as Time, value: k.d.value }); sj.update({ time: k.j.time as Time, value: k.j.value }); } });
      } else if (ind.kind === "ATR") {
        const s = addLine(pi, "#f97316", calcATR(bars, ind.params.period ?? 14), 2); updaters.push((snap) => { const pt = snap.atr[ind.id]; if (pt) s.update({ time: pt.time as Time, value: pt.value }); });
      } else if (!CORE_INDICATOR_KINDS.has(ind.kind)) {
        const extSeries: Array<ISeriesApi<SeriesType, Time>> = [];
        for (const out of computeIndicatorOutputs(ind, bars, upColor, downColor)) {
          if (!out.data.length) continue;
          const s = out.style === "histogram"
            ? chart.addSeries(HistogramSeries, { color: out.color, priceLineVisible: false }, pi)
            : chart.addSeries(LineSeries, {
                color: out.color, lineWidth: (out.lineWidth ?? 1) as 1 | 2, priceLineVisible: false,
                lineType: out.style === "stepline" ? LineType.WithSteps : LineType.Simple,
                lineVisible: out.style !== "dots", pointMarkersVisible: out.style === "dots", pointMarkersRadius: 2,
              }, pi);
          s.setData(out.data.map((pt) => ({ time: pt.time as Time, value: pt.value, ...(pt.color ? { color: pt.color } : {}) })));
          added.push(s); extSeries.push(s);
        }
        if (extSeries.length) {
          updaters.push((_, __, currentBars) => {
            const outs = computeIndicatorOutputs(ind, currentBars, upColor, downColor);
            for (let oi = 0; oi < extSeries.length; oi++) {
              const o = outs[oi];
              if (o?.data.length) extSeries[oi].setData(o.data.map((pt) => ({ time: pt.time as Time, value: pt.value, ...(pt.color ? { color: pt.color } : {}) })));
            }
          });
        }
      }
      chart.panes()[pi]?.setHeight(subHeight);
    }

    if (isPaneActive && visibilityLayers.scriptsAndPositions && bars.length > 0) {
      const firstTs = bars[0].ts, lastTs = bars[bars.length - 1].ts;
      for (const sc of activeMountedScripts) {
        if (!sc.visible) continue;
        let scriptSubPaneIdx: number | null = null;
        for (const [plotIdx, plt] of sc.plots.entries()) {
          if (plt.display === "data_window" || plt.display === "none") continue;
          const filtered = plt.data.filter((pt) => pt.time >= firstTs && pt.time <= lastTs); if (!filtered.length) continue;
          const targetPane = plt.pane === "sub" ? (scriptSubPaneIdx ??= nextPane++) : 0, lastPt = filtered[filtered.length - 1], showLast = Boolean(lastPt && lastPt.time === lastTs && lastPt.value !== null), col = plt.color || "#38bdf8";
          let s: ISeriesApi<SeriesType, Time>;
          if (plt.style === "histogram" || plt.style === "columns") {
            s = chart.addSeries(HistogramSeries, { color: col, priceLineVisible: false, lastValueVisible: showLast }, targetPane);
          } else if (plt.style === "area") {
            s = chart.addSeries(AreaSeries, { lineColor: col, topColor: `${col}44`, bottomColor: `${col}05`, lineWidth: (plt.lineWidth ?? 2) as 1 | 2 | 3 | 4, priceLineVisible: false, lastValueVisible: showLast }, targetPane);
          } else {
            const ls = plt.lineStyle === "dashed" ? LineStyle.Dashed : plt.lineStyle === "dotted" ? LineStyle.Dotted : LineStyle.Solid, lw = Math.min(4, Math.max(1, plt.lineWidth ?? 2)) as 1 | 2 | 3 | 4;
            const isPointOnly = plt.style === "circles" || plt.style === "cross";
            s = chart.addSeries(LineSeries, {
              color: col, lineWidth: lw, lineStyle: ls, lineType: plt.style === "stepline" ? LineType.WithSteps : LineType.Simple,
              lineVisible: !isPointOnly, pointMarkersVisible: isPointOnly, pointMarkersRadius: isPointOnly ? Math.max(2, lw + 1) : undefined,
              priceLineVisible: false, lastValueVisible: showLast,
            }, targetPane);
          }
          s.setData(toPineSeriesPoints(plt.style, filtered)); added.push(s); pineEntries.push({ scriptId: sc.id, plotIdx, style: plt.style ?? "line", series: s });
          if (targetPane > 0) chart.panes()[targetPane]?.setHeight(subHeight);
        }
      }
    }

    if (isPaneActive && compareSymbols.length > 0 && bars.length > 0) {
      const firstTs = bars[0].ts, lastTs = bars[bars.length - 1].ts;
      for (const cmp of compareSymbols) {
        const filtered = cmp.bars.filter((b) => b.ts >= firstTs && b.ts <= lastTs);
        if (filtered.length) added.push(addLine(0, cmp.color, filtered.map((b) => ({ time: b.ts, value: b.close })), 2));
      }
    }

    extraSeriesRef.current = added; tailUpdatersRef.current = updaters; seriesStructKeyRef.current = structKey;
    pinePlotEntriesRef.current = pineEntries; pineRevKeyRef.current = pineRevKey;
    const isSameSeriesRebuild = prevHistoryKeyRef.current === historyKey && prevTotalCountRef.current > 0;
    lastBarCountRef.current = bars.length; lastBarTsRef.current = bars[bars.length - 1]?.ts ?? null;
    prevHistoryKeyRef.current = historyKey; prevFirstTsRef.current = bars[0]?.ts ?? null; prevTotalCountRef.current = bars.length;
    if (isPrepended && prependedCount > 0 && prevLogicalRange) chart.timeScale().setVisibleLogicalRange({ from: prevLogicalRange.from + prependedCount, to: prevLogicalRange.to + prependedCount });
    else if (isSameSeriesRebuild && prevLogicalRange) chart.timeScale().setVisibleLogicalRange(prevLogicalRange);
    else setHoverBar(bars[bars.length - 1] ?? null);
    if (!isSameSeriesRebuild && bars.length > 0 && bars.length < 300 && liveStateRef.current.hasMoreHistory && !liveStateRef.current.isReplayPane && !liveStateRef.current.loadingOlderBars) {
      void loadOlderPaneBars(paneId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayBars, bars, chartStyle, indicators, upColor, downColor, splitMode, isPaneActive, activeMountedScripts, visibilityLayers, compareSymbols, barColorMap]);

  useEffect(() => {
    const series = mainSeriesRef.current; if (!series) return;
    for (const pl of paperPriceLinesRef.current) { try { series.removePriceLine(pl); } catch { /* ignore */ } }
    paperPriceLinesRef.current = [];
    if (!isPaneActive || !visibilityLayers.scriptsAndPositions || !paperSnapshot) return;
    const addPL = (price: number, color: string, lineWidth: 1 | 2, lineStyle: LineStyle, title: string) => { paperPriceLinesRef.current.push(series.createPriceLine({ price, color, lineWidth, lineStyle, axisLabelVisible: true, title })); };
    const activePos = paperSnapshot.positions.find((p) => p.symbol === symbol), liveMark = liveQuote?.price ?? bars[bars.length - 1]?.close ?? null;
    if (activePos) {
      const signed = activePos.side === "long" ? activePos.qty : -activePos.qty, pnl = liveMark !== null ? (liveMark - activePos.avg_price) * signed : 0;
      const pnlPct = activePos.avg_price > 0 && liveMark !== null ? (pnl / (activePos.avg_price * activePos.qty)) * 100 : 0;
      addPL(activePos.avg_price, activePos.side === "long" ? "#2962ff" : "#ef5350", 2, LineStyle.Solid, `${activePos.side === "long" ? "持多" : "持空"} ${activePos.qty} (${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)} / ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%)`);
      if (activePos.stop_loss) addPL(activePos.stop_loss, "#ef5350", 1, LineStyle.Dashed, "止损 SL");
      if (activePos.take_profit) addPL(activePos.take_profit, "#26a69a", 1, LineStyle.Dashed, "止盈 TP");
    }
    for (const ord of paperSnapshot.orders) if (ord.symbol === symbol && ord.status === "pending" && ord.limit_price) addPL(ord.limit_price, "#f59e0b", 1, LineStyle.Dotted, `限价${ord.side === "buy" ? "买" : "卖"} ${ord.qty}`);
  }, [isPaneActive, symbol, paperSnapshot, liveQuote, bars, visibilityLayers.scriptsAndPositions, chartStyle, displayBars]);

  useEffect(() => { sessionPrimRef.current.setData(bars, showSessionHighlight); stylePrimRef.current.setData({ style: chartStyle, bars, pfColumns, upColor, downColor }); }, [bars, showSessionHighlight, chartStyle, pfColumns, upColor, downColor]);
  useEffect(() => { pinePrimRef.current.setState(bars, isPaneActive && visibilityLayers.scriptsAndPositions ? activeMountedScripts : []); }, [bars, isPaneActive, activeMountedScripts, visibilityLayers.scriptsAndPositions]);
  useEffect(() => {
    const activeTrade =
      isPaneActive &&
      focusedTrade &&
      (!focusedTrade.symbol || focusedTrade.symbol === symbol) &&
      (!focusedTrade.interval || focusedTrade.interval === interval)
        ? focusedTrade
        : null;
    tradeHighlightPrimRef.current.setData(activeTrade, bars);
  }, [isPaneActive, focusedTrade, symbol, interval, bars]);
  useEffect(() => { syncDrawingPrim(); }, [drawings, bars, selectedDrawingId, allDrawingsVisible, activeTool]);

  useEffect(() => {
    const plugin = markersPluginRef.current; if (!plugin) return;
    if (!bars.length) { plugin.setMarkers([]); return; }
    const markers: SeriesMarker<Time>[] = [], firstTs = bars[0].ts, lastTs = bars[bars.length - 1].ts;
    const findNearest = (target: number, maxDist: number): number | null => {
      let lo = 0, hi = bars.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (bars[mid].ts < target) lo = mid + 1; else hi = mid; }
      const best = lo > 0 && Math.abs(bars[lo - 1].ts - target) < Math.abs(bars[lo].ts - target) ? lo - 1 : lo;
      return Math.abs(bars[best].ts - target) <= maxDist ? bars[best].ts : null;
    };
    if (showEventMarkers) {
      const maxDist = ["1d", "1wk", "1mo"].includes(interval) ? 864000 : 172800, seen = new Set<string>();
      for (const ev of eventsBySymbol[symbol] ?? []) {
        if (ev.ts < firstTs - maxDist || ev.ts > lastTs + maxDist) continue;
        const ts = findNearest(ev.ts, maxDist); if (ts === null) continue;
        const key = `${ts}-${ev.event_type}`; if (seen.has(key)) continue; seen.add(key);
        const cfg = ev.event_type === "E" ? { shape: "circle" as const, color: "#3b82f6", label: "E" } : ev.event_type === "D" ? { shape: "square" as const, color: "#26a69a", label: "D" } : { shape: "arrowUp" as const, color: "#f59e0b", label: "S" };
        markers.push({ time: ts as Time, position: "belowBar", shape: cfg.shape, color: cfg.color, text: ev.value !== null && ev.event_type !== "S" ? `${cfg.label}(${ev.value.toFixed(2)})` : cfg.label });
      }
    }
    if (isReplayPane) {
      for (const tr of replay.account.trades) {
        if (tr.entryTime >= firstTs && tr.entryTime <= lastTs) markers.push({ time: tr.entryTime as Time, position: tr.side === "long" ? "belowBar" : "aboveBar", shape: tr.side === "long" ? "arrowUp" : "arrowDown", color: tr.side === "long" ? "#26a69a" : "#ef5350", text: tr.side === "long" ? "买" : "空" });
        if (tr.exitTime >= firstTs && tr.exitTime <= lastTs) markers.push({ time: tr.exitTime as Time, position: tr.side === "long" ? "aboveBar" : "belowBar", shape: tr.side === "long" ? "arrowDown" : "arrowUp", color: tr.pnl >= 0 ? "#26a69a" : "#f59e0b", text: tr.reason === "tp" ? "止盈" : tr.reason === "sl" ? "止损" : "平" });
      }
      const p = replay.account.position;
      if (p && p.entryTime >= firstTs && p.entryTime <= lastTs) markers.push({ time: p.entryTime as Time, position: p.side === "long" ? "belowBar" : "aboveBar", shape: p.side === "long" ? "arrowUp" : "arrowDown", color: p.side === "long" ? "#26a69a" : "#ef5350", text: p.side === "long" ? "持多" : "持空" });
    }
    if (isPaneActive && visibilityLayers.scriptsAndPositions) {
      for (const sc of activeMountedScripts) if (sc.visible) for (const m of sc.markers) if (m.time >= firstTs && m.time <= lastTs) markers.push({ time: m.time as Time, position: m.position, shape: m.shape, color: m.color, text: m.text });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    plugin.setMarkers(markers);
  }, [bars, symbol, interval, showEventMarkers, eventsBySymbol, isReplayPane, replay.account, isPaneActive, activeMountedScripts, visibilityLayers.scriptsAndPositions]);

  const getChartPoint = (clientX: number, clientY: number): DrawingPoint | null => {
    const chart = chartRef.current, series = mainSeriesRef.current, el = containerRef.current; if (!chart || !series || !el) return null;
    const rect = el.getBoundingClientRect(), x = clientX - rect.left, y = clientY - rect.top;
    const rawT = chart.timeScale().coordinateToTime(x), rawP = series.coordinateToPrice(y);
    if (rawP === null) return null;
    return snapToBar(bars, typeof rawT === "number" ? rawT : (bars[bars.length - 1]?.ts ?? Math.floor(Date.now() / 1000)), rawP, magnetMode, (p) => series.priceToCoordinate(p), y);
  };
  const finishPathDrawing = () => { if (activeTool === "path" && draftPointsRef.current.length >= 2) { const pts = [...draftPointsRef.current]; draftPointsRef.current = []; setDraftCount(0); void addDrawing(paneId, "path", pts); } };
  const capturePointer = (el: HTMLDivElement, pid: number) => { chartRef.current?.applyOptions({ handleScroll: false, handleScale: false }); try { el.setPointerCapture(pid); } catch { /* ignore */ } };
  const releasePointerCap = (el: HTMLDivElement, pid: number) => { chartRef.current?.applyOptions({ handleScroll: true, handleScale: true }); try { if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid); } catch { /* ignore */ } };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    activePointersRef.current.add(e.pointerId);
    if (activePointersRef.current.size > 1) {
      if (draggingRef.current || freehandRef.current || zoomBoxRef.current) { draggingRef.current = null; freehandRef.current = null; zoomBoxRef.current = null; chartRef.current?.applyOptions({ handleScroll: true, handleScale: true }); }
      return;
    }
    setActivePane(paneId);
    const chart = chartRef.current, series = mainSeriesRef.current, el = containerRef.current; if (!chart || !series || !el) return;
    const rect = el.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;

    if (replay.selectingCutPoint && rawBars.length > 0) {
      const clickedT = chart.timeScale().coordinateToTime(x); let idx = Math.floor(rawBars.length / 2);
      if (typeof clickedT === "number") { let best = Infinity; rawBars.forEach((b, i) => { const d = Math.abs(b.ts - clickedT); if (d < best) { best = d; idx = i; } }); }
      enterReplayAtIndex(paneId, Math.max(Math.min(5, rawBars.length - 1), idx)); return;
    }
    if (activeTool === "measure") {
      const pt = getChartPoint(e.clientX, e.clientY); if (!pt) return;
      measurePointsRef.current = measurePointsRef.current.length !== 1 ? [pt] : (setActiveTool("crosshair"), [measurePointsRef.current[0], pt]);
      syncDrawingPrim({ draftTool: "measure", measurePoints: measurePointsRef.current }); return;
    }
    if (activeTool === "zoom_box" || activeTool === "brush" || activeTool === "highlighter") {
      const pt = getChartPoint(e.clientX, e.clientY); if (!pt) return;
      if (activeTool === "zoom_box") zoomBoxRef.current = { pointerId: e.pointerId, startPt: pt, curPt: pt };
      else freehandRef.current = { pointerId: e.pointerId, tool: activeTool, points: [pt], lastX: x, lastY: y };
      capturePointer(e.currentTarget, e.pointerId); syncDrawingPrim({ draftTool: activeTool, draftPoints: activeTool === "zoom_box" ? [pt, pt] : [pt] }); return;
    }
    if (activeTool !== "crosshair") {
      const pt = getChartPoint(e.clientX, e.clientY); if (!pt) return;
      if (activeTool === "long_position" || activeTool === "short_position") {
        const span = bars.length >= 2 ? Math.max(300, (bars[bars.length - 1].ts - bars[0].ts) * 0.08) : 3600, step = Math.max(0.01, pt.price * 0.015), dir = activeTool === "long_position" ? 1 : -1;
        void addDrawing(paneId, activeTool, [pt, { time: Math.round(pt.time + span), price: pt.price + dir * step * 2 }, { time: Math.round(pt.time + span), price: pt.price - dir * step }]); return;
      }
      if (activeTool === "text_note") { void addDrawing(paneId, "text_note", [pt], { color: "#2962ff", lineWidth: 2, text: "重点标注" }); return; }
      if (activeTool === "arrow_up" || activeTool === "arrow_down") { void addDrawing(paneId, activeTool, [pt], { color: activeTool === "arrow_up" ? "#26a69a" : "#ef5350", lineWidth: 2 }); return; }
      const req = getRequiredPoints(activeTool);
      if (req === 1) { void addDrawing(paneId, activeTool as PersistableDrawingTool, [pt]); return; }
      const next = [...draftPointsRef.current, pt];
      if (req > 1 && next.length >= req) { draftPointsRef.current = []; setDraftCount(0); void addDrawing(paneId, activeTool as PersistableDrawingTool, next, activeTool === "callout" ? { color: "#2962ff", lineWidth: 2, text: "重点标注" } : undefined); }
      else { draftPointsRef.current = next; setDraftCount(next.length); syncDrawingPrim({ draftPoints: next }); }
      return;
    }
    measurePointsRef.current = [];
    const hit = drawingPrimRef.current.hitTestDrawing(x, y, e.pointerType === "touch" ? 18 : 8);
    if (!hit) { setSelectedDrawingId(null); return; }
    setSelectedDrawingId(hit.id);
    const target = drawings.find((d) => d.id === hit.id), startPt = getChartPoint(e.clientX, e.clientY);
    if (target && !target.locked && !allDrawingsLocked && startPt) {
      draggingRef.current = { id: hit.id, pointerId: e.pointerId, anchorIndex: hit.anchorIndex, startPoint: startPt, origPoints: target.points.map((p) => ({ ...p })) };
      capturePointer(e.currentTarget, e.pointerId);
    }
  };

  const computeDraggedPoints = (clientX: number, clientY: number): DrawingPoint[] | null => {
    const drag = draggingRef.current, chart = chartRef.current, series = mainSeriesRef.current, el = containerRef.current; if (!drag || !chart || !series || !el) return null;
    const rect = el.getBoundingClientRect(), x = clientX - rect.left, y = clientY - rect.top, rawT = chart.timeScale().coordinateToTime(x), rawP = series.coordinateToPrice(y);
    if (rawP === null) return null;
    if (drag.anchorIndex !== null) {
      const snapped = snapToBar(bars, typeof rawT === "number" ? rawT : drag.origPoints[drag.anchorIndex].time, rawP, magnetMode, (p) => series.priceToCoordinate(p), y);
      return drag.origPoints.map((pt, i) => (i === drag.anchorIndex ? snapped : pt));
    }
    const dt = (typeof rawT === "number" ? rawT : drag.startPoint.time) - drag.startPoint.time, dp = rawP - drag.startPoint.price;
    return drag.origPoints.map((pt) => ({ time: Math.round(pt.time + dt), price: pt.price + dp }));
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = containerRef.current; if (!el || activePointersRef.current.size > 1) return;
    if (zoomBoxRef.current?.pointerId === e.pointerId) { const pt = getChartPoint(e.clientX, e.clientY); if (pt) { zoomBoxRef.current.curPt = pt; syncDrawingPrim({ draftTool: "zoom_box", draftPoints: [zoomBoxRef.current.startPt, pt] }); } return; }
    if (freehandRef.current?.pointerId === e.pointerId) {
      const rect = el.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
      if (Math.hypot(x - freehandRef.current.lastX, y - freehandRef.current.lastY) >= 5) {
        const pt = getChartPoint(e.clientX, e.clientY);
        if (pt) { freehandRef.current.lastX = x; freehandRef.current.lastY = y; freehandRef.current.points.push(pt); syncDrawingPrim({ draftTool: freehandRef.current.tool, draftPoints: freehandRef.current.points }); }
      }
      return;
    }
    const drag = draggingRef.current; if (!drag || drag.pointerId !== e.pointerId) return;
    const nextPoints = computeDraggedPoints(e.clientX, e.clientY);
    if (nextPoints) syncDrawingPrim({ drawings: drawings.map((d) => (d.id === drag.id ? { ...d, points: nextPoints } : d)) });
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    activePointersRef.current.delete(e.pointerId);
    const chart = chartRef.current;
    if (zoomBoxRef.current?.pointerId === e.pointerId) {
      const zb = zoomBoxRef.current; zoomBoxRef.current = null; releasePointerCap(e.currentTarget, e.pointerId); syncDrawingPrim({ draftTool: "crosshair", draftPoints: [] });
      if (commit && chart && bars.length >= 2) {
        const minT = Math.min(zb.startPt.time, zb.curPt.time), maxT = Math.max(zb.startPt.time, zb.curPt.time);
        if (maxT > minT) {
          const from = Math.max(0, bars.findIndex((b) => b.ts >= minT)); let to = -1;
          for (let i = bars.length - 1; i >= 0; i--) if (bars[i].ts <= maxT) { to = i; break; }
          chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, from - 1), to: (to <= from ? Math.min(bars.length - 1, from + 4) : to) + 1 });
          setIsBoxZoomed(true);
        }
        if (!stayInDrawingMode) setActiveTool("crosshair");
      }
      return;
    }
    if (freehandRef.current?.pointerId === e.pointerId) {
      const fh = freehandRef.current; freehandRef.current = null; releasePointerCap(e.currentTarget, e.pointerId); syncDrawingPrim({ draftPoints: [] });
      if (commit && fh.points.length >= 2) void addDrawing(paneId, fh.tool, fh.points, fh.tool === "highlighter" ? { color: "#facc15", lineWidth: 14, lineStyle: "solid" } : { color: "#2962ff", lineWidth: 2, lineStyle: "solid" });
      return;
    }
    const drag = draggingRef.current; if (!drag || drag.pointerId !== e.pointerId || !chart) return;
    draggingRef.current = null; releasePointerCap(e.currentTarget, e.pointerId);
    if (commit) { const np = computeDraggedPoints(e.clientX, e.clientY); if (np) void updateDrawing(drag.id, { points: np }); }
  };

  const changePct = hoverBar && hoverBar.open > 0 ? ((hoverBar.close - hoverBar.open) / hoverBar.open) * 100 : 0;
  const tone = !hoverBar || hoverBar.close >= hoverBar.open ? "text-[#26a69a]" : "text-[#ef5350]";
  const markPrice = liveQuote?.price ?? bars[bars.length - 1]?.close ?? null, requiredPts = getRequiredPoints(activeTool);

  const targetBar = hoverBar ?? bars[bars.length - 1] ?? null;
  const lastBarTs = bars.length > 0 ? bars[bars.length - 1].ts : null;
  const isHoveringHistory = Boolean(targetBar && lastBarTs !== null && targetBar.ts !== lastBarTs);
  const hasExtendedVisible = useMemo(() => indicators.some((i) => i.visible && !CORE_INDICATOR_KINDS.has(i.kind)), [indicators]);

  const legendSeriesCache = useMemo(() => {
    const out = new Map<string, Array<{ color: string; map: Map<number, number> }>>();
    if (!isPaneActive || legendCollapsed || !bars.length || (!isHoveringHistory && !hasExtendedVisible)) return out;
    const toMap = (pts: PointValue[]) => new Map(pts.map((pt) => [pt.time, pt.value]));
    for (const ind of indicators) {
      if (!ind.visible) continue;
      if (!isHoveringHistory && CORE_INDICATOR_KINDS.has(ind.kind)) continue;
      if (ind.kind === "MA") out.set(ind.id, Object.values(ind.params).map((p, i) => ({ color: MA_COLORS[i % MA_COLORS.length], map: toMap(calcSMA(bars, p)) })));
      else if (ind.kind === "EMA") out.set(ind.id, Object.values(ind.params).map((p, i) => ({ color: EMA_COLORS[i % EMA_COLORS.length], map: toMap(calcEMA(bars, p)) })));
      else if (ind.kind === "BOLL") { const b = calcBollinger(bars, ind.params.period ?? 20, ind.params.mult ?? 2); out.set(ind.id, [{ color: "#06b6d4", map: toMap(b.upper) }, { color: "#f59e0b", map: toMap(b.middle) }, { color: "#06b6d4", map: toMap(b.lower) }]); }
      else if (ind.kind === "VWAP") out.set(ind.id, [{ color: "#eab308", map: toMap(calcVWAP(bars)) }]);
      else if (ind.kind === "MACD") { const m = calcMACD(bars, ind.params.fast ?? 12, ind.params.slow ?? 26, ind.params.signal ?? 9); out.set(ind.id, [{ color: "#38bdf8", map: toMap(m.dif) }, { color: "#f59e0b", map: toMap(m.dea) }, { color: "#26a69a", map: toMap(m.hist) }]); }
      else if (ind.kind === "RSI") out.set(ind.id, [{ color: "#a855f7", map: toMap(calcRSI(bars, ind.params.period ?? 14)) }]);
      else if (ind.kind === "KDJ") { const k = calcKDJ(bars, ind.params.n ?? 9, ind.params.m1 ?? 3, ind.params.m2 ?? 3); out.set(ind.id, [{ color: "#facc15", map: toMap(k.k) }, { color: "#38bdf8", map: toMap(k.d) }, { color: "#ec4899", map: toMap(k.j) }]); }
      else if (ind.kind === "ATR") out.set(ind.id, [{ color: "#f97316", map: toMap(calcATR(bars, ind.params.period ?? 14)) }]);
      else if (ind.kind !== "VOL") out.set(ind.id, computeIndicatorOutputs(ind, bars, upColor, downColor).slice(0, 4).map((o) => ({ color: o.color, map: toMap(o.data) })));
    }
    return out;
  }, [isPaneActive, legendCollapsed, isHoveringHistory, hasExtendedVisible, bars, indicators, upColor, downColor]);

  const totalLegendCount = compareSymbols.length + indicators.length + mountedScripts.length;

  return (
    <div
      className={`relative w-full h-full overflow-hidden bg-[var(--tv-bg)] ${activeTool === "brush" || activeTool === "highlighter" || activeTool === "zoom_box" ? "touch-none" : ""} ${splitMode !== "1" && isPaneActive ? "ring-1 ring-inset ring-[var(--tv-accent)]" : ""}`}
      onPointerEnter={() => { pointerInsideRef.current = true; }}
      onPointerLeave={() => { pointerInsideRef.current = false; if (liveStateRef.current.syncOptions.crosshair) chartSyncBus.broadcastCrosshair(paneId, undefined, undefined); }}
      onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={(e) => finishPointer(e, true)} onPointerCancel={(e) => finishPointer(e, false)} onDoubleClick={finishPathDrawing}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setFileDropActive(true); } }} onDragLeave={() => setFileDropActive(false)}
      onDrop={(e) => { setFileDropActive(false); const f = e.dataTransfer.files?.[0]; if (f && /\.(pine|txt|pinescript)$/i.test(f.name)) { e.preventDefault(); void importPineFromFile(f); } }}
    >
      <div className="pointer-events-none absolute top-1.5 left-2 max-w-[calc(100%-5.2rem)] z-20 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs bg-[var(--tv-bg)]/80 backdrop-blur-[2px] px-2 py-0.5 rounded">
        <span className="font-bold text-[var(--tv-text)]">{symbol}</span><span className="text-[var(--tv-text-muted)]">{interval}</span>
        {hoverBar && (
          <>
            <span className="px-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] text-[10px] text-[var(--tv-text-muted)]">{SESSION_BADGE_MAP[hoverBar.session] ?? hoverBar.session}</span>
            {(["开", "高", "低"] as const).map((lbl, idx) => <span key={lbl} className="hidden sm:inline font-mono text-[11px]">{lbl} <span className={tone}>{formatPrice([hoverBar.open, hoverBar.high, hoverBar.low][idx])}</span></span>)}
            <span className="font-mono text-[11px]"><span className="hidden sm:inline">收 </span><span className={tone}>{formatPrice(hoverBar.close)}</span></span>
            <span className={`font-mono text-[11px] ${tone}`}>({changePct >= 0 ? "+" : ""}{changePct.toFixed(2)}%)</span>
            {splitMode === "1" && <span className="hidden sm:inline font-mono text-[11px] text-[var(--tv-text-muted)]">量 {formatBarVolume(hoverBar)}</span>}
          </>
        )}
        {loadingOlderBars && <span className="px-1.5 py-0.2 rounded bg-[#2962ff24] text-[#60a5fa] text-[10px]">加载更早历史...</span>}
      </div>

      {isPaneActive && (
        <div onPointerDown={(e) => e.stopPropagation()} className="pointer-events-none absolute top-7 left-2 max-w-[calc(100%-5.5rem)] z-20 flex flex-col items-start gap-1">
          {chartSettings.showQuickOrderBar && (
            <div className="pointer-events-auto flex items-center gap-1 text-[11px] bg-[var(--tv-bg)]/88 backdrop-blur-[2px] border border-[var(--tv-border)]/80 rounded px-1 py-0.5 shadow-sm">
              {(["sell", "buy"] as const).map((side, i) => (
                <button key={side} type="button" onClick={() => void placePaperOrder({ symbol, side, order_type: "market", qty: Math.max(0.01, Number(quickQty) || 10), reference_price: markPrice ?? undefined })} className={`px-2 py-0.5 rounded ${side === "sell" ? "bg-[#ef5350]" : "bg-[#2962ff]"} text-white font-medium hover:opacity-90 cursor-pointer flex items-center gap-1`} title={side === "sell" ? "按当前市价一键卖出/做空" : "按当前市价一键买入/做多"}>
                  <span className="font-mono">{formatPrice(markPrice)}</span><span className="text-[10px]">{i === 0 ? "卖" : "买"}</span>
                </button>
              ))}
              <input type="number" min="0.01" step="any" value={quickQty} onChange={(e) => setQuickQty(e.target.value)} aria-label="快捷下单数量" className="w-11 text-center font-mono bg-[var(--tv-panel)] border border-[var(--tv-border)] rounded py-0.5 text-[11px] text-[var(--tv-text)] outline-none" />
              {paperSnapshot?.positions.some((p) => p.symbol === symbol) && (
                <button type="button" onClick={() => void closePaperPosition(symbol, markPrice ?? undefined)} className="ml-0.5 px-1.5 py-0.5 rounded border border-[#ef5350]/60 text-[#ef5350] hover:bg-[#ef5350] hover:text-white text-[10px] cursor-pointer" title="一键平掉当前标的持仓">平仓</button>
              )}
            </div>
          )}
          {!legendCollapsed && compareSymbols.length > 0 && (
            <div className="pointer-events-auto flex flex-wrap items-center gap-1">
              {compareSymbols.map((cmp) => (
                <div key={cmp.symbol} className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--tv-bg)]/88 border border-[var(--tv-border)] text-[11px]">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: cmp.color }} /><span className="font-medium">{cmp.symbol}</span>
                  <button type="button" onClick={() => removeCompareSymbol(cmp.symbol)} className="text-[var(--tv-text-muted)] hover:text-[#ef5350] cursor-pointer" title={`移除对比 ${cmp.symbol}`}><X className="w-3 h-3" /></button>
                </div>
              ))}
            </div>
          )}
          {!legendCollapsed && indicators.map((ind) => {
            const paramStr = Object.values(ind.params).join(" ");
            const useTailSnap = !isHoveringHistory && CORE_INDICATOR_KINDS.has(ind.kind) && ind.kind !== "VOL";
            const tailCols = ind.visible && targetBar && useTailSnap ? readTailLegendCols(ind, tailSnapRef.current) : null;
            const cachedCols = !useTailSnap ? (legendSeriesCache.get(ind.id) ?? []) : [];
            return (
              <div key={ind.id} className="pointer-events-auto flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--tv-bg)]/82 border border-[var(--tv-border)]/75 backdrop-blur-[2px] text-[11px] shadow-sm max-w-full">
                <span className={`truncate max-w-[140px] sm:max-w-[200px] ${ind.visible ? "text-[var(--tv-text)]" : "text-[var(--tv-text-muted)] line-through"}`}>{ind.name}</span>
                {paramStr && <span className="hidden sm:inline font-mono text-[10px] text-[var(--tv-text-muted)]">{paramStr}</span>}
                {ind.visible && targetBar && ind.kind === "VOL" && (
                  <span className="hidden sm:inline font-mono text-[10px]" style={{ color: targetBar.close >= targetBar.open ? upColor : downColor }}>{formatBarVolume(targetBar)}</span>
                )}
                {tailCols
                  ? tailCols.map((col, idx) =>
                      Number.isFinite(col.value) ? (
                        <span key={idx} className="hidden sm:inline font-mono text-[10px]" style={{ color: col.color }}>{formatPrice(col.value)}</span>
                      ) : null
                    )
                  : ind.visible && targetBar && cachedCols.map((col, idx) => {
                      const v = col.map.get(targetBar.ts);
                      if (v === undefined || !Number.isFinite(v)) return null;
                      return <span key={idx} className="hidden sm:inline font-mono text-[10px]" style={{ color: col.color }}>{formatPrice(v)}</span>;
                    })}
                <button type="button" onClick={() => setIndicatorModalOpen(true)} title="参数与指标管理" aria-label={`设置 ${ind.name}`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer"><Settings className="w-3 h-3" /></button>
                <button type="button" onClick={() => toggleIndicator(ind.id)} title={ind.visible ? "隐藏指标" : "显示指标"} aria-label={`${ind.visible ? "隐藏" : "显示"} ${ind.name}`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer">{ind.visible ? <Eye className="w-3 h-3 text-[#26a69a]" /> : <EyeOff className="w-3 h-3" />}</button>
                <button type="button" onClick={() => removeIndicator(ind.id)} title="移除指标" aria-label={`移除 ${ind.name}`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[#ef5350] cursor-pointer"><X className="w-3 h-3" /></button>
              </div>
            );
          })}
          {!legendCollapsed && mountedScripts.map((sc) => {
            const visiblePlots = sc.visible && targetBar && activeScriptIdSet.has(sc.id) ? sc.plots.filter((pt) => pt.display !== "none").slice(0, 4) : [];
            return (
              <div key={sc.id} className="pointer-events-auto flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--tv-bg)]/85 border border-[var(--tv-border)]/80 backdrop-blur-[2px] text-[11px] shadow-sm max-w-full">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${sc.error ? "bg-[#ef5350]" : sc.running ? "bg-[#f59e0b] animate-pulse" : sc.visible ? "bg-[#26a69a]" : "bg-slate-500"}`} />
                <span className={`truncate max-w-[160px] sm:max-w-[240px] ${sc.visible ? "text-[var(--tv-text)]" : "text-[var(--tv-text-muted)] line-through"}`}>{sc.shortTitle || sc.name}</span>
                {visiblePlots.map((pt, idx) => {
                  const hit = targetBar ? pt.data.find((d) => d.time === targetBar.ts) : undefined;
                  if (!hit || hit.value === null || !Number.isFinite(hit.value)) return null;
                  return <span key={idx} className="hidden md:inline font-mono text-[10px]" style={{ color: pt.color || "#38bdf8" }}>{formatPrice(hit.value)}</span>;
                })}
                {sc.error && <span className="text-[10px] text-[#ef5350] truncate max-w-[140px]">报错</span>}
                {sc.inputMetas.length > 0 && <button type="button" onClick={() => setEditingInputsScriptId(sc.id)} title="脚本参数设置" aria-label={`设置 ${sc.name} 参数`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer"><Settings className="w-3 h-3" /></button>}
                <button type="button" onClick={() => toggleMountedScriptVisible(sc.id)} title={sc.visible ? "隐藏叠加" : "显示叠加"} aria-label={`${sc.visible ? "隐藏" : "显示"} ${sc.name}`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer">{sc.visible ? <Eye className="w-3 h-3 text-[#26a69a]" /> : <EyeOff className="w-3 h-3" />}</button>
                <button type="button" onClick={() => void unmountScript(sc.id)} title="从图表移除" aria-label={`移除 ${sc.name}`} className="p-0.5 rounded hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[#ef5350] cursor-pointer"><X className="w-3 h-3" /></button>
              </div>
            );
          })}
          {totalLegendCount > 0 && (
            <button
              type="button"
              onClick={() => setLegendCollapsed((c) => !c)}
              aria-label={legendCollapsed ? "展开指标图例" : "折叠指标图例"}
              title={legendCollapsed ? `展开指标图例 (${totalLegendCount})` : "折叠指标图例"}
              className="pointer-events-auto flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--tv-bg)]/85 border border-[var(--tv-border)]/80 text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] hover:border-[var(--tv-accent)] text-[10px] shadow-sm cursor-pointer"
            >
              {legendCollapsed ? <><ChevronDown className="w-3.5 h-3.5" /><span>{totalLegendCount}</span></> : <ChevronUp className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      )}

      {isPaneActive && countdownText && <div aria-label="K线收盘倒计时" className="pointer-events-none absolute top-1.5 right-[74px] z-20 px-1.5 py-0.5 rounded bg-[var(--tv-panel)]/90 border border-[var(--tv-border)] text-[10px] font-mono text-[var(--tv-accent)] shadow-sm" title="距离当前周期 K 线收盘剩余时间">⏱ {countdownText}</div>}
      {isPaneActive && visibilityLayers.scriptsAndPositions && <PineTableOverlay scripts={activeMountedScripts} />}
      {isPaneActive && isBoxZoomed && (
        <button type="button" onPointerDown={(e) => e.stopPropagation()} onClick={() => { chartRef.current?.timeScale().fitContent(); setIsBoxZoomed(false); }} className="pointer-events-auto absolute bottom-9 right-[74px] z-20 flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--tv-panel)]/95 border border-[var(--tv-border)] text-[11px] text-[var(--tv-text)] hover:border-[var(--tv-accent)] shadow cursor-pointer" title="恢复默认时间视野">
          <RotateCcw className="w-3 h-3 text-[var(--tv-accent)]" /><span>复位缩放</span>
        </button>
      )}
      {fileDropActive && <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-[#2962ff]/15 border-2 border-dashed border-[#2962ff] backdrop-blur-[1px]"><Upload className="w-7 h-7 text-[#2962ff]" /><div className="text-sm font-medium text-[var(--tv-text)]">松开鼠标导入并挂载 .pine 脚本到主图</div></div>}
      {isPaneActive && replay.selectingCutPoint && (
        <div onPointerDown={(e) => e.stopPropagation()} className="pointer-events-auto absolute bottom-9 right-[74px] max-w-[calc(100%-6rem)] z-20 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-[#2962ff]/95 text-white text-[11px] shadow">
          <span className="truncate">【回放选点】点击任意历史 K 线切入回放</span><button onClick={exitReplay} className="px-2 py-0.5 rounded bg-black/25 hover:bg-black/40 text-white shrink-0 cursor-pointer">取消</button>
        </div>
      )}
      {isPaneActive && !replay.selectingCutPoint && activeTool !== "crosshair" && (
        <div onPointerDown={(e) => e.stopPropagation()} className="pointer-events-auto absolute bottom-9 right-[74px] max-w-[calc(100%-6rem)] z-20 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-[#2962ff]/92 text-white text-[11px] shadow">
          <span className="truncate">{activeTool === "path" ? `【${DRAWING_TOOL_LABELS[activeTool]}】点击加点（已点 ${draftCount}）` : activeTool === "brush" || activeTool === "highlighter" ? `【${DRAWING_TOOL_LABELS[activeTool]}】按住拖动自由绘制，松开完成` : activeTool === "zoom_box" ? "【框选放大】按住拖出需要放大的区域" : `【${DRAWING_TOOL_LABELS[activeTool]}】点击图表定位（${draftCount}/${requiredPts}）`}</span>
          <div className="flex items-center gap-1 shrink-0">
            {activeTool === "path" && draftCount >= 2 && <button onClick={finishPathDrawing} className="px-2 py-0.5 rounded bg-[#26a69a] text-white font-medium cursor-pointer">完成</button>}
            <button onClick={() => setActiveTool("crosshair")} className="px-2 py-0.5 rounded bg-black/25 hover:bg-black/40 text-white cursor-pointer">退出</button>
          </div>
        </div>
      )}
      {barsLoading && !bars.length && <div className="absolute inset-0 z-10 flex items-center justify-center text-xs text-[var(--tv-text-muted)]">正在拉取 {symbol} ({interval}) 行情...</div>}
      {barsError && !bars.length && <div className="absolute inset-0 z-10 flex items-center justify-center text-xs text-[#ef5350]">{barsError}</div>}
      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
}
