import type { TimezoneMode } from "../types/market";

export function formatUnixTime(tsSec: number, timezone: TimezoneMode, withDate = true, withYear = false): string {
  const date = new Date(tsSec * 1000);
  const tz = timezone === "local" ? undefined : timezone;
  const opts: Intl.DateTimeFormatOptions = withDate
    ? {
        timeZone: tz,
        ...(withYear ? { year: "numeric" as const } : {}),
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }
    : {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      };
  return new Intl.DateTimeFormat("zh-CN", opts).format(date);
}

export function formatAxisTickMark(tsSec: number, timezone: TimezoneMode, tickMarkType: number): string {
  const date = new Date(tsSec * 1000);
  const tz = timezone === "local" ? undefined : timezone;
  if (tickMarkType === 0) return new Intl.DateTimeFormat("zh-CN", { timeZone: tz, year: "numeric" }).format(date);
  if (tickMarkType === 1) return new Intl.DateTimeFormat("zh-CN", { timeZone: tz, year: "2-digit", month: "2-digit" }).format(date);
  if (tickMarkType === 2) return new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "2-digit", day: "2-digit" }).format(date);
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    ...(tickMarkType === 4 ? { second: "2-digit" as const } : {}),
    hourCycle: "h23",
  }).format(date);
}

export function formatPrice(price: number | null | undefined): string {
  if (price === null || price === undefined || Number.isNaN(price)) return "--";
  if (Math.abs(price) >= 1000) return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (Math.abs(price) >= 1) return price.toFixed(2);
  return price.toFixed(4);
}

const NO_VOLUME_SESSIONS = new Set(["pre", "post", "overnight"]);

export function isVolumeUnavailable(
  bar: { volume: number; session?: string | null } | null | undefined
): boolean {
  return Boolean(bar) && !(bar!.volume > 0) && NO_VOLUME_SESSIONS.has(String(bar!.session ?? ""));
}

export function formatBarVolume(
  bar: { volume: number; session?: string | null } | null | undefined
): string {
  return isVolumeUnavailable(bar) ? "无数据" : formatVolume(bar?.volume);
}

export function formatVolume(vol: number | null | undefined): string {
  if (vol === null || vol === undefined || Number.isNaN(vol)) return "--";
  if (vol >= 1e9) return `${(vol / 1e9).toFixed(2)}B`;
  if (vol >= 1e6) return `${(vol / 1e6).toFixed(2)}M`;
  if (vol >= 1e3) return `${(vol / 1e3).toFixed(2)}K`;
  return vol.toFixed(0);
}

const INTERVAL_SECONDS: Record<string, number> = {
  "1m": 60,
  "2m": 120,
  "3m": 180,
  "5m": 300,
  "10m": 600,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "2h": 7200,
  "4h": 14400,
  "6h": 21600,
  "12h": 43200,
  "1d": 86400,
};

/**
 * 计算当前时间距离本根 K 线周期收盘还剩的倒计时字符串（如 02:41 或 01:15:08）。
 */
export function computeBarCountdown(interval: string, nowMs = Date.now()): string | null {
  const stepSec = INTERVAL_SECONDS[interval];
  if (!stepSec) return null;
  const nowSec = Math.floor(nowMs / 1000);
  const rem = stepSec - (nowSec % stepSec);
  const left = rem === 0 ? stepSec : rem;
  const hrs = Math.floor(left / 3600);
  const mins = Math.floor((left % 3600) / 60);
  const secs = left % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}
