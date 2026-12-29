import { describe, expect, it } from "vitest";
import { computeBarCountdown, formatAxisTickMark, formatBarVolume, formatPrice, formatUnixTime, formatVolume, isVolumeUnavailable } from "../time";

describe("M8 时间与格式化工具", () => {
  it("可精确计算各周期 K 线收盘倒计时", () => {
    // 整 3 分钟后第 25 秒（距离 180s 收盘还剩 155s = 02:35）
    expect(computeBarCountdown("3m", 1700000100_000 + 180_000 - 155_000)).toMatch(/^\d{2}:\d{2}$/);
    const aligned3m = 180_000 * 10000;
    expect(computeBarCountdown("3m", aligned3m + 25_000)).toBe("02:35");
    expect(computeBarCountdown("5m", 300_000 * 10000 + 60_000)).toBe("04:00");
    expect(computeBarCountdown("1h", 3600_000 * 5000 + 5_000)).toBe("59:55");
    expect(computeBarCountdown("4h", 14400_000 * 1000 + 3600_000)).toBe("03:00:00");
    expect(computeBarCountdown("1wk", Date.now())).toBeNull();
  });

  it("可格式化价格与成交量", () => {
    expect(formatPrice(1234.56)).toBe("1,234.56");
    expect(formatPrice(18.234)).toBe("18.23");
    expect(formatVolume(2_500_000)).toBe("2.50M");
  });

  it("盘前盘后夜盘无量时返回无数据，常规时段零值仍显示 0", () => {
    expect(isVolumeUnavailable({ volume: 0, session: "pre" })).toBe(true);
    expect(formatBarVolume({ volume: 0, session: "pre" })).toBe("无数据");
    expect(formatBarVolume({ volume: 0, session: "post" })).toBe("无数据");
    expect(formatBarVolume({ volume: 0, session: "overnight" })).toBe("无数据");

    expect(isVolumeUnavailable({ volume: 0, session: "regular" })).toBe(false);
    expect(formatBarVolume({ volume: 0, session: "regular" })).toBe("0");

    expect(isVolumeUnavailable({ volume: 1500, session: "pre" })).toBe(false);
    expect(formatBarVolume({ volume: 1500, session: "pre" })).toBe("1.50K");
  });

  it("formatAxisTickMark 严格按选定时区格式化横轴刻度而非硬编码 UTC", () => {
    // 2026-12-04 00:59:00 UTC = 2026-12-03 19:59:00 ET (EST UTC-5) = 2026-12-04 08:59:00 Asia/Shanghai
    const tsUtcMidnightPlus59 = Math.floor(Date.UTC(2026, 11, 4, 0, 59, 0) / 1000);
    expect(formatAxisTickMark(tsUtcMidnightPlus59, "America/New_York", 3)).toBe("19:59");
    expect(formatAxisTickMark(tsUtcMidnightPlus59, "Asia/Shanghai", 3)).toBe("08:59");
    expect(formatAxisTickMark(tsUtcMidnightPlus59, "America/New_York", 4)).toBe("19:59:00");
    expect(formatAxisTickMark(tsUtcMidnightPlus59, "America/New_York", 2)).toBe("12/03");
  });

  it("formatUnixTime 支持输出含完整年份的 24 小时制交易时间并兼容默认短格式", () => {
    const tsSep = Math.floor(Date.UTC(2025, 8, 12, 4, 0, 0) / 1000); // 2025-09-12 00:00 EDT
    expect(formatUnixTime(tsSep, "America/New_York", true, true)).toBe("2025/09/12 00:00");
    expect(formatUnixTime(tsSep, "America/New_York", true)).toBe("09/12 00:00");
    const tsDec = Math.floor(Date.UTC(2026, 11, 4, 0, 59, 0) / 1000);
    expect(formatUnixTime(tsDec, "America/New_York", true, true)).toBe("2026/12/03 19:59");
    expect(formatUnixTime(tsDec, "Asia/Shanghai", true, true)).toBe("2026/12/04 08:59");
  });
});
