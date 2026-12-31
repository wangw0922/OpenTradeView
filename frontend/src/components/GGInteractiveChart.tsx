import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LogicalRange,
  type SeriesMarker,
  type Time,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GGStockRow } from "../utils/ggEngine";

export type GGChartWindow = 5 | 20 | 40 | 60 | "all";

interface GGInteractiveChartProps {
  row: GGStockRow;
  chartWin: GGChartWindow;
  showLevels: boolean;
  showAverages: boolean;
}

interface HoverReadout {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  gg: number;
  isBlue: boolean;
  isRed: boolean;
}

const fmtNum = (v: number, digits = 2) => (Number.isFinite(v) ? v.toFixed(digits) : "—");
const fmtVol = (v: number) => {
  if (!Number.isFinite(v)) return "—";
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
};

export function GGInteractiveChart({ row, chartWin, showLevels, showAverages }: GGInteractiveChartProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const mainContainerRef = useRef<HTMLDivElement | null>(null);
  const subContainerRef = useRef<HTMLDivElement | null>(null);

  const mainChartRef = useRef<IChartApi | null>(null);
  const subChartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ggSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const candleMarkersRef = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const ggMarkersRef = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const avgSeriesRefs = useRef<Array<ISeriesApi<"Line">>>([]);
  const levelLinesRef = useRef<IPriceLine[]>([]);
  const syncingRangeRef = useRef(false);
  const syncingCrosshairRef = useRef(false);
  const barIndexByTimeRef = useRef<Map<string, number>>(new Map());
  const activeRowRef = useRef<GGStockRow>(row);

  const latestReadout = useMemo<HoverReadout | null>(() => {
    if (!row.bars.length) return null;
    const i = row.bars.length - 1;
    const b = row.bars[i];
    return {
      t: b.t,
      o: b.o,
      h: b.h,
      l: b.l,
      c: b.c,
      v: b.v,
      gg: row.ggSeries[i] ?? 0,
      isBlue: Boolean(row.blueSeries[i]),
      isRed: Boolean(row.redSeries[i]),
    };
  }, [row]);

  const [hover, setHover] = useState<HoverReadout | null>(latestReadout);

  useEffect(() => {
    setHover(latestReadout);
  }, [latestReadout]);

  useEffect(() => {
    activeRowRef.current = row;
    const map = new Map<string, number>();
    row.bars.forEach((b, i) => map.set(b.t, i));
    barIndexByTimeRef.current = map;
  }, [row]);

  // 初始化主图和副图实例
  useEffect(() => {
    const mainEl = mainContainerRef.current;
    const subEl = subContainerRef.current;
    const wrapEl = wrapperRef.current;
    if (!mainEl || !subEl || !wrapEl) return;

    const commonLayout = {
      background: { type: ColorType.Solid as const, color: "transparent" },
      textColor: "#8b9bb4",
      fontSize: 10,
      attributionLogo: false,
    };
    const commonGrid = {
      vertLines: { color: "rgba(38, 50, 67, 0.45)" },
      horzLines: { color: "rgba(38, 50, 67, 0.65)" },
    };
    const commonTimeScale = {
      borderColor: "#263243",
      rightOffset: 2,
      minBarSpacing: 2,
      fixLeftEdge: false,
      fixRightEdge: false,
    };

    const mainChart = createChart(mainEl, {
      width: mainEl.clientWidth || 460,
      height: 270,
      layout: commonLayout,
      grid: commonGrid,
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#263243", scaleMargins: { top: 0.08, bottom: 0.25 } },
      timeScale: { ...commonTimeScale, visible: false },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    });

    const subChart = createChart(subEl, {
      width: subEl.clientWidth || 460,
      height: 128,
      layout: commonLayout,
      grid: commonGrid,
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#263243", scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { ...commonTimeScale, visible: true },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    });

    const candleSeries = mainChart.addSeries(CandlestickSeries, {
      upColor: "#22c55e",
      downColor: "#ef4444",
      borderUpColor: "#22c55e",
      borderDownColor: "#ef4444",
      wickUpColor: "#22c55e",
      wickDownColor: "#ef4444",
    });

    const volSeries = mainChart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "vol",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    mainChart.priceScale("vol").applyOptions({
      scaleMargins: { top: 0.78, bottom: 0 },
    });

    const ggSeries = subChart.addSeries(LineSeries, {
      color: "#eab308",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    });

    // GG 固定参考线 90 / 50 / 10
    ggSeries.createPriceLine({
      price: 90,
      color: "rgba(239, 68, 68, 0.75)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "",
    });
    ggSeries.createPriceLine({
      price: 50,
      color: "rgba(100, 116, 139, 0.65)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: "",
    });
    ggSeries.createPriceLine({
      price: 10,
      color: "rgba(234, 179, 8, 0.75)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "",
    });

    candleMarkersRef.current = createSeriesMarkers<Time>(candleSeries, []);
    ggMarkersRef.current = createSeriesMarkers<Time>(ggSeries, []);

    mainChartRef.current = mainChart;
    subChartRef.current = subChart;
    candleSeriesRef.current = candleSeries;
    volSeriesRef.current = volSeries;
    ggSeriesRef.current = ggSeries;

    const syncRange = (target: IChartApi, range: LogicalRange | null) => {
      if (!range || syncingRangeRef.current) return;
      syncingRangeRef.current = true;
      try {
        target.timeScale().setVisibleLogicalRange(range);
      } finally {
        syncingRangeRef.current = false;
      }
    };

    const onMainRange = (range: LogicalRange | null) => syncRange(subChart, range);
    const onSubRange = (range: LogicalRange | null) => syncRange(mainChart, range);
    mainChart.timeScale().subscribeVisibleLogicalRangeChange(onMainRange);
    subChart.timeScale().subscribeVisibleLogicalRangeChange(onSubRange);

    const updateReadoutByTime = (t: Time | undefined) => {
      const current = activeRowRef.current;
      if (!current.bars.length) return;
      if (t === undefined) {
        const i = current.bars.length - 1;
        const b = current.bars[i];
        setHover({
          t: b.t,
          o: b.o,
          h: b.h,
          l: b.l,
          c: b.c,
          v: b.v,
          gg: current.ggSeries[i] ?? 0,
          isBlue: Boolean(current.blueSeries[i]),
          isRed: Boolean(current.redSeries[i]),
        });
        return;
      }
      const key = String(t);
      const idx = barIndexByTimeRef.current.get(key);
      if (idx === undefined) return;
      const b = current.bars[idx];
      setHover({
        t: b.t,
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v,
        gg: current.ggSeries[idx] ?? 0,
        isBlue: Boolean(current.blueSeries[idx]),
        isRed: Boolean(current.redSeries[idx]),
      });
    };

    const onMainCrosshair = (param: { time?: Time }) => {
      updateReadoutByTime(param.time);
      if (syncingCrosshairRef.current) return;
      syncingCrosshairRef.current = true;
      try {
        if (param.time !== undefined) {
          const idx = barIndexByTimeRef.current.get(String(param.time));
          const gv = idx !== undefined ? activeRowRef.current.ggSeries[idx] : undefined;
          if (gv !== undefined) {
            subChart.setCrosshairPosition(gv, param.time, ggSeries);
          } else {
            subChart.clearCrosshairPosition();
          }
        } else {
          subChart.clearCrosshairPosition();
        }
      } finally {
        syncingCrosshairRef.current = false;
      }
    };

    const onSubCrosshair = (param: { time?: Time }) => {
      updateReadoutByTime(param.time);
      if (syncingCrosshairRef.current) return;
      syncingCrosshairRef.current = true;
      try {
        if (param.time !== undefined) {
          const idx = barIndexByTimeRef.current.get(String(param.time));
          const cv = idx !== undefined ? activeRowRef.current.bars[idx]?.c : undefined;
          if (cv !== undefined) {
            mainChart.setCrosshairPosition(cv, param.time, candleSeries);
          } else {
            mainChart.clearCrosshairPosition();
          }
        } else {
          mainChart.clearCrosshairPosition();
        }
      } finally {
        syncingCrosshairRef.current = false;
      }
    };

    mainChart.subscribeCrosshairMove(onMainCrosshair);
    subChart.subscribeCrosshairMove(onSubCrosshair);

    const resizeObserver = new ResizeObserver((entries) => {
      const width = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (width > 120) {
        mainChart.applyOptions({ width });
        subChart.applyOptions({ width });
      }
    });
    resizeObserver.observe(wrapEl);

    return () => {
      resizeObserver.disconnect();
      mainChart.timeScale().unsubscribeVisibleLogicalRangeChange(onMainRange);
      subChart.timeScale().unsubscribeVisibleLogicalRangeChange(onSubRange);
      mainChart.unsubscribeCrosshairMove(onMainCrosshair);
      subChart.unsubscribeCrosshairMove(onSubCrosshair);
      avgSeriesRefs.current = [];
      levelLinesRef.current = [];
      candleMarkersRef.current = null;
      ggMarkersRef.current = null;
      mainChart.remove();
      subChart.remove();
      mainChartRef.current = null;
      subChartRef.current = null;
      candleSeriesRef.current = null;
      volSeriesRef.current = null;
      ggSeriesRef.current = null;
    };
  }, []);

  // 更新行情数据与标记
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const volSeries = volSeriesRef.current;
    const ggSeries = ggSeriesRef.current;
    if (!candleSeries || !volSeries || !ggSeries) return;

    candleSeries.setData(
      row.bars.map((b) => ({
        time: b.t as Time,
        open: b.o,
        high: b.h,
        low: b.l,
        close: b.c,
      }))
    );

    volSeries.setData(
      row.bars.map((b) => ({
        time: b.t as Time,
        value: b.v,
        color: b.c >= b.o ? "rgba(34, 197, 94, 0.45)" : "rgba(239, 68, 68, 0.45)",
      }))
    );

    ggSeries.setData(
      row.bars.map((b, i) => ({
        time: b.t as Time,
        value: row.ggSeries[i] ?? 0,
      }))
    );

    const turnMarkers: SeriesMarker<Time>[] = [];
    for (let i = 0; i < row.bars.length; i++) {
      const side = row.turnSeries[i];
      if (side === 1) {
        turnMarkers.push({
          time: row.bars[i].t as Time,
          position: "belowBar",
          color: "#4de0b5",
          shape: "arrowUp",
          text: "",
        });
      } else if (side === -1) {
        turnMarkers.push({
          time: row.bars[i].t as Time,
          position: "aboveBar",
          color: "#ff737f",
          shape: "arrowDown",
          text: "",
        });
      }
    }
    candleMarkersRef.current?.setMarkers(turnMarkers);

    const ggMarkers: SeriesMarker<Time>[] = [];
    for (let i = 0; i < row.bars.length; i++) {
      if (row.blueSeries[i]) {
        ggMarkers.push({
          time: row.bars[i].t as Time,
          position: "inBar",
          color: "#3b82f6",
          shape: "circle",
          size: 0.65,
        });
      } else if (row.redSeries[i]) {
        ggMarkers.push({
          time: row.bars[i].t as Time,
          position: "inBar",
          color: "#ef4444",
          shape: "circle",
          size: 0.65,
        });
      }
    }
    ggMarkersRef.current?.setMarkers(ggMarkers);
  }, [row]);

  // 叠加/移除 DKQS 支撑压力位线
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;
    for (const line of levelLinesRef.current) {
      candleSeries.removePriceLine(line);
    }
    levelLinesRef.current = [];
    if (!showLevels) return;
    for (const lvl of row.dkqs.levels) {
      if (lvl.price === undefined) continue;
      const line = candleSeries.createPriceLine({
        price: lvl.price,
        color: lvl.tint,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: `${lvl.id} ${lvl.range ?? ""}`.trim(),
      });
      levelLinesRef.current.push(line);
    }
  }, [row, showLevels]);

  // 叠加/移除 EXP12 / EXP50 / MA271 均线
  useEffect(() => {
    const mainChart = mainChartRef.current;
    if (!mainChart) return;
    for (const s of avgSeriesRefs.current) {
      mainChart.removeSeries(s);
    }
    avgSeriesRefs.current = [];
    if (!showAverages) return;
    for (const avg of row.dkqs.averages) {
      const series = mainChart.addSeries(LineSeries, {
        color: avg.tint,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      const pts: Array<{ time: Time; value: number }> = [];
      for (let i = 0; i < row.bars.length; i++) {
        const val = avg.values[i];
        if (val !== null && Number.isFinite(val)) {
          pts.push({ time: row.bars[i].t as Time, value: val });
        }
      }
      series.setData(pts);
      avgSeriesRefs.current.push(series);
    }
  }, [row, showAverages]);

  // 切换股票或时间窗口时调整初始可见范围（左侧历史仍可自由拖拽）
  useEffect(() => {
    const mainChart = mainChartRef.current;
    const subChart = subChartRef.current;
    if (!mainChart || !subChart || !row.bars.length) return;
    const len = row.bars.length;
    syncingRangeRef.current = true;
    try {
      if (chartWin === "all") {
        mainChart.timeScale().fitContent();
        subChart.timeScale().fitContent();
      } else {
        const range = {
          from: Math.max(0, len - chartWin),
          to: len + 2,
        } as LogicalRange;
        mainChart.timeScale().setVisibleLogicalRange(range);
        subChart.timeScale().setVisibleLogicalRange(range);
      }
    } finally {
      syncingRangeRef.current = false;
    }
  }, [row.symbol, row.bars.length, chartWin]);

  return (
    <div ref={wrapperRef} className="w-full space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-1 text-[10px] tabular-nums text-[var(--tv-text-muted)]">
        {hover ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[var(--tv-text)] font-medium">{hover.t}</span>
            <span>开 {fmtNum(hover.o)}</span>
            <span>高 {fmtNum(hover.h)}</span>
            <span>低 {fmtNum(hover.l)}</span>
            <span className={hover.c >= hover.o ? "text-emerald-400" : "text-red-400"}>收 {fmtNum(hover.c)}</span>
            <span>量 {fmtVol(hover.v)}</span>
            <span className="text-amber-400">
              GG {fmtNum(hover.gg, 1)}
              {hover.isBlue ? " · 蓝底" : hover.isRed ? " · 顶红" : ""}
            </span>
          </div>
        ) : (
          <span>暂无 K 线数据</span>
        )}
        <span className="text-[9px] text-[var(--tv-text-muted)]/80">可左右拖拽 / 滚轮缩放</span>
      </div>

      <div ref={mainContainerRef} className="w-full h-[270px]" data-testid="gg-main-chart" />
      <div className="px-1 pt-0.5 text-[10px] text-[var(--tv-text-muted)] flex items-center justify-between">
        <span>日 GG (黄) · 蓝底点 (蓝) · 顶红点 (红)</span>
        <span className="tabular-nums text-amber-400">{fmtNum(hover?.gg ?? row.gg, 2)}</span>
      </div>
      <div ref={subContainerRef} className="w-full h-[128px]" data-testid="gg-sub-chart" />
    </div>
  );
}
