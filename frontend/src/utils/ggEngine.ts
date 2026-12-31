export interface GGBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  a: number;
}

export interface GGQuoteLive {
  price: number;
  session: string;
  trade_date: string;
  updated_at: string;
  is_extended: boolean;
}

const SESSION_LABELS: Record<string, string> = {
  overnight: "夜盘",
  pre: "盘前",
  post: "盘后",
  regular: "盘中",
};

export function applyLiveQuoteToBars(bars: GGBar[], quote?: GGQuoteLive | null): { bars: GGBar[]; sessionTag: string } {
  if (!bars.length || !quote || !Number.isFinite(quote.price) || quote.price <= 0) {
    return { bars, sessionTag: "" };
  }
  const p = quote.price;
  const tag = SESSION_LABELS[quote.session] ?? "";
  const last = bars[bars.length - 1];
  const next = bars.slice();
  if (quote.trade_date && quote.trade_date > last.t) {
    next.push({ t: quote.trade_date, o: p, h: p, l: p, c: p, v: 0, a: p });
  } else {
    next[next.length - 1] = {
      ...last,
      h: Math.max(last.h, p),
      l: Math.min(last.l, p),
      c: p,
      a: p,
    };
  }
  return { bars: next, sessionTag: tag };
}

export type GGFilterTab =
  | "all"
  | "gg10"
  | "blue"
  | "newBlue"
  | "wgg10"
  | "new3"
  | "new5"
  | "new10"
  | "streak2"
  | "lowTurnUp"
  | "dailyWeekLow"
  | "firstRebound"
  | "confirm"
  | "breakout"
  | "highTurnDown"
  | "weekTurnUp"
  | "weekTurnDown"
  | "red"
  | "newRed"
  | "wgg90";

export type GGSortKey =
  | "symbol"
  | "signal"
  | "weekSignal"
  | "weekState"
  | "weekDate"
  | "close"
  | "chgPct"
  | "gg"
  | "wgg"
  | "blueRank"
  | "redRank"
  | "ma271"
  | "devPct"
  | "streak"
  | "lastNewBlueDate";

export type GGComboRuleKey =
  | "low"
  | "turn"
  | "wu"
  | "wd"
  | "week"
  | "above"
  | "rise"
  | "near"
  | "vol"
  | "better"
  | "two"
  | "cross";

export interface GGComboFilterState {
  rules: GGComboRuleKey[];
  loGap: number | null;
  hiGap: number | null;
}

export interface GGWeeklyPoint {
  date: string;
  value: number;
  side: -1 | 0 | 1;
  partial: boolean;
}

export interface GGWeeklyData {
  points: GGWeeklyPoint[];
  partial: boolean;
}

export interface GGDkqsRaw {
  period: number;
  R?: number;
  S?: number;
}

export interface GGDkqsLevel {
  id: string;
  name: string;
  tint: string;
  lo?: number;
  hi?: number;
  edge?: number;
  price?: number;
  periods?: number[];
  range?: string;
  dist?: number;
  source?: string;
}

export interface GGDkqsAverage {
  name: "EXP12" | "EXP50" | "MA271";
  tint: string;
  values: Array<number | null>;
}

export interface GGDkqsData {
  raw: GGDkqsRaw[];
  levels: GGDkqsLevel[];
  averages: GGDkqsAverage[];
  tol: number;
  atr: number;
  asof: string;
}

export const US_MARKET_HOLIDAYS = new Set(
  (
    "2025-12-25 2026-01-01 2026-01-19 2026-02-16 2026-04-03 2026-05-25 2026-06-19 2026-07-03 " +
    "2026-09-07 2026-11-26 2026-12-25 2027-01-01 2027-01-18 2027-02-15 2027-03-26 2027-05-31 " +
    "2027-06-18 2027-07-05 2027-09-06 2027-11-25 2027-12-24 2028-01-17 2028-02-21 2028-04-14 " +
    "2028-05-29 2028-06-19 2028-07-04 2028-09-04 2028-11-23 2028-12-25"
  ).split(" ")
);

export const WEEK_UP_LABEL = "周线拐头向上";
export const WEEK_DOWN_LABEL = "周线拐头向下";

