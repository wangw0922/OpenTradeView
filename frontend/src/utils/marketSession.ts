/** 美股 23/5 交易时段判定与大盘云图/全景 ETH/RTH 自动切换工具（与后端 sessions.py 对齐）。 */

export type UsMarketSession = "regular" | "pre" | "post" | "overnight" | "closed";
export type MarketSessionPreference = "auto" | "eth" | "rth";

const ET_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

const SESSION_LABELS: Record<UsMarketSession, string> = {
  regular: "盘中",
  pre: "盘前",
  post: "盘后",
  overnight: "夜盘",
  closed: "休市",
};

/** 将任意时间映射为美东时间下的美股 23/5 交易时段。 */
export function classifyUsMarketSession(date: Date = new Date()): UsMarketSession {
  const parts = ET_FORMATTER.formatToParts(date);
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "weekday") weekday = WEEKDAY_MAP[part.value] ?? 0;
    else if (part.type === "hour") {
      const h = Number(part.value);
      hour = Number.isFinite(h) ? (h === 24 ? 0 : h) : 0;
    } else if (part.type === "minute") {
      const m = Number(part.value);
      minute = Number.isFinite(m) ? m : 0;
    }
  }
  const mins = hour * 60 + minute;

  if (weekday === 5) return "closed";
  if (weekday === 6) return mins >= 20 * 60 ? "overnight" : "closed";
  if (weekday === 4 && mins >= 20 * 60) return "closed";
  if (weekday >= 0 && weekday <= 3 && mins >= 20 * 60) return "overnight";
  if (mins < 4 * 60) return "overnight";
  if (mins < 9 * 60 + 30) return "pre";
  if (mins < 16 * 60) return "regular";
  return "post";
}

/** 根据用户偏好（auto/eth/rth）和当前美股时段解析实际请求的 session_mode。 */
export function resolveEffectiveSessionMode(
  preference: MarketSessionPreference,
  session: UsMarketSession
): "eth" | "rth" {
  if (preference === "eth" || preference === "rth") return preference;
  return session === "pre" || session === "post" || session === "overnight" ? "eth" : "rth";
}

export function getUsMarketSessionLabel(session: UsMarketSession): string {
  return SESSION_LABELS[session];
}
