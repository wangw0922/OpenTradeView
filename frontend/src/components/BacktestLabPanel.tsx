import { ArrowUpDown, Eye, EyeOff, Grid3x3, ListOrdered, Play, Square, Trash2, Trophy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useActivePane, useAppStore } from "../store/useAppStore";
import type { BacktestEquityPoint, BacktestRunRecord, Bar, Interval, ScriptTradeMarker } from "../types/market";
import {
  DEFAULT_MATRIX_INTERVALS,
  findBestMatrixResult,
  getMatrixCellKey,
  getMatrixIntervalLabel,
  isBacktestablePineScript,
  loadBacktestLabPrefs,
  MATRIX_INTERVAL_OPTIONS,
  resolveSavedScriptIds,
  saveBacktestLabPrefs,
  sortMatrixResults,
  type BacktestLabPrefs,
  type MatrixCellResult,
  type MatrixSortKey,
} from "../utils/backtestMatrix";
import { runPineScript } from "../utils/pineRunner";
import { simulateIndicatorSignalBacktest } from "../utils/pineSignalBacktest";
import { formatPrice, formatUnixTime } from "../utils/time";

function EquitySvgChart({ points, initialCash }: { points: BacktestEquityPoint[]; initialCash: number }) {
  if (points.length < 2) return <div className="h-24 flex items-center justify-center text-[11px] text-[var(--tv-text-muted)]">暂无净值曲线</div>;
  const vals = points.map((p) => p.equity);
  const minV = Math.min(initialCash, ...vals), maxV = Math.max(initialCash, ...vals), span = Math.max(1e-6, maxV - minV);
  const W = 420, H = 104, P = 6;
  const toY = (v: number) => P + (1 - (v - minV) / span) * (H - P * 2);
  const coords = points.map((p, i) => `${(P + (i / (points.length - 1)) * (W - P * 2)).toFixed(1)},${toY(p.equity).toFixed(1)}`);
  const baseY = toY(initialCash);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-26">
      <line x1={P} y1={baseY} x2={W - P} y2={baseY} stroke="var(--tv-border)" strokeDasharray="3 3" strokeWidth={1} />
      <polyline fill="none" stroke={vals[vals.length - 1] >= initialCash ? "#26a69a" : "#ef5350"} strokeWidth={2} points={coords.join(" ")} />
      <text x={P} y={12} fontSize="9" fill="var(--tv-text-muted)">峰值 {maxV.toFixed(0)}</text>
      <text x={P} y={H - 4} fontSize="9" fill="var(--tv-text-muted)">低谷 {minV.toFixed(0)}</text>
    </svg>
  );
}

function getHeatCellStyle(pct: number, isBest: boolean): string {
  const ring = isBest ? "ring-1 ring-[#f59e0b] shadow-[0_0_0_1px_rgba(245,158,11,0.35)]" : "border border-[var(--tv-border)]/70";
  if (pct >= 100) return `${ring} bg-[#26a69a]/30 text-[#5eead4]`;
  if (pct >= 30) return `${ring} bg-[#26a69a]/22 text-[#34d399]`;
  if (pct > 0) return `${ring} bg-[#26a69a]/12 text-[#26a69a]`;
  if (pct === 0) return `${ring} bg-[var(--tv-bg)] text-[var(--tv-text-muted)]`;
  if (pct > -20) return `${ring} bg-[#ef5350]/12 text-[#f87171]`;
  return `${ring} bg-[#ef5350]/25 text-[#ef5350]`;
}