export function isUsTradingSession(dateStr: string): boolean {
  if (!dateStr || US_MARKET_HOLIDAYS.has(dateStr)) return false;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return false;
  const dow = d.getUTCDay();
  return dow !== 0 && dow !== 6;
}

export function isLastSessionOfWeek(dateStr: string): boolean {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return true;
  for (let dow = d.getUTCDay() + 1; dow <= 5; dow++) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isUsTradingSession(d.toISOString().slice(0, 10))) return false;
  }
  return true;
}

export interface GGStockRow {
  symbol: string;
  source: string;
  sessionTag?: string;
  date: string;
  close: number;
  chgPct: number;
  gg: number;
  ggPrev: number;
  ggDelta: number;
  wgg: number | null;
  weekly: GGWeeklyData;
  weekSide: -1 | 0 | 1;
  weekState: "已收周" | "周内暂定" | "数据不足";
  weekDate: string;
  weekSignal: string;
  weekIndex: number;
  ma271: number | null;
  devPct: number | null;
  isBlue: boolean;
  isNewBlue: boolean;
  blueStatus: "新变蓝" | "持续蓝" | "已蓝" | "未蓝" | "不足";
  blueRank: number;
  blueReason: string;
  streak: number;
  new3: boolean;
  new5: boolean;
  new10: boolean;
  newBlueDates10: string[];
  lastNewBlueDate: string;
  isRed: boolean;
  isNewRed: boolean;
  redStreak: number;
  redStatus: "新变红" | "持续红" | "已红" | "未红";
  redRank: number;
  lastNewRedDate: string;
  signal: string;
  isLowTurnUp: boolean;
  isHighTurnDown: boolean;
  isFirstRebound: boolean;
  isConfirm: boolean;
  isBreakout: boolean;
  ma271Rising: boolean;
  volAboveAvg20: boolean;
  momImproving: boolean;
  crossAbove10: boolean;
  turnSeries: Array<-1 | 0 | 1>;
  dkqs: GGDkqsData;
  bars: GGBar[];
  ggSeries: number[];
  blueSeries: boolean[];
  redSeries: boolean[];
  ma271Series: Array<number | null>;
}

const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);
const floorCents = (v: number) => Math.floor(v * 100 + 1e-7) / 100;
const roundCents = (v: number) => Number(v.toFixed(2));
const formatUsd = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const mean = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

function ema(arr: number[], alpha: number): number[] {
  const out = new Array<number>(arr.length);
  if (!arr.length) return out;
  out[0] = arr[0];
  for (let i = 1; i < arr.length; i++) {
    out[i] = alpha * arr[i] + (1 - alpha) * out[i - 1];
  }
  return out;
}

function calcMomentum(bars: GGBar[]): number[] {
  const price = bars.map((b) => (2 * b.c + b.h + b.l) * 2.5);
  const ema14 = ema(price, 2 / 14);
  const ema35 = ema(price, 2 / 35);
  const delta = ema14.map((v, i) => v - ema35[i]);
  const deltaEma = ema(delta, 1 / 3);
  return delta.map((v, i) => 11 * (v - deltaEma[i]));
}

export function calcTurnMarks(ggSeries: number[], mom: number[]): Array<-1 | 0 | 1> {
  const n = ggSeries.length;
  const marks = new Array<-1 | 0 | 1>(n).fill(0);
  let lastDown = -10;
  const startIdx = n >= 57 ? 56 : 2;
  for (let i = startIdx; i < n; i++) {
    const g = ggSeries[i];
    const gp = ggSeries[i - 1];
    const gpp = ggSeries[i - 2];
    if (g < 10 && g > gp && gp <= gpp) {
      marks[i] = 1;
    }
    if (i - lastDown > 8 && g > 90 && g < gp && Math.max(mom[i], 0) < Math.max(mom[i - 1], 0)) {
      marks[i] = -1;
      lastDown = i;
    }
  }
  return marks;
}

export function calcGGSeries(bars: GGBar[]): number[] | null {
  const n = bars.length;
  if (n < 56) return null;
  const r = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - 54);
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = start; j <= i; j++) {
      if (bars[j].h > hi) hi = bars[j].h;
      if (bars[j].l < lo) lo = bars[j].l;
    }
    r[i] = hi === lo ? 50 : (100 * (bars[i].c - lo)) / (hi - lo);
  }
  const k = ema(r, 0.2);
  const d = ema(k, 1 / 3);
  const j = k.map((kv, i) => 3 * kv - 2 * d[i]);
  return ema(j, 0.5).map((v) => clamp(v, 0, 100));
}

