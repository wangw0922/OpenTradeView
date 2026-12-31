import { describe, expect, it } from "vitest";
import type { IChartApi, ISeriesApi, SeriesAttachedParameter, SeriesType, Time } from "lightweight-charts";
import type { Bar } from "../../types/market";
import { computeTradeFocusLogicalRange } from "../chartFocusRange";
import { TradeHighlightPrimitive } from "../TradeHighlightPrimitive";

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

describe("TradeHighlightPrimitive", () => {
  it("无交易时 renderer 为 null，有交易且坐标可映射时输出有效 renderer", () => {
    const prim = new TradeHighlightPrimitive();
    const bars = Array.from({ length: 10 }, (_, i) => ({
      ts: 1700000000 + i * 86400,
      open: 100 + i,
      high: 105 + i,
      low: 95 + i,
      close: 102 + i,
      volume: 1000,
      session: "regular",
    })) as Bar[];

    const mockChart = {
      timeScale: () => ({
        timeToCoordinate: (ts: Time) => (Number(ts) - bars[0].ts) / 86400 * 10,
        logicalToCoordinate: (idx: number) => idx * 10,
      }),
    } as unknown as IChartApi;
    const mockSeries = {
      priceToCoordinate: (price: number) => 500 - price,
    } as unknown as ISeriesApi<SeriesType, Time>;

    prim.attached({ chart: mockChart, series: mockSeries, requestUpdate: () => undefined } as unknown as SeriesAttachedParameter<Time, SeriesType>);
    expect(prim.paneViews()[0].renderer()).toBeNull();

    prim.setData(
      {
        symbol: "NVDA",
        interval: "1d",
        side: "long",
        entryTime: bars[1].ts,
        exitTime: bars[7].ts,
        entryPrice: 101,
        exitPrice: 108,
        pnl: 700,
        returnPct: 6.93,
      },
      bars
    );
    expect(prim.paneViews()[0].renderer()).not.toBeNull();

    prim.setData(null, bars);
    expect(prim.paneViews()[0].renderer()).toBeNull();
  });
});
