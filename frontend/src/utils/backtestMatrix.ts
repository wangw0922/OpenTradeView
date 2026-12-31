import type {
  BacktestRunRecord,
  Interval,
  ScriptPlotSeries,
  ScriptTradeMarker,
} from "../types/market";

export const MATRIX_INTERVAL_OPTIONS: Array<{ id: Interval; label: string }> = [
  { id: "15m", label: "15分" },
  { id: "1h", label: "1时" },
  { id: "2h", label: "2时" },
  { id: "4h", label: "4时" },
  { id: "1d", label: "日线" },
];

export const DEFAULT_MATRIX_INTERVALS: Interval[] = ["1h", "2h", "4h", "1d"];
export const BACKTEST_LAB_PREFS_KEY = "openview_backtest_lab_prefs";

const VALID_MATRIX_INTERVALS = new Set<Interval>(MATRIX_INTERVAL_OPTIONS.map((o) => o.id));

export interface BacktestLabPrefs {
  engine?: "python" | "pine";
  labMode?: "matrix" | "single";
  matrixIntervals?: Interval[];
  matrixScriptIdsByEngine?: Partial<Record<"python" | "pine", string[]>>;
  singleScriptIdByEngine?: Partial<Record<"python" | "pine", string>>;
}

export function loadBacktestLabPrefs(): BacktestLabPrefs {
  try {
    const raw = window.localStorage.getItem(BACKTEST_LAB_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: BacktestLabPrefs = {};
    if (parsed.engine === "python" || parsed.engine === "pine") out.engine = parsed.engine;
    if (parsed.labMode === "matrix" || parsed.labMode === "single") out.labMode = parsed.labMode;
    if (Array.isArray(parsed.matrixIntervals)) {
      const ivs = parsed.matrixIntervals.filter(
        (x): x is Interval => typeof x === "string" && VALID_MATRIX_INTERVALS.has(x as Interval)
      );
      if (ivs.length > 0) out.matrixIntervals = ivs;
    }
    if (parsed.matrixScriptIdsByEngine && typeof parsed.matrixScriptIdsByEngine === "object") {
      const m = parsed.matrixScriptIdsByEngine as Record<string, unknown>;
      const next: Partial<Record<"python" | "pine", string[]>> = {};
      if (Array.isArray(m.pine)) next.pine = m.pine.filter((x): x is string => typeof x === "string");
      if (Array.isArray(m.python)) next.python = m.python.filter((x): x is string => typeof x === "string");
      if (next.pine !== undefined || next.python !== undefined) out.matrixScriptIdsByEngine = next;
    }
    if (parsed.singleScriptIdByEngine && typeof parsed.singleScriptIdByEngine === "object") {
      const m = parsed.singleScriptIdByEngine as Record<string, unknown>;
      const next: Partial<Record<"python" | "pine", string>> = {};
      if (typeof m.pine === "string" && m.pine) next.pine = m.pine;
      if (typeof m.python === "string" && m.python) next.python = m.python;
      if (next.pine !== undefined || next.python !== undefined) out.singleScriptIdByEngine = next;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBacktestLabPrefs(prefs: BacktestLabPrefs): void {
  try {
    window.localStorage.setItem(BACKTEST_LAB_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略隐私模式或存储配额异常
  }
}

/**
 * 解析恢复的策略 ID 列表：
 * - savedIds === undefined：首次使用，返回 fallbackIds
 * - savedIds.length === 0：尊重用户主动「清空」，返回 []
 * - 其他：过滤出仍存在的脚本；若全被删除（交集为空），回退到 fallbackIds
 */
export function resolveSavedScriptIds(
  availableIds: string[],
  savedIds: string[] | undefined,
  fallbackIds: string[]
): string[] {
  if (savedIds === undefined) return fallbackIds;
  if (savedIds.length === 0) return [];
  const avail = new Set(availableIds);
  const kept = savedIds.filter((id) => avail.has(id));
  return kept.length > 0 ? kept : fallbackIds;
}

export type MatrixSortKey =
  | "total_return_pct"
  | "win_rate_pct"
  | "profit_factor"
  | "max_drawdown_pct"
  | "sharpe_ratio"
  | "total_trades";

export interface MatrixCellResult {
  key: string; // `${scriptId}::${interval}`
  scriptId: string;
  scriptName: string;
  interval: Interval;
  status: "ok" | "no_signal" | "error";
  error?: string;
  run?: BacktestRunRecord;
  overlayPlots?: ScriptPlotSeries[];
  overlayMarkers?: ScriptTradeMarker[];
}

export function getMatrixCellKey(scriptId: string, interval: Interval): string {
  return `${scriptId}::${interval}`;
}

export function getMatrixIntervalLabel(interval: Interval): string {
  return MATRIX_INTERVAL_OPTIONS.find((o) => o.id === interval)?.label ?? interval;
}

/** 识别含 strategy(...) 或具备 BUY/SELL 信号特征（排除 GEX 期权墙）的可回测 Pine 脚本。 */
export function isBacktestablePineScript(code: string): boolean {
  if (!code || /@openview-data\s+gex/i.test(code)) return false;
  if (/\bstrategy\s*\(/i.test(code)) return true;
  const hasMarker = /\b(plotshape|label\.new)\s*\(/i.test(code);
  const hasSignalWord = /\b(BUY|SELL|LONG|SHORT|买入|卖出|做多|做空|开多|开空)\b/i.test(code);
  return hasMarker && hasSignalWord;
}

/** 对批量回测结果排序：有效结果优先，最大回撤升序，其余指标降序。 */
export function sortMatrixResults(
  results: MatrixCellResult[],
  sortBy: MatrixSortKey
): MatrixCellResult[] {
  const okItems = results.filter((r) => r.status === "ok" && r.run);
  const restItems = results.filter((r) => !(r.status === "ok" && r.run));
  const sorted = [...okItems].sort((a, b) => {
    const ma = a.run!.metrics;
    const mb = b.run!.metrics;
    if (sortBy === "max_drawdown_pct") {
      return ma.max_drawdown_pct - mb.max_drawdown_pct;
    }
    return mb[sortBy] - ma[sortBy];
  });
  return [...sorted, ...restItems];
}

/** 查找总收益率最高的有效组合。 */
export function findBestMatrixResult(
  results: MatrixCellResult[]
): MatrixCellResult | null {
  const sorted = sortMatrixResults(results, "total_return_pct");
  const first = sorted[0];
  return first && first.status === "ok" && first.run ? first : null;
}