export function calcWeeklyGGData(bars: GGBar[]): GGWeeklyData {
  const buckets = new Map<number, GGBar>();
  for (const b of bars) {
    const ts = Date.parse(`${b.t}T00:00:00Z`);
    if (!Number.isFinite(ts)) continue;
    const wk = Math.floor((ts / 86400000 + 3) / 7);
    const prev = buckets.get(wk);
    if (!prev) {
      buckets.set(wk, { ...b });
    } else {
      if (b.h > prev.h) prev.h = b.h;
      if (b.l < prev.l) prev.l = b.l;
      prev.c = b.c;
      prev.t = b.t;
      prev.v += b.v;
    }
  }
  const weeks = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1]);
  if (!weeks.length) return { points: [], partial: false };
  const partial = !isLastSessionOfWeek(weeks[weeks.length - 1].t);
  if (weeks.length < 56) return { points: [], partial };
  const gg = calcGGSeries(weeks);
  if (!gg) return { points: [], partial };
  const mom = calcMomentum(weeks);
  const marks = calcTurnMarks(gg, mom);
  const sliceLen = Math.min(60, weeks.length);
  const offset = weeks.length - sliceLen;
  const points: GGWeeklyPoint[] = [];
  for (let i = offset; i < weeks.length; i++) {
    points.push({
      date: weeks[i].t,
      value: gg[i],
      side: marks[i],
      partial: partial && i === weeks.length - 1,
    });
  }
  return { points, partial };
}

export function resolveWeekSnapshot(
  weekly: GGWeeklyData,
  closedWeekOnly: boolean
): Pick<GGStockRow, "wgg" | "weekSide" | "weekState" | "weekDate" | "weekSignal" | "weekIndex"> {
  const offset = closedWeekOnly && weekly.partial ? 1 : 0;
  const idx = weekly.points.length - 1 - offset;
  if (idx < 1) {
    return {
      wgg: null,
      weekSide: 0,
      weekState: "数据不足",
      weekDate: "—",
      weekSignal: "—",
      weekIndex: -1,
    };
  }
  const p = weekly.points[idx];
  return {
    wgg: p.value,
    weekSide: p.side,
    weekState: p.partial ? "周内暂定" : "已收周",
    weekDate: p.date,
    weekSignal: p.side === 1 ? WEEK_UP_LABEL : p.side === -1 ? WEEK_DOWN_LABEL : "—",
    weekIndex: idx,
  };
}

export function applyClosedWeekMode(row: GGStockRow, closedWeekOnly: boolean): GGStockRow {
  const snap = resolveWeekSnapshot(row.weekly, closedWeekOnly);
  if (
    snap.wgg === row.wgg &&
    snap.weekSide === row.weekSide &&
    snap.weekState === row.weekState &&
    snap.weekDate === row.weekDate &&
    snap.weekIndex === row.weekIndex
  ) {
    return row;
  }
  return { ...row, ...snap };
}

export function calcWeekGG(bars: GGBar[]): number | null {
  const weekly = calcWeeklyGGData(bars);
  return resolveWeekSnapshot(weekly, false).wgg;
}

