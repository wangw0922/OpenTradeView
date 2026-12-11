import type { HeatmapIndustry, HeatmapItem, HeatmapPerfPeriod, HeatmapSector, HeatmapWeightMode } from "../types/market";

export interface TreemapRect { x: number; y: number; width: number; height: number; }
export interface TreemapWeightedInput<T> { data: T; weight: number; }
export interface TreemapLayoutNode<T> { data: T; x: number; y: number; width: number; height: number; }
export interface SectorTreemapLayout { sector: HeatmapSector; rect: TreemapRect; headerHeight: number; items: TreemapLayoutNode<HeatmapItem>[]; }
export interface IndustryTreemapLayout { industry: HeatmapIndustry; rect: TreemapRect; headerHeight: number; items: TreemapLayoutNode<HeatmapItem>[]; }
export interface NestedSectorTreemapLayout { sector: HeatmapSector; rect: TreemapRect; headerHeight: number; industries: IndustryTreemapLayout[]; }
export interface NestedTreemapOptions {
  sectorHeaderHeight?: number;
  industryHeaderHeight?: number;
  sectorGap?: number;
  industryGap?: number;
}

function worstAspectRatio(areas: number[], sideLen: number): number {
  if (areas.length === 0 || sideLen <= 0) return Infinity;
  let total = 0, maxA = -Infinity, minA = Infinity;
  for (const a of areas) { total += a; if (a > maxA) maxA = a; if (a < minA) minA = a; }
  if (total <= 0) return Infinity;
  const s2 = sideLen * sideLen, t2 = total * total;
  return Math.max((s2 * maxA) / t2, t2 / (s2 * Math.max(minA, 1e-9)));
}

function layoutRow<T>(row: Array<{ data: T; area: number }>, rem: TreemapRect, horizontalSplit: boolean, out: TreemapLayoutNode<T>[]): TreemapRect {
  const rowArea = row.reduce((acc, r) => acc + r.area, 0);
  if (rowArea <= 0 || rem.width <= 0 || rem.height <= 0) return rem;
  const strip = horizontalSplit ? Math.min(rem.width, rowArea / rem.height) : Math.min(rem.height, rowArea / rem.width);
  let cursor = horizontalSplit ? rem.y : rem.x;
  const limit = horizontalSplit ? rem.y + rem.height : rem.x + rem.width;
  for (let i = 0; i < row.length; i++) {
    const span = i === row.length - 1 ? limit - cursor : row[i].area / Math.max(strip, 1e-6);
    out.push(horizontalSplit
      ? { data: row[i].data, x: rem.x, y: cursor, width: Math.max(0, strip), height: Math.max(0, span) }
      : { data: row[i].data, x: cursor, y: rem.y, width: Math.max(0, span), height: Math.max(0, strip) });
    cursor += span;
  }
  return horizontalSplit
    ? { x: rem.x + strip, y: rem.y, width: Math.max(0, rem.width - strip), height: rem.height }
    : { x: rem.x, y: rem.y + strip, width: rem.width, height: Math.max(0, rem.height - strip) };
}

export function computeSquarifiedTreemap<T>(inputs: TreemapWeightedInput<T>[], rect: TreemapRect): TreemapLayoutNode<T>[] {
  if (inputs.length === 0 || rect.width <= 0 || rect.height <= 0) return [];
  const sanitized = inputs.map((it) => ({ data: it.data, weight: Number.isFinite(it.weight) && it.weight > 0 ? it.weight : 1 })).sort((a, b) => b.weight - a.weight);
  const totalWeight = sanitized.reduce((acc, it) => acc + it.weight, 0);
  const scaled = sanitized.map((it) => ({ data: it.data, area: (it.weight / totalWeight) * (rect.width * rect.height) }));
  const out: TreemapLayoutNode<T>[] = [];
  let rem: TreemapRect = { ...rect };
  let row: Array<{ data: T; area: number }> = [];
  for (const item of scaled) {
    if (rem.width <= 0.01 || rem.height <= 0.01) break;
    const shortSide = Math.min(rem.width, rem.height);
    if (row.length === 0) { row.push(item); continue; }
    const curAreas = row.map((r) => r.area);
    if (worstAspectRatio([...curAreas, item.area], shortSide) <= worstAspectRatio(curAreas, shortSide)) row.push(item);
    else { rem = layoutRow(row, rem, rem.width >= rem.height, out); row = [item]; }
  }
  if (row.length > 0 && rem.width > 0 && rem.height > 0) layoutRow(row, rem, rem.width >= rem.height, out);
  return out;
}

export function getHeatmapItemWeight(item: HeatmapItem, mode: HeatmapWeightMode): number {
  if (mode === "equal") return 1;
  if (mode === "dollar_volume") return Math.max(item.dollar_volume || 0, 1);
  return Math.max(item.market_cap || 0, 1e6);
}

