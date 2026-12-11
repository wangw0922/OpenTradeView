import { Activity, Map as MapIcon, RefreshCw, X } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useAppStore } from "../store/useAppStore";
import type { ColorScheme, MarketBreadthPair, MarketIndexCard, MarketOverviewResponse } from "../types/market";
import { isTabHidden } from "../utils/tabVisibility";

const ET_TIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour12: false,
  hour: "2-digit",
  minute: "2-digit",
});

function getEtSlotIndex(tsSec: number): number {
  const parts = ET_TIME_FMT.format(new Date(tsSec * 1000)).split(":");
  const hh = Number(parts[0] ?? 9) % 24;
  const mm = Number(parts[1] ?? 30);
  const minsFromOpen = (hh * 60 + mm) - (9 * 60 + 30);
  return Math.max(0, Math.min(25, Math.floor(minsFromOpen / 15)));
}

function formatEtTime(tsSec: number): string {
  return ET_TIME_FMT.format(new Date(tsSec * 1000));
}

function formatAxisPrice(v: number): string {
  if (Math.abs(v) >= 10000) return v.toFixed(0);
  if (Math.abs(v) >= 1000) return v.toFixed(1);
  return v.toFixed(2);
}

interface IndexCandleCardProps {
  card: MarketIndexCard;
  colorScheme: ColorScheme;
  onSelect: (symbol: string) => void;
}

const HOUR_TICKS: Array<{ slot: number; label: string }> = [
  { slot: 2, label: "10AM" },
  { slot: 6, label: "11AM" },
  { slot: 10, label: "12PM" },
  { slot: 14, label: "1PM" },
  { slot: 18, label: "2PM" },
  { slot: 22, label: "3PM" },
  { slot: 26, label: "4PM" },
];