export function calcDkqs(bars: GGBar[]): GGDkqsData {
  const n = bars.length;
  const lastClose = n > 0 ? roundCents(bars[n - 1].c) : 0;
  const prior = n > 1 ? bars.slice(0, -1) : [];
  const raw: GGDkqsRaw[] = [5, 10, 20, 60, 120, 250].map((period) => {
    if (prior.length < period) return { period };
    const slice = prior.slice(-period);
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of slice) {
      if (b.h > hi) hi = b.h;
      if (b.l < lo) lo = b.l;
    }
    return { period, R: roundCents(hi), S: roundCents(lo) };
  });

  const trCount = Math.min(14, Math.max(0, n - 1));
  const trValues: number[] = [];
  for (let i = n - trCount; i < n; i++) {
    const prevC = bars[i - 1].c;
    trValues.push(Math.max(bars[i].h, prevC) - Math.min(bars[i].l, prevC));
  }
  const atr = trValues.length ? mean(trValues) : 0;
  const tol = floorCents(atr * 0.25);

  const levels: GGDkqsLevel[] = [];
  for (const key of ["R", "S"] as const) {
    const dir = key === "R" ? 1 : -1;
    const valid = raw
      .filter((a) => {
        const v = a[key];
        return v !== undefined && dir * (v - lastClose) > 0;
      })
      .sort((a, b) => dir * ((a[key] as number) - (b[key] as number)));

    const groups: Array<{ lo: number; hi: number; edge: number; periods: number[] }> = [];
    for (const item of valid) {
      const value = item[key] as number;
      const tail = groups[groups.length - 1];
      if (tail && Math.abs(tail.edge - value) <= tol + 1e-9) {
        tail.lo = Math.min(tail.lo, value);
        tail.hi = Math.max(tail.hi, value);
        tail.periods.push(item.period);
      } else {
        groups.push({ lo: value, hi: value, edge: value, periods: [item.period] });
      }
    }

    for (let i = 0; i < 3; i++) {
      const z = groups[i];
      const base: GGDkqsLevel = {
        id: `${key}${i + 1}`,
        name: `第${"一二三"[i]}${dir === 1 ? "压力位" : "支撑位"}`,
        tint: dir === 1 ? "#ff8792" : "#4de0b5",
      };
      if (z) {
        levels.push({
          ...base,
          lo: z.lo,
          hi: z.hi,
          edge: z.edge,
          price: (z.lo + z.hi) / 2,
          periods: z.periods,
          range: `${formatUsd(z.lo)}${z.hi > z.lo ? ` – ${formatUsd(z.hi)}` : ""}`,
          dist: lastClose > 0 ? 100 * (z.edge / lastClose - 1) : 0,
          source: z.periods.map((p) => `${key}${p}`).join(" · "),
        });
      } else {
        levels.push(base);
      }
    }
  }

  const closes = bars.map((b) => b.c);
  const exp12 = ema(closes, 2 / 13);
  const exp50 = ema(closes, 2 / 51);
  const ma271: Array<number | null> = new Array(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += closes[i];
    if (i >= 271) sum -= closes[i - 271];
    if (i >= 270) ma271[i] = sum / 271;
  }

  const averages: GGDkqsAverage[] = [
    { name: "EXP12", tint: "#e9f2ff", values: exp12 },
    { name: "EXP50", tint: "#ffcf59", values: exp50 },
    { name: "MA271", tint: "#70b8ff", values: ma271 },
  ];

  return {
    raw,
    levels,
    averages,
    tol,
    atr,
    asof: prior.length ? prior[prior.length - 1].t : "",
  };
}

export const GG_COMBO_RULES: Array<{
  key: GGComboRuleKey;
  label: string;
  test: (row: GGStockRow) => boolean;
}> = [
  { key: "low", label: "日 GG < 10", test: (r) => r.gg < 10 },
  { key: "turn", label: "低位拐头向上", test: (r) => r.isLowTurnUp },
  { key: "wu", label: WEEK_UP_LABEL, test: (r) => r.weekSide === 1 },
  { key: "wd", label: WEEK_DOWN_LABEL, test: (r) => r.weekSide === -1 },
  { key: "week", label: "周 GG < 10", test: (r) => r.wgg !== null && r.wgg < 10 },
  { key: "above", label: "站上 MA271", test: (r) => r.devPct !== null && r.devPct > 0 },
  { key: "rise", label: "MA271 向上", test: (r) => r.ma271Rising },
  { key: "near", label: "偏离率 0～10%", test: (r) => r.devPct !== null && r.devPct >= 0 && r.devPct <= 10 },
  { key: "vol", label: "成交量超前20日均量", test: (r) => r.volAboveAvg20 },
  { key: "better", label: "动能改善", test: (r) => r.momImproving },
  { key: "two", label: "连续蓝底 ≥2 日", test: (r) => r.streak >= 2 },
  { key: "cross", label: "上穿 GG 10", test: (r) => r.crossAbove10 },
];

export function matchesComboFilter(row: GGStockRow, state: GGComboFilterState): boolean {
  const { rules, loGap, hiGap } = state;
  if (loGap !== null && hiGap !== null && loGap > hiGap) return false;
  if (loGap !== null && (!Number.isFinite(loGap) || row.devPct === null || row.devPct < loGap)) return false;
  if (hiGap !== null && (!Number.isFinite(hiGap) || row.devPct === null || row.devPct > hiGap)) return false;
  for (const key of rules) {
    const def = GG_COMBO_RULES.find((item) => item.key === key);
    if (def && !def.test(row)) return false;
  }
  return true;
}

