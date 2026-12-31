import { describe, expect, it } from "vitest";
import {
  applyClosedWeekMode,
  buildGGExportCsv,
  calcDkqs,
  calcGGMetrics,
  calcTurnMarks,
  calcWeeklyGGData,
  matchesComboFilter,
  resolveWeekSnapshot,
  type GGBar,
} from "../ggEngine";

function makeSyntheticBars(count: number, startDate = "2024-01-02", trend = 0.25): GGBar[] {
  const bars: GGBar[] = [];
  const d = new Date(`${startDate}T00:00:00Z`);
  let price = 100;
  while (bars.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const wave = Math.sin(bars.length * 0.14) * 3.5;
      const open = price;
      const close = Math.max(10, price + trend + wave * 0.2);
      const high = Math.max(open, close) + 1.5;
      const low = Math.min(open, close) - 1.5;
      bars.push({
        t: d.toISOString().slice(0, 10),
        o: Number(open.toFixed(2)),
        h: Number(high.toFixed(2)),
        l: Number(low.toFixed(2)),
        c: Number(close.toFixed(2)),
        v: 1_000_000 + bars.length * 1_000,
        a: Number(close.toFixed(2)),
      });
      price = close;
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return bars;
}

describe("ggEngine V15 features", () => {
  it("calcTurnMarks detects low turn up and cools down high turn down by 9 bars", () => {
    const gg = [15, 12, 9, 8, 9.5, 92, 95, 93, 96, 94, 93, 92, 91, 95, 96, 92];
    const mom = [1, 1, -1, -2, -1, 10, 12, 11, 10, 9, 8, 7, 6, 12, 14, 10];
    const marks = calcTurnMarks(gg, mom);
    expect(marks[4]).toBe(1);
    expect(marks[7]).toBe(-1);
    // 索引 9 距离 7 仅 2 根，不能再次触发高位拐头向下
    expect(marks[9]).toBe(0);
    // 索引 15 距离 7 为 8（未超过 8），同样不应触发
    expect(marks[15]).toBe(0);
  });

  it("calcWeeklyGGData and resolveWeekSnapshot handle partial vs closed week", () => {
    const bars = makeSyntheticBars(340, "2024-01-02", 0.15);
    // 确保最后一周未收盘（截断到某个周二）
    while (bars.length > 300) {
      const last = bars[bars.length - 1];
      if (new Date(`${last.t}T00:00:00Z`).getUTCDay() === 2) break;
      bars.pop();
    }
    const weekly = calcWeeklyGGData(bars);
    expect(weekly.partial).toBe(true);
    expect(weekly.points.length).toBeGreaterThan(2);

    const openSnap = resolveWeekSnapshot(weekly, false);
    const closedSnap = resolveWeekSnapshot(weekly, true);
    expect(openSnap.weekState).toBe("周内暂定");
    expect(closedSnap.weekState).toBe("已收周");
    expect(closedSnap.weekDate < openSnap.weekDate).toBe(true);

    const row = calcGGMetrics("TEST", bars);
    expect(row).not.toBeNull();
    const closedRow = applyClosedWeekMode(row!, true);
    expect(closedRow.weekState).toBe("已收周");
    expect(closedRow.weekDate).toBe(closedSnap.weekDate);
  });

  it("calcDkqs excludes latest bar and computes resonance levels and averages", () => {
    const bars = makeSyntheticBars(300, "2024-01-02", 0.1);
    const last = bars[bars.length - 1];
    // 把最后一根的高点抬高到异常值，不应影响 R5..R250 的原始前高
    bars[bars.length - 1] = { ...last, h: 9999, l: 1, c: 120 };
    const dkqs = calcDkqs(bars);
    expect(dkqs.asof).toBe(bars[bars.length - 2].t);
    expect(dkqs.raw.map((r) => r.period)).toEqual([5, 10, 20, 60, 120, 250]);
    for (const r of dkqs.raw) {
      if (r.R !== undefined) expect(r.R).toBeLessThan(9000);
      if (r.S !== undefined) expect(r.S).toBeGreaterThan(5);
    }
    expect(dkqs.levels.map((l) => l.id)).toEqual(["R1", "R2", "R3", "S1", "S2", "S3"]);
    expect(dkqs.averages.map((a) => a.name)).toEqual(["EXP12", "EXP50", "MA271"]);
    expect(dkqs.averages[2].values[269]).toBeNull();
    expect(dkqs.averages[2].values[270]).not.toBeNull();
  });

  it("matchesComboFilter enforces combined rules and deviation bounds", () => {
    const bars = makeSyntheticBars(300, "2024-01-02", 0.1);
    const row = calcGGMetrics("NVDA", bars)!;
    const dev = row.devPct!;

    expect(matchesComboFilter(row, { rules: [], loGap: null, hiGap: null })).toBe(true);
    expect(matchesComboFilter(row, { rules: [], loGap: dev, hiGap: dev })).toBe(true);
    expect(matchesComboFilter(row, { rules: [], loGap: 10, hiGap: 0 })).toBe(false);
    expect(matchesComboFilter(row, { rules: ["above"], loGap: null, hiGap: null })).toBe(dev > 0);
  });

  it("buildGGExportCsv includes daily/weekly signal columns", () => {
    const bars = makeSyntheticBars(300, "2024-01-02", 0.1);
    const row = calcGGMetrics("AMD", bars)!;
    const csv = buildGGExportCsv([row]);
    const lines = csv.replace(/^\uFEFF/, "").split("\n");
    expect(lines[0]).toContain("日线信号,周线信号,周线状态,周线日期");
    expect(lines[1].startsWith("AMD,")).toBe(true);
  });
});
