import type { Time } from "lightweight-charts";

export const PINE_LINE_BREAK_COLOR = "rgba(0, 0, 0, 0)";

/**
 * 将 Pine plot 序列点转换为 Lightweight Charts 系列点。
 *
 * Lightweight Charts v5 的 LineSeries `walkLine` 会跳过 `{ time }` 空白点并直连相邻有效点，
 * 每段 `items[i-1] -> items[i]` 使用 `items[i-1].color` 绘制；因此对于 `linebr`，
 * 在紧邻 `null` 间隙前的最后一个有效点上设置透明色，防止跨 `na` 区间拉出杂乱横线。
 */
export function toPineSeriesPoints(
  style: string | undefined,
  pts: Array<{ time: number; value: number | null }>
) {
  if (
    style === "histogram" ||
    style === "columns" ||
    style === "area" ||
    style === "circles" ||
    style === "cross"
  ) {
    return pts
      .filter((pt): pt is { time: number; value: number } => pt.value !== null)
      .map((pt) => ({ time: pt.time as Time, value: pt.value }));
  }

  if (style === "linebr") {
    return pts.map((pt, i) => {
      if (pt.value === null) return { time: pt.time as Time };
      const nextIsGap = i + 1 < pts.length && pts[i + 1].value === null;
      return nextIsGap
        ? { time: pt.time as Time, value: pt.value, color: PINE_LINE_BREAK_COLOR }
        : { time: pt.time as Time, value: pt.value };
    });
  }

  return pts.map((pt) => (pt.value === null ? { time: pt.time as Time } : { time: pt.time as Time, value: pt.value }));
}
