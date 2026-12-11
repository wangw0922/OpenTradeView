import { useEffect, useState } from "react";

/**
 * 判断当前标签页是否处于后台不可见状态。
 */
export function isTabHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/**
 * 订阅标签页可见性变化（包含 visibilitychange 与 pagehide / pageshow）。
 */
export function subscribeTabVisibility(listener: (hidden: boolean) => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => undefined;
  }
  let lastHidden = isTabHidden();
  const emit = (hidden: boolean) => {
    if (hidden === lastHidden) return;
    lastHidden = hidden;
    listener(hidden);
  };
  const onVisibility = () => emit(document.visibilityState === "hidden");
  const onPageHide = () => emit(true);
  const onPageShow = () => emit(document.visibilityState === "hidden");

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
  };
}

/**
 * 响应当前标签页是否处于后台隐藏状态的 React Hook。
 */
export function useTabHidden(): boolean {
  const [hidden, setHidden] = useState<boolean>(() => isTabHidden());
  useEffect(() => {
    setHidden(isTabHidden());
    return subscribeTabVisibility(setHidden);
  }, []);
  return hidden;
}
