import { useMemo } from "react";
import type { ColorScheme, HeatmapIndustry, HeatmapItem, HeatmapPerfPeriod, HeatmapSparklineItem } from "../types/market";
import { formatCapShort, formatSectorTitle } from "../utils/heatmapTheme";
import { getItemPerfPercent } from "../utils/treemapLayout";
import { formatPrice, formatVolume } from "../utils/time";

interface MiniSparklineProps {
  closes?: number[];
  prevClose?: number | null;
  isUp: boolean;
  width: number;
  height: number;
  scheme: ColorScheme;
}

function MiniSparkline({ closes, prevClose, isUp, width, height, scheme }: MiniSparklineProps) {
  const strokeColor =
    scheme === "intl"
      ? isUp ? "#22c55e" : "#ef4444"
      : isUp ? "#ef4444" : "#22c55e";

  const { pointsAttr, baseLineY } = useMemo(() => {
    if (!closes || closes.length < 2) {
      return { pointsAttr: "", baseLineY: null as number | null };
    }
    const vals = prevClose && prevClose > 0 ? [...closes, prevClose] : closes;
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(maxV - minV, Math.max(Math.abs(maxV) * 1e-4, 1e-6));
    const padY = 2;
    const drawH = Math.max(1, height - padY * 2);
    const toY = (v: number) => padY + ((maxV - v) / span) * drawH;
    const stepX = width / Math.max(1, closes.length - 1);
    const pts = closes.map((v, idx) => `${(idx * stepX).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
    const baseY = prevClose && prevClose > 0 ? toY(prevClose) : null;
    return { pointsAttr: pts, baseLineY: baseY };
  }, [closes, prevClose, width, height]);

  if (!pointsAttr) {
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="shrink-0 opacity-40" aria-hidden="true">
        <line x1={0} y1={height / 2} x2={width} y2={height / 2} stroke="#64748b" strokeWidth={1} strokeDasharray="2 2" />
      </svg>
    );
  }

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="shrink-0 overflow-visible" aria-hidden="true">
      {baseLineY !== null && (
        <line x1={0} y1={baseLineY} x2={width} y2={baseLineY} stroke="#64748b" strokeWidth={0.8} strokeDasharray="2 2" opacity={0.65} />
      )}
      <polyline fill="none" stroke={strokeColor} strokeWidth={1.35} strokeLinejoin="round" strokeLinecap="round" points={pointsAttr} />
    </svg>
  );
}

export interface HeatmapHoverCardProps {
  item: HeatmapItem;
  industry?: HeatmapIndustry;
  tileRect: { x: number; y: number; width: number; height: number };
  containerSize: { width: number; height: number };
  perfPeriod: HeatmapPerfPeriod;
  colorScheme: ColorScheme;
  sparklines: Record<string, HeatmapSparklineItem>;
  sparkLoading: boolean;
}

const CARD_WIDTH = 368;

export function HeatmapHoverCard({
  item,
  industry,
  tileRect,
  containerSize,
  perfPeriod,
  colorScheme,
  sparklines,
  sparkLoading,
}: HeatmapHoverCardProps) {
  const peerList = useMemo(() => {
    const raw = industry?.items?.length ? industry.items : [item];
    const head = raw.slice(0, 14);
    if (head.some((it) => it.symbol === item.symbol)) return head;
    return [...raw.slice(0, 13), item];
  }, [industry, item]);

  const itemPct = getItemPerfPercent(item, perfPeriod);
  const indPct = useMemo(() => {
    if (!industry || industry.items.length === 0) return itemPct;
    let totalW = 0;
    let weightedSum = 0;
    for (const it of industry.items) {
      const w = Math.max(it.market_cap || 0, 1);
      totalW += w;
      weightedSum += getItemPerfPercent(it, perfPeriod) * w;
    }
    return totalW > 0 ? weightedSum / totalW : itemPct;
  }, [industry, perfPeriod, itemPct]);

  const estHeight = Math.min(containerSize.height - 16, 132 + peerList.length * 24 + 26);

  // 智能左右/上下避让定位，防止遮挡悬停色块或溢出容器边界
  const { left, top } = useMemo(() => {
    const gap = 12;
    const centerX = tileRect.x + tileRect.width / 2;
    let nextLeft: number;
    if (centerX <= containerSize.width * 0.5) {
      nextLeft = tileRect.x + tileRect.width + gap;
      if (nextLeft + CARD_WIDTH > containerSize.width - 8) {
        nextLeft = tileRect.x - CARD_WIDTH - gap;
      }
    } else {
      nextLeft = tileRect.x - CARD_WIDTH - gap;
      if (nextLeft < 8) {
        nextLeft = tileRect.x + tileRect.width + gap;
      }
    }
    nextLeft = Math.max(8, Math.min(nextLeft, Math.max(8, containerSize.width - CARD_WIDTH - 8)));
    const nextTop = Math.max(8, Math.min(tileRect.y, Math.max(8, containerSize.height - estHeight - 8)));
    return { left: Math.round(nextLeft), top: Math.round(nextTop) };
  }, [tileRect, containerSize, estHeight]);

  const clsForPct = (pct: number) =>
    colorScheme === "intl"
      ? pct >= 0 ? "text-[#4ade80]" : "text-[#f87171]"
      : pct >= 0 ? "text-[#f87171]" : "text-[#4ade80]";

  const mainSpark = sparklines[item.symbol];
  const industryTitle = industry?.name || item.industry || item.sector;

  return (
    <div
      role="tooltip"
      data-testid="heatmap-hovercard"
      style={{ left, top, width: CARD_WIDTH }}
      className="pointer-events-none absolute z-30 rounded-lg border border-[#3c455c] bg-[#161b26]/96 backdrop-blur-md shadow-[0_18px_42px_rgba(0,0,0,0.72)] text-[#e5e7eb] overflow-hidden motion-safe:transition-[opacity,transform] duration-100"
    >
      <div className="px-3 py-1.5 bg-[#1f2636] border-b border-[#2e364a] flex items-center justify-between gap-2 text-[11px]">
        <span className="font-semibold text-[#facc15] truncate">
          {formatSectorTitle(item.sector)} · {industryTitle}
        </span>
        <span className={`font-mono font-semibold shrink-0 ${clsForPct(indPct)}`}>
          {indPct >= 0 ? "+" : ""}{indPct.toFixed(2)}% ({industry?.items.length ?? 1})
        </span>
      </div>

      <div className="px-3 py-2 bg-[#1b202d] border-b border-[#2a3142] flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="text-base font-bold text-white tracking-tight">{item.symbol}</span>
            <span className="text-[11px] text-[#9ca3af] truncate">{item.name}</span>
          </div>
          <div className="text-[10px] text-[#8b95a7] font-mono mt-0.5">
            市值 {formatCapShort(item.market_cap)} · 成交额 ${formatVolume(item.dollar_volume)}
          </div>
        </div>
        <MiniSparkline
          closes={mainSpark?.closes}
          prevClose={mainSpark?.prev_close ?? item.prev_close}
          isUp={itemPct >= 0}
          width={76}
          height={26}
          scheme={colorScheme}
        />
        <div className="text-right font-mono shrink-0">
          <div className="text-sm font-bold text-white leading-tight">{formatPrice(item.price)}</div>
          <div className={`text-xs font-semibold leading-tight ${clsForPct(itemPct)}`}>
            {itemPct >= 0 ? "+" : ""}{itemPct.toFixed(2)}%
          </div>
        </div>
      </div>

      <div className="divide-y divide-[#23293a]">
        {peerList.map((peer) => {
          const isCurrent = peer.symbol === item.symbol;
          const peerPct = getItemPerfPercent(peer, perfPeriod);
          const sp = sparklines[peer.symbol];
          return (
            <div
              key={peer.symbol}
              className={`px-3 py-1 flex items-center justify-between gap-2 text-[11px] ${
                isCurrent ? "bg-[#293247] text-white font-semibold" : "text-[#cbd5e1]"
              }`}
            >
              <div className="w-[74px] shrink-0 truncate font-semibold">
                <span>{peer.symbol}</span>
              </div>
              <MiniSparkline
                closes={sp?.closes}
                prevClose={sp?.prev_close ?? peer.prev_close}
                isUp={peerPct >= 0}
                width={74}
                height={18}
                scheme={colorScheme}
              />
              <span className="w-[66px] text-right font-mono shrink-0">{formatPrice(peer.price)}</span>
              <span className={`w-[58px] text-right font-mono shrink-0 font-semibold ${clsForPct(peerPct)}`}>
                {peerPct >= 0 ? "+" : ""}{peerPct.toFixed(2)}%
              </span>
            </div>
          );
        })}
      </div>

      <div className="px-3 py-1 bg-[#141822] border-t border-[#262d3d] flex items-center justify-between text-[10px] text-[#7c879b]">
        <span>{sparkLoading ? "正在同步同行业迷你走势..." : "已高亮同细分行业 · 点击色块切入主图"}</span>
        <span className="font-mono uppercase">{perfPeriod}</span>
      </div>
    </div>
  );
}
