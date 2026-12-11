import { describe, expect, it, vi } from "vitest";
import { api } from "../../services/api";
import * as pineRunner from "../../utils/pineRunner";
import { useAppStore } from "../useAppStore";
import type { Bar, MountedScriptOverlay, Quote } from "../../types/market";

describe("实时行情状态与增量 K 线 Store", () => {
  it("upsertQuote 记录涨跌跳动方向并更新 lastTickAt", () => {
    const store = useAppStore.getState();
    const baseQuote: Quote = {
      symbol: "BTC-USD",
      name: "BTC-USD",
      price: 95000,
      prev_close: 94000,
      change: 1000,
      change_percent: 1.06,
      market_type: "crypto",
      session: "24x7",
      session_label: "7×24",
      currency: "USD",
      updated_at: 1764700000,
    };
    store.upsertQuote(baseQuote);
    expect(useAppStore.getState().quotes["BTC-USD"]?.price).toBe(95000);
    expect(useAppStore.getState().quoteDirections["BTC-USD"]).toBeUndefined();

    store.upsertQuote({ ...baseQuote, price: 95120, updated_at: 1764700001 });
    expect(useAppStore.getState().quoteDirections["BTC-USD"]?.dir).toBe("up");

    store.upsertQuote({ ...baseQuote, price: 94980, updated_at: 1764700002 });
    expect(useAppStore.getState().quoteDirections["BTC-USD"]?.dir).toBe("down");
    expect(useAppStore.getState().streamStatus.lastTickAt).toBeGreaterThan(0);

    // 时间戳更旧的 REST 预取或滞后推送不应覆盖当前最新实时报价
    store.upsertQuote({ ...baseQuote, price: 91000, updated_at: 1764699999 });
    expect(useAppStore.getState().quotes["BTC-USD"]?.price).toBe(94980);
    expect(useAppStore.getState().quotes["BTC-USD"]?.updated_at).toBe(1764700002);
  });

  it("upsertLiveBar 支持同时间戳原地更新与新周期柱追加并遵守 RTH 过滤", () => {
    const pane = useAppStore.getState().panes[0];
    const seed: Bar = {
      ts: 1764700200,
      open: 150,
      high: 151,
      low: 149.5,
      close: 150.5,
      volume: 100,
      session: "regular",
      trade_date: "2025-12-02",
    };
    useAppStore.setState((s) => ({
      panes: s.panes.map((p, idx) =>
        idx === 0 ? { ...p, symbol: "AAPL", interval: "5m", marketType: "us_equity", sessionMode: "rth", bars: [seed] } : p
      ),
    }));

    // RTH 模式下盘后实时 bar 应被过滤
    useAppStore.getState().upsertLiveBar("AAPL", "5m", {
      ...seed,
      ts: 1764700500,
      close: 152,
      session: "post",
    });
    expect(useAppStore.getState().panes[0].bars).toHaveLength(1);

    // 同 ts 覆盖最后一根
    useAppStore.getState().upsertLiveBar("AAPL", "5m", {
      ...seed,
      high: 152.5,
      close: 152.2,
      volume: 220,
    });
    expect(useAppStore.getState().panes[0].bars).toHaveLength(1);
    expect(useAppStore.getState().panes[0].bars[0].close).toBe(152.2);

    // 新 ts 追加一根新柱
    useAppStore.getState().upsertLiveBar("AAPL", "5m", {
      ...seed,
      ts: 1764700500,
      open: 152.2,
      high: 153,
      low: 152,
      close: 152.8,
      volume: 50,
    });
    expect(useAppStore.getState().panes[0].bars).toHaveLength(2);
    expect(useAppStore.getState().panes[0].bars[1].ts).toBe(1764700500);
    // 还原 pane symbol 避免影响其他测试
    useAppStore.setState((s) => ({
      panes: s.panes.map((p, idx) => (idx === 0 ? { ...p, symbol: pane.symbol, interval: pane.interval, bars: pane.bars } : p)),
    }));
  });

  it("setStreamStatus 可局部更新实时流连接状态", () => {
    useAppStore.getState().setStreamStatus({ connected: true, mode: "live", provider: "yahoo_ws" });
    const st = useAppStore.getState().streamStatus;
    expect(st.connected).toBe(true);
    expect(st.mode).toBe("live");
    expect(st.provider).toBe("yahoo_ws");
  });

  it("loadOlderPaneBars 支持去重前置拼接历史并同步 hasMoreHistory", async () => {
    const pane = useAppStore.getState().panes[0];
    const currentBars: Bar[] = [
      { ts: 1764700300, open: 10, high: 11, low: 9, close: 10.5, volume: 100, session: "regular", trade_date: "2025-12-02" },
      { ts: 1764700600, open: 10.5, high: 11.5, low: 10, close: 11, volume: 120, session: "regular", trade_date: "2025-12-02" },
    ];
    useAppStore.setState((s) => ({
      panes: s.panes.map((p, idx) =>
        idx === 0 ? { ...p, symbol: "NVDA", interval: "1d", bars: currentBars, hasMoreHistory: true, loadingOlderBars: false } : p
      ),
    }));

    const spy = vi.spyOn(api, "getBars").mockResolvedValueOnce({
      symbol: "NVDA",
      interval: "1d",
      session_mode: "eth",
      market_type: "us_equity",
      cache_hit: false,
      has_more: false,
      bars: [
        { ts: 1764600000, open: 8, high: 9, low: 7.5, close: 8.5, volume: 80, session: "regular", trade_date: "2025-12-01" },
        // 包含一条同时间戳边界数据，应被去重过滤
        { ts: 1764700300, open: 10, high: 11, low: 9, close: 10.5, volume: 100, session: "regular", trade_date: "2025-12-02" },
      ],
    });

    const added = await useAppStore.getState().loadOlderPaneBars(pane.id);
    expect(added).toBe(1);
    const updated = useAppStore.getState().panes[0];
    expect(updated.bars).toHaveLength(3);
    expect(updated.bars[0].ts).toBe(1764600000);
    expect(updated.hasMoreHistory).toBe(false);
    expect(updated.loadingOlderBars).toBe(false);
    spy.mockRestore();

    useAppStore.setState((s) => ({
      panes: s.panes.map((p, idx) => (idx === 0 ? { ...p, symbol: pane.symbol, interval: pane.interval, bars: pane.bars } : p)),
    }));
  });

  it("upsertLiveBar 实时触发可见 Pine 脚本静默重算且保持零闪屏、防高频漏算并遵循过滤条件", async () => {
    vi.useFakeTimers();
    const origState = useAppStore.getState();
    const pane = origState.panes[0];
    const seedBars: Bar[] = [
      { ts: 1764700200, open: 40, high: 41, low: 39.5, close: 40.5, volume: 1000, session: "overnight", trade_date: "2026-12-04" },
      { ts: 1764700500, open: 40.5, high: 41.2, low: 40.2, close: 40.8, volume: 1200, session: "overnight", trade_date: "2026-12-04" },
    ];
    const initialTable = [{ id: 1, position: "top_right", columns: 2, rows: 1, bgcolor: "#000", frame_color: "#333", frame_width: 1, border_color: "#222", border_width: 1, cells: [[{ text: "BIAS" }, { text: "40.80" }]] }];
    const mountedAsm: MountedScriptOverlay = {
      id: "asm-pro",
      scriptId: "asm-pro",
      name: "ASM Pro",
      shortTitle: "ASM Pro",
      visible: true,
      overlay: true,
      running: false,
      error: null,
      revision: 0,
      inputs: {},
      inputMetas: [],
      plots: [{ title: "EMA", color: "#38bdf8", pane: "main", data: [{ time: 1764700500, value: 40.7 }] }],
      fills: [],
      bgcolors: [],
      barcolors: [],
      shapes: [],
      lines: [],
      labels: [],
      boxes: [],
      tables: initialTable,
      markers: [],
    };

    const runSpy = vi.spyOn(pineRunner, "runPineScript").mockImplementation(async (_code, bars) => {
      const lastClose = bars[bars.length - 1]?.close ?? 0;
      return {
        title: "ASM Pro",
        shortTitle: "ASM Pro",
        overlay: true,
        inputMetas: [],
        plots: [{ title: "EMA", color: "#38bdf8", pane: "main", data: bars.map((b) => ({ time: b.ts, value: b.close })) }],
        fills: [],
        bgcolors: [],
        barcolors: [],
        shapes: [],
        lines: [],
        labels: [],
        boxes: [],
        tables: [{ ...initialTable[0], cells: [[{ text: "BIAS" }, { text: lastClose.toFixed(2) }]] }],
        markers: [],
        trades: [],
        equityCurve: [],
        metrics: null,
        warnings: [],
      };
    });

    try {
      useAppStore.setState((s) => ({
        activePaneId: pane.id,
        scripts: [
          {
            id: "asm-pro",
            name: "ASM Pro",
            engine: "pine",
            code: "//@version=5\nindicator('ASM Pro')\nplot(close)",
            params: {},
            source_url: "",
            inputs: {},
            mounted: true,
            mount_order: 0,
            updated_at: 1764700500,
          },
        ],
        mountedScripts: [mountedAsm],
        panes: s.panes.map((p, idx) => (idx === 0 ? { ...p, symbol: "SOXL", interval: "5m", sessionMode: "eth", marketType: "us_equity", bars: seedBars } : p)),
        replay: { ...s.replay, active: false, paneId: null },
      }));

      // 1. 高频连续推送同 K 线实时更新（节流合并且尾缘以最新值为准）
      useAppStore.getState().upsertLiveBar("SOXL", "5m", { ...seedBars[1], close: 41.1, high: 41.3 });
      useAppStore.getState().upsertLiveBar("SOXL", "5m", { ...seedBars[1], close: 41.55, high: 41.6 });
      // 静默重算等待期内不能清空原有 tables（零闪屏）
      expect(useAppStore.getState().mountedScripts[0].tables[0].cells[0][1].text).toBe("40.80");
      expect(runSpy).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(4100);
      expect(runSpy).toHaveBeenCalledTimes(1);
      const afterFirst = useAppStore.getState().mountedScripts[0];
      expect(afterFirst.tables[0].cells[0][1].text).toBe("41.55");
      expect((afterFirst.revision ?? 0)).toBeGreaterThan(0);

      // 2. 收线新柱快速重算（300ms）
      useAppStore.getState().upsertLiveBar("SOXL", "5m", { ts: 1764700800, open: 41.55, high: 42.0, low: 41.5, close: 41.9, volume: 300, session: "overnight", trade_date: "2026-12-04" });
      await vi.advanceTimersByTimeAsync(350);
      expect(runSpy).toHaveBeenCalledTimes(2);
      const afterSecond = useAppStore.getState().mountedScripts[0];
      expect(afterSecond.tables[0].cells[0][1].text).toBe("41.90");
      expect((afterSecond.revision ?? 0)).toBeGreaterThan(afterFirst.revision ?? 0);

      // 3. 非活动标的、隐藏脚本或回放模式下不触发重算
      useAppStore.getState().upsertLiveBar("NVDA", "5m", { ts: 1764700800, open: 100, high: 101, low: 99, close: 100.5, volume: 10, session: "overnight", trade_date: "2026-12-04" });
      await vi.advanceTimersByTimeAsync(4200);
      expect(runSpy).toHaveBeenCalledTimes(2);

      useAppStore.setState((s) => ({ mountedScripts: s.mountedScripts.map((m) => ({ ...m, visible: false })) }));
      useAppStore.getState().upsertLiveBar("SOXL", "5m", { ts: 1764700800, open: 41.55, high: 42.5, low: 41.5, close: 42.4, volume: 500, session: "overnight", trade_date: "2026-12-04" });
      await vi.advanceTimersByTimeAsync(4200);
      expect(runSpy).toHaveBeenCalledTimes(2);

      useAppStore.setState((s) => ({
        mountedScripts: s.mountedScripts.map((m) => ({ ...m, visible: true })),
        replay: { ...s.replay, active: true, paneId: pane.id, cutoffIndex: 1 },
      }));
      useAppStore.getState().upsertLiveBar("SOXL", "5m", { ts: 1764701100, open: 42.4, high: 43, low: 42, close: 42.9, volume: 100, session: "overnight", trade_date: "2026-12-04" });
      await vi.advanceTimersByTimeAsync(4200);
      expect(runSpy).toHaveBeenCalledTimes(2);
    } finally {
      runSpy.mockRestore();
      vi.useRealTimers();
      useAppStore.setState({
        scripts: origState.scripts,
        mountedScripts: origState.mountedScripts,
        replay: origState.replay,
        panes: origState.panes,
      });
    }
  });

  it("upsertQuotesBatch 合并更新并跳过完全未变的重复行情推送", () => {
    const base: Quote = {
      symbol: "MSFT",
      name: "Microsoft",
      price: 420.5,
      prev_close: 418.0,
      change: 2.5,
      change_percent: 0.6,
      market_type: "us_equity",
      session: "regular",
      session_label: "盘中",
      currency: "USD",
      updated_at: 1764700100,
    };
    useAppStore.getState().upsertQuotesBatch([base]);
    const refAfterFirst = useAppStore.getState().quotes;
    expect(refAfterFirst["MSFT"]?.price).toBe(420.5);

    // 价格/涨跌/成交量完全相同且时间戳不领先 -> 应跳过 set()，保持 quotes 引用不变
    useAppStore.getState().upsertQuotesBatch([{ ...base, updated_at: 1764700105 }]);
    expect(useAppStore.getState().quotes).toBe(refAfterFirst);

    // 批量传入多个标的
    useAppStore.getState().upsertQuotesBatch([
      { ...base, price: 421.0, change: 3.0, change_percent: 0.72, updated_at: 1764700110 },
      { ...base, symbol: "QQQ", name: "Invesco QQQ", price: 510.2, updated_at: 1764700110 },
    ]);
    expect(useAppStore.getState().quotes["MSFT"]?.price).toBe(421.0);
    expect(useAppStore.getState().quotes["QQQ"]?.price).toBe(510.2);
  });

  it("后台休眠裁剪超过 120 根的 K 线和 Pine 重绘数组并在回前台时触发恢复，且单窗格最多保留 3000 根", async () => {
    const origState = useAppStore.getState();
    const origPane = origState.panes[0];
    const bars3005: Bar[] = Array.from({ length: 3005 }, (_, i) => ({
      ts: 1764000000 + i * 300,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 10,
      session: "regular",
      trade_date: "2026-12-01",
    }));

    const loadSpy = vi.spyOn(useAppStore.getState(), "loadAllPanesData").mockResolvedValue(undefined);
    try {
      useAppStore.setState((s) => ({
        panes: s.panes.map((p, idx) => (idx === 0 ? { ...p, symbol: "SPY", interval: "5m", bars: bars3005 } : p)),
        mountedScripts: [
          {
            id: "s1",
            scriptId: "s1",
            name: "Test Pine",
            shortTitle: "Test",
            visible: true,
            overlay: true,
            running: false,
            error: null,
            inputs: {},
            inputMetas: [],
            plots: [{ title: "P", color: "#fff", pane: "main", data: [{ time: 1764000000, value: 100 }] }],
            fills: [],
            bgcolors: [],
            barcolors: [],
            shapes: [],
            lines: [],
            labels: [],
            boxes: [],
            tables: [],
            markers: [],
          },
        ],
      }));

      // liveBar 追加触发 MAX_PANE_BARS = 3000 上限截断
      useAppStore.getState().upsertLiveBar("SPY", "5m", {
        ts: bars3005[bars3005.length - 1].ts + 300,
        open: 101,
        high: 102,
        low: 100,
        close: 101.5,
        volume: 50,
        session: "regular",
        trade_date: "2026-12-02",
      });
      expect(useAppStore.getState().panes[0].bars).toHaveLength(3000);

      // 休眠：裁剪至最后 120 根，清空 Pine 重数组
      useAppStore.getState().hibernateBackgroundTab();
      expect(useAppStore.getState().panes[0].bars).toHaveLength(120);
      expect(useAppStore.getState().mountedScripts[0].plots).toHaveLength(0);

      // 回前台：触发 loadAllPanesData 恢复
      useAppStore.getState().resumeForegroundTab();
      expect(loadSpy).toHaveBeenCalledTimes(1);
    } finally {
      loadSpy.mockRestore();
      useAppStore.setState({
        panes: origState.panes.map((p, idx) => (idx === 0 ? origPane : p)),
        mountedScripts: origState.mountedScripts,
      });
    }
  });
});
