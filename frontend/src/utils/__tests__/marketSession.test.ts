import { describe, expect, it } from "vitest";
import { classifyUsMarketSession, getUsMarketSessionLabel, resolveEffectiveSessionMode } from "../marketSession";

describe("marketSession", () => {
  it("准确判定美东工作日盘前、盘中、盘后、夜盘与周末休市", () => {
    // 2026-12-16 为周三 (EST = UTC-5)
    expect(classifyUsMarketSession(new Date("2026-12-16T08:00:00Z"))).toBe("overnight"); // 03:00 ET
    expect(classifyUsMarketSession(new Date("2026-12-16T09:00:00Z"))).toBe("pre");       // 04:00 ET
    expect(classifyUsMarketSession(new Date("2026-12-16T14:29:00Z"))).toBe("pre");       // 09:29 ET
    expect(classifyUsMarketSession(new Date("2026-12-16T14:30:00Z"))).toBe("regular");   // 09:30 ET
    expect(classifyUsMarketSession(new Date("2026-12-16T20:59:00Z"))).toBe("regular");   // 15:59 ET
    expect(classifyUsMarketSession(new Date("2026-12-16T21:00:00Z"))).toBe("post");      // 16:00 ET
    expect(classifyUsMarketSession(new Date("2026-12-17T01:00:00Z"))).toBe("overnight"); // 20:00 ET

    // 周五晚 20:00 ET 起休市、周六全天休市、周日 20:00 ET 起开夜盘
    expect(classifyUsMarketSession(new Date("2026-12-19T01:00:00Z"))).toBe("closed");    // Fri 20:00 ET
    expect(classifyUsMarketSession(new Date("2026-12-19T18:00:00Z"))).toBe("closed");    // Sat 13:00 ET
    expect(classifyUsMarketSession(new Date("2026-12-21T00:59:00Z"))).toBe("closed");    // Sun 19:59 ET
    expect(classifyUsMarketSession(new Date("2026-12-21T01:00:00Z"))).toBe("overnight"); // Sun 20:00 ET
  });

  it("在 auto 模式下按时段自动映射 eth/rth，手动模式原样保留", () => {
    expect(resolveEffectiveSessionMode("auto", "regular")).toBe("rth");
    expect(resolveEffectiveSessionMode("auto", "closed")).toBe("rth");
    expect(resolveEffectiveSessionMode("auto", "pre")).toBe("eth");
    expect(resolveEffectiveSessionMode("auto", "post")).toBe("eth");
    expect(resolveEffectiveSessionMode("auto", "overnight")).toBe("eth");

    expect(resolveEffectiveSessionMode("eth", "regular")).toBe("eth");
    expect(resolveEffectiveSessionMode("rth", "overnight")).toBe("rth");
    expect(getUsMarketSessionLabel("regular")).toBe("盘中");
  });
});