export function BacktestLabPanel() {
  const pane = useActivePane();
  const {
    scripts, timezone, mountedScripts, backtestRuns, lastBacktestRun, focusedTrade,
    loadScripts, loadBacktestRuns, setLastBacktestRun, deleteBacktestRun, setScriptOverlay,
    toggleScriptOverlayVisible, focusChartTimeRange, clearFocusedTrade, setInterval: setChartInterval,
  } = useAppStore(
    useShallow((s) => ({
      scripts: s.scripts, timezone: s.timezone, mountedScripts: s.mountedScripts, backtestRuns: s.backtestRuns,
      lastBacktestRun: s.lastBacktestRun, focusedTrade: s.focusedTrade, loadScripts: s.loadScripts,
      loadBacktestRuns: s.loadBacktestRuns, setLastBacktestRun: s.setLastBacktestRun, deleteBacktestRun: s.deleteBacktestRun,
      setScriptOverlay: s.setScriptOverlay, toggleScriptOverlayVisible: s.toggleScriptOverlayVisible,
      focusChartTimeRange: s.focusChartTimeRange, clearFocusedTrade: s.clearFocusedTrade, setInterval: s.setInterval,
    }))
  );
  const scriptOverlay = mountedScripts.find((m) => m.id === "backtest-overlay") ?? null;

  const prefsRef = useRef<BacktestLabPrefs>(loadBacktestLabPrefs());

  const [engine, setEngine] = useState<"python" | "pine">(() => prefsRef.current.engine ?? "pine");
  const [labMode, setLabMode] = useState<"matrix" | "single">(() => prefsRef.current.labMode ?? "matrix");
  const [reportView, setReportView] = useState<"matrix" | "detail">("matrix");
  const [selectedScriptId, setSelectedScriptId] = useState("");
  const [code, setCode] = useState("");
  const [initialCash, setInitialCash] = useState("100000");
  const [commissionPct, setCommissionPct] = useState("0.1");
  const [slippageBps, setSlippageBps] = useState("2");
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedTradeIdx, setSelectedTradeIdx] = useState<number | null>(null);
  const [mobileSection, setMobileSection] = useState<"config" | "report" | "history">("config");

  const [matrixIntervals, setMatrixIntervals] = useState<Interval[]>(
    () => prefsRef.current.matrixIntervals ?? DEFAULT_MATRIX_INTERVALS
  );
  const [matrixScriptIds, setMatrixScriptIds] = useState<string[]>([]);
  const [matrixResults, setMatrixResults] = useState<MatrixCellResult[]>([]);
  const [matrixSymbol, setMatrixSymbol] = useState<string>("");
  const [matrixSortBy, setMatrixSortBy] = useState<MatrixSortKey>("total_return_pct");
  const [matrixProgress, setMatrixProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const [selectedMatrixKey, setSelectedMatrixKey] = useState<string | null>(null);
  const batchCancelRef = useRef(false);
  const lastLoadedEngineRef = useRef<"python" | "pine" | null>(null);

  const persistPrefs = (patch: Partial<BacktestLabPrefs>) => {
    const next: BacktestLabPrefs = { ...prefsRef.current, ...patch };
    prefsRef.current = next;
    saveBacktestLabPrefs(next);
  };

  const updateMatrixScriptIds = (nextIds: string[], targetEngine: "python" | "pine" = engine) => {
    setMatrixScriptIds(nextIds);
    persistPrefs({
      matrixScriptIdsByEngine: {
        ...prefsRef.current.matrixScriptIdsByEngine,
        [targetEngine]: nextIds,
      },
    });
  };

  const filteredScripts = useMemo(() => scripts.filter((s) => s.engine === engine), [scripts, engine]);

  useEffect(() => {
    if (!scripts.length) void loadScripts();
    if (!backtestRuns.length) void loadBacktestRuns();
  }, [scripts.length, backtestRuns.length, loadScripts, loadBacktestRuns]);

  useEffect(() => {
    if (!filteredScripts.length) return;
    if (!filteredScripts.some((s) => s.id === selectedScriptId)) {
      const savedSingleId = prefsRef.current.singleScriptIdByEngine?.[engine];
      const matched = savedSingleId ? filteredScripts.find((s) => s.id === savedSingleId) : undefined;
      const pick = matched ?? filteredScripts[0];
      setSelectedScriptId(pick.id);
      setCode(pick.code);
    }
    if (lastLoadedEngineRef.current !== engine) {
      lastLoadedEngineRef.current = engine;
      const availIds = filteredScripts.map((s) => s.id);
      const fallbackIds =
        engine === "pine"
          ? (() => {
              const rec = filteredScripts.filter((s) => isBacktestablePineScript(s.code)).map((s) => s.id);
              return rec.length > 0 ? rec : availIds;
            })()
          : availIds;
      const savedIds = prefsRef.current.matrixScriptIdsByEngine?.[engine];
      setMatrixScriptIds(resolveSavedScriptIds(availIds, savedIds, fallbackIds));
    }
  }, [engine, filteredScripts, selectedScriptId]);

  const applyRunToChart = (run: BacktestRunRecord, extraPlots = scriptOverlay?.plots ?? []) => {
    const markers: ScriptTradeMarker[] = [];
    for (const tr of run.trades) {
      markers.push({ time: tr.entry_time, position: tr.side === "long" ? "belowBar" : "aboveBar", shape: tr.side === "long" ? "arrowUp" : "arrowDown", color: tr.side === "long" ? "#26a69a" : "#ef5350", text: tr.side === "long" ? "买" : "空" });
      markers.push({ time: tr.exit_time, position: tr.side === "long" ? "aboveBar" : "belowBar", shape: tr.side === "long" ? "arrowDown" : "arrowUp", color: tr.pnl >= 0 ? "#26a69a" : "#f59e0b", text: "平" });
    }
    markers.sort((a, b) => a.time - b.time);
    setScriptOverlay({ name: `回测买卖点 (${run.symbol})`, visible: true, plots: extraPlots, markers });
  };

  const toggleMatrixInterval = (iv: Interval) => {
    setMatrixIntervals((prev) => {
      const next = prev.includes(iv)
        ? prev.length > 1 ? prev.filter((x) => x !== iv) : prev
        : MATRIX_INTERVAL_OPTIONS.map((o) => o.id).filter((id) => prev.includes(id) || id === iv);
      persistPrefs({ matrixIntervals: next });
      return next;
    });
  };

  const toggleMatrixScript = (id: string) => {
    const next = matrixScriptIds.includes(id)
      ? matrixScriptIds.filter((x) => x !== id)
      : [...matrixScriptIds, id];
    updateMatrixScriptIds(next);
  };

  const handleSelectMatrixCell = (cell: MatrixCellResult, switchChartTf = true) => {
    if (cell.status !== "ok" || !cell.run) return;
    setSelectedMatrixKey(cell.key);
    setSelectedTradeIdx(null);
    clearFocusedTrade();
    setLastBacktestRun(cell.run);
    if (cell.overlayMarkers) {
      setScriptOverlay({ name: `${cell.scriptName} (${cell.interval})`, visible: true, plots: cell.overlayPlots ?? [], markers: cell.overlayMarkers });
    } else {
      applyRunToChart(cell.run, []);
    }
    if (switchChartTf && cell.interval !== pane.interval) {
      setChartInterval(cell.interval);
    }
    setReportView("detail");
    setMobileSection("report");
  };

  const handleRunBacktest = async () => {
    setRunning(true); setErrorMsg(null);
    try {
      const cash = Math.max(100, Number(initialCash) || 100000);
      const comm = Math.max(0, (Number(commissionPct) || 0) / 100);
      const slip = Math.max(0, Number(slippageBps) || 0);
      if (engine === "python") {
        const run = await api.runBacktest({ symbol: pane.symbol, interval: pane.interval, session_mode: pane.sessionMode, script_id: selectedScriptId || undefined, code: code || undefined, initial_cash: cash, commission: comm, slippage_bps: slip });
        setLastBacktestRun(run);
        applyRunToChart(run, []);
      } else {
        const activeSaved = scripts.find((s) => s.id === selectedScriptId);
        const activeMounted = mountedScripts.find((m) => m.id === selectedScriptId);
        const pineRes = await runPineScript(code, pane.bars, pane.symbol, pane.interval, {
          inputs: activeMounted?.inputs ?? activeSaved?.inputs,
          fetchBars: async (sym, iv) => (await api.getBars(sym, iv, pane.sessionMode, false, { limit: 1500 })).bars,
        });
        let { metrics, trades, equityCurve, markers } = pineRes;
        if (!metrics) {
          const sim = simulateIndicatorSignalBacktest({ bars: pane.bars, shapes: pineRes.shapes, labels: pineRes.labels, code, initialCash: cash, commissionRate: comm, slippageBps: slip });
          if (!sim) throw new Error("该脚本仅为画线指标、未产生买卖信号（BUY/SELL），请使用带买卖信号的指标（如 ASM Pro）或 Pine strategy(...) 脚本进行回测");
          ({ metrics, trades, equityCurve, markers } = sim);
        }
        setLastBacktestRun({ id: `pine-${Date.now()}`, script_id: selectedScriptId || null, symbol: pane.symbol, interval: pane.interval, metrics, trades, equity_curve: equityCurve, created_at: Math.floor(Date.now() / 1000) });
        setScriptOverlay({ name: pineRes.title, visible: true, plots: activeMounted && activeMounted.id !== "backtest-overlay" ? [] : pineRes.plots, markers });
      }
      setReportView("detail");
      setMobileSection("report");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "策略回测执行失败");
      setReportView("detail");
      setMobileSection("report");
    } finally { setRunning(false); }
  };

  const handleRunMatrixBacktest = async () => {
    const pickedScripts = filteredScripts.filter((s) => matrixScriptIds.includes(s.id));
    if (!pickedScripts.length || !matrixIntervals.length) {
      setErrorMsg("请至少勾选 1 个 K 线周期和 1 个策略");
      return;
    }
    const total = pickedScripts.length * matrixIntervals.length;
    batchCancelRef.current = false;
    setRunning(true);
    setErrorMsg(null);
    setMatrixResults([]);
    setSelectedMatrixKey(null);
    setMatrixSymbol(pane.symbol);
    setReportView("matrix");
    setMobileSection("report");
    setMatrixProgress({ done: 0, total, label: "准备拉取历史 K 线..." });

    const cash = Math.max(100, Number(initialCash) || 100000);
    const comm = Math.max(0, (Number(commissionPct) || 0) / 100);
    const slip = Math.max(0, Number(slippageBps) || 0);
    const barsCache = new Map<string, Bar[]>();
    const fetchBarsCached = async (sym: string, iv: string): Promise<Bar[]> => {
      const k = `${sym.trim().toUpperCase()}::${iv}`;
      const hit = barsCache.get(k);
      if (hit) return hit;
      if (sym.trim().toUpperCase() === pane.symbol.trim().toUpperCase() && iv === pane.interval && pane.bars.length > 0) {
        barsCache.set(k, pane.bars);
        return pane.bars;
      }
      const res = await api.getBars(sym, iv, pane.sessionMode, false, { limit: 1500 });
      barsCache.set(k, res.bars);
      return res.bars;
    };

    const collected: MatrixCellResult[] = [];
    let done = 0;
    try {
      for (const iv of matrixIntervals) {
        if (batchCancelRef.current) break;
        let ivBars: Bar[] = [];
        try {
          if (engine === "pine") {
            setMatrixProgress({ done, total, label: `拉取 ${pane.symbol} ${getMatrixIntervalLabel(iv)} K 线...` });
            ivBars = await fetchBarsCached(pane.symbol, iv);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "K 线拉取失败";
          for (const sc of pickedScripts) {
            const cell: MatrixCellResult = { key: getMatrixCellKey(sc.id, iv), scriptId: sc.id, scriptName: sc.name, interval: iv, status: "error", error: msg };
            collected.push(cell);
            done += 1;
          }
          setMatrixResults([...collected]);
          continue;
        }

        for (const sc of pickedScripts) {
          if (batchCancelRef.current) break;
          setMatrixProgress({ done, total, label: `${sc.name} · ${getMatrixIntervalLabel(iv)}` });
          const key = getMatrixCellKey(sc.id, iv);
          try {
            if (engine === "python") {
              const run = await api.runBacktest({ symbol: pane.symbol, interval: iv, session_mode: pane.sessionMode, script_id: sc.id, code: sc.code, initial_cash: cash, commission: comm, slippage_bps: slip });
              collected.push({ key, scriptId: sc.id, scriptName: sc.name, interval: iv, status: "ok", run });
            } else {
              if (!ivBars.length) throw new Error("无可用 K 线数据");
              const mounted = mountedScripts.find((m) => m.id === sc.id);
              const pineRes = await runPineScript(sc.code, ivBars, pane.symbol, iv, {
                inputs: mounted?.inputs ?? sc.inputs,
                fetchBars: fetchBarsCached,
              });
              let { metrics, trades, equityCurve, markers } = pineRes;
              if (!metrics) {
                const sim = simulateIndicatorSignalBacktest({ bars: ivBars, shapes: pineRes.shapes, labels: pineRes.labels, code: sc.code, initialCash: cash, commissionRate: comm, slippageBps: slip });
                if (!sim) {
                  collected.push({ key, scriptId: sc.id, scriptName: sc.name, interval: iv, status: "no_signal", error: "无买卖信号" });
                  done += 1;
                  setMatrixResults([...collected]);
                  continue;
                }
                ({ metrics, trades, equityCurve, markers } = sim);
              }
              const run: BacktestRunRecord = {
                id: `pine-mx-${sc.id}-${iv}-${Date.now()}`,
                script_id: sc.id,
                symbol: pane.symbol,
                interval: iv,
                metrics,
                trades,
                equity_curve: equityCurve,
                created_at: Math.floor(Date.now() / 1000),
              };
              collected.push({
                key,
                scriptId: sc.id,
                scriptName: sc.name,
                interval: iv,
                status: "ok",
                run,
                overlayPlots: mounted && mounted.id !== "backtest-overlay" ? [] : pineRes.plots,
                overlayMarkers: markers,
              });
            }
          } catch (err) {
            collected.push({ key, scriptId: sc.id, scriptName: sc.name, interval: iv, status: "error", error: err instanceof Error ? err.message : "运行失败" });
          }
          done += 1;
          setMatrixResults([...collected]);
        }
      }

      const best = findBestMatrixResult(collected);
      if (best?.run) {
        setLastBacktestRun(best.run);
        setSelectedMatrixKey(best.key);
      }
    } finally {
      setRunning(false);
      setMatrixProgress(null);
    }
  };

  const sortedMatrix = useMemo(() => sortMatrixResults(matrixResults, matrixSortBy), [matrixResults, matrixSortBy]);
  const bestResult = useMemo(() => findBestMatrixResult(matrixResults), [matrixResults]);
  const okCount = useMemo(() => matrixResults.filter((r) => r.status === "ok").length, [matrixResults]);
  const resultByKey = useMemo(() => {
    const m = new Map<string, MatrixCellResult>();
    for (const r of matrixResults) m.set(r.key, r);
    return m;
  }, [matrixResults]);
  const matrixRowScripts = useMemo(() => {
    const ids = new Set(matrixResults.map((r) => r.scriptId));
    const ordered = filteredScripts.filter((s) => ids.has(s.id)).map((s) => ({ id: s.id, name: s.name }));
    for (const r of matrixResults) {
      if (!ordered.some((o) => o.id === r.scriptId)) ordered.push({ id: r.scriptId, name: r.scriptName });
    }
    return ordered;
  }, [filteredScripts, matrixResults]);
  const matrixColIntervals = useMemo(() => {
    const set = new Set(matrixResults.map((r) => r.interval));
    return MATRIX_INTERVAL_OPTIONS.map((o) => o.id).filter((iv) => set.has(iv));
  }, [matrixResults]);

  const activeRun = lastBacktestRun;
  const kpis = activeRun ? [
    { label: "总收益率", val: `${activeRun.metrics.total_return_pct >= 0 ? "+" : ""}${activeRun.metrics.total_return_pct.toFixed(2)}%`, cls: activeRun.metrics.total_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]" },
    { label: "年化收益", val: `${activeRun.metrics.annual_return_pct.toFixed(2)}%`, cls: "" },
    { label: "胜率", val: `${activeRun.metrics.win_rate_pct.toFixed(1)}%`, cls: "" },
    { label: "盈亏比", val: activeRun.metrics.profit_factor.toFixed(2), cls: "" },
    { label: "最大回撤", val: `-${activeRun.metrics.max_drawdown_pct.toFixed(2)}%`, cls: "text-[#ef5350]" },
    { label: "夏普比率", val: activeRun.metrics.sharpe_ratio.toFixed(2), cls: "" },
    { label: "交易笔数", val: String(activeRun.metrics.total_trades), cls: "" },
    { label: "期末净值", val: activeRun.metrics.final_equity.toFixed(0), cls: "text-[var(--tv-accent)]" },
  ] : [];

  const totalBatchCount = matrixIntervals.length * filteredScripts.filter((s) => matrixScriptIds.includes(s.id)).length;
  const sortHeaders: Array<{ key: MatrixSortKey; label: string; align?: string }> = [
    { key: "total_return_pct", label: "总收益率", align: "text-right" },
    { key: "win_rate_pct", label: "胜率", align: "text-right" },
    { key: "profit_factor", label: "盈亏比", align: "text-right" },
    { key: "max_drawdown_pct", label: "最大回撤", align: "text-right" },
    { key: "sharpe_ratio", label: "夏普", align: "text-right" },
    { key: "total_trades", label: "笔数", align: "text-right" },
  ];

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-2 text-xs overflow-hidden">
      <div className="flex lg:hidden items-center gap-1 shrink-0 bg-[var(--tv-panel)] p-1 rounded border border-[var(--tv-border)]">
        {([["config", "策略参数"], ["report", "回测报告"], ["history", `历史 (${backtestRuns.length})`]] as const).map(([id, label]) => (
          <button key={id} onClick={() => setMobileSection(id)} className={`flex-1 py-1.5 rounded text-[11px] cursor-pointer transition ${mobileSection === id ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}>{label}</button>
        ))}
      </div>

      <div className={`${mobileSection === "config" ? "flex flex-1" : "hidden"} lg:flex lg:flex-none lg:w-80 shrink-0 border border-[var(--tv-border)] rounded bg-[var(--tv-panel)] flex-col overflow-hidden`}>
        <div className="p-2 border-b border-[var(--tv-border)] space-y-2 shrink-0">
          <div className="flex items-center gap-1 bg-[var(--tv-bg)] p-0.5 rounded border border-[var(--tv-border)]">
            {([["python", "Python (Backtesting.py)"], ["pine", "PineTS (浏览器)"]] as const).map(([k, lbl]) => (
              <button key={k} onClick={() => { setEngine(k); persistPrefs({ engine: k }); }} className={`flex-1 py-1 rounded text-[11px] cursor-pointer ${engine === k ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}>{lbl}</button>
            ))}
          </div>
          <div className="flex items-center gap-1 bg-[var(--tv-bg)] p-0.5 rounded border border-[var(--tv-border)]">
            {([["matrix", "多周期×多策略对比"], ["single", "单策略回测"]] as const).map(([k, lbl]) => (
              <button key={k} onClick={() => { setLabMode(k); persistPrefs({ labMode: k }); if (k === "matrix") setReportView("matrix"); }} className={`flex-1 py-1 rounded text-[11px] cursor-pointer ${labMode === k ? "bg-[#2962ff28] text-[var(--tv-accent)] font-semibold border border-[var(--tv-accent)]/40" : "text-[var(--tv-text-muted)]"}`}>{lbl}</button>
            ))}
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            {[["初始资金", initialCash, setInitialCash, "1"], ["佣金 %", commissionPct, setCommissionPct, "0.01"], ["滑点 bps", slippageBps, setSlippageBps, "1"]].map(([lbl, val, setter, step]) => (
              <label key={lbl as string} className="space-y-0.5">
                <span className="text-[var(--tv-text-muted)]">{lbl as string}</span>
                <input type="number" step={step as string} value={val as string} onChange={(e) => (setter as (v: string) => void)(e.target.value)} className="w-full px-1.5 py-0.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none" />
              </label>
            ))}
          </div>
        </div>

        {labMode === "matrix" ? (
          <div className="flex-1 min-h-0 flex flex-col p-2 gap-2 overflow-hidden">
            <div className="space-y-1 shrink-0">
              <div className="text-[10.5px] text-[var(--tv-text-muted)]">选择 K 线周期（可多选）</div>
              <div className="grid grid-cols-5 gap-1">
                {MATRIX_INTERVAL_OPTIONS.map((opt) => {
                  const active = matrixIntervals.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => toggleMatrixInterval(opt.id)}
                      className={`py-1 rounded text-[11px] cursor-pointer border transition ${active ? "bg-[var(--tv-accent)] text-white border-[var(--tv-accent)] font-medium" : "bg-[var(--tv-bg)] text-[var(--tv-text-muted)] border-[var(--tv-border)] hover:text-white"}`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex-1 min-h-0 flex flex-col gap-1 overflow-hidden">
              <div className="flex items-center justify-between text-[10.5px] shrink-0">
                <span className="text-[var(--tv-text-muted)]">选择策略（{filteredScripts.filter((s) => matrixScriptIds.includes(s.id)).length}/{filteredScripts.length}）</span>
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => updateMatrixScriptIds(filteredScripts.map((s) => s.id))} className="text-[var(--tv-accent)] hover:underline cursor-pointer">全选</button>
                  {engine === "pine" && (
                    <button type="button" onClick={() => updateMatrixScriptIds(filteredScripts.filter((s) => isBacktestablePineScript(s.code)).map((s) => s.id))} className="text-[#f59e0b] hover:underline cursor-pointer">仅策略</button>
                  )}
                  <button type="button" onClick={() => updateMatrixScriptIds([])} className="text-[var(--tv-text-muted)] hover:text-white cursor-pointer">清空</button>
                </div>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] divide-y divide-[var(--tv-border)]/40">
                {filteredScripts.map((sc) => {
                  const checked = matrixScriptIds.includes(sc.id);
                  const recommended = engine === "pine" && isBacktestablePineScript(sc.code);
                  return (
                    <label key={sc.id} className="flex items-center gap-2 px-2 py-1.5 cursor-pointer hover:bg-[var(--tv-panel-hover)] text-[11px]">
                      <input type="checkbox" checked={checked} onChange={() => toggleMatrixScript(sc.id)} className="accent-[var(--tv-accent)] shrink-0" />
                      <span className="truncate flex-1">{sc.name}</span>
                      {recommended && <span className="text-[9.5px] px-1 py-0.2 rounded bg-[#26a69a]/15 text-[#26a69a] shrink-0">策略</span>}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="shrink-0 space-y-1">
              {running && matrixProgress ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-[var(--tv-text-muted)]">
                    <span className="truncate pr-2">{matrixProgress.label}</span>
                    <span className="font-mono shrink-0">{matrixProgress.done}/{matrixProgress.total}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-[var(--tv-bg)] overflow-hidden">
                    <div className="h-full bg-[var(--tv-accent)] transition-all duration-200" style={{ width: `${Math.round((matrixProgress.done / Math.max(1, matrixProgress.total)) * 100)}%` }} />
                  </div>
                  <button type="button" onClick={() => { batchCancelRef.current = true; }} className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded bg-[#ef5350]/20 text-[#ef5350] border border-[#ef5350]/40 font-medium hover:bg-[#ef5350]/30 cursor-pointer">
                    <Square className="w-3 h-3" /><span>停止批量回测</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleRunMatrixBacktest()}
                  disabled={running || totalBatchCount === 0}
                  className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded bg-[var(--tv-accent)] text-white font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>在 {pane.symbol} 运行 {totalBatchCount} 组对比回测</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="p-2 border-b border-[var(--tv-border)] space-y-2 shrink-0">
              <select
                value={selectedScriptId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedScriptId(id);
                  persistPrefs({
                    singleScriptIdByEngine: {
                      ...prefsRef.current.singleScriptIdByEngine,
                      [engine]: id,
                    },
                  });
                  const f = filteredScripts.find((s) => s.id === id);
                  if (f) setCode(f.code);
                }}
                className="w-full px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[var(--tv-text)] outline-none"
              >
                {filteredScripts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <button onClick={() => void handleRunBacktest()} disabled={running} className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded bg-[var(--tv-accent)] text-white font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer">
                <Play className="w-3.5 h-3.5" /><span>{running ? "正在执行回测..." : `在 ${pane.symbol} (${pane.interval}) 运行回测`}</span>
              </button>
            </div>
            <textarea value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} className="flex-1 p-2 bg-[var(--tv-bg)] text-[var(--tv-text)] font-mono text-[11px] leading-snug outline-none resize-none" />
          </div>
        )}
      </div>

      <div className={`${mobileSection === "report" ? "flex" : "hidden"} lg:flex flex-1 min-w-0 min-h-0 border border-[var(--tv-border)] rounded bg-[var(--tv-panel)] p-2.5 flex-col gap-2 overflow-y-auto`}>
        {errorMsg && <div className="p-2 rounded bg-[#ef5350]/15 text-[#ef5350] shrink-0">{errorMsg}</div>}

        {(matrixResults.length > 0 || labMode === "matrix") && (
          <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1 bg-[var(--tv-bg)] p-0.5 rounded border border-[var(--tv-border)]">
              <button type="button" onClick={() => setReportView("matrix")} className={`flex items-center gap-1 px-2.5 py-1 rounded text-[11px] cursor-pointer ${reportView === "matrix" ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)] hover:text-white"}`}>
                <Grid3x3 className="w-3 h-3" /><span>组合对比 ({okCount}/{matrixResults.length})</span>
              </button>
              <button type="button" onClick={() => setReportView("detail")} className={`flex items-center gap-1 px-2.5 py-1 rounded text-[11px] cursor-pointer ${reportView === "detail" ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)] hover:text-white"}`}>
                <ListOrdered className="w-3 h-3" /><span>{activeRun ? `单组明细 (${activeRun.symbol} · ${activeRun.interval})` : "单组明细"}</span>
              </button>
            </div>
            {matrixSymbol && matrixResults.length > 0 && (
              <span className="text-[10.5px] text-[var(--tv-text-muted)] font-mono">对比标的: {matrixSymbol}</span>
            )}
          </div>
        )}

        {reportView === "matrix" && (matrixResults.length > 0 || labMode === "matrix") ? (
          matrixResults.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-center text-[var(--tv-text-muted)] px-4">
              在左侧勾选多个 K 线周期与多个策略，点击「运行对比回测」，此处将实时展示收益热力矩阵、最高收益组合横幅与完整排行榜。
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto pr-0.5">
              {bestResult && bestResult.run && (
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md border border-[#f59e0b]/50 bg-[#f59e0b]/10">
                  <div className="flex items-center gap-2 min-w-0">
                    <Trophy className="w-4 h-4 text-[#f59e0b] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold text-[#fbbf24] truncate">
                        最佳组合：{bestResult.scriptName} × {getMatrixIntervalLabel(bestResult.interval)}
                      </div>
                      <div className="text-[10.5px] font-mono text-[var(--tv-text)] flex flex-wrap gap-x-3 gap-y-0.5">
                        <span className={bestResult.run.metrics.total_return_pct >= 0 ? "text-[#26a69a] font-semibold" : "text-[#ef5350] font-semibold"}>
                          总收益 {bestResult.run.metrics.total_return_pct >= 0 ? "+" : ""}{bestResult.run.metrics.total_return_pct.toFixed(2)}%
                        </span>
                        <span>胜率 {bestResult.run.metrics.win_rate_pct.toFixed(1)}%</span>
                        <span>盈亏比 {bestResult.run.metrics.profit_factor.toFixed(2)}</span>
                        <span className="text-[#ef5350]">回撤 -{bestResult.run.metrics.max_drawdown_pct.toFixed(2)}%</span>
                        <span>{bestResult.run.metrics.total_trades} 笔</span>
                      </div>
                    </div>
                  </div>
                  <button type="button" onClick={() => handleSelectMatrixCell(bestResult)} className="px-2.5 py-1 rounded bg-[#f59e0b] text-black text-[11px] font-semibold hover:opacity-90 cursor-pointer shrink-0">
                    查看明细
                  </button>
                </div>
              )}

              {matrixRowScripts.length > 0 && matrixColIntervals.length > 0 && (
                <div className="shrink-0 overflow-x-auto rounded border border-[var(--tv-border)]/70 bg-[var(--tv-bg)] p-2">
                  <div className="text-[10.5px] text-[var(--tv-text-muted)] mb-1.5 font-semibold">策略 × K线周期 收益率热力矩阵（点击格子查看明细并定位主图）</div>
                  <table className="w-full border-separate border-spacing-1 text-[11px] font-mono">
                    <thead>
                      <tr>
                        <th className="text-left text-[10px] text-[var(--tv-text-muted)] font-normal px-1.5 py-0.5 min-w-[140px]">策略 \ 周期</th>
                        {matrixColIntervals.map((iv) => (
                          <th key={iv} className="text-center text-[10px] text-[var(--tv-text-muted)] font-medium px-2 py-0.5 min-w-[88px]">
                            {getMatrixIntervalLabel(iv)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {matrixRowScripts.map((row) => (
                        <tr key={row.id}>
                          <td className="text-[11px] font-sans text-[var(--tv-text)] px-1.5 py-1 truncate max-w-[180px]" title={row.name}>{row.name}</td>
                          {matrixColIntervals.map((iv) => {
                            const cell = resultByKey.get(getMatrixCellKey(row.id, iv));
                            if (!cell) {
                              return <td key={iv} className="text-center rounded bg-[var(--tv-panel)]/40 text-[10px] text-[var(--tv-text-muted)] py-1.5">—</td>;
                            }
                            if (cell.status === "no_signal") {
                              return <td key={iv} className="text-center rounded bg-[var(--tv-panel)]/60 border border-[var(--tv-border)]/40 text-[10px] text-[var(--tv-text-muted)] py-1.5" title="该脚本未产生买卖信号">无信号</td>;
                            }
                            if (cell.status === "error" || !cell.run) {
                              return <td key={iv} className="text-center rounded bg-[#ef5350]/10 border border-[#ef5350]/30 text-[10px] text-[#ef5350] py-1.5" title={cell.error || "运行失败"}>失败</td>;
                            }
                            const m = cell.run.metrics;
                            const isBest = bestResult?.key === cell.key;
                            const isPicked = selectedMatrixKey === cell.key;
                            return (
                              <td key={iv} className="p-0">
                                <button
                                  type="button"
                                  onClick={() => handleSelectMatrixCell(cell)}
                                  className={`w-full rounded px-2 py-1.5 text-center cursor-pointer transition hover:brightness-110 ${getHeatCellStyle(m.total_return_pct, isBest)} ${isPicked ? "outline outline-2 outline-[var(--tv-accent)]" : ""}`}
                                  title={`${row.name} · ${getMatrixIntervalLabel(iv)}：总收益 ${m.total_return_pct.toFixed(2)}%，胜率 ${m.win_rate_pct.toFixed(1)}%，回撤 -${m.max_drawdown_pct.toFixed(2)}%，点击查看明细`}
                                >
                                  <div className="font-semibold leading-tight">
                                    {isBest ? "★ " : ""}{m.total_return_pct >= 0 ? "+" : ""}{m.total_return_pct.toFixed(1)}%
                                  </div>
                                  <div className="text-[9.5px] opacity-80 leading-tight mt-0.5">
                                    {m.win_rate_pct.toFixed(0)}% · {m.total_trades}笔
                                  </div>
                                </button>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="shrink-0 overflow-x-auto rounded border border-[var(--tv-border)]/70 bg-[var(--tv-bg)]">
                <table className="w-full min-w-[600px] text-[11px] font-mono">
                  <thead className="sticky top-0 bg-[var(--tv-panel)] text-[var(--tv-text-muted)]">
                    <tr className="text-left">
                      <th className="px-2 py-1 w-10">#</th>
                      <th className="px-2 py-1">策略</th>
                      <th className="px-2 py-1">周期</th>
                      {sortHeaders.map((h) => (
                        <th key={h.key} className={`px-2 py-1 ${h.align ?? ""}`}>
                          <button type="button" onClick={() => setMatrixSortBy(h.key)} className={`inline-flex items-center gap-0.5 cursor-pointer hover:text-white ${matrixSortBy === h.key ? "text-[var(--tv-accent)] font-semibold" : ""}`}>
                            <span>{h.label}</span><ArrowUpDown className="w-2.5 h-2.5" />
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedMatrix.map((cell, idx) => {
                      const isOk = cell.status === "ok" && Boolean(cell.run);
                      const m = cell.run?.metrics;
                      const isBest = bestResult?.key === cell.key;
                      return (
                        <tr
                          key={cell.key}
                          onClick={() => isOk && handleSelectMatrixCell(cell)}
                          className={`border-t border-[var(--tv-border)]/40 ${isOk ? "cursor-pointer hover:bg-[var(--tv-panel-hover)]" : "opacity-60"} ${isBest ? "bg-[#f59e0b]/8" : selectedMatrixKey === cell.key ? "bg-[#2962ff18]" : ""}`}
                        >
                          <td className="px-2 py-1 text-[var(--tv-text-muted)]">{isOk ? idx + 1 : "—"}</td>
                          <td className="px-2 py-1 font-sans truncate max-w-[180px]" title={cell.scriptName}>{isBest ? "🏆 " : ""}{cell.scriptName}</td>
                          <td className="px-2 py-1">{getMatrixIntervalLabel(cell.interval)}</td>
                          {isOk && m ? (
                            <>
                              <td className={`px-2 py-1 text-right font-semibold ${m.total_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{m.total_return_pct >= 0 ? "+" : ""}{m.total_return_pct.toFixed(2)}%</td>
                              <td className="px-2 py-1 text-right">{m.win_rate_pct.toFixed(1)}%</td>
                              <td className="px-2 py-1 text-right">{m.profit_factor.toFixed(2)}</td>
                              <td className="px-2 py-1 text-right text-[#ef5350]">-{m.max_drawdown_pct.toFixed(2)}%</td>
                              <td className="px-2 py-1 text-right">{m.sharpe_ratio.toFixed(2)}</td>
                              <td className="px-2 py-1 text-right">{m.total_trades}</td>
                            </>
                          ) : (
                            <td colSpan={6} className="px-2 py-1 text-right text-[var(--tv-text-muted)] font-sans">{cell.status === "no_signal" ? "无买卖信号" : (cell.error || "运行失败")}</td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )
        ) : !activeRun ? (
          <div className="flex-1 flex items-center justify-center text-[var(--tv-text-muted)]">选择左侧 Pine 或 Python 策略并点击运行，回测绩效、净值曲线与买卖点信号将在此展示并同步到主图。</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold">{activeRun.symbol} · {activeRun.interval} 回测报告</div>
              <div className="flex items-center gap-1.5">
                {focusedTrade && (
                  <button
                    onClick={() => { clearFocusedTrade(); setSelectedTradeIdx(null); }}
                    className="px-2 py-0.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer text-[11px]"
                  >
                    清除标记
                  </button>
                )}
                {scriptOverlay && (
                  <button onClick={toggleScriptOverlayVisible} className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] cursor-pointer text-[11px]">
                    {scriptOverlay.visible ? <Eye className="w-3 h-3 text-[#26a69a]" /> : <EyeOff className="w-3 h-3" />}<span>主图买卖点</span>
                  </button>
                )}
                <button onClick={() => applyRunToChart(activeRun)} className="px-2 py-0.5 rounded bg-[#2962ff24] text-[var(--tv-accent)] text-[11px] cursor-pointer">回显信号到主图</button>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-1.5 text-[11px]">
              {kpis.map((k) => (
                <div key={k.label} className="rounded bg-[var(--tv-bg)] border border-[var(--tv-border)]/70 px-2 py-1">
                  <div className="text-[10px] text-[var(--tv-text-muted)]">{k.label}</div>
                  <div className={`font-mono font-semibold ${k.cls}`}>{k.val}</div>
                </div>
              ))}
            </div>
            <div className="rounded bg-[var(--tv-bg)] border border-[var(--tv-border)]/70 p-2">
              <EquitySvgChart points={activeRun.equity_curve} initialCash={Number(initialCash) || 100000} />
            </div>
            <div className="flex-1 min-h-24 overflow-auto rounded border border-[var(--tv-border)]/70 bg-[var(--tv-bg)]">
              <table className="w-full min-w-[560px] text-[11px] font-mono">
                <thead className="sticky top-0 bg-[var(--tv-panel)] text-[var(--tv-text-muted)]">
                  <tr className="text-left"><th className="px-2 py-1">方向</th><th className="px-2 py-1">开仓时间</th><th className="px-2 py-1">开仓价</th><th className="px-2 py-1">平仓时间</th><th className="px-2 py-1">平仓价</th><th className="px-2 py-1 text-right">盈亏 / 收益率</th></tr>
                </thead>
                <tbody>
                  {activeRun.trades.map((tr, idx) => (
                    <tr
                      key={idx}
                      onClick={() => {
                        setSelectedTradeIdx(idx);
                        focusChartTimeRange(tr.entry_time, tr.exit_time, {
                          symbol: activeRun.symbol,
                          interval: activeRun.interval as Interval,
                          trade: {
                            symbol: activeRun.symbol,
                            interval: activeRun.interval as Interval,
                            side: tr.side,
                            entryTime: tr.entry_time,
                            exitTime: tr.exit_time,
                            entryPrice: tr.entry_price,
                            exitPrice: tr.exit_price,
                            pnl: tr.pnl,
                            returnPct: tr.return_pct,
                          },
                        });
                      }}
                      title="点击跳转到 K 线图该笔交易的开平仓区间"
                      className={`border-t border-[var(--tv-border)]/40 cursor-pointer transition-colors ${selectedTradeIdx === idx ? "bg-[#2962ff24]" : "hover:bg-[var(--tv-panel-hover)]"}`}
                    >
                      <td className={`px-2 py-1 ${tr.side === "long" ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{tr.side === "long" ? "做多" : "做空"}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{formatUnixTime(tr.entry_time, timezone, true, true)}</td>
                      <td className="px-2 py-1">{formatPrice(tr.entry_price)}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{formatUnixTime(tr.exit_time, timezone, true, true)}</td>
                      <td className="px-2 py-1">{formatPrice(tr.exit_price)}</td>
                      <td className={`px-2 py-1 text-right ${tr.pnl >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{tr.pnl >= 0 ? "+" : ""}{tr.pnl.toFixed(2)} ({tr.return_pct.toFixed(2)}%)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <div className={`${mobileSection === "history" ? "flex flex-1" : "hidden"} lg:flex lg:flex-none lg:w-48 shrink-0 border border-[var(--tv-border)] rounded bg-[var(--tv-panel)] flex-col overflow-hidden`}>
        <div className="px-2.5 py-1.5 border-b border-[var(--tv-border)] font-semibold text-[11px]">历史记录</div>
        <div className="flex-1 overflow-y-auto p-1 space-y-1">
          {!backtestRuns.length ? <div className="text-[11px] text-[var(--tv-text-muted)] p-2">暂无回测历史</div> : backtestRuns.map((r) => (
            <div key={r.id} onClick={() => { setSelectedTradeIdx(null); clearFocusedTrade(); setLastBacktestRun(r); applyRunToChart(r, []); setReportView("detail"); setMobileSection("report"); }} className={`group p-1.5 rounded cursor-pointer border ${activeRun?.id === r.id ? "border-[var(--tv-accent)] bg-[#2962ff18]" : "border-transparent hover:bg-[var(--tv-panel-hover)]"}`}>
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[11px]">{r.symbol} · {r.interval}</span>
                {!r.id.startsWith("pine-") && <button onClick={(e) => { e.stopPropagation(); void deleteBacktestRun(r.id); }} className="opacity-100 lg:opacity-0 lg:group-hover:opacity-100 p-0.5 hover:text-[#ef5350] cursor-pointer"><Trash2 className="w-3 h-3" /></button>}
              </div>
              <div className="flex items-center justify-between text-[10px] font-mono mt-0.5">
                <span className={r.metrics.total_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}>{r.metrics.total_return_pct >= 0 ? "+" : ""}{r.metrics.total_return_pct.toFixed(2)}%</span>
                <span className="text-[var(--tv-text-muted)]">{r.metrics.total_trades} 笔</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
