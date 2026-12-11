import { describe, expect, it } from "vitest";
import type { HeatmapItem, HeatmapSector } from "../../types/market";
import {
  computeNestedSectorTreemap,
  computeSectorTreemap,
  computeSquarifiedTreemap,
  getItemPerfPercent,
} from "../treemapLayout";

describe("Squarified Treemap 布局算法", () => {
  it("空数组返回空布局，单节点严密占满容器", () => {
    expect(computeSquarifiedTreemap([], { x: 0, y: 0, width: 400, height: 300 })).toEqual([]);
    const single = computeSquarifiedTreemap(
      [{ data: "AAPL", weight: 100 }],
      { x: 10, y: 20, width: 300, height: 200 }
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ data: "AAPL", x: 10, y: 20, width: 300, height: 200 });
  });

  it("多节点总面积严格守恒且全部落在容器边界内", () => {
    const rect = { x: 0, y: 0, width: 800, height: 500 };
    const nodes = computeSquarifiedTreemap(
      [
        { data: "A", weight: 500 },
        { data: "B", weight: 300 },
        { data: "C", weight: 150 },
        { data: "D", weight: 50 },
        { data: "E", weight: 0 }, // 自动兜底正权重
      ],
      rect
    );
    expect(nodes).toHaveLength(5);
    let totalArea = 0;
    for (const n of nodes) {
      expect(n.width).toBeGreaterThan(0);
      expect(n.height).toBeGreaterThan(0);
      expect(n.x).toBeGreaterThanOrEqual(rect.x - 1e-6);
      expect(n.y).toBeGreaterThanOrEqual(rect.y - 1e-6);
      expect(n.x + n.width).toBeLessThanOrEqual(rect.width + 1e-4);
      expect(n.y + n.height).toBeLessThanOrEqual(rect.height + 1e-4);
      totalArea += n.width * n.height;
    }
    expect(totalArea).toBeCloseTo(rect.width * rect.height, 2);
  });

  it("二层板块 Treemap 支持总市值、成交额与等权切换", () => {
    const sectors: HeatmapSector[] = [
      {
        name: "半导体",
        total_market_cap: 4000e9,
        total_dollar_volume: 10e9,
        avg_change_percent: 2.5,
        items: [
          {
            symbol: "NVDA",
            name: "NVIDIA",
            sector: "半导体",
            price: 140,
            prev_close: 135,
            change_percent: 3.7,
            volume: 50_000_000,
            dollar_volume: 7e9,
            market_cap: 3400e9,
          },
          {
            symbol: "AMD",
            name: "AMD",
            sector: "半导体",
            price: 130,
            prev_close: 132,
            change_percent: -1.5,
            volume: 20_000_000,
            dollar_volume: 3e9,
            market_cap: 600e9,
          },
        ],
      },
      {
        name: "软件",
        total_market_cap: 1000e9,
        total_dollar_volume: 10e9,
        avg_change_percent: 0.8,
        items: [
          {
            symbol: "MSFT",
            name: "Microsoft",
            sector: "软件",
            price: 420,
            prev_close: 416,
            change_percent: 0.96,
            volume: 23_000_000,
            dollar_volume: 10e9,
            market_cap: 1000e9,
          },
        ],
      },
    ];

    const mcapLayout = computeSectorTreemap(sectors, { x: 0, y: 0, width: 1000, height: 600 }, "market_cap");
    expect(mcapLayout).toHaveLength(2);
    const semiArea = mcapLayout[0].rect.width * mcapLayout[0].rect.height;
    const softArea = mcapLayout[1].rect.width * mcapLayout[1].rect.height;
    expect(semiArea).toBeGreaterThan(softArea * 3);

    const equalLayout = computeSectorTreemap(sectors, { x: 0, y: 0, width: 1000, height: 600 }, "equal");
    // 半导体 2 只 vs 软件 1 只，等权下比例约为 2:1
    const eqSemi = equalLayout.find((s) => s.sector.name === "半导体")!.rect;
    const eqSoft = equalLayout.find((s) => s.sector.name === "软件")!.rect;
    expect((eqSemi.width * eqSemi.height) / (eqSoft.width * eqSoft.height)).toBeCloseTo(2, 0);
  });

  it("三层嵌套 Treemap（板块 -> 细分行业 -> 个股）边界正确且单行业自动折叠标题栏", () => {
    const sectors: HeatmapSector[] = [
      {
        name: "Technology",
        total_market_cap: 5000e9,
        total_dollar_volume: 30e9,
        avg_change_percent: 2.0,
        items: [],
        industries: [
          {
            name: "Semiconductors",
            sector: "Technology",
            total_market_cap: 3500e9,
            total_dollar_volume: 20e9,
            avg_change_percent: 3.0,
            items: [
              { symbol: "NVDA", name: "NVIDIA", sector: "Technology", industry: "Semiconductors", price: 126, prev_close: 122, change_percent: 3.2, volume: 1e7, dollar_volume: 15e9, market_cap: 3000e9 },
              { symbol: "AMD", name: "AMD", sector: "Technology", industry: "Semiconductors", price: 150, prev_close: 147, change_percent: 2.0, volume: 5e6, dollar_volume: 5e9, market_cap: 500e9 },
            ],
          },
          {
            name: "Packaged Software",
            sector: "Technology",
            total_market_cap: 1500e9,
            total_dollar_volume: 10e9,
            avg_change_percent: -0.3,
            items: [
              { symbol: "MSFT", name: "Microsoft", sector: "Technology", industry: "Packaged Software", price: 440, prev_close: 441, change_percent: -0.25, volume: 3e6, dollar_volume: 10e9, market_cap: 1500e9 },
            ],
          },
        ],
      },
      {
        name: "Energy",
        total_market_cap: 1000e9,
        total_dollar_volume: 5e9,
        avg_change_percent: -4.0,
        items: [
          { symbol: "XOM", name: "Exxon", sector: "Energy", industry: "Integrated Oil", price: 110, prev_close: 115, change_percent: -4.0, volume: 4e6, dollar_volume: 5e9, market_cap: 1000e9 },
        ],
        industries: [
          {
            name: "Integrated Oil",
            sector: "Energy",
            total_market_cap: 1000e9,
            total_dollar_volume: 5e9,
            avg_change_percent: -4.0,
            items: [
              { symbol: "XOM", name: "Exxon", sector: "Energy", industry: "Integrated Oil", price: 110, prev_close: 115, change_percent: -4.0, volume: 4e6, dollar_volume: 5e9, market_cap: 1000e9 },
            ],
          },
        ],
      },
    ];
    sectors[0].items = [...sectors[0].industries![0].items, ...sectors[0].industries![1].items];

    const rootRect = { x: 0, y: 0, width: 1200, height: 700 };
    const nested = computeNestedSectorTreemap(sectors, rootRect, "market_cap");
    expect(nested).toHaveLength(2);

    const tech = nested.find((s) => s.sector.name === "Technology")!;
    const energy = nested.find((s) => s.sector.name === "Energy")!;
    expect(tech.headerHeight).toBe(20);
    expect(tech.industries).toHaveLength(2);
    // 多行业板块留出二级行业标题栏；单行业板块折叠二级标题栏
    expect(tech.industries[0].headerHeight).toBe(13);
    expect(energy.industries).toHaveLength(1);
    expect(energy.industries[0].headerHeight).toBe(0);

    for (const sec of nested) {
      for (const ind of sec.industries) {
        for (const leaf of ind.items) {
          expect(leaf.width).toBeGreaterThan(0);
          expect(leaf.height).toBeGreaterThan(0);
          expect(leaf.x).toBeGreaterThanOrEqual(ind.rect.x - 1e-4);
          expect(leaf.y).toBeGreaterThanOrEqual(ind.rect.y + ind.headerHeight - 1e-4);
          expect(leaf.x + leaf.width).toBeLessThanOrEqual(ind.rect.x + ind.rect.width + 1e-4);
          expect(leaf.y + leaf.height).toBeLessThanOrEqual(ind.rect.y + ind.rect.height + 1e-4);
        }
      }
    }
  });

  it("多周期绩效百分比提取 getItemPerfPercent", () => {
    const item: HeatmapItem = {
      symbol: "NVDA", name: "NVIDIA", sector: "Technology", price: 126, prev_close: 125,
      change_percent: 1.5, volume: 100, dollar_volume: 12600, market_cap: 3e12,
      perf_1w: 4.2, perf_1m: 11.3, perf_3m: 20.1, perf_6m: 35.4, perf_ytd: 48.9, perf_1y: 82.0,
    };
    expect(getItemPerfPercent(item, "1d")).toBe(1.5);
    expect(getItemPerfPercent(item, "1w")).toBe(4.2);
    expect(getItemPerfPercent(item, "1m")).toBe(11.3);
    expect(getItemPerfPercent(item, "3m")).toBe(20.1);
    expect(getItemPerfPercent(item, "6m")).toBe(35.4);
    expect(getItemPerfPercent(item, "ytd")).toBe(48.9);
    expect(getItemPerfPercent(item, "1y")).toBe(82.0);
  });
});