const IndexCandleCard = memo(function IndexCandleCard({ card, colorScheme, onSelect }: IndexCandleCardProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const upColor = colorScheme === "intl" ? "#22c55e" : "#ef4444";
  const downColor = colorScheme === "intl" ? "#ef4444" : "#22c55e";
  const isIdxUp = (card.change ?? card.change_percent) >= 0;
  const headlineColor = isIdxUp ? upColor : downColor;

  const W = 334;
  const H = 132;
  const plotL = 44;
  const plotR = 274;
  const plotW = plotR - plotL;
  const plotT = 8;
  const plotB = 113;
  const plotH = plotB - plotT;

  const { minP, maxP, yTicks, mappedCandles } = useMemo(() => {
    const prices: number[] = [];
    for (const c of card.candles) {
      prices.push(c.low, c.high);
    }
    if (card.prev_close && card.prev_close > 0) prices.push(card.prev_close);
    if (card.price && card.price > 0) prices.push(card.price);
    const rawMin = prices.length ? Math.min(...prices) : 0;
    const rawMax = prices.length ? Math.max(...prices) : 100;
    const span = Math.max(rawMax - rawMin, Math.max(rawMax * 0.002, 0.5));
    const lo = rawMin - span * 0.1;
    const hi = rawMax + span * 0.1;
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((r) => hi - r * (hi - lo));
    const slotW = plotW / 26;
    const mapped = card.candles.map((c, idx) => {
      const slot = getEtSlotIndex(c.ts);
      const cx = plotL + (slot + 0.5) * slotW;
      return { ...c, idx, cx };
    });
    return { minP: lo, maxP: hi, yTicks: ticks, mappedCandles: mapped };
  }, [card.candles, card.prev_close, card.price, plotL, plotW]);

  const toY = (v: number) => plotT + ((maxP - v) / Math.max(maxP - minP, 1e-6)) * plotH;
  const relVol = card.rel_volume ?? null;
  const relBarRatio = relVol !== null ? Math.max(0.05, Math.min(2.15, relVol)) / 2.15 : 0.32;
  const relBarH = Math.round(relBarRatio * plotH);
  const hoveredCandle = hoverIdx !== null ? mappedCandles[hoverIdx] : null;
  const latestPrice = hoveredCandle ? hoveredCandle.close : card.price;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(card.symbol)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(card.symbol);
        }
      }}
      data-testid={`overview-index-${card.symbol}`}
      title={`点击切换主图查看 ${card.name} (${card.symbol})`}
      className="rounded-md border border-[#242b3b] bg-[#161b26] hover:border-[#3c4a66] transition px-2.5 py-2 cursor-pointer flex flex-col justify-between select-none"
    >
      <div className="flex items-baseline justify-between gap-1.5 mb-1 min-w-0">
        <div className="flex items-baseline gap-1 min-w-0">
          <span className="text-[12px] font-bold text-[#f1f5f9] tracking-tight whitespace-nowrap truncate">
            {card.symbol === "^RUT" ? "RUSSELL 2K" : card.name}
          </span>
          <span className="text-[10px] text-[#8b95a7] whitespace-nowrap shrink-0">{card.date_label}</span>
        </div>
        <div className="font-mono text-[11px] font-semibold shrink-0 whitespace-nowrap" style={{ color: headlineColor }}>
          {hoveredCandle ? (
            <span className="text-[10.5px] text-[#cbd5e1]">
              {formatEtTime(hoveredCandle.ts)} · {formatAxisPrice(hoveredCandle.close)}
            </span>
          ) : (
            <>
              {card.change !== null ? `${card.change >= 0 ? "+" : ""}${card.change.toFixed(2)} ` : ""}
              ({card.change_percent >= 0 ? "+" : ""}{card.change_percent.toFixed(2)}%)
            </>
          )}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[126px] overflow-visible"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {[0.5, 1.0, 1.5, 2.0].map((tick) => {
          const ty = plotB - (tick / 2.15) * plotH;
          return (
            <g key={tick}>
              <line x1={18} y1={ty} x2={36} y2={ty} stroke="#283042" strokeWidth={0.7} />
              <text x={15} y={ty + 3} textAnchor="end" fontSize={8} fill="#788398" fontFamily="monospace">
                {tick.toFixed(1)}
              </text>
            </g>
          );
        })}
        <rect x={21} y={plotB - relBarH} width={11} height={relBarH} fill="#0ea5e9" rx={1} opacity={0.9} />
        <text x={18} y={122} textAnchor="middle" fontSize={6.8} fill="#64748b" fontWeight="600">
          REL VOL
        </text>
        {relVol !== null && (
          <text x={26} y={Math.max(10, plotB - relBarH - 2)} textAnchor="middle" fontSize={7} fill="#38bdf8" fontFamily="monospace">
            {relVol.toFixed(2)}
          </text>
        )}

        {yTicks.map((val, idx) => {
          const y = toY(val);
          return (
            <g key={idx}>
              <line x1={plotL} y1={y} x2={plotR} y2={y} stroke="#232a3a" strokeWidth={0.7} strokeDasharray="2 2" />
              <text x={plotR + 4} y={y + 3} fontSize={8.5} fill="#8b95a7" fontFamily="monospace">
                {formatAxisPrice(val)}
              </text>
            </g>
          );
        })}

        {HOUR_TICKS.map((ht) => {
          const gx = plotL + (ht.slot / 26) * plotW;
          return (
            <g key={ht.label}>
              <line x1={gx} y1={plotT} x2={gx} y2={plotB} stroke="#202636" strokeWidth={0.7} strokeDasharray="2 2" />
              <text x={gx} y={125} textAnchor="middle" fontSize={8} fill="#788398" fontFamily="monospace">
                {ht.label}
              </text>
            </g>
          );
        })}

        {card.prev_close && card.prev_close > 0 && (
          <line
            x1={plotL}
            y1={toY(card.prev_close)}
            x2={plotR}
            y2={toY(card.prev_close)}
            stroke="#ef4444"
            strokeWidth={0.9}
            strokeDasharray="2.5 2.5"
            opacity={0.75}
          />
        )}

        {mappedCandles.map((c) => {
          const isCandleUp = c.close >= c.open;
          const col = isCandleUp ? upColor : downColor;
          const yHigh = toY(c.high);
          const yLow = toY(c.low);
          const yOpen = toY(c.open);
          const yClose = toY(c.close);
          const bodyTop = Math.min(yOpen, yClose);
          const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
          const isHovered = hoverIdx === c.idx;
          return (
            <g key={c.ts} onMouseEnter={() => setHoverIdx(c.idx)}>
              {isHovered && (
                <line x1={c.cx} y1={plotT} x2={c.cx} y2={plotB} stroke="#94a3b8" strokeWidth={0.8} strokeDasharray="2 2" />
              )}
              <line x1={c.cx} y1={yHigh} x2={c.cx} y2={yLow} stroke={col} strokeWidth={1.15} />
              <rect x={c.cx - 2.6} y={bodyTop} width={5.2} height={bodyH} fill={col} rx={0.4} />
              <rect x={c.cx - 4.4} y={plotT} width={8.8} height={plotH} fill="transparent" />
            </g>
          );
        })}

        {latestPrice !== null && latestPrice !== undefined && (
          <g transform={`translate(${plotR + 2}, ${Math.max(plotT + 6, Math.min(plotB - 6, toY(latestPrice)))})`}>
            <rect x={0} y={-7} width={54} height={14} rx={2} fill="#eab308" />
            <text x={27} y={3} textAnchor="middle" fontSize={8.8} fontWeight="700" fill="#111827" fontFamily="monospace">
              {formatAxisPrice(latestPrice)}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
});

