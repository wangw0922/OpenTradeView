import { describe, expect, it } from "vitest";
import { computeTradeFocusLogicalRange } from "../chartFocusRange";

const makeBars = (count: number, step = 3600) =>
  Array.from({ length: count }, (_, i) => ({ ts: 1700000000 + i * step }));

describe("computeTradeFocusLogicalRange", () => {
  it("空数组或非法时间戳返回 null", () => {
    expect(computeTradeFocusLogicalRange([], 100, 200)).toBeNull();
    expect(computeTradeFocusLogicalRange(makeBars(10), Number.NaN, 200)).toBeNull();
  });

  it("常规区间自动添加留白且兼容起止时间倒序", () => {
    const bars = makeBars(200);
    const r1 = computeTradeFocusLogicalRange(bars, bars[50].ts, bars[90].ts);
    const r2 = computeTradeFocusLogicalRange(bars, bars[90].ts, bars[50].ts);
    expect(r1).toEqual({ from: 40, to: 100 });
    expect(r2).toEqual(r1);
  });

  it("单柱开平仓自动保底窗口宽度且不越界", () => {
    const bars = makeBars(100);
    expect(computeTradeFocusLogicalRange(bars, bars[50].ts, bars[50].ts)).toEqual({ from: 40, to: 60 });
    expect(computeTradeFocusLogicalRange(bars, bars[0].ts, bars[1].ts)).toEqual({ from: 0, to: 11 });
    expect(computeTradeFocusLogicalRange(bars, bars[98].ts, bars[99].ts)).toEqual({ from: 89, to: 99 });
  });
});
