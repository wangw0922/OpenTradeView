import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from "lightweight-charts";
import type { Bar, Interval } from "../types/market";
import { formatPrice } from "../utils/time";

export interface FocusedTradeHighlight {
  symbol?: string;
  interval?: Interval;
  side: "long" | "short";
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  returnPct: number;
}

interface ResolvedTradeGeometry {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  trade: FocusedTradeHighlight;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  bgColor: string,
  canvasW: number,
  canvasH: number
) {
  ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  const padX = 7;
  const h = 20;
  const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
  const x = Math.max(4, Math.min(canvasW - w - 4, cx - w / 2));
  const y = Math.max(4, Math.min(canvasH - h - 4, cy - h / 2));
  drawRoundedRect(ctx, x, y, w, h, 4);
  ctx.fillStyle = bgColor;
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + padX, y + h / 2 + 0.5);
}

class TradeHighlightRenderer implements IPrimitivePaneRenderer {
  constructor(private geom: ResolvedTradeGeometry) {}

  drawBackground(target: Parameters<NonNullable<IPrimitivePaneRenderer["drawBackground"]>>[0]): void {
    const { x1, x2, trade } = this.geom;
    const isWin = trade.pnl >= 0;
    const fill = isWin ? "rgba(38, 166, 154, 0.13)" : "rgba(239, 83, 80, 0.13)";
    const leftX = Math.min(x1, x2);
    const rightX = Math.max(x1, x2);
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      context.fillStyle = fill;
      context.fillRect(leftX, 0, Math.max(2, rightX - leftX), mediaSize.height);
    });
  }

  draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    const { x1, y1, x2, y2, trade } = this.geom;
    const isWin = trade.pnl >= 0;
    const accent = isWin ? "#26a69a" : "#ef5350";
    const lineColor = isWin ? "rgba(38, 166, 154, 0.65)" : "rgba(239, 83, 80, 0.65)";
    const sign = trade.returnPct >= 0 ? "+" : "";
    const sideLabel = trade.side === "long" ? "做多" : "做空";
    const entryText = `${trade.side === "long" ? "开多" : "开空"} ${formatPrice(trade.entryPrice)}`;
    const exitText = `平仓 ${formatPrice(trade.exitPrice)} (${sign}${trade.returnPct.toFixed(2)}%)`;

    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const cw = mediaSize.width;
      const ch = mediaSize.height;

      // 1. 开平仓垂直边界虚线
      context.save();
      context.strokeStyle = lineColor;
      context.lineWidth = 1;
      context.setLineDash([4, 4]);
      for (const bx of [x1, x2]) {
        context.beginPath();
        context.moveTo(bx, 0);
        context.lineTo(bx, ch);
        context.stroke();
      }
      context.restore();

      // 2. 开仓点到平仓点的加粗虚线连线
      context.save();
      context.strokeStyle = accent;
      context.lineWidth = 2;
      context.setLineDash([5, 4]);
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.stroke();
      context.restore();

      // 3. 两端锚点圆点
      for (const [px, py, col] of [
        [x1, y1, "#2962ff"] as const,
        [x2, y2, accent] as const,
      ]) {
        context.beginPath();
        context.arc(px, py, 5, 0, Math.PI * 2);
        context.fillStyle = col;
        context.fill();
        context.lineWidth = 1.5;
        context.strokeStyle = "#ffffff";
        context.stroke();
      }

      // 4. 开平仓胶囊标签（按价格高低避让避免互相遮挡）
      const entryOffsetY = y1 >= y2 ? 20 : -20;
      const exitOffsetY = y2 <= y1 ? -20 : 20;
      drawBadge(context, entryText, x1, y1 + entryOffsetY, "#2962ff", cw, ch);
      drawBadge(context, exitText, x2, y2 + exitOffsetY, accent, cw, ch);

      // 5. 区间顶部居中摘要徽章
      const span = Math.abs(x2 - x1);
      if (span >= 110) {
        const midX = (x1 + x2) / 2;
        drawBadge(context, `${sideLabel} ${sign}${trade.returnPct.toFixed(2)}%`, midX, 24, accent, cw, ch);
      }
    });
  }
}

class TradeHighlightView implements IPrimitivePaneView {
  private geom: ResolvedTradeGeometry | null = null;
  setGeometry(geom: ResolvedTradeGeometry | null) { this.geom = geom; }
  zOrder(): PrimitivePaneViewZOrder { return "top"; }
  renderer(): IPrimitivePaneRenderer | null { return this.geom ? new TradeHighlightRenderer(this.geom) : null; }
}

function findNearestBarIndex(bars: Bar[], targetTs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].ts < targetTs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(bars[lo - 1].ts - targetTs) <= Math.abs(bars[lo].ts - targetTs)) {
    return lo - 1;
  }
  return lo;
}

export class TradeHighlightPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdate: (() => void) | null = null;
  private view = new TradeHighlightView();
  private trade: FocusedTradeHighlight | null = null;
  private bars: Bar[] = [];

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdate = param.requestUpdate;
    this.updateAllViews();
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }

  setData(trade: FocusedTradeHighlight | null, bars: Bar[]): void {
    this.trade = trade;
    this.bars = bars;
    this.updateAllViews();
    this.requestUpdate?.();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  updateAllViews(): void {
    if (!this.chart || !this.series || !this.trade || !this.bars.length) {
      this.view.setGeometry(null);
      return;
    }
    const tsApi = this.chart.timeScale();
    const resolveX = (ts: number): number | null => {
      const direct = tsApi.timeToCoordinate(ts as Time);
      if (direct !== null) return direct;
      const idx = findNearestBarIndex(this.bars, ts);
      return tsApi.logicalToCoordinate(idx as Logical);
    };
    const x1 = resolveX(this.trade.entryTime);
    const x2 = resolveX(this.trade.exitTime);
    const y1 = this.series.priceToCoordinate(this.trade.entryPrice);
    const y2 = this.series.priceToCoordinate(this.trade.exitPrice);
    if (x1 === null || x2 === null || y1 === null || y2 === null) {
      this.view.setGeometry(null);
      return;
    }
    this.view.setGeometry({ x1, y1, x2, y2, trade: this.trade });
  }
}
