import { describe, expect, it } from "vitest";
import type { Quote } from "../../types/market";
import { buildDocumentTitle, buildRouteUrl, parseUrlToRoute } from "../urlRouter";

describe("History API 网页路由工具 (urlRouter)", () => {
  it("parseUrlToRoute 可正确解析图表面板、云图、量化控制台和特殊符号标的", () => {
    expect(parseUrlToRoute("/", "")).toEqual({ hasExplicitRoute: false });

    expect(parseUrlToRoute("/heatmap", "?overview=1")).toEqual({
      hasExplicitRoute: true,
      view: "heatmap",
      overview: true,
    });
    expect(parseUrlToRoute("/heatmap/", "")).toEqual({
      hasExplicitRoute: true,
      view: "heatmap",
      overview: false,
    });
    expect(parseUrlToRoute("/quant", "")).toEqual({
      hasExplicitRoute: true,
      view: "quant",
    });
    expect(parseUrlToRoute("/gg", "")).toEqual({
      hasExplicitRoute: true,
      view: "gg",
    });
    expect(buildRouteUrl({ view: "gg", symbol: "AAPL", interval: "5m", sessionMode: "eth", overview: false, splitMode: "1" })).toBe("/gg");
    expect(buildDocumentTitle({ view: "gg", symbol: "AAPL", interval: "5m", sessionMode: "eth", overview: false, splitMode: "1" })).toBe("GG 选股 · OpenTradeView");

    expect(parseUrlToRoute("/chart/NVDA", "?tf=15m&session=rth&overview=1&split=4")).toEqual({
      hasExplicitRoute: true,
      view: "chart",
      symbol: "NVDA",
      interval: "15m",
      sessionMode: "rth",
      overview: true,
      splitMode: "4",
    });

    expect(parseUrlToRoute("/chart/GC%3DF", "?tf=1h")).toEqual({
      hasExplicitRoute: true,
      view: "chart",
      symbol: "GC=F",
      interval: "1h",
    });
    expect(parseUrlToRoute("/chart/%5EGSPC", "?tf=invalid&split=bad&session=xxx")).toEqual({
      hasExplicitRoute: true,
      view: "chart",
      symbol: "^GSPC",
    });
  });

  it("buildRouteUrl 仅保留非默认参数并编码特殊标的", () => {
    expect(
      buildRouteUrl({
        view: "chart",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("/chart/AAPL?tf=5m");

    expect(
      buildRouteUrl({
        view: "chart",
        symbol: "BTC-USD",
        interval: "15m",
        sessionMode: "rth",
        overview: true,
        splitMode: "2h",
      })
    ).toBe("/chart/BTC-USD?tf=15m&session=rth&overview=1&split=2h");

    expect(
      buildRouteUrl({
        view: "chart",
        symbol: "^GSPC",
        interval: "1d",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("/chart/%5EGSPC?tf=1d");

    expect(
      buildRouteUrl({
        view: "heatmap",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("/heatmap");

    expect(
      buildRouteUrl({
        view: "heatmap",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: true,
        splitMode: "1",
      })
    ).toBe("/heatmap?overview=1");

    expect(
      buildRouteUrl({
        view: "quant",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("/quant");
  });

  it("buildDocumentTitle 根据视图和实时报价生成动态标签页标题", () => {
    expect(
      buildDocumentTitle({
        view: "heatmap",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("大盘云图 · OpenTradeView");

    expect(
      buildDocumentTitle({
        view: "quant",
        symbol: "AAPL",
        interval: "5m",
        sessionMode: "eth",
        overview: false,
        splitMode: "1",
      })
    ).toBe("量化控制台 · OpenTradeView");

    const q: Quote = {
      symbol: "NVDA",
      name: "NVIDIA",
      price: 126.23,
      prev_close: 125.0,
      change: 1.23,
      change_percent: 0.98,
      market_type: "us_equity",
      session: "regular",
      session_label: "盘中",
      currency: "USD",
      updated_at: 1764700000,
    };
    expect(
      buildDocumentTitle(
        {
          view: "chart",
          symbol: "NVDA",
          interval: "15m",
          sessionMode: "eth",
          overview: false,
          splitMode: "1",
        },
        q
      )
    ).toBe("NVDA 126.23 (+0.98%) · 15m · OpenTradeView");

    expect(
      buildDocumentTitle(
        {
          view: "chart",
          symbol: "AAPL",
          interval: "5m",
          sessionMode: "eth",
          overview: false,
          splitMode: "1",
        },
        q
      )
    ).toBe("AAPL · 5m · OpenTradeView");
  });
});