export function barsOf(rawData: Array<Record<string, unknown>> | { history?: Array<Record<string, unknown>> } | null | undefined): GGBar[] {
  const arr = Array.isArray(rawData) ? rawData : Array.isArray(rawData?.history) ? rawData.history : [];
  const cleaned: GGBar[] = [];
  for (const z of arr) {
    const t = String(z.t ?? z.date ?? "").slice(0, 10);
    const o = Number(z.o ?? z.open);
    const h = Number(z.h ?? z.high);
    const l = Number(z.l ?? z.low);
    const c = Number(z.c ?? z.close);
    const v = Number(z.v ?? z.volume ?? 0);
    const a = Number(z.a ?? z.adjClose ?? c);
    if (!t || ![o, h, l, c, a].every((x) => Number.isFinite(x) && x > 0)) continue;
    cleaned.push({ t, o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : 0, a });
  }
  if (!cleaned.length) return [];
  cleaned.sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : 0));

  const dedup: GGBar[] = [];
  for (const b of cleaned) {
    if (dedup.length && dedup[dedup.length - 1].t === b.t) {
      dedup[dedup.length - 1] = b;
    } else {
      dedup.push(b);
    }
  }
  const end = dedup[dedup.length - 1];
  const cutoffDate = `${Number(end.t.slice(0, 4)) - 2}${end.t.slice(4)}`;
  const sliced = dedup.filter((b) => b.t >= cutoffDate);
  const use = sliced.length >= 56 ? sliced : dedup;

  const last = use[use.length - 1];
  const base = last.a / last.c;
  if (!Number.isFinite(base) || base <= 0) return use;

  return use.map((z) => {
    const ratio = z.a / z.c / base;
    const r = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    const o = z.o * r;
    const c = z.c * r;
    const h = Math.max(z.h * r, o, c);
    const l = Math.min(z.l * r, o, c);
    return { t: z.t, o, h, l, c, v: z.v, a: z.a };
  });
}

