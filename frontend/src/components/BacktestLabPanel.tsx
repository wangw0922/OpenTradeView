import { Eye, EyeOff, Play, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useActivePane, useAppStore } from "../store/useAppStore";
import type { BacktestEquityPoint, BacktestRunRecord, Interval, ScriptTradeMarker } from "../types/market";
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

export function BacktestLabPanel() {
  const pane = useActivePane();
  const {
    scripts, timezone, mountedScripts, backtestRuns, lastBacktestRun, focusedTrade,
    loadScripts, loadBacktestRuns, setLastBacktestRun, deleteBacktestRun, setScriptOverlay, toggleScriptOverlayVisible, focusChartTimeRange, clearFocusedTrade,
  } = useAppStore(
    useShallow((s) => ({
      scripts: s.scripts, timezone: s.timezone, mountedScripts: s.mountedScripts, backtestRuns: s.backtestRuns,
      lastBacktestRun: s.lastBacktestRun, focusedTrade: s.focusedTrade, loadScripts: s.loadScripts, loadBacktestRuns: s.loadBacktestRuns,
      setLastBacktestRun: s.setLastBacktestRun, deleteBacktestRun: s.deleteBacktestRun,
      setScriptOverlay: s.setScriptOverlay, toggleScriptOverlayVisible: s.toggleScriptOverlayVisible, focusChartTimeRange: s.focusChartTimeRange, clearFocusedTrade: s.clearFocusedTrade,
    }))
  );
  const scriptOverlay = mountedScripts.find((m) => m.id === "backtest-overlay") ?? null;

  const [engine, setEngine] = useState<"python" | "pine">("python");
  const [selectedScriptId, setSelectedScriptId] = useState("");
  const [code, setCode] = useState("");
  const [initialCash, setInitialCash] = useState("100000");
  const [commissionPct, setCommissionPct] = useState("0.1");
  const [slippageBps, setSlippageBps] = useState("2");
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedTradeIdx, setSelectedTradeIdx] = useState<number | null>(null);
  const [mobileSection, setMobileSection] = useState<"config" | "report" | "history">("config");

  const filteredScripts = scripts.filter((s) => s.engine === engine);
  useEffect(() => {
    if (!scripts.length) void loadScripts();
    if (!backtestRuns.length) void loadBacktestRuns();
  }, [scripts.length, backtestRuns.length, loadScripts, loadBacktestRuns]);

  useEffect(() => {
    if (filteredScripts.length && !filteredScripts.some((s) => s.id === selectedScriptId)) {
      setSelectedScriptId(filteredScripts[0].id);
      setCode(filteredScripts[0].code);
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
      setMobileSection("report");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "策略回测执行失败");
      setMobileSection("report");
    } finally { setRunning(false); }
  };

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

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-2 text-xs overflow-hidden">
      <div className="flex lg:hidden items-center gap-1 shrink-0 bg-[var(--tv-panel)] p-1 rounded border border-[var(--tv-border)]">
        {([["config", "策略参数"], ["report", "回测报告"], ["history", `历史 (${backtestRuns.length})`]] as const).map(([id, label]) => (
          <button key={id} onClick={() => setMobileSection(id)} className={`flex-1 py-1.5 rounded text-[11px] cursor-pointer transition ${mobileSection === id ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}>{label}</button>
        ))}
      </div>

      <div className={`${mobileSection === "config" ? "flex flex-1" : "hidden"} lg:flex lg:flex-none lg:w-80 shrink-0 border border-[var(--tv-border)] rounded bg-[var(--tv-panel)] flex-col overflow-hidden`}>
        <div className="p-2 border-b border-[var(--tv-border)] space-y-2">
          <div className="flex items-center gap-1 bg-[var(--tv-bg)] p-0.5 rounded border border-[var(--tv-border)]">
            {([["python", "Python (Backtesting.py)"], ["pine", "PineTS (浏览器)"]] as const).map(([k, lbl]) => (
              <button key={k} onClick={() => setEngine(k)} className={`flex-1 py-1 rounded text-[11px] cursor-pointer ${engine === k ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}>{lbl}</button>
            ))}
          </div>
          <select value={selectedScriptId} onChange={(e) => { setSelectedScriptId(e.target.value); const f = filteredScripts.find((s) => s.id === e.target.value); if (f) setCode(f.code); }} className="w-full px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[var(--tv-text)] outline-none">
            {filteredScripts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            {[["初始资金", initialCash, setInitialCash, "1"], ["佣金 %", commissionPct, setCommissionPct, "0.01"], ["滑点 bps", slippageBps, setSlippageBps, "1"]].map(([lbl, val, setter, step]) => (
              <label key={lbl as string} className="space-y-0.5">
                <span className="text-[var(--tv-text-muted)]">{lbl as string}</span>
                <input type="number" step={step as string} value={val as string} onChange={(e) => (setter as (v: string) => void)(e.target.value)} className="w-full px-1.5 py-0.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none" />
              </label>
            ))}
          </div>
          <button onClick={() => void handleRunBacktest()} disabled={running} className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded bg-[var(--tv-accent)] text-white font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer">
            <Play className="w-3.5 h-3.5" /><span>{running ? "正在执行回测..." : `在 ${pane.symbol} (${pane.interval}) 运行回测`}</span>
          </button>
        </div>
        <textarea value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} className="flex-1 p-2 bg-[var(--tv-bg)] text-[var(--tv-text)] font-mono text-[11px] leading-snug outline-none resize-none" />
      </div>

      <div className={`${mobileSection === "report" ? "flex" : "hidden"} lg:flex flex-1 min-w-0 min-h-0 border border-[var(--tv-border)] rounded bg-[var(--tv-panel)] p-2.5 flex-col gap-2 overflow-y-auto`}>
        {errorMsg && <div className="p-2 rounded bg-[#ef5350]/15 text-[#ef5350]">{errorMsg}</div>}
        {!activeRun ? (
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
            <div key={r.id} onClick={() => { setSelectedTradeIdx(null); setLastBacktestRun(r); applyRunToChart(r, []); setMobileSection("report"); }} className={`group p-1.5 rounded cursor-pointer border ${activeRun?.id === r.id ? "border-[var(--tv-accent)] bg-[#2962ff18]" : "border-transparent hover:bg-[var(--tv-panel-hover)]"}`}>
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
