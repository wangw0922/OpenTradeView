import type { SearchResult } from "../types/market";

/** 判断当前按键事件是否属于中文/日韩输入法（IME）组合态确认上屏操作。 */
export function isImeConfirmEvent(
  e: { keyCode?: number; nativeEvent?: { isComposing?: boolean } },
  isComposing: boolean,
  lastCompositionEndAt: number,
  now = Date.now()
): boolean {
  return Boolean(
    isComposing ||
      e.nativeEvent?.isComposing ||
      e.keyCode === 229 ||
      now - lastCompositionEndAt < 80
  );
}

/**
 * 从当前筛选结果中安全选取回车目标标的。
 * 仅当 `resolvedQuery` 与当前 `query` 一致时才允许使用列表结果，防止快速回车命中过期结果；
 * 若存在代码精确匹配项，优先返回精确匹配项。
 */
export function pickSearchEnterSymbol(
  query: string,
  resolvedQuery: string,
  filtered: SearchResult[]
): string | null {
  const q = query.trim();
  if (q !== resolvedQuery.trim() || filtered.length === 0) return null;
  const upper = q.toUpperCase();
  const exact = filtered.find((item) => item.symbol.trim().toUpperCase() === upper);
  return exact ? exact.symbol : filtered[0].symbol;
}
