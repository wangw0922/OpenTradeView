import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../services/api";
import { KEYS } from "../storage";
import { useAppStore } from "../useAppStore";

describe("指标删除持久化与 Pine 脚本卸载防护", () => {
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    storageMap.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
    });
    vi.restoreAllMocks();
  });

  it("removeIndicator 删除全部默认指标后 localStorage 持久化为空数组 []", () => {
    const initial = useAppStore.getState().panes[0].indicators.map((i) => i.id);
    expect(initial.length).toBeGreaterThan(0);
    for (const id of initial) {
      useAppStore.getState().removeIndicator(id);
    }
    expect(useAppStore.getState().panes[0].indicators).toEqual([]);
    expect(storageMap.get(KEYS.paneIndicators)).toBe("[]");
  });

  it("applyLayoutById 恢复空指标数组时不会回退为默认指标", async () => {
    vi.spyOn(api, "getLayout").mockResolvedValue({
      id: "default",
      name: "默认工作区",
      updated_at: 1,
      config: {
        splitMode: "1",
        syncOptions: { symbol: false, interval: false, crosshair: true, timeRange: false },
        activePaneId: "pane-1",
        panes: [{ id: "pane-1", symbol: "NVDA", interval: "1d", sessionMode: "rth", chartStyle: "candles", indicators: [] }],
      },
    });
    await useAppStore.getState().applyLayoutById("default", { loadData: false });
    expect(useAppStore.getState().panes[0].indicators).toEqual([]);
    expect(storageMap.get(KEYS.paneIndicators)).toBe("[]");
  });

  it("unmountScript 乐观更新 mounted=false 并持久化，且后续 loadScripts 不会重新挂载", async () => {
    const script = {
      id: "pine-1",
      name: "动能密码",
      engine: "pine" as const,
      code: '//@version=5\nindicator("动能密码")\nplot(close)',
      params: {},
      source_url: "",
      inputs: {},
      mounted: true,
      mount_order: 0,
      updated_at: 1,
    };
    const updateSpy = vi.spyOn(api, "updateScript").mockResolvedValue({ ...script, mounted: false });
    vi.spyOn(api, "listScripts").mockResolvedValue([script]);

    useAppStore.setState({
      scripts: [script],
      mountedScripts: [
        {
          id: "pine-1",
          scriptId: "pine-1",
          name: "动能密码",
          visible: true,
          overlay: false,
          running: false,
          error: null,
          inputs: {},
          inputMetas: [],
          plots: [],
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
    });

    await useAppStore.getState().unmountScript("pine-1");
    expect(useAppStore.getState().mountedScripts).toEqual([]);
    expect(useAppStore.getState().scripts[0].mounted).toBe(false);
    expect(updateSpy).toHaveBeenCalledWith("pine-1", { mounted: false });

    // 即使后端仍返回旧快照 mounted=true，二次 loadScripts 也不应把已卸载脚本重新挂载
    await useAppStore.getState().loadScripts();
    expect(useAppStore.getState().mountedScripts).toEqual([]);
  });
});
