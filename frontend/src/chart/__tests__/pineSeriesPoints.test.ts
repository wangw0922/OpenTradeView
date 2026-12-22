import { describe, expect, it } from "vitest";
import { PINE_LINE_BREAK_COLOR, toPineSeriesPoints } from "../pineSeriesPoints";

describe("toPineSeriesPoints", () => {
  it("style=linebr 时在 null 间隙前最后一个有效点设置透明色断开跨段连线", () => {
    const pts = [
      { time: 1, value: 91 },
      { time: 2, value: 93 },
      { time: 3, value: null },
      { time: 4, value: null },
      { time: 5, value: 92 }, // 孤立单点
      { time: 6, value: null },
      { time: 7, value: 94 },
      { time: 8, value: 95 },
    ];
    expect(toPineSeriesPoints("linebr", pts)).toEqual([
      { time: 1, value: 91 },
      { time: 2, value: 93, color: PINE_LINE_BREAK_COLOR },
      { time: 3 },
      { time: 4 },
      { time: 5, value: 92, color: PINE_LINE_BREAK_COLOR },
      { time: 6 },
      { time: 7, value: 94 },
      { time: 8, value: 95 },
    ]);
  });

  it("style=circles/cross 时过滤掉 null 点仅保留有效点", () => {
    const pts = [
      { time: 1, value: null },
      { time: 2, value: 87 },
      { time: 3, value: null },
    ];
    expect(toPineSeriesPoints("circles", pts)).toEqual([{ time: 2, value: 87 }]);
    expect(toPineSeriesPoints("cross", pts)).toEqual([{ time: 2, value: 87 }]);
  });

  it("普通 style=line 不注入透明色", () => {
    const pts = [
      { time: 1, value: 10 },
      { time: 2, value: null },
      { time: 3, value: 12 },
    ];
    expect(toPineSeriesPoints("line", pts)).toEqual([
      { time: 1, value: 10 },
      { time: 2 },
      { time: 3, value: 12 },
    ]);
  });
});
