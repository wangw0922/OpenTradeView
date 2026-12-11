import { Suspense, lazy, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { MultiChartGrid } from "./chart/MultiChartGrid";
import { AlertToastStack } from "./components/AlertToastStack";
import { BottomStatusBar } from "./components/BottomStatusBar";
import { DrawingPropertyBar } from "./components/DrawingPropertyBar";
import { FloatingFavoritesBar } from "./components/FloatingFavoritesBar";
import { LeftDrawingBar } from "./components/LeftDrawingBar";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { PasswordGate } from "./components/PasswordGate";
import { ReplayControlBar } from "./components/ReplayControlBar";
import { RightWatchlistPanel } from "./components/RightWatchlistPanel";
import { TopToolbar } from "./components/TopToolbar";
import { api, createQuoteSocket } from "./services/api";
import { useActivePane, useAppStore } from "./store/useAppStore";
import type { AlertToastPayload, Bar } from "./types/market";
import { playAlertSound } from "./utils/sound";

const SymbolSearchModal = lazy(() => import("./components/SymbolSearchModal").then((m) => ({ default: m.SymbolSearchModal })));
const IndicatorModal = lazy(() => import("./components/IndicatorModal").then((m) => ({ default: m.IndicatorModal })));
const PineImportModal = lazy(() => import("./components/PineImportModal").then((m) => ({ default: m.PineImportModal })));
const PineInputsModal = lazy(() => import("./components/PineInputsModal").then((m) => ({ default: m.PineInputsModal })));
const ChartSettingsModal = lazy(() => import("./components/ChartSettingsModal").then((m) => ({ default: m.ChartSettingsModal })));
const CompareSymbolModal = lazy(() => import("./components/CompareSymbolModal").then((m) => ({ default: m.CompareSymbolModal })));
const MarketHeatmapView = lazy(() => import("./components/MarketHeatmapView").then((m) => ({ default: m.MarketHeatmapView })));
const MarketOverviewPanel = lazy(() => import("./components/MarketOverviewPanel").then((m) => ({ default: m.MarketOverviewPanel })));
const QuantConsoleView = lazy(() => import("./components/QuantConsoleView").then((m) => ({ default: m.QuantConsoleView })));

export default function App() {
  const activePane = useActivePane();
  const {
    authChecked, authRequired, authenticated, panes, watchlist, selectedDrawingId, marketOverviewOpen, heatmapFullscreen, quantFullscreen, activeWatchlistGroupId,
    searchModalOpen, indicatorModalOpen, pineImportModalOpen, editingInputsScriptId, chartSettingsModalOpen, compareModalOpen,
    checkAuth, loadWatchlist, loadWatchlistGroups, loadHeatmapPresets, bootstrapDefaultLayout,
    loadAlerts, loadScripts, loadIndicatorTemplates, loadPaperAccount,
    upsertQuote, upsertLiveBar, setStreamStatus, pushAlertToast, setQuantRunningCount, bumpQuantUpdateSeq, showToast,
    setSearchModalOpen, setPineImportModalOpen, setEditingInputsScriptId, setChartSettingsModalOpen,
    setCompareModalOpen, setHeatmapFullscreen, setQuantFullscreen, setActiveTool, deleteDrawing, undoDrawing, redoDrawing, exitReplay,
  } = useAppStore(
    useShallow((s) => ({
      authChecked: s.authChecked, authRequired: s.authRequired, authenticated: s.authenticated,
      panes: s.panes, watchlist: s.watchlist, selectedDrawingId: s.selectedDrawingId,
      marketOverviewOpen: s.marketOverviewOpen, heatmapFullscreen: s.heatmapFullscreen, quantFullscreen: s.quantFullscreen, activeWatchlistGroupId: s.activeWatchlistGroupId,
      searchModalOpen: s.searchModalOpen, indicatorModalOpen: s.indicatorModalOpen,
      pineImportModalOpen: s.pineImportModalOpen, editingInputsScriptId: s.editingInputsScriptId,
      chartSettingsModalOpen: s.chartSettingsModalOpen, compareModalOpen: s.compareModalOpen,
      checkAuth: s.checkAuth, loadWatchlist: s.loadWatchlist, loadWatchlistGroups: s.loadWatchlistGroups,
      loadHeatmapPresets: s.loadHeatmapPresets, bootstrapDefaultLayout: s.bootstrapDefaultLayout,
      loadAlerts: s.loadAlerts, loadScripts: s.loadScripts, loadIndicatorTemplates: s.loadIndicatorTemplates,
      loadPaperAccount: s.loadPaperAccount, upsertQuote: s.upsertQuote, upsertLiveBar: s.upsertLiveBar,
      setStreamStatus: s.setStreamStatus, pushAlertToast: s.pushAlertToast,
      setQuantRunningCount: s.setQuantRunningCount, bumpQuantUpdateSeq: s.bumpQuantUpdateSeq, showToast: s.showToast,
      setSearchModalOpen: s.setSearchModalOpen, setPineImportModalOpen: s.setPineImportModalOpen,
      setEditingInputsScriptId: s.setEditingInputsScriptId, setChartSettingsModalOpen: s.setChartSettingsModalOpen,
      setCompareModalOpen: s.setCompareModalOpen, setHeatmapFullscreen: s.setHeatmapFullscreen, setQuantFullscreen: s.setQuantFullscreen,
      setActiveTool: s.setActiveTool, deleteDrawing: s.deleteDrawing, undoDrawing: s.undoDrawing,
      redoDrawing: s.redoDrawing, exitReplay: s.exitReplay,
    }))
  );

  useEffect(() => { void checkAuth(); }, [checkAuth]);

  useEffect(() => {
    if (!authChecked || (authRequired && !authenticated)) return;
    void loadWatchlist();
    void loadWatchlistGroups();
    void loadHeatmapPresets();
    void bootstrapDefaultLayout();
    void loadAlerts();
    void loadScripts();
    void loadIndicatorTemplates();
    void loadPaperAccount();
    api.getQuantDashboard().then((snap) => setQuantRunningCount(snap.bots.filter((b) => b.status === "running").length)).catch(() => undefined);
  }, [
    authChecked, authRequired, authenticated,
    loadWatchlist, loadWatchlistGroups, loadHeatmapPresets, bootstrapDefaultLayout,
    loadAlerts, loadScripts, loadIndicatorTemplates, loadPaperAccount, setQuantRunningCount,
  ]);

  const sockRef = useRef<ReturnType<typeof createQuoteSocket> | null>(null);

  const subscribedSymbolsKey = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (sym: string) => {
      const s = sym.trim().toUpperCase();
      if (s && !seen.has(s)) { seen.add(s); ordered.push(s); }
    };
    panes.forEach((p) => add(p.symbol));
    watchlist.filter((w) => activeWatchlistGroupId === "all" || (w.group_id || "default") === activeWatchlistGroupId).forEach((w) => add(w.symbol));
    watchlist.forEach((w) => add(w.symbol));
    return ordered.join(",");
  }, [watchlist, panes, activeWatchlistGroupId]);

  const activePanesKey = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const p of panes) {
      const k = `${p.symbol}:${p.interval}`;
      if (!seen.has(k)) { seen.add(k); list.push(k); }
    }
    return list.join(",");
  }, [panes]);

  useEffect(() => {
    if (!authChecked || (authRequired && !authenticated)) return;
    const sock = createQuoteSocket(
      (msg) => {
        if (msg.type === "quote" && msg.data) upsertQuote(msg.data);
        else if (msg.type === "bar" && msg.symbol && msg.interval && msg.bar) upsertLiveBar(msg.symbol, msg.interval, msg.bar as Bar);
        else if (msg.type === "stream_status") {
          setStreamStatus({
            ...(msg.mode ? { mode: msg.mode } : {}),
            ...(msg.provider ? { provider: msg.provider } : {}),
            ...(typeof msg.connected === "boolean" ? { connected: msg.connected } : {}),
          });
        } else if (msg.type === "alert" && msg.data) {
          const alertPayload = msg.data as unknown as AlertToastPayload;
          pushAlertToast(alertPayload);
          if (alertPayload.sound !== false) playAlertSound();
        } else if (msg.type === "quant_update" && msg.data) {
          const qData = msg.data as unknown as { message?: string };
          bumpQuantUpdateSeq();
          if (qData.message) showToast(qData.message);
        }
      },
      (connected) => setStreamStatus({ connected, ...(!connected ? { mode: "reconnecting" } : {}) })
    );
    sockRef.current = sock;
    return () => { sock.close(); if (sockRef.current === sock) sockRef.current = null; };
  }, [authChecked, authRequired, authenticated, upsertQuote, upsertLiveBar, setStreamStatus, pushAlertToast, bumpQuantUpdateSeq, showToast]);

  useEffect(() => {
    if (!sockRef.current) return;
    const symbols = subscribedSymbolsKey ? subscribedSymbolsKey.split(",") : [];
    const activePanes = activePanesKey
      ? activePanesKey.split(",").map((pair) => { const [symbol, interval] = pair.split(":"); return { symbol, interval }; })
      : [];
    sockRef.current.subscribe(symbols, activePane.symbol, activePane.interval, activePanes);
  }, [subscribedSymbolsKey, activePanesKey, activePane.symbol, activePane.interval]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && k === "k") { e.preventDefault(); setSearchModalOpen(true); return; }
      if (!inInput && (e.metaKey || e.ctrlKey) && k === "z") { e.preventDefault(); void (e.shiftKey ? redoDrawing() : undoDrawing()); return; }
      if (!inInput && e.ctrlKey && k === "y") { e.preventDefault(); void redoDrawing(); return; }
      if (!inInput && e.key === "/") { e.preventDefault(); setSearchModalOpen(true); return; }
      if (e.key === "Escape") {
        setActiveTool("crosshair"); setSearchModalOpen(false); setPineImportModalOpen(false);
        setEditingInputsScriptId(null); setChartSettingsModalOpen(false); setCompareModalOpen(false);
        setHeatmapFullscreen(false); setQuantFullscreen(false);
        if (useAppStore.getState().replay.selectingCutPoint) exitReplay();
        return;
      }
      if (!inInput && (e.key === "Delete" || e.key === "Backspace") && selectedDrawingId) void deleteDrawing(selectedDrawingId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    selectedDrawingId, setSearchModalOpen, setPineImportModalOpen, setEditingInputsScriptId,
    setChartSettingsModalOpen, setCompareModalOpen, setHeatmapFullscreen, setQuantFullscreen, setActiveTool,
    deleteDrawing, undoDrawing, redoDrawing, exitReplay,
  ]);

  if (!authChecked) {
    return (
      <div className="h-app-screen w-full flex items-center justify-center bg-[var(--tv-bg)] text-xs text-[var(--tv-text-muted)]">
        正在初始化 OpenTradeView 看盘终端...
      </div>
    );
  }
  if (authRequired && !authenticated) return <PasswordGate />;

  return (
    <div className="h-app-screen w-full flex flex-col overflow-hidden bg-[var(--tv-bg)] text-[var(--tv-text)]">
      <TopToolbar />
      <main className="relative flex-1 min-h-0 flex overflow-hidden">
        <LeftDrawingBar />
        <div className="relative flex-1 min-w-0 h-full flex flex-col">
          {marketOverviewOpen && (
            <Suspense fallback={null}>
              <div className="max-h-[42vh] overflow-y-auto shrink-0">
                <MarketOverviewPanel />
              </div>
            </Suspense>
          )}
          <div className="relative flex-1 min-h-0 flex">
            <MultiChartGrid />
            <DrawingPropertyBar />
          </div>
          <ReplayControlBar />
        </div>
        <RightWatchlistPanel />
      </main>
      <BottomStatusBar />
      <MobileBottomNav />
      <FloatingFavoritesBar />
      <AlertToastStack />
      <Suspense fallback={null}>
        {searchModalOpen && <SymbolSearchModal />}
        {indicatorModalOpen && <IndicatorModal />}
        {pineImportModalOpen && <PineImportModal />}
        {editingInputsScriptId && <PineInputsModal />}
        {chartSettingsModalOpen && <ChartSettingsModal />}
        {compareModalOpen && <CompareSymbolModal />}
        {heatmapFullscreen && <MarketHeatmapView mode="fullscreen" />}
        {quantFullscreen && <QuantConsoleView />}
      </Suspense>
    </div>
  );
}