export function getItemPerfPercent(item: HeatmapItem, period: HeatmapPerfPeriod): number {
  switch (period) {
    case "1w": return item.perf_1w ?? 0;
    case "1m": return item.perf_1m ?? 0;
    case "3m": return item.perf_3m ?? 0;
    case "6m": return item.perf_6m ?? 0;
    case "ytd": return item.perf_ytd ?? 0;
    case "1y": return item.perf_1y ?? 0;
    case "1d":
    default: return item.change_percent ?? 0;
  }
}

export function computeSectorTreemap(sectors: HeatmapSector[], rect: TreemapRect, weightMode: HeatmapWeightMode, headerHeight = 20, gap = 2): SectorTreemapLayout[] {
  if (sectors.length === 0 || rect.width <= 0 || rect.height <= 0) return [];
  const sectorInputs = sectors.filter((s) => s.items.length > 0).map((sector) => ({
    data: sector, weight: sector.items.reduce((acc, it) => acc + getHeatmapItemWeight(it, weightMode), 0),
  }));
  return computeSquarifiedTreemap(sectorInputs, rect).map((node) => {
    const innerRect: TreemapRect = { x: node.x + gap / 2, y: node.y + gap / 2, width: Math.max(0, node.width - gap), height: Math.max(0, node.height - gap) };
    const effectiveHeader = innerRect.height >= headerHeight + 18 && innerRect.width >= 48 ? headerHeight : 0;
    const contentRect: TreemapRect = { x: innerRect.x, y: innerRect.y + effectiveHeader, width: innerRect.width, height: Math.max(0, innerRect.height - effectiveHeader) };
    const items = computeSquarifiedTreemap(node.data.items.map((item) => ({ data: item, weight: getHeatmapItemWeight(item, weightMode) })), contentRect);
    return { sector: node.data, rect: innerRect, headerHeight: effectiveHeader, items };
  });
}

export function computeNestedSectorTreemap(
  sectors: HeatmapSector[],
  rect: TreemapRect,
  weightMode: HeatmapWeightMode,
  opts: NestedTreemapOptions = {}
): NestedSectorTreemapLayout[] {
  if (sectors.length === 0 || rect.width <= 0 || rect.height <= 0) return [];
  const secHdrH = opts.sectorHeaderHeight ?? 20;
  const indHdrH = opts.industryHeaderHeight ?? 13;
  const secGap = opts.sectorGap ?? 3;
  const indGap = opts.industryGap ?? 1;

  const sectorInputs = sectors.filter((s) => s.items.length > 0).map((sector) => ({
    data: sector,
    weight: sector.items.reduce((acc, it) => acc + getHeatmapItemWeight(it, weightMode), 0),
  }));

  return computeSquarifiedTreemap(sectorInputs, rect).map((secNode) => {
    const innerRect: TreemapRect = {
      x: secNode.x + secGap / 2,
      y: secNode.y + secGap / 2,
      width: Math.max(0, secNode.width - secGap),
      height: Math.max(0, secNode.height - secGap),
    };
    const effSecHeader = innerRect.height >= secHdrH + 18 && innerRect.width >= 48 ? secHdrH : 0;
    const secContentRect: TreemapRect = {
      x: innerRect.x,
      y: innerRect.y + effSecHeader,
      width: innerRect.width,
      height: Math.max(0, innerRect.height - effSecHeader),
    };

    const rawIndustries: HeatmapIndustry[] =
      secNode.data.industries && secNode.data.industries.length > 0
        ? secNode.data.industries.filter((ind) => ind.items.length > 0)
        : [
            {
              name: secNode.data.name,
              sector: secNode.data.name,
              total_market_cap: secNode.data.total_market_cap,
              total_dollar_volume: secNode.data.total_dollar_volume,
              avg_change_percent: secNode.data.avg_change_percent,
              items: secNode.data.items,
            },
          ];

    const multiIndustry = rawIndustries.length > 1;
    const indInputs = rawIndustries.map((industry) => ({
      data: industry,
      weight: industry.items.reduce((acc, it) => acc + getHeatmapItemWeight(it, weightMode), 0),
    }));

    const industries: IndustryTreemapLayout[] = computeSquarifiedTreemap(indInputs, secContentRect).map((indNode) => {
      const indRect: TreemapRect = {
        x: indNode.x + indGap / 2,
        y: indNode.y + indGap / 2,
        width: Math.max(0, indNode.width - indGap),
        height: Math.max(0, indNode.height - indGap),
      };
      const effIndHeader = multiIndustry && indRect.height >= indHdrH + 16 && indRect.width >= 56 ? indHdrH : 0;
      const indContentRect: TreemapRect = {
        x: indRect.x,
        y: indRect.y + effIndHeader,
        width: indRect.width,
        height: Math.max(0, indRect.height - effIndHeader),
      };
      const items = computeSquarifiedTreemap(
        indNode.data.items.map((item) => ({ data: item, weight: getHeatmapItemWeight(item, weightMode) })),
        indContentRect
      );
      return { industry: indNode.data, rect: indRect, headerHeight: effIndHeader, items };
    });

    return { sector: secNode.data, rect: innerRect, headerHeight: effSecHeader, industries };
  });
}