export function calcGGMetrics(
  symbol: string,
  bars: GGBar[],
  sourceLabel = "日线",
  sessionTag = ""
): GGStockRow | null {
  if (!bars || bars.length < 56) return null;
  const n = bars.length;
  const ggSeries = calcGGSeries(bars);
  if (!ggSeries) return null;

  const ma271Series: Array<number | null> = new Array(n).fill(null);
  let winSum = 0;
  for (let i = 0; i < n; i++) {
    winSum += bars[i].c;
    if (i >= 271) winSum -= bars[i - 271].c;
    if (i >= 270) ma271Series[i] = winSum / 271;
  }

  const blueSeries = new Array<boolean>(n).fill(false);
  const newBlueSeries = new Array<boolean>(n).fill(false);
  const redSeries = new Array<boolean>(n).fill(false);
  const newRedSeries = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    const ma = ma271Series[i];
    if (i >= 270 && ma !== null) {
      blueSeries[i] = ggSeries[i] < 10 && bars[i].c > ma;
    }
    newBlueSeries[i] = blueSeries[i] && (i === 0 || !blueSeries[i - 1]);
    redSeries[i] = ggSeries[i] > 90;
    newRedSeries[i] = redSeries[i] && (i === 0 || !redSeries[i - 1]);
  }

  const lastIdx = n - 1;
  const prevIdx = lastIdx - 1;
  const last = bars[lastIdx];
  const prev = bars[prevIdx];
  const gg = ggSeries[lastIdx];
  const ggPrev = ggSeries[prevIdx];
  const ma271 = ma271Series[lastIdx];
  const devPct = ma271 ? 100 * (last.c / ma271 - 1) : null;
  const isBlue = blueSeries[lastIdx];
  const isNewBlue = newBlueSeries[lastIdx];
  const isRed = redSeries[lastIdx];
  const isNewRed = newRedSeries[lastIdx];

  let streak = 0;
  for (let i = lastIdx; i >= 0 && blueSeries[i]; i--) streak++;
  let redStreak = 0;
  for (let i = lastIdx; i >= 0 && redSeries[i]; i--) redStreak++;

  const recentNewBlue = (days: number) => {
    for (let i = Math.max(0, n - days); i < n; i++) {
      if (newBlueSeries[i]) return true;
    }
    return false;
  };
  const newBlueDates10: string[] = [];
  for (let i = Math.max(0, n - 10); i < n; i++) {
    if (newBlueSeries[i]) newBlueDates10.push(bars[i].t);
  }
  const newRedDates10: string[] = [];
  for (let i = Math.max(0, n - 10); i < n; i++) {
    if (newRedSeries[i]) newRedDates10.push(bars[i].t);
  }

  const mom = calcMomentum(bars);
  const bearMom = mom.map((v) => Math.min(v, 0));
  const turnSeries = calcTurnMarks(ggSeries, mom);
  const weekly = calcWeeklyGGData(bars);
  const weekSnap = resolveWeekSnapshot(weekly, false);
  const dkqs = calcDkqs(bars);

  const vStart = Math.max(0, lastIdx - 20);
  const vCnt = lastIdx - vStart;
  let avgVol20 = 0;
  if (vCnt > 0) {
    let sum = 0;
    for (let j = vStart; j < lastIdx; j++) sum += bars[j].v;
    avgVol20 = sum / vCnt;
  }

  let hadBlue5 = false;
  for (let j = Math.max(0, lastIdx - 5); j < lastIdx; j++) {
    if (blueSeries[j]) {
      hadBlue5 = true;
      break;
    }
  }

  const isLowTurnUp = turnSeries[lastIdx] === 1;
  const isHighTurnDown = turnSeries[lastIdx] === -1;
  const isFirstRebound = isBlue && gg > ggPrev && bearMom[lastIdx] > bearMom[prevIdx];
  const isConfirm = gg > 10 && ggPrev <= 10 && mom[lastIdx] > mom[prevIdx] && hadBlue5;
  const isBreakout = isConfirm && avgVol20 > 0 && bars[lastIdx].v > 1.2 * avgVol20 && bars[lastIdx].c > bars[prevIdx].h;
  const ma271Rising = lastIdx >= 271 && bars[lastIdx].c > bars[lastIdx - 271].c;
  const volAboveAvg20 = avgVol20 > 0 && bars[lastIdx].v > avgVol20;
  const momImproving = mom[lastIdx] > mom[prevIdx];
  const crossAbove10 = gg > 10 && ggPrev <= 10;

  let signal = "—";
  if (isHighTurnDown) signal = "高位拐头向下";
  else if (isLowTurnUp) signal = isFirstRebound ? "低位拐头向上 · 初反" : "低位拐头向上";
  else if (isBreakout) signal = "放突 · 周线待核";
  else if (isConfirm) signal = "确认";
  else if (isFirstRebound) signal = "初反";
  else if (isBlue) signal = "蓝底";
  else if (gg < 10) signal = "低值";

  let blueStatus: GGStockRow["blueStatus"] = "未蓝";
  let blueRank = 1;
  if (n < 271) {
    blueStatus = "不足";
    blueRank = 0;
  } else if (isNewBlue) {
    blueStatus = "新变蓝";
    blueRank = 4;
  } else if (streak >= 2) {
    blueStatus = "持续蓝";
    blueRank = 3;
  } else if (isBlue) {
    blueStatus = "已蓝";
    blueRank = 2;
  }

  let redStatus: GGStockRow["redStatus"] = "未红";
  let redRank = 0;
  if (isNewRed) {
    redStatus = "新变红";
    redRank = 3;
  } else if (redStreak >= 2) {
    redStatus = "持续红";
    redRank = 2;
  } else if (isRed) {
    redStatus = "已红";
    redRank = 1;
  }

  let blueReason = "";
  if (isRed) blueReason = `日 GG(${gg.toFixed(1)}) > 90，处于顶部变红高位区间（连红 ${redStreak} 日）。`;
  else if (n < 271) blueReason = `日线仅 ${n} 根，不足 271 根无法判定 MA271。`;
  else if (isBlue && ma271 !== null) blueReason = `满足 GG(${gg.toFixed(1)}) < 10 且收盘高于 MA271(${ma271.toFixed(2)})。`;
  else if (ma271 !== null && gg >= 10 && last.c > ma271) blueReason = `收盘高于 MA271，但日 GG(${gg.toFixed(1)}) ≥ 10。`;
  else if (ma271 !== null && gg < 10 && last.c <= ma271) blueReason = `日 GG(${gg.toFixed(1)}) < 10，但收盘未站上 MA271(${ma271.toFixed(2)})。`;
  else blueReason = `日 GG(${gg.toFixed(1)}) ≥ 10 且收盘低于 MA271。`;

  return {
    symbol,
    source: sessionTag || sourceLabel,
    sessionTag,
    date: last.t,
    close: last.c,
    chgPct: prev.c > 0 ? (100 * (last.c - prev.c)) / prev.c : 0,
    gg,
    ggPrev,
    ggDelta: gg - ggPrev,
    wgg: weekSnap.wgg,
    weekly,
    weekSide: weekSnap.weekSide,
    weekState: weekSnap.weekState,
    weekDate: weekSnap.weekDate,
    weekSignal: weekSnap.weekSignal,
    weekIndex: weekSnap.weekIndex,
    ma271,
    devPct,
    isBlue,
    isNewBlue,
    blueStatus,
    blueRank,
    blueReason,
    streak,
    new3: recentNewBlue(3),
    new5: recentNewBlue(5),
    new10: recentNewBlue(10),
    newBlueDates10,
    lastNewBlueDate: newBlueDates10.length ? newBlueDates10[newBlueDates10.length - 1] : "",
    isRed,
    isNewRed,
    redStreak,
    redStatus,
    redRank,
    lastNewRedDate: newRedDates10.length ? newRedDates10[newRedDates10.length - 1] : "",
    signal,
    isLowTurnUp,
    isHighTurnDown,
    isFirstRebound,
    isConfirm,
    isBreakout,
    ma271Rising,
    volAboveAvg20,
    momImproving,
    crossAbove10,
    turnSeries,
    dkqs,
    bars,
    ggSeries,
    blueSeries,
    redSeries,
    ma271Series,
  };
}

