/** 计算将 K 线图聚焦到指定交易开平仓时间区间 [startTs, endTs] 的逻辑索引范围（自动留白与保底宽度）。 */
export function computeTradeFocusLogicalRange(
  bars: Array<{ ts: number }>,
  startTs: number,
  endTs: number
): { from: number; to: number } | null {
  const n = bars.length;
  if (n === 0 || !Number.isFinite(startTs) || !Number.isFinite(endTs)) return null;
  const loTs = Math.min(startTs, endTs);
  const hiTs = Math.max(startTs, endTs);

  const findNearestIndex = (target: number): number => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].ts < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(bars[lo - 1].ts - target) <= Math.abs(bars[lo].ts - target)) {
      return lo - 1;
    }
    return lo;
  };

  let startIdx = findNearestIndex(loTs);
  let endIdx = findNearestIndex(hiTs);
  if (endIdx < startIdx) {
    const tmp = startIdx;
    startIdx = endIdx;
    endIdx = tmp;
  }

  const span = Math.max(1, endIdx - startIdx);
  const pad = Math.max(8, Math.min(40, Math.round(span * 0.25)));
  let from = Math.max(0, startIdx - pad);
  let to = Math.min(n - 1, endIdx + pad);

  if (to - from < 20) {
    const center = Math.round((startIdx + endIdx) / 2);
    from = Math.max(0, center - 10);
    to = Math.min(n - 1, center + 10);
  }
  return { from, to };
}
