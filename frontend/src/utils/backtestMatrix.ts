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