interface BreadthBarCardProps {
  title: string;
  leftLabel: string;
  rightLabel: string;
  pair: MarketBreadthPair;
  colorScheme: ColorScheme;
}

function BreadthBarCard({ title, leftLabel, rightLabel, pair, colorScheme }: BreadthBarCardProps) {
  const upCls = colorScheme === "intl" ? "text-[#4ade80]" : "text-[#f87171]";
  const downCls = colorScheme === "intl" ? "text-[#f87171]" : "text-[#4ade80]";
  const upBg = colorScheme === "intl" ? "#22c55e" : "#ef4444";
  const downBg = colorScheme === "intl" ? "#ef4444" : "#22c55e";
  const leftW = Math.max(0, Math.min(100, pair.up_pct));
  const rightW = Math.max(0, Math.min(100 - leftW, pair.down_pct || (100 - leftW)));

  return (
    <div className="rounded border border-[#242b3b] bg-[#161b26] px-2.5 py-1.5 flex flex-col justify-between select-none">
      <div className="flex items-center justify-between text-[10.5px] leading-tight">
        <span className={upCls}>{leftLabel}</span>
        <span className="text-[#94a3b8] font-medium text-[10px] truncate px-1">{title}</span>
        <span className={downCls}>{rightLabel}</span>
      </div>
      <div className="flex items-center justify-between text-[11px] font-mono font-semibold mt-0.5 leading-tight">
        <span className={upCls}>
          {pair.up_pct.toFixed(1)}% <span className="text-[#9ca3af] font-normal">({pair.up_count})</span>
        </span>
        <span className={downCls}>
          <span className="text-[#9ca3af] font-normal">({pair.down_count})</span> {pair.down_pct.toFixed(1)}%
        </span>
      </div>
      <div className="mt-1.5 h-2 w-full rounded-sm overflow-hidden bg-[#272f40] flex">
        <div style={{ width: `${leftW}%`, backgroundColor: upBg }} className="h-full transition-[width] duration-300" />
        <div style={{ width: `${rightW}%`, backgroundColor: downBg }} className="h-full transition-[width] duration-300 ml-auto" />
      </div>
    </div>
  );
}

