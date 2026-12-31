import { describe, expect, it } from "vitest";
import {
  BACKTEST_LAB_PREFS_KEY,
  findBestMatrixResult,
  isBacktestablePineScript,
  loadBacktestLabPrefs,
  resolveSavedScriptIds,
  saveBacktestLabPrefs,
  sortMatrixResults,
  type MatrixCellResult,
} from "../backtestMatrix";

const mkCell = (
  scriptId: string,
  interval: "1h" | "2h" | "4h" | "1d",
  status: MatrixCellResult["status"],
  metrics?: Partial<{
    total_return_pct: number;
    win_rate_pct: number;
    profit_factor: number;
    max_drawdown_pct: number;
    sharpe_ratio: number;
    total_trades: number;
  }>
): MatrixCellResult => ({
  key: `${scriptId}::${interval}`,
  scriptId,
  scriptName: scriptId,
  interval,
  status,
  run:
    status === "ok"
      ? {
          id: `run-${scriptId}-${interval}`,
          script_id: scriptId,
          symbol: "AMD",
          interval,
          metrics: {
            total_return_pct: metrics?.total_return_pct ?? 0,
            annual_return_pct: 0,
            win_rate_pct: metrics?.win_rate_pct ?? 50,
            profit_factor: metrics?.profit_factor ?? 1,
            max_drawdown_pct: metrics?.max_drawdown_pct ?? 10,
            sharpe_ratio: metrics?.sharpe_ratio ?? 0.5,
            total_trades: metrics?.total_trades ?? 5,
            final_equity: 100000,
          },
          trades: [],
          equity_curve: [],
          created_at: 1,
        }
      : undefined,
});

describe("backtestMatrix", () => {
  it("准确识别可回测 Pine 策略与带信号指标，排除 GEX 与纯画线脚本", () => {
    expect(isBacktestablePineScript('//@version=5\nstrategy("Demo", overlay=true)')).toBe(true);
    expect(isBacktestablePineScript('//@version=5\nindicator("ASM")\nplotshape(sig, text="BUY")')).toBe(true);
    expect(isBacktestablePineScript('//@openview-data gex\nindicator("GEX")\nplotshape(sig, text="BUY")')).toBe(false);
    expect(isBacktestablePineScript('//@version=5\nindicator("MA")\nplot(ta.ema(close, 20))')).toBe(false);
  });

  it("按总收益率降序与最大回撤升序正确排序并沉底无信号/报错项", () => {
    const list = [
      mkCell("s1", "1h", "no_signal"),
      mkCell("s1", "4h", "ok", { total_return_pct: 120, max_drawdown_pct: 25 }),
      mkCell("s2", "1d", "error"),
      mkCell("s2", "1d", "ok", { total_return_pct: 511.15, max_drawdown_pct: 47.85 }),
      mkCell("s3", "2h", "ok", { total_return_pct: 60, max_drawdown_pct: 8 }),
    ];

    const byReturn = sortMatrixResults(list, "total_return_pct");
    expect(byReturn.slice(0, 3).map((x) => x.key)).toEqual(["s2::1d", "s1::4h", "s3::2h"]);
    expect(byReturn.slice(3).map((x) => x.status)).toEqual(["no_signal", "error"]);

    const byDd = sortMatrixResults(list, "max_drawdown_pct");
    expect(byDd.slice(0, 3).map((x) => x.key)).toEqual(["s3::2h", "s1::4h", "s2::1d"]);

    expect(findBestMatrixResult(list)?.key).toBe("s2::1d");
    expect(findBestMatrixResult([mkCell("s1", "1h", "no_signal")])).toBeNull();
  });

  it("resolveSavedScriptIds 正确区分首次默认、显式清空与部分失效", () => {
    const avail = ["a", "b", "c"];
    const fallback = ["a", "c"];
    expect(resolveSavedScriptIds(avail, undefined, fallback)).toEqual(["a", "c"]);
    expect(resolveSavedScriptIds(avail, [], fallback)).toEqual([]);
    expect(resolveSavedScriptIds(avail, ["b", "deleted"], fallback)).toEqual(["b"]);
    expect(resolveSavedScriptIds(avail, ["x", "y"], fallback)).toEqual(["a", "c"]);
  });

  it("loadBacktestLabPrefs / saveBacktestLabPrefs 正常读写并安全兜底异常数据", () => {
    const mem = new Map<string, string>();
    const origWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => mem.get(k) ?? null,
          setItem: (k: string, v: string) => { mem.set(k, v); },
        },
      },
    });
    try {
      saveBacktestLabPrefs({
        engine: "pine",
        labMode: "matrix",
        matrixIntervals: ["1h", "invalid" as "1h", "1d"],
        matrixScriptIdsByEngine: { pine: ["s1", "s2"] },
        singleScriptIdByEngine: { pine: "s2" },
      });
      expect(loadBacktestLabPrefs()).toEqual({
        engine: "pine",
        labMode: "matrix",
        matrixIntervals: ["1h", "1d"],
        matrixScriptIdsByEngine: { pine: ["s1", "s2"] },
        singleScriptIdByEngine: { pine: "s2" },
      });

      mem.set(BACKTEST_LAB_PREFS_KEY, "{bad-json");
      expect(loadBacktestLabPrefs()).toEqual({});
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
    }
  });
});