export function parseGGCsv(text: string): { rows: GGStockRow[]; skipped: number } {
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const line of lines) {
    const cols = line.split(",").map((c) => c.trim());
    if (cols.length < 6) continue;
    const sym = cols[0].toUpperCase();
    const t = cols[1];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) continue;
    const o = Number(cols[2]);
    const h = Number(cols[3]);
    const l = Number(cols[4]);
    const c = Number(cols[5]);
    const v = Number(cols[6] ?? 0);
    const a = Number(cols[7] ?? c);
    if (![o, h, l, c, a].every((x) => Number.isFinite(x) && x > 0)) continue;
    if (!groups.has(sym)) groups.set(sym, []);
    groups.get(sym)!.push({ t, o, h, l, c, v: Number.isFinite(v) ? v : 0, a });
  }
  const rows: GGStockRow[] = [];
  let skipped = 0;
  for (const [sym, rawBars] of groups.entries()) {
    const bars = barsOf(rawBars);
    const m = calcGGMetrics(sym, bars, "CSV");
    if (m) rows.push(m);
    else skipped++;
  }
  return { rows, skipped };
}

export function buildGGExportCsv(rows: GGStockRow[]): string {
  const header = [
    "代码", "日线信号", "周线信号", "周线状态", "周线日期",
    "日期", "收盘价", "涨跌幅%", "日GG", "周GG",
    "日线蓝底", "顶部变红", "MA271", "偏离率%", "连蓝天数", "连红天数", "近10日新蓝日期",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.symbol,
        r.signal || "—",
        r.weekSignal || "—",
        r.weekState || "—",
        r.weekDate || "—",
        r.date,
        r.close.toFixed(2),
        Number.isFinite(r.chgPct) ? r.chgPct.toFixed(2) : "",
        r.gg.toFixed(2),
        r.wgg !== null ? r.wgg.toFixed(2) : "",
        r.blueStatus,
        r.redStatus,
        r.ma271 !== null ? r.ma271.toFixed(2) : "",
        r.devPct !== null ? r.devPct.toFixed(2) : "",
        r.streak || 0,
        r.redStreak || 0,
        r.lastNewBlueDate || "",
      ].join(",")
    );
  }
  return `\uFEFF${lines.join("\n")}`;
}
