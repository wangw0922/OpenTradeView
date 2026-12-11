import type { ColorScheme, HeatmapPerfPeriod } from "../types/market";

export const FULL_MAP_POOL_OPTIONS: Array<{ id: string; label: string; badge?: string }> = [
  { id: "sp500", label: "S&P 500 标普全盘", badge: "500" },
  { id: "nasdaq100", label: "Nasdaq 100 纳指", badge: "100" },
  { id: "dow30", label: "Dow 30 道琼斯", badge: "30" },
  { id: "us_all", label: "全美股 Top 500", badge: "全美" },
  { id: "etf", label: "美股 ETF Top 120", badge: "ETF" },
];

export const LEGACY_POOL_OPTIONS: Array<{ id: string; label: string }> = [
  { id: "sp_core", label: "标普核心 59 精选" },
  { id: "nasdaq_core", label: "纳指核心科技" },
  { id: "watchlist", label: "我的自选股云图" },
];

export const PERF_PERIOD_OPTIONS: Array<{ id: HeatmapPerfPeriod; label: string; shortLabel: string; maxScale: number }> = [
  { id: "1d", label: "今日 1D", shortLabel: "1D", maxScale: 3 },
  { id: "1w", label: "1周 1W", shortLabel: "1W", maxScale: 6 },
  { id: "1m", label: "1月 1M", shortLabel: "1M", maxScale: 12 },
  { id: "3m", label: "3月 3M", shortLabel: "3M", maxScale: 20 },
  { id: "6m", label: "半年 6M", shortLabel: "6M", maxScale: 30 },
  { id: "ytd", label: "年初 YTD", shortLabel: "YTD", maxScale: 30 },
  { id: "1y", label: "1年 1Y", shortLabel: "1Y", maxScale: 35 },
];

const SECTOR_CN_MAP: Record<string, string> = {
  Technology: "科技",
  "Communication Services": "通信服务",
  "Consumer Cyclical": "可选消费",
  "Consumer Defensive": "必选消费",
  Financial: "金融",
  Healthcare: "医疗健康",
  Industrials: "工业",
  Energy: "能源",
  Utilities: "公用事业",
  "Real Estate": "房地产",
  "Basic Materials": "基础材料",
  Equity: "股票型 ETF",
  "Fixed Income": "债券固收 ETF",
  Commodities: "大宗商品 ETF",
  Currency: "外汇 ETF",
  Alternatives: "另类策略 ETF",
  "Multi-Asset": "多资产 ETF",
};

export function formatSectorTitle(name: string): string {
  const cn = SECTOR_CN_MAP[name];
  return cn ? `${name.toUpperCase()} (${cn})` : name;
}

export function getPeriodMaxScale(period: HeatmapPerfPeriod): number {
  return PERF_PERIOD_OPTIONS.find((p) => p.id === period)?.maxScale ?? 3;
}

/** Finviz 高对比 7 阶色板：依据周期阈值自适应，支持国际绿涨红跌与 A 股红涨绿跌。 */
export function getHeatmapTileColor(pct: number, scheme: ColorScheme, maxScale = 3): string {
  const neutralThreshold = maxScale * 0.04;
  const ratio = Math.abs(pct) / Math.max(maxScale, 1);
  if (Math.abs(pct) < neutralThreshold) return "#363a45";
  const isGreen = (scheme === "intl" && pct >= 0) || (scheme === "cn" && pct < 0);
  if (isGreen) {
    if (ratio >= 0.92) return "#16b34a";
    if (ratio >= 0.55) return "#22914b";
    if (ratio >= 0.24) return "#2b6f47";
    return "#2f4e3d";
  }
  if (ratio >= 0.92) return "#ea2d2d";
  if (ratio >= 0.55) return "#bf3030";
  if (ratio >= 0.24) return "#8d3436";
  return "#5f3236";
}

export function formatCapShort(v: number): string {
  if (!v || v <= 0) return "--";
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  return `${(v / 1e6).toFixed(0)}M`;
}
