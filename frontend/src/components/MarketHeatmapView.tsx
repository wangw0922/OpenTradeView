import {
  Activity, ChevronRight, Edit2, Maximize2, Minimize2, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, Trash2, X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useAppStore } from "../store/useAppStore";
import type {
  ColorScheme, HeatmapIndustry, HeatmapItem, HeatmapPerfPeriod, HeatmapResponse,
  HeatmapSparklineItem, HeatmapWeightMode, SearchResult,
} from "../types/market";
import {
  formatCapShort, formatSectorTitle, FULL_MAP_POOL_OPTIONS, getHeatmapTileColor,
  getPeriodMaxScale, LEGACY_POOL_OPTIONS, PERF_PERIOD_OPTIONS,
} from "../utils/heatmapTheme";
import { formatPrice } from "../utils/time";
import { computeNestedSectorTreemap, getItemPerfPercent, type NestedSectorTreemapLayout, type TreemapRect } from "../utils/treemapLayout";
import { isTabHidden } from "../utils/tabVisibility";
import { classifyUsMarketSession, getUsMarketSessionLabel, resolveEffectiveSessionMode, type MarketSessionPreference, type UsMarketSession } from "../utils/marketSession";
import { HeatmapHoverCard } from "./HeatmapHoverCard";
import { MarketOverviewPanel } from "./MarketOverviewPanel";
import { ModalShell } from "./ui/Primitives";

interface HoveredTileState {
  item: HeatmapItem;
  industry?: HeatmapIndustry;
  industryKey: string;
  rect: TreemapRect;
}

interface HeatmapGridProps {
  sectorLayouts: NestedSectorTreemapLayout[];
  perfPeriod: HeatmapPerfPeriod;
  maxScale: number;
  colorScheme: ColorScheme;
  hoveredSymbol: string | null;
  hoveredIndustryKey: string | null;
  searchUpper: string;
  onFocusSector: (sectorName: string) => void;
  onHoverTile: (state: HoveredTileState) => void;
  onLeaveTile: (symbol: string) => void;
  onSelectTile: (item: HeatmapItem) => void;
}

function calcPeriodWeightedPct(items: HeatmapItem[], period: HeatmapPerfPeriod): number {
  if (items.length === 0) return 0;
  let totalW = 0;
  let sum = 0;
  for (const it of items) {
    const w = Math.max(it.market_cap || 0, 1);
    totalW += w;
    sum += getItemPerfPercent(it, period) * w;
  }
  return totalW > 0 ? sum / totalW : 0;
}