export function MarketOverviewPanel({ embeddedInHeatmap = false }: { embeddedInHeatmap?: boolean }) {
  const { colorScheme, setSymbol, setMarketOverviewOpen, setHeatmapFullscreen } = useAppStore(
    useShallow((s) => ({
      colorScheme: s.colorScheme,
      setSymbol: s.setSymbol,
      setMarketOverviewOpen: s.setMarketOverviewOpen,
      setHeatmapFullscreen: s.setHeatmapFullscreen,
    }))
  );

  const [overview, setOverview] = useState<MarketOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const loadOverview = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    try {
      setOverview(await api.getMarketOverview(forceRefresh));
    } catch {
      // 保留上一次有效数据，避免偶发超时闪烁清空面板
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false);
    const timer = window.setInterval(() => {
      if (isTabHidden()) return;
      void loadOverview(false);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [loadOverview]);

  const handleSelectIndex = useCallback(
    (sym: string) => {
      setSymbol(sym);
      if (embeddedInHeatmap) setHeatmapFullscreen(false);
    },
    [setSymbol, embeddedInHeatmap, setHeatmapFullscreen]
  );

  const sentimentPaths = useMemo(() => {
    const raw = overview?.breadth.sentiment_series || [];
    const pts = raw.length >= 2 ? raw : [overview?.breadth.bull_pct ?? 50, overview?.breadth.bull_pct ?? 50];
    const w = 128;
    const h = 34;
    const step = w / Math.max(1, pts.length - 1);
    const toY = (v: number) => 3 + ((100 - v) / 100) * (h - 6);
    const bullPts = pts.map((v, i) => `${(i * step).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
    const bearPts = pts.map((v, i) => `${(i * step).toFixed(1)},${toY(100 - v).toFixed(1)}`).join(" ");
    return { w, h, bullPts, bearPts };
  }, [overview?.breadth.sentiment_series, overview?.breadth.bull_pct]);

  const breadth = overview?.breadth;
  const upColor = colorScheme === "intl" ? "#22c55e" : "#ef4444";
  const downColor = colorScheme === "intl" ? "#ef4444" : "#22c55e";

  return (
    <section
      data-testid="market-overview-panel"
      aria-label="美股大盘全景看板"
      className="shrink-0 border-b border-[var(--tv-border)] bg-[#11151f] text-[var(--tv-text)] px-2.5 py-2 space-y-2"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
          <span className="font-bold text-[#f1f5f9]">美股大盘全景 (Market Overview)</span>
          {overview && (
            <span className="hidden sm:inline text-[10px] font-mono text-[#7c879b]">
              全美 {overview.breadth.advancing.total.toLocaleString()} 只股票样本 · 更新 {formatEtTime(overview.updated_at)} ET
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!embeddedInHeatmap && (
            <button
              type="button"
              onClick={() => setHeatmapFullscreen(true)}
              className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--tv-border)] bg-[#181d29] hover:border-[var(--tv-accent)] text-[11px] text-[#26a69a] cursor-pointer"
              title="打开 Finviz 同款全市场 S&P 500 大盘云图"
            >
              <MapIcon className="w-3 h-3" /><span>大盘云图</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadOverview(true)}
            className="p-1 rounded border border-[var(--tv-border)] bg-[#181d29] hover:bg-[#22293a] text-[#9ca3af] hover:text-white cursor-pointer"
            title="强制刷新大盘指数与宽度数据"
            aria-label="刷新大盘全景"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin text-[var(--tv-accent)]" : ""}`} />
          </button>
          <button
            type="button"
            onClick={() => setMarketOverviewOpen(false)}
            className="p-1 rounded border border-[var(--tv-border)] bg-[#181d29] hover:bg-[#22293a] text-[#9ca3af] hover:text-white cursor-pointer"
            title="收起大盘全景"
            aria-label="收起大盘全景"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {!overview && loading ? (
        <div className="h-[196px] flex items-center justify-center text-xs text-[#7c879b]">
          正在并发拉取四大指数日内 K 线与全美股市场宽度统计...
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2">
            {(overview?.indices || []).map((card) => (
              <IndexCandleCard key={card.symbol} card={card} colorScheme={colorScheme} onSelect={handleSelectIndex} />
            ))}
          </div>

          {breadth && (
            <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
              <BreadthBarCard
                title="涨跌家数"
                leftLabel="上涨"
                rightLabel="下跌"
                pair={breadth.advancing}
                colorScheme={colorScheme}
              />
              <BreadthBarCard
                title="52周高·低"
                leftLabel="新高"
                rightLabel="新低"
                pair={breadth.new_high_low}
                colorScheme={colorScheme}
              />
              <BreadthBarCard
                title="SMA50"
                leftLabel="Above"
                rightLabel="Below"
                pair={breadth.sma50}
                colorScheme={colorScheme}
              />
              <BreadthBarCard
                title="SMA200"
                leftLabel="Above"
                rightLabel="Below"
                pair={breadth.sma200}
                colorScheme={colorScheme}
              />
              <div className="col-span-2 md:col-span-1 rounded border border-[#242b3b] bg-[#161b26] px-2.5 py-1.5 flex items-center justify-between gap-2 select-none">
                <div className="min-w-0 flex-1">
                  <svg viewBox={`0 0 ${sentimentPaths.w} ${sentimentPaths.h}`} className="w-full h-[34px] overflow-visible" aria-hidden="true">
                    <line x1={0} y1={sentimentPaths.h / 2} x2={sentimentPaths.w} y2={sentimentPaths.h / 2} stroke="#2a3245" strokeWidth={0.8} strokeDasharray="2 2" />
                    <polyline fill="none" stroke={upColor} strokeWidth={1.35} points={sentimentPaths.bullPts} />
                    <polyline fill="none" stroke={downColor} strokeWidth={1.1} points={sentimentPaths.bearPts} opacity={0.85} />
                  </svg>
                  <div className="flex justify-between text-[8.5px] font-mono text-[#64748b] leading-none mt-0.5">
                    <span>10AM</span><span>12PM</span><span>4PM</span>
                  </div>
                </div>
                <div className="shrink-0 flex flex-col gap-1 font-mono text-[10px] font-bold text-white">
                  <div className="flex items-center gap-1 justify-end">
                    <span className="text-[#cbd5e1]">{Math.round(breadth.bull_pct)}%</span>
                    <span style={{ backgroundColor: upColor }} className="px-1.5 py-0.5 rounded text-[9px] leading-none w-10 text-center">
                      BULL
                    </span>
                  </div>
                  <div className="flex items-center gap-1 justify-end">
                    <span className="text-[#cbd5e1]">{Math.round(breadth.bear_pct)}%</span>
                    <span style={{ backgroundColor: downColor }} className="px-1.5 py-0.5 rounded text-[9px] leading-none w-10 text-center">
                      BEAR
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