const HeatmapGrid = memo(function HeatmapGrid({
  sectorLayouts,
  perfPeriod,
  maxScale,
  colorScheme,
  hoveredSymbol,
  hoveredIndustryKey,
  searchUpper,
  onFocusSector,
  onHoverTile,
  onLeaveTile,
  onSelectTile,
}: HeatmapGridProps) {
  return (
    <>
      {sectorLayouts.map((sec) => {
        const secPct = calcPeriodWeightedPct(sec.sector.items, perfPeriod);
        return (
          <div
            key={sec.sector.name}
            style={{ left: sec.rect.x, top: sec.rect.y, width: sec.rect.width, height: sec.rect.height }}
            className="absolute bg-[#131722] border border-[#090c12] overflow-hidden"
          >
            {sec.headerHeight > 0 && (
              <button
                type="button"
                onClick={() => onFocusSector(sec.sector.name)}
                style={{ height: sec.headerHeight }}
                title={`点击放大查看「${formatSectorTitle(sec.sector.name)}」板块`}
                className="w-full px-1.5 flex items-center justify-between text-[10px] font-bold tracking-wide bg-[#181d29] hover:bg-[#232b3d] text-[#d8dde8] border-b border-[#090c12] cursor-pointer truncate text-left"
              >
                <span className="truncate">{formatSectorTitle(sec.sector.name)}</span>
                {sec.rect.width >= 105 && (
                  <span className="font-mono text-[9px] opacity-85 shrink-0 ml-1">
                    {secPct >= 0 ? "+" : ""}{secPct.toFixed(2)}%
                  </span>
                )}
              </button>
            )}
            {sec.industries.map((ind) => {
              const indKey = `${sec.sector.name}::${ind.industry.name}`;
              const isHighlighted = hoveredIndustryKey === indKey;
              return (
                <div
                  key={indKey}
                  style={{
                    left: ind.rect.x - sec.rect.x,
                    top: ind.rect.y - sec.rect.y,
                    width: ind.rect.width,
                    height: ind.rect.height,
                  }}
                  className={`absolute overflow-hidden ${isHighlighted ? "ring-2 ring-[#facc15] z-20" : ""}`}
                >
                  {ind.headerHeight > 0 && (
                    <div
                      style={{ height: ind.headerHeight }}
                      className={`px-1 flex items-center text-[9px] leading-none truncate border-b border-[#090c12]/80 ${
                        isHighlighted ? "bg-[#facc15] text-[#111827] font-bold" : "bg-[#1a1f2b] text-[#9ca3af] font-medium"
                      }`}
                    >
                      <span className="truncate uppercase">{ind.industry.name}</span>
                    </div>
                  )}
                  {ind.items.map((node) => {
                    const it = node.data;
                    const pct = getItemPerfPercent(it, perfPeriod);
                    const isHover = hoveredSymbol === it.symbol;
                    const isSearchMatch =
                      Boolean(searchUpper) &&
                      (it.symbol.includes(searchUpper) || it.name.toUpperCase().includes(searchUpper));
                    const dimmedBySearch = Boolean(searchUpper) && !isSearchMatch;

                    const symCls =
                      node.width >= 130 && node.height >= 84
                        ? "text-base"
                        : node.width >= 82 && node.height >= 54
                          ? "text-sm"
                          : node.width >= 52 && node.height >= 34
                            ? "text-xs"
                            : node.width >= 32 && node.height >= 20
                              ? "text-[10px]"
                              : "text-[8px]";

                    const handleEnter = () =>
                      onHoverTile({
                        item: it,
                        industry: ind.industry,
                        industryKey: indKey,
                        rect: { x: node.x, y: node.y, width: node.width, height: node.height },
                      });

                    return (
                      <button
                        key={it.symbol}
                        type="button"
                        onClick={() => onSelectTile(it)}
                        onMouseEnter={handleEnter}
                        onFocus={handleEnter}
                        onMouseLeave={() => onLeaveTile(it.symbol)}
                        onBlur={() => onLeaveTile(it.symbol)}
                        data-testid={`heatmap-tile-${it.symbol}`}
                        aria-label={`${it.symbol} ${it.name} ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`}
                        style={{
                          left: node.x - ind.rect.x,
                          top: node.y - ind.rect.y,
                          width: node.width,
                          height: node.height,
                          backgroundColor: getHeatmapTileColor(pct, colorScheme, maxScale),
                        }}
                        className={`absolute border border-[#0b0e14]/90 flex flex-col items-center justify-center p-0.5 text-white hover:brightness-115 cursor-pointer transition-[filter,opacity] overflow-hidden ${
                          isSearchMatch
                            ? "ring-2 ring-[#facc15] z-20 brightness-125"
                            : isHover
                              ? "ring-1 ring-white z-10 brightness-115"
                              : ""
                        } ${dimmedBySearch ? "opacity-30" : "opacity-100"}`}
                      >
                        {node.width >= 22 && node.height >= 13 && (
                          <span className={`font-bold leading-[1.08] truncate max-w-full tracking-tight ${symCls}`}>
                            {it.symbol}
                          </span>
                        )}
                        {node.width >= 38 && node.height >= 28 && (
                          <span className="font-mono text-[9.5px] leading-[1.1] opacity-95">
                            {pct >= 0 ? "+" : ""}{pct.toFixed(2)}%
                          </span>
                        )}
                        {node.width >= 82 && node.height >= 58 && it.price !== null && (
                          <span className="font-mono text-[9.5px] leading-[1.1] opacity-75">
                            {formatPrice(it.price)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        );
      })}
    </>
  );
});

export function MarketHeatmapView({ mode = "drawer", onSelectSymbol }: { mode?: "drawer" | "fullscreen" | "mobile"; onSelectSymbol?: () => void }) {
  const {
    colorScheme, watchlist, heatmapPresets, activeWatchlistGroupId, marketOverviewOpen, marketSessionPreference,
    setSymbol, setMarketOverviewOpen, setMarketSessionPreference, setHeatmapFullscreen, createHeatmapPreset, updateHeatmapPreset, deleteHeatmapPreset,
  } = useAppStore(
    useShallow((s) => ({
      colorScheme: s.colorScheme, watchlist: s.watchlist, heatmapPresets: s.heatmapPresets,
      activeWatchlistGroupId: s.activeWatchlistGroupId, marketOverviewOpen: s.marketOverviewOpen, marketSessionPreference: s.marketSessionPreference,
      setSymbol: s.setSymbol, setMarketOverviewOpen: s.setMarketOverviewOpen, setMarketSessionPreference: s.setMarketSessionPreference,
      setHeatmapFullscreen: s.setHeatmapFullscreen, createHeatmapPreset: s.createHeatmapPreset,
      updateHeatmapPreset: s.updateHeatmapPreset, deleteHeatmapPreset: s.deleteHeatmapPreset,
    }))
  );

  const [presetId, setPresetId] = useState("sp500");
  const [liveUsSession, setLiveUsSession] = useState<UsMarketSession>(() => classifyUsMarketSession());
  const sessionMode = resolveEffectiveSessionMode(marketSessionPreference, liveUsSession);
  const [perfPeriod, setPerfPeriod] = useState<HeatmapPerfPeriod>("1d");
  const [weightMode, setWeightMode] = useState<HeatmapWeightMode>("market_cap");
  const [focusedSector, setFocusedSector] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [heatmap, setHeatmap] = useState<HeatmapResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hoveredState, setHoveredState] = useState<HoveredTileState | null>(null);
  const [mobilePicked, setMobilePicked] = useState<HeatmapItem | null>(null);
  const [sparkVersion, setSparkVersion] = useState(0);
  const [sparkLoading, setSparkLoading] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editorName, setEditorName] = useState("");
  const [editorSymbols, setEditorSymbols] = useState<string[]>([]);
  const [symQuery, setSymQuery] = useState("");
  const [symResults, setSymResults] = useState<SearchResult[]>([]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const sparkCacheRef = useRef<Map<string, HeatmapSparklineItem>>(new Map());

  const loadHeatmap = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setHeatmap(await api.getMarketHeatmap(presetId, activeWatchlistGroupId, sessionMode));
    } catch {
      if (!silent) setHeatmap(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [presetId, activeWatchlistGroupId, sessionMode]);

  useEffect(() => {
    const syncSession = () => setLiveUsSession(classifyUsMarketSession());
    const timer = window.setInterval(syncSession, 15_000);
    document.addEventListener("visibilitychange", syncSession);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncSession);
    };
  }, []);

  useEffect(() => {
    setFocusedSector(null);
    setHoveredState(null);
    void loadHeatmap(false);
    const timer = window.setInterval(() => {
      if (isTabHidden()) return;
      void loadHeatmap(true);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [loadHeatmap]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((es) => {
      const r = es[0]?.contentRect;
      if (r) setSize({ width: Math.floor(r.width), height: Math.floor(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!editorOpen) return;
    const t = window.setTimeout(() => {
      api.searchSymbols(symQuery).then(setSymResults).catch(() => setSymResults([]));
    }, 180);
    return () => window.clearTimeout(t);
  }, [editorOpen, symQuery]);

  // 悬停到某细分行业时按 80ms 防抖批量拉取该行业前 16 只标的迷你走势
  useEffect(() => {
    if (mode === "mobile" || !hoveredState) {
      setSparkLoading(false);
      return;
    }
    const peerSyms = (hoveredState.industry?.items || [hoveredState.item]).slice(0, 15).map((it) => it.symbol);
    if (!peerSyms.includes(hoveredState.item.symbol)) peerSyms.push(hoveredState.item.symbol);
    const targetSyms = Array.from(new Set(peerSyms)).slice(0, 16);
    const missing = targetSyms.filter((sym) => !sparkCacheRef.current.has(`${sym}:${perfPeriod}`));
    if (missing.length === 0) {
      setSparkLoading(false);
      return;
    }
    let cancelled = false;
    setSparkLoading(true);
    const timer = window.setTimeout(() => {
      api
        .getHeatmapSparklines(missing, perfPeriod)
        .then((res) => {
          if (cancelled) return;
          for (const [sym, sp] of Object.entries(res.items || {})) {
            sparkCacheRef.current.set(`${sym}:${perfPeriod}`, sp);
          }
          setSparkVersion((v) => v + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setSparkLoading(false);
        });
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hoveredState, perfPeriod, mode]);

  const activeSectors = useMemo(() => {
    if (!heatmap) return [];
    if (!focusedSector) return heatmap.sectors;
    const hit = heatmap.sectors.filter((s) => s.name === focusedSector);
    return hit.length > 0 ? hit : heatmap.sectors;
  }, [heatmap, focusedSector]);

  const sectorLayouts = useMemo(() => {
    if (!activeSectors.length || size.width <= 16 || size.height <= 16) return [];
    return computeNestedSectorTreemap(activeSectors, { x: 0, y: 0, width: size.width, height: size.height }, weightMode, {
      sectorHeaderHeight: mode === "fullscreen" ? 20 : 16,
      industryHeaderHeight: mode === "fullscreen" ? 13 : 11,
      sectorGap: mode === "fullscreen" ? 3 : 2,
      industryGap: 1,
    });
  }, [activeSectors, size, weightMode, mode]);

  const activeSparklines = useMemo(() => {
    const out: Record<string, HeatmapSparklineItem> = {};
    if (!hoveredState) return out;
    const peers = hoveredState.industry?.items || [hoveredState.item];
    for (const p of peers) {
      const sp = sparkCacheRef.current.get(`${p.symbol}:${perfPeriod}`);
      if (sp) out[p.symbol] = sp;
    }
    const curSp = sparkCacheRef.current.get(`${hoveredState.item.symbol}:${perfPeriod}`);
    if (curSp) out[hoveredState.item.symbol] = curSp;
    return out;
  }, [hoveredState, perfPeriod, sparkVersion]);

  const isCustomPreset = heatmapPresets.some((p) => p.id === presetId);
  const maxScale = getPeriodMaxScale(perfPeriod);
  const searchUpper = searchQuery.trim().toUpperCase();

  const legendStops = useMemo(() => {
    const unit = maxScale;
    return [-1.0, -0.6, -0.28, 0, 0.28, 0.6, 1.0].map((ratio) => ratio * unit);
  }, [maxScale]);

  const openEditor = (cur?: typeof heatmapPresets[number]) => {
    setEditingId(cur?.id ?? null);
    setEditorName(cur?.name ?? "我的核心关注云图");
    setEditorSymbols(cur ? [...cur.symbols] : watchlist.slice(0, 8).map((w) => w.symbol));
    setSymQuery("");
    setEditorOpen(true);
  };

  const handleSaveEditor = async () => {
    const name = editorName.trim();
    if (!name || !editorSymbols.length) return;
    if (editingId) {
      await updateHeatmapPreset(editingId, { name, symbols: editorSymbols });
      setPresetId(editingId);
    } else {
      setPresetId((await createHeatmapPreset(name, editorSymbols)).id);
    }
    setEditorOpen(false);
    void loadHeatmap();
  };

  const handleFocusSector = useCallback((sectorName: string) => {
    setHoveredState(null);
    setFocusedSector((prev) => (prev === sectorName ? null : sectorName));
  }, []);

  const handleLeaveTile = useCallback((sym: string) => {
    setHoveredState((cur) => (cur?.item.symbol === sym ? null : cur));
  }, []);

  const handleTileClick = useCallback(
    (item: HeatmapItem) => {
      if (mode === "mobile") {
        if (mobilePicked?.symbol === item.symbol) {
          setSymbol(item.symbol);
          setHeatmapFullscreen(false);
          onSelectSymbol?.();
        } else {
          setMobilePicked(item);
        }
        return;
      }
      setSymbol(item.symbol);
      if (mode === "fullscreen") setHeatmapFullscreen(false);
      onSelectSymbol?.();
    },
    [mode, mobilePicked, setSymbol, setHeatmapFullscreen, onSelectSymbol]
  );

  return (
    <div
      className={
        mode === "fullscreen"
          ? "fixed inset-0 z-50 flex flex-col bg-[#0d1017] text-[var(--tv-text)]"
          : "flex-1 flex flex-col min-h-0 bg-[var(--tv-bg)] text-[var(--tv-text)]"
      }
      data-testid={`heatmap-view-${mode}`}
    >
      {/* 顶部工具栏 */}
      <div className="px-2.5 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-panel)] flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {mode === "fullscreen" && (
            <button
              type="button"
              onClick={() => setSidebarOpen((o) => !o)}
              className="p-1.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer"
              title={sidebarOpen ? "收起左侧大盘筛选栏" : "展开左侧大盘筛选栏"}
            >
              {sidebarOpen ? <PanelLeftClose className="w-3.5 h-3.5" /> : <PanelLeftOpen className="w-3.5 h-3.5" />}
            </button>
          )}
          {mode === "fullscreen" && <span className="font-bold text-sm text-[var(--tv-text)]">全市场大盘云图</span>}
          {mode === "fullscreen" && heatmap && (
            <div className="hidden sm:flex items-center gap-1 text-[11px] text-[var(--tv-text-muted)]">
              <ChevronRight className="w-3.5 h-3.5 opacity-60" />
              <button
                type="button"
                onClick={() => setFocusedSector(null)}
                className={`px-1.5 py-0.5 rounded cursor-pointer ${
                  focusedSector ? "hover:bg-[var(--tv-panel-hover)] text-[var(--tv-accent)]" : "text-[var(--tv-text)] font-medium"
                }`}
              >
                {heatmap.preset_name} ({heatmap.total_items} 只)
              </button>
              {focusedSector && (
                <>
                  <ChevronRight className="w-3.5 h-3.5 opacity-60" />
                  <span className="text-[#facc15] font-semibold">{formatSectorTitle(focusedSector)}</span>
                  <button
                    type="button"
                    onClick={() => setFocusedSector(null)}
                    className="ml-1 px-1.5 py-0.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[10px] cursor-pointer"
                  >
                    返回全盘
                  </button>
                </>
              )}
            </div>
          )}
          {mode !== "fullscreen" && (
            <>
              <select
                value={presetId}
                onChange={(e) => setPresetId(e.target.value)}
                aria-label="选择大盘云图标的池"
                className="px-2 py-1 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-[11px] text-[var(--tv-text)]"
              >
                <optgroup label="全市场大盘指数">
                  {FULL_MAP_POOL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </optgroup>
                <optgroup label="精选与自选池">
                  {LEGACY_POOL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </optgroup>
                {heatmapPresets.length > 0 && (
                  <optgroup label="自定义云图">
                    {heatmapPresets.map((p) => (
                      <option key={p.id} value={p.id}>自定义: {p.name} ({p.symbols.length})</option>
                    ))}
                  </optgroup>
                )}
              </select>
              <button
                type="button"
                onClick={() => openEditor()}
                className="flex items-center gap-0.5 px-2 py-1 rounded border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[11px] cursor-pointer"
                title="新建自定义云图"
              >
                <Plus className="w-3 h-3" /><span>自定义</span>
              </button>
            </>
          )}
          {isCustomPreset && (
            <>
              <button
                type="button"
                onClick={() => openEditor(heatmapPresets.find((p) => p.id === presetId))}
                className="p-1 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] cursor-pointer"
                title="编辑当前自定义云图"
              >
                <Edit2 className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = presetId;
                  setPresetId("sp500");
                  void deleteHeatmapPreset(id);
                }}
                className="p-1 rounded border border-[var(--tv-border)] hover:text-[#ef5350] cursor-pointer"
                title="删除当前自定义云图"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {mode === "fullscreen" && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--tv-text-muted)]" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="定位代码如 NVDA..."
                aria-label="在云图中定位股票代码"
                className="w-36 sm:w-44 pl-7 pr-6 py-1 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-[11px] text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--tv-text-muted)] hover:text-white cursor-pointer"
                  aria-label="清空搜索"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )}
          {mode !== "fullscreen" && (
            <div className="flex rounded border border-[var(--tv-border)] overflow-hidden text-[11px]">
              {([{ id: "market_cap", label: "市值" }, { id: "dollar_volume", label: "成交额" }, { id: "equal", label: "等权" }] as const).map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setWeightMode(w.id)}
                  className={`px-2 py-1 cursor-pointer ${weightMode === w.id ? "bg-[var(--tv-accent)] text-white font-medium" : "text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"}`}
                >
                  {w.label}
                </button>
              ))}
            </div>
          )}
          {mode === "fullscreen" && (
            <div className="hidden md:flex items-center gap-1 font-mono text-[10px] text-[var(--tv-text-muted)] px-1.5">
              <span>-{maxScale}%</span>
              {legendStops.map((v) => (
                <span key={v} className="w-3.5 h-2.5 rounded-[2px] border border-black/30" style={{ backgroundColor: getHeatmapTileColor(v, colorScheme, maxScale) }} />
              ))}
              <span>+{maxScale}%</span>
            </div>
          )}
          {mode === "fullscreen" && (
            <div className="flex items-center gap-1 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] overflow-hidden text-[10px]" title="自动：按美东时段自动切盘中 RTH / 盘外 ETH；也可手动锁定">
              {(["auto", "eth", "rth"] as const satisfies readonly MarketSessionPreference[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`heatmap-session-${m}`}
                  onClick={() => setMarketSessionPreference(m)}
                  className={`px-1.5 py-1 cursor-pointer ${marketSessionPreference === m ? "bg-[var(--tv-accent)] text-white font-semibold" : "text-[var(--tv-text-muted)] hover:text-white"}`}
                >
                  {m === "auto" ? "自动" : m === "eth" ? "ETH 夜盘/盘外" : "RTH 盘中"}
                </button>
              ))}
              <span className="px-1.5 py-0.5 text-[9.5px] font-mono text-[#a855f7] border-l border-[var(--tv-border)]">
                {marketSessionPreference === "auto"
                  ? `自动·${heatmap?.session_label || getUsMarketSessionLabel(liveUsSession)}`
                  : heatmap?.session_label || getUsMarketSessionLabel(liveUsSession)}
              </span>
            </div>
          )}
          {mode === "fullscreen" && (
            <button
              type="button"
              onClick={() => setMarketOverviewOpen(!marketOverviewOpen)}
              className={`flex items-center gap-1 px-2 py-1 rounded border text-[11px] cursor-pointer transition ${
                marketOverviewOpen
                  ? "bg-[#0ea5e9] text-white border-[#0ea5e9] font-medium"
                  : "border-[var(--tv-border)] text-[#38bdf8] hover:border-[#38bdf8]"
              }`}
              title="在云图上方展开或收起四大指数日内走势与市场宽度"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>大盘指数</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadHeatmap()}
            className="p-1.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] cursor-pointer"
            title="刷新云图行情"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-[var(--tv-accent)]" : ""}`} />
          </button>
          {mode !== "mobile" && (
            <button
              type="button"
              onClick={() => setHeatmapFullscreen(mode !== "fullscreen")}
              className="flex items-center gap-1 px-2 py-1 rounded border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[11px] cursor-pointer"
              title={mode === "fullscreen" ? "退出全屏云图 (Esc)" : "全屏大盘云图"}
            >
              {mode === "fullscreen" ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              <span>{mode === "fullscreen" ? "退出全屏" : "全屏"}</span>
            </button>
          )}
        </div>
      </div>

      {/* 抽屉与移动端精简状态条 */}
      {mode === "fullscreen" && marketOverviewOpen && (
        <div className="max-h-[38vh] overflow-y-auto shrink-0">
          <MarketOverviewPanel embeddedInHeatmap />
        </div>
      )}
      {mode !== "fullscreen" && (
        <div className="px-2.5 py-1 border-b border-[var(--tv-border)]/70 bg-[var(--tv-panel)]/50 flex items-center justify-between text-[10px] text-[var(--tv-text-muted)] shrink-0">
          <span className="truncate">{heatmap ? `${heatmap.preset_name} · ${heatmap.total_items} 标的 / ${heatmap.sectors.length} 板块` : "加载中..."}</span>
          <div className="flex items-center gap-1 font-mono shrink-0">
            <span>-{maxScale}%</span>
            {legendStops.map((v) => (
              <span key={v} className="w-3 h-2 rounded-[2px] border border-black/20" style={{ backgroundColor: getHeatmapTileColor(v, colorScheme, maxScale) }} />
            ))}
            <span>+{maxScale}%</span>
          </div>
        </div>
      )}

      {/* 主体：全屏左侧 Finviz 筛选栏 + 右侧三层云图画布 */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {mode === "fullscreen" && sidebarOpen && (
          <aside className="w-[192px] shrink-0 border-r border-[var(--tv-border)] bg-[#131722] flex flex-col justify-between overflow-y-auto select-none text-xs">
            <div className="p-2.5 space-y-4">
              <div>
                <div className="px-1.5 mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--tv-text-muted)]">全市场大盘池</div>
                <div className="space-y-0.5">
                  {FULL_MAP_POOL_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setPresetId(opt.id)}
                      className={`w-full px-2 py-1.5 rounded flex items-center justify-between text-left cursor-pointer transition ${
                        presetId === opt.id
                          ? "bg-[var(--tv-accent)] text-white font-semibold"
                          : "text-[#cbd5e1] hover:bg-[#1e2433]"
                      }`}
                    >
                      <span className="truncate text-[11px]">{opt.label}</span>
                      {opt.badge && (
                        <span className={`text-[9px] font-mono px-1 rounded ${presetId === opt.id ? "bg-white/20 text-white" : "bg-[#1f2637] text-[#8b95a7]"}`}>
                          {opt.badge}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="px-1.5 mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--tv-text-muted)]">绩效统计周期</div>
                <div className="grid grid-cols-2 gap-1">
                  {PERF_PERIOD_OPTIONS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setPerfPeriod(p.id)}
                      className={`px-2 py-1 rounded text-[11px] font-mono cursor-pointer transition text-center ${
                        perfPeriod === p.id
                          ? "bg-[#facc15] text-[#111827] font-bold"
                          : "bg-[#1a1f2c] text-[#cbd5e1] hover:bg-[#232a3b]"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="px-1.5 mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--tv-text-muted)]">色块面积权重</div>
                <div className="grid grid-cols-3 gap-1">
                  {([{ id: "market_cap", label: "市值" }, { id: "dollar_volume", label: "成交额" }, { id: "equal", label: "等权" }] as const).map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => setWeightMode(w.id)}
                      className={`px-1.5 py-1 rounded text-[11px] cursor-pointer text-center ${
                        weightMode === w.id ? "bg-[var(--tv-accent)] text-white font-medium" : "bg-[#1a1f2c] text-[#cbd5e1] hover:bg-[#232a3b]"
                      }`}
                    >
                      {w.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="px-1.5 mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--tv-text-muted)]">
                  <span>自选与自定义池</span>
                  <button
                    type="button"
                    onClick={() => openEditor()}
                    className="text-[var(--tv-accent)] hover:underline cursor-pointer flex items-center gap-0.5 normal-case"
                    title="新建自定义云图"
                  >
                    <Plus className="w-3 h-3" /><span>新建</span>
                  </button>
                </div>
                <div className="space-y-0.5">
                  {LEGACY_POOL_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setPresetId(opt.id)}
                      className={`w-full px-2 py-1.5 rounded text-left text-[11px] cursor-pointer transition ${
                        presetId === opt.id ? "bg-[var(--tv-accent)] text-white font-semibold" : "text-[#9ca3af] hover:bg-[#1e2433] hover:text-white"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                  {heatmapPresets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setPresetId(p.id)}
                      className={`w-full px-2 py-1.5 rounded flex items-center justify-between text-left text-[11px] cursor-pointer transition ${
                        presetId === p.id ? "bg-[var(--tv-accent)] text-white font-semibold" : "text-[#9ca3af] hover:bg-[#1e2433] hover:text-white"
                      }`}
                    >
                      <span className="truncate">{p.name}</span>
                      <span className="text-[9px] font-mono opacity-75">{p.symbols.length}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="p-2.5 border-t border-[var(--tv-border)]/70 text-[10px] text-[#7c879b] space-y-0.5">
              <div>悬停色块：预览同行业迷你走势</div>
              <div>点击板块名：放大该板块细节</div>
            </div>
          </aside>
        )}

        <div ref={containerRef} className="relative flex-1 min-h-[260px] overflow-hidden select-none bg-[#090c12]">
          {loading && !heatmap && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-[var(--tv-text-muted)]">
              正在拉取全市场成分股并构建三层矩形树图...
            </div>
          )}
          <HeatmapGrid
            sectorLayouts={sectorLayouts}
            perfPeriod={perfPeriod}
            maxScale={maxScale}
            colorScheme={colorScheme}
            hoveredSymbol={hoveredState?.item.symbol ?? null}
            hoveredIndustryKey={hoveredState?.industryKey ?? null}
            searchUpper={searchUpper}
            onFocusSector={handleFocusSector}
            onHoverTile={setHoveredState}
            onLeaveTile={handleLeaveTile}
            onSelectTile={handleTileClick}
          />
          {mode !== "mobile" && hoveredState && (
            <HeatmapHoverCard
              item={hoveredState.item}
              industry={hoveredState.industry}
              tileRect={hoveredState.rect}
              containerSize={size}
              perfPeriod={perfPeriod}
              colorScheme={colorScheme}
              sparklines={activeSparklines}
              sparkLoading={sparkLoading}
            />
          )}
        </div>
      </div>

      {mode === "mobile" && mobilePicked && (
        <div className="p-2.5 border-t border-[var(--tv-border)] bg-[var(--tv-panel)] flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="font-semibold text-xs text-[var(--tv-text)] truncate">{mobilePicked.symbol} · {mobilePicked.name}</div>
            <div className="text-[11px] font-mono text-[var(--tv-text-muted)]">
              现价 {formatPrice(mobilePicked.price)} · {getItemPerfPercent(mobilePicked, perfPeriod) >= 0 ? "+" : ""}
              {getItemPerfPercent(mobilePicked, perfPeriod).toFixed(2)}% · 市值 {formatCapShort(mobilePicked.market_cap)}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setSymbol(mobilePicked.symbol);
              onSelectSymbol?.();
            }}
            className="px-3 py-1.5 rounded bg-[var(--tv-accent)] text-white text-xs font-medium shrink-0 cursor-pointer"
          >
            进入主图
          </button>
        </div>
      )}

      <ModalShell open={editorOpen} onClose={() => setEditorOpen(false)} title={editingId ? "编辑自定义云图" : "新建自定义云图"} maxWidth="max-w-md" zIndex="z-[60]">
        <div className="p-4 space-y-3 text-xs">
          <div>
            <label className="block text-[11px] text-[var(--tv-text-muted)] mb-1">云图名称</label>
            <input value={editorName} onChange={(e) => setEditorName(e.target.value)} placeholder="例如：AI 算力龙头" className="w-full px-2.5 py-1.5 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]" />
          </div>
          <div>
            <label className="block text-[11px] text-[var(--tv-text-muted)] mb-1">已选标的 ({editorSymbols.length})</label>
            <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto p-1.5 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)]">
              {editorSymbols.map((sym) => (
                <span key={sym} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#2962ff26] border border-[var(--tv-accent)]/50 text-[var(--tv-text)]">
                  <span>{sym}</span>
                  <button type="button" onClick={() => setEditorSymbols((l) => l.filter((s) => s !== sym))} className="hover:text-[#ef5350] cursor-pointer"><X className="w-3 h-3" /></button>
                </span>
              ))}
            </div>
          </div>
          <div>
            <label className="block text-[11px] text-[var(--tv-text-muted)] mb-1">搜索或点选添加标的</label>
            <div className="relative mb-1.5">
              <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--tv-text-muted)]" />
              <input value={symQuery} onChange={(e) => setSymQuery(e.target.value)} placeholder="搜索代码（如 AMD, AVGO, BTC-USD）..." className="w-full pl-7 pr-2 py-1.5 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]" />
            </div>
            <div className="max-h-36 overflow-y-auto divide-y divide-[var(--tv-border)]/40 border border-[var(--tv-border)] rounded bg-[var(--tv-bg)]">
              {symResults.map((r) => {
                const checked = editorSymbols.includes(r.symbol);
                return (
                  <button key={r.symbol} type="button" onClick={() => setEditorSymbols((l) => (checked ? l.filter((s) => s !== r.symbol) : [...l, r.symbol]))} className="w-full px-2.5 py-1.5 flex items-center justify-between hover:bg-[var(--tv-panel-hover)] cursor-pointer text-left">
                    <span className="truncate"><strong className="text-[var(--tv-text)] mr-1.5">{r.symbol}</strong><span className="text-[var(--tv-text-muted)]">{r.name}</span></span>
                    <span className={checked ? "text-[#26a69a] font-semibold" : "text-[var(--tv-accent)]"}>{checked ? "✓ 已选" : "+ 添加"}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button type="button" onClick={() => setEditorOpen(false)} className="px-3 py-1.5 rounded border border-[var(--tv-border)] text-[var(--tv-text-muted)] cursor-pointer">取消</button>
            <button type="button" disabled={!editorName.trim() || !editorSymbols.length} onClick={() => void handleSaveEditor()} className="px-3 py-1.5 rounded bg-[var(--tv-accent)] text-white font-medium disabled:opacity-40 cursor-pointer">保存自定义云图</button>
          </div>
        </div>
      </ModalShell>
    </div>
  );
}
