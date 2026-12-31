import { ArrowLeft, Check, ChevronDown, Download, ExternalLink, Info, Play, RefreshCw, Search, Square, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useAppStore } from "../store/useAppStore";
import {
  GG_COMBO_RULES,
  WEEK_DOWN_LABEL,
  WEEK_UP_LABEL,
  applyClosedWeekMode,
  applyLiveQuoteToBars,
  barsOf,
  buildGGExportCsv,
  calcGGMetrics,
  matchesComboFilter,
  type GGComboRuleKey,
  type GGFilterTab,
  type GGQuoteLive,
  type GGSortKey,
  type GGStockRow,
  parseGGCsv,
} from "../utils/ggEngine";
import { buildRouteUrl } from "../utils/urlRouter";
import { GGInteractiveChart, type GGChartWindow } from "./GGInteractiveChart";

type ScopeMode = "pool" | "watchlist" | "custom";

const COMBO_STORAGE_KEY = "openview_gg_combo_rules";
const scopeCache: Partial<Record<ScopeMode, { rows: GGStockRow[]; status: string; modeLabel: string }>> = {};
let lastScope: ScopeMode = "pool";

const FILTER_TABS: Array<{ id: GGFilterTab; label: string; tone?: "up" | "down" }> = [
  { id: "all", label: "全部" },
  { id: "gg10", label: "GG < 10" },
  { id: "blue", label: "底部变蓝" },
  { id: "newBlue", label: "新变蓝" },
  { id: "wgg10", label: "周 GG < 10" },
  { id: "new3", label: "近3日新蓝" },
  { id: "new5", label: "近5日新蓝" },
  { id: "new10", label: "近10日新蓝" },
  { id: "streak2", label: "连续蓝 ≥2日" },
  { id: "lowTurnUp", label: "低位拐头向上", tone: "up" },
  { id: "dailyWeekLow", label: "日周双低" },
  { id: "firstRebound", label: "初反" },
  { id: "confirm", label: "确认" },
  { id: "breakout", label: "放量突破" },
  { id: "highTurnDown", label: "高位拐头向下", tone: "down" },
  { id: "weekTurnUp", label: WEEK_UP_LABEL, tone: "up" },
  { id: "weekTurnDown", label: WEEK_DOWN_LABEL, tone: "down" },
  { id: "red", label: "顶部变红" },
  { id: "newRed", label: "新变红" },
  { id: "wgg90", label: "周 GG > 90" },
];

function matchFilterTab(r: GGStockRow, tab: GGFilterTab): boolean {
  switch (tab) {
    case "gg10": return r.gg < 10;
    case "blue": return r.isBlue;
    case "newBlue": return r.isNewBlue;
    case "wgg10": return r.wgg !== null && r.wgg < 10;
    case "new3": return r.new3;
    case "new5": return r.new5;
    case "new10": return r.new10;
    case "streak2": return r.streak >= 2;
    case "lowTurnUp": return r.isLowTurnUp;
    case "dailyWeekLow": return r.gg < 10 && r.wgg !== null && r.wgg < 10;
    case "firstRebound": return r.isFirstRebound;
    case "confirm": return r.isConfirm;
    case "breakout": return r.isBreakout;
    case "highTurnDown": return r.isHighTurnDown;
    case "weekTurnUp": return r.weekSide === 1;
    case "weekTurnDown": return r.weekSide === -1;
    case "red": return r.isRed;
    case "newRed": return r.isNewRed;
    case "wgg90": return r.wgg !== null && r.wgg > 90;
    default: return true;
  }
}

const fmtNum = (v: number | null | undefined, digits = 2) =>
  v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(digits) : "—";

const fmtPct = (v: number | null | undefined) =>
  v !== null && v !== undefined && Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "—";

const fmtUsd = (v: number | null | undefined) =>
  v !== null && v !== undefined && Number.isFinite(v)
    ? `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "—";

function MiniBars({ ratio, color }: { ratio: number; color: string }) {
  const count = 18;
  const clamped = Math.max(0, Math.min(1, ratio));
  const active = Math.round(clamped * count);
  return (
    <svg width={72} height={28} viewBox="0 0 72 28" aria-hidden="true" className="shrink-0">
      {Array.from({ length: count }, (_, i) => {
        const h = 8 + ((i * 5) % 14);
        const y = 26 - h;
        return <rect key={i} x={i * 4} y={y} width={2.6} height={h} rx={1} fill={i < active ? color : "#243047"} />;
      })}
    </svg>
  );
}

function BlueBadge({ row }: { row: GGStockRow }) {
  if (row.blueStatus === "新变蓝") {
    return <span className="inline-flex px-1.5 py-0.5 rounded-full text-[11px] font-semibold bg-blue-500/25 border border-blue-400 text-blue-300">新变蓝</span>;
  }
  if (row.blueStatus === "持续蓝" || row.blueStatus === "已蓝") {
    return <span className="inline-flex px-1.5 py-0.5 rounded-full text-[11px] font-semibold bg-sky-500/15 border border-sky-400/45 text-sky-300">{row.blueStatus}</span>;
  }
  if (row.blueStatus === "不足") {
    return <span className="inline-flex px-1.5 py-0.5 rounded-full text-[11px] font-medium bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)]">不足</span>;
  }
  return <span className="text-[var(--tv-text-muted)]">未蓝</span>;
}

function RedBadge({ row }: { row: GGStockRow }) {
  if (row.redStatus === "新变红") {
    return <span className="inline-flex px-1.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/25 border border-red-400 text-red-300">新变红</span>;
  }
  if (row.redStatus === "持续红" || row.redStatus === "已红") {
    return <span className="inline-flex px-1.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 border border-red-400/45 text-red-300">{row.redStatus}</span>;
  }
  return <span className="text-[var(--tv-text-muted)]">未红</span>;
}

export function GGScreenerView() {
  const { watchlist, setGGFullscreen, showToast } = useAppStore(
    useShallow((s) => ({
      watchlist: s.watchlist,
      setGGFullscreen: s.setGGFullscreen,
      showToast: s.showToast,
    }))
  );

  const [scope, setScope] = useState<ScopeMode>(lastScope);
  const [rows, setRows] = useState<GGStockRow[]>(() => scopeCache[lastScope]?.rows ?? []);
  const [modeLabel, setModeLabel] = useState<string>(() => scopeCache[lastScope]?.modeLabel ?? "市值前 500");
  const [customCodes, setCustomCodes] = useState("NVDA, AMAT, GOOG, LRCX, AMD, TSLA, AVGO");
  const [forceRefresh, setForceRefresh] = useState(false);
  const [includeLive, setIncludeLive] = useState(true);
  const [closedWeekOnly, setClosedWeekOnly] = useState(false);
  const [comboOpen, setComboOpen] = useState(false);
  const [comboRules, setComboRules] = useState<GGComboRuleKey[]>([]);
  const [loGap, setLoGap] = useState("");
  const [hiGap, setHiGap] = useState("");
  const [comboMsg, setComboMsg] = useState("");
  const [status, setStatus] = useState<string>(() => scopeCache[lastScope]?.status ?? "正在准备扫描市值前 500…");
  const [scanning, setScanning] = useState(false);
  const [tab, setTab] = useState<GGFilterTab>("all");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<GGSortKey>("gg");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [chartWin, setChartWin] = useState<GGChartWindow>(60);
  const [showLevels, setShowLevels] = useState(false);
  const [showAverages, setShowAverages] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const scanSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);
  const initScannedRef = useRef(false);

  useEffect(() => {
    if (!scopeOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (scopeMenuRef.current && !scopeMenuRef.current.contains(e.target as Node)) {
        setScopeOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [scopeOpen]);

  const scopeOptions: Array<{ id: ScopeMode; label: string; desc: string }> = [
    { id: "pool", label: "市值前 500", desc: "Nasdaq 普通股 Top 500" },
    { id: "watchlist", label: `OpenView 自选 (${watchlist.length})`, desc: "同步当前自选列表" },
    { id: "custom", label: "自定义代码", desc: "手动输入逗号分隔代码" },
  ];
  const activeScopeOption = scopeOptions.find((o) => o.id === scope) ?? scopeOptions[0];

  const effectiveRows = useMemo(
    () => rows.map((r) => applyClosedWeekMode(r, closedWeekOnly)),
    [rows, closedWeekOnly]
  );

  const parsedLoGap = loGap.trim() === "" ? null : Number(loGap);
  const parsedHiGap = hiGap.trim() === "" ? null : Number(hiGap);
  const comboInvalid =
    (parsedLoGap !== null && !Number.isFinite(parsedLoGap)) ||
    (parsedHiGap !== null && !Number.isFinite(parsedHiGap)) ||
    (parsedLoGap !== null && parsedHiGap !== null && parsedLoGap > parsedHiGap);
  const comboCount = comboRules.length + (parsedLoGap !== null || parsedHiGap !== null ? 1 : 0);

  const latestDate = useMemo(() => effectiveRows.reduce((max, r) => (r.date > max ? r.date : max), ""), [effectiveRows]);

  const comboMatched = useMemo(() => {
    const q = search.trim().toUpperCase();
    return effectiveRows.filter((r) => {
      if (q && !r.symbol.includes(q)) return false;
      if (comboInvalid) return false;
      return matchesComboFilter(r, { rules: comboRules, loGap: parsedLoGap, hiGap: parsedHiGap });
    });
  }, [effectiveRows, search, comboInvalid, comboRules, parsedLoGap, parsedHiGap]);

  const tabCounts = useMemo(() => {
    const counts: Partial<Record<GGFilterTab, number>> = {};
    for (const t of FILTER_TABS) {
      counts[t.id] = comboMatched.filter((r) => matchFilterTab(r, t.id)).length;
    }
    return counts;
  }, [comboMatched]);

  const stats = useMemo(() => {
    const total = effectiveRows.length;
    const baseTotal = comboMatched.length;
    const gg10 = comboMatched.filter((r) => r.gg < 10).length;
    const blue = comboMatched.filter((r) => r.isBlue).length;
    const newBlue = comboMatched.filter((r) => r.isNewBlue).length;
    const red = comboMatched.filter((r) => r.isRed).length;
    const newRed = comboMatched.filter((r) => r.isNewRed).length;
    return [
      { id: "all" as GGFilterTab, label: "组合内股票", value: baseTotal, sub: `${modeLabel} · 总 ${total}`, color: "#38bdf8", ratio: total ? baseTotal / total : 0 },
      { id: "gg10" as GGFilterTab, label: "日 GG < 10", value: gg10, sub: baseTotal ? `${((gg10 / baseTotal) * 100).toFixed(1)}%` : "0%", color: "#eab308", ratio: total ? gg10 / total : 0 },
      { id: "blue" as GGFilterTab, label: "底部变蓝", value: blue, sub: baseTotal ? `${((blue / baseTotal) * 100).toFixed(1)}%` : "0%", color: "#3b82f6", ratio: total ? blue / total : 0 },
      { id: "newBlue" as GGFilterTab, label: "新变蓝", value: newBlue, sub: "今日首次转蓝", color: "#22c55e", ratio: total ? newBlue / total : 0 },
      { id: "red" as GGFilterTab, label: "顶部变红", value: red, sub: baseTotal ? `${((red / baseTotal) * 100).toFixed(1)}%` : "0%", color: "#ef4444", ratio: total ? red / total : 0 },
      { id: "newRed" as GGFilterTab, label: "新变红", value: newRed, sub: "今日首次转红", color: "#f87171", ratio: total ? newRed / total : 0 },
    ];
  }, [effectiveRows, comboMatched, modeLabel]);

  const filtered = useMemo(() => {
    const list = comboMatched.filter((r) => matchFilterTab(r, tab));
    const mul = sortDir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      const aNull = av === null || av === undefined || av === "" || av === "—";
      const bNull = bv === null || bv === undefined || bv === "" || bv === "—";
      if (aNull && bNull) return a.symbol.localeCompare(b.symbol);
      if (aNull) return 1;
      if (bNull) return -1;
      if (typeof av === "string" && typeof bv === "string") return av.localeCompare(bv) * mul;
      return (Number(av) - Number(bv)) * mul;
    });
    return list;
  }, [comboMatched, tab, sortKey, sortDir]);

  const toggleComboRule = (key: GGComboRuleKey) => {
    setComboMsg("");
    setComboRules((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const handleSaveCombo = () => {
    if (comboInvalid) return;
    try {
      localStorage.setItem(COMBO_STORAGE_KEY, JSON.stringify({ rules: comboRules, loGap, hiGap }));
      setComboMsg("已保存到本机浏览器，点击「载入」可恢复");
    } catch {
      setComboMsg("浏览器未允许保存");
    }
  };

  const handleLoadCombo = () => {
    try {
      const raw = localStorage.getItem(COMBO_STORAGE_KEY);
      if (!raw) {
        setComboMsg("暂无本机方案");
        return;
      }
      const parsed = JSON.parse(raw) as { rules?: GGComboRuleKey[]; loGap?: string; hiGap?: string };
      setComboRules(Array.isArray(parsed.rules) ? parsed.rules : []);
      setLoGap(typeof parsed.loGap === "string" ? parsed.loGap : "");
      setHiGap(typeof parsed.hiGap === "string" ? parsed.hiGap : "");
      setTab("all");
      setComboMsg("已载入本机方案");
    } catch {
      setComboMsg("暂无本机方案");
    }
  };

  const handleClearCombo = () => {
    setComboRules([]);
    setLoGap("");
    setHiGap("");
    setSearch("");
    setTab("all");
    setComboMsg("");
  };

  const selectedRow = useMemo(
    () => filtered.find((r) => r.symbol === selectedSymbol) ?? filtered[0] ?? null,
    [filtered, selectedSymbol]
  );

  const handleSort = (key: GGSortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "symbol" || key === "gg" || key === "wgg" ? "asc" : "desc");
    }
  };

  const runScan = async (targetScope: ScopeMode, refreshOverride?: boolean, liveOverride?: boolean) => {
    abortRef.current?.abort();
    const seq = ++scanSeqRef.current;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const useRefresh = refreshOverride ?? forceRefresh;
    const useLive = liveOverride ?? includeLive;
    setScanning(true);

    const targetLabel = targetScope === "pool" ? "市值前 500" : targetScope === "watchlist" ? "自选" : "自定义";
    setModeLabel(targetLabel);

    try {
      let symbols: string[] = [];
      if (targetScope === "watchlist") {
        symbols = Array.from(new Set(watchlist.map((w) => w.symbol.trim().toUpperCase()).filter(Boolean)));
        if (!symbols.length) {
          const msg = "当前 OpenView 自选列表为空，请先添加自选股或切换到自定义代码。";
          setRows([]);
          setStatus(msg);
          scopeCache[targetScope] = { rows: [], status: msg, modeLabel: targetLabel };
          return;
        }
      } else if (targetScope === "custom") {
        symbols = Array.from(
          new Set(
            customCodes
              .split(/[\s,，;；]+/)
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean)
          )
        );
        if (!symbols.length) {
          const msg = "请先输入至少一个股票代码。";
          setRows([]);
          setStatus(msg);
          scopeCache[targetScope] = { rows: [], status: msg, modeLabel: targetLabel };
          return;
        }
      } else {
        setStatus("正在获取 Top 500 股票池…");
        const pool = await api.getGGPool(useRefresh);
        if (seq !== scanSeqRef.current) return;
        symbols = Array.isArray(pool) ? pool : [];
        if (!symbols.length) {
          const msg = "股票池返回为空，请稍后重试。";
          setStatus(msg);
          return;
        }
      }

      const nextRows: GGStockRow[] = [];
      setRows([]);
      let liveQuotes: Record<string, GGQuoteLive> = {};
      if (useLive) {
        setStatus(`正在拉取 ${symbols.length} 只股票 24/5 最新价…`);
        try {
          const qr = await api.getGGQuotes(symbols);
          liveQuotes = qr.quotes || {};
        } catch {
          liveQuotes = {};
        }
        if (seq !== scanSeqRef.current) return;
      }
      let idx = 0;
      let done = 0;
      let skipped = 0;
      const total = symbols.length;
      setStatus(`开始扫描 ${total} 只股票（4 并发${useLive ? " · 含 24/5 最新价" : ""}）…`);

      const worker = async () => {
        while (!ctrl.signal.aborted && seq === scanSeqRef.current) {
          const i = idx++;
          if (i >= total) break;
          const sym = symbols[i];
          try {
            const resp = await api.getGGBars(sym, useRefresh);
            if (seq !== scanSeqRef.current) break;
            const rawBars = barsOf(resp.data as unknown as Array<Record<string, unknown>>);
            const merged = useLive
              ? applyLiveQuoteToBars(rawBars, liveQuotes[sym])
              : { bars: rawBars, sessionTag: "" };
            const m = calcGGMetrics(sym, merged.bars, "日线", merged.sessionTag);
            if (m) nextRows.push(m);
            else skipped++;
          } catch {
            if (ctrl.signal.aborted || seq !== scanSeqRef.current) break;
            skipped++;
          }
          done++;
          if (seq === scanSeqRef.current && (done === 1 || done % 10 === 0 || done === total)) {
            const msg = `已扫描 ${done} / ${total} · 有效 ${nextRows.length} · 跳过 ${skipped}`;
            setStatus(msg);
            setRows([...nextRows]);
            scopeCache[targetScope] = { rows: [...nextRows], status: msg, modeLabel: targetLabel };
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(4, total) }, () => worker()));
      if (seq !== scanSeqRef.current) return;

      let finalMsg = "";
      if (ctrl.signal.aborted) {
        finalMsg = `已停止扫描：已完成 ${done} / ${total} · 有效 ${nextRows.length} · 跳过 ${skipped}`;
      } else {
        const shortBars = nextRows.filter((r) => r.bars.length < 271).length;
        const noWgg = nextRows.filter((r) => r.wgg === null).length;
        finalMsg = `扫描完成：有效 ${nextRows.length} 只 · 跳过 ${skipped} 只 · 日线不足271根 ${shortBars} 只 · 周GG不足 ${noWgg} 只。`;
      }
      setStatus(finalMsg);
      setRows([...nextRows]);
      scopeCache[targetScope] = { rows: [...nextRows], status: finalMsg, modeLabel: targetLabel };
    } catch (err) {
      if (seq === scanSeqRef.current) {
        setStatus(`扫描失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (seq === scanSeqRef.current) {
        setScanning(false);
        abortRef.current = null;
      }
    }
  };

  const handleScan = async () => {
    if (scanning) {
      abortRef.current?.abort();
      return;
    }
    await runScan(scope);
  };

  const handleSelectScope = (nextScope: ScopeMode) => {
    setScopeOpen(false);
    if (nextScope === scope) return;
    abortRef.current?.abort();
    scanSeqRef.current++;
    setScanning(false);
    setScope(nextScope);
    lastScope = nextScope;
    setSelectedSymbol(null);
    const cached = scopeCache[nextScope];
    if (cached && cached.rows.length > 0) {
      setModeLabel(cached.modeLabel);
      setRows(cached.rows);
      setStatus(cached.status);
    } else {
      const targetLabel = nextScope === "pool" ? "市值前 500" : nextScope === "watchlist" ? "自选" : "自定义";
      setModeLabel(targetLabel);
      setRows([]);
      void runScan(nextScope, forceRefresh);
    }
  };

  useEffect(() => {
    if (initScannedRef.current) return;
    initScannedRef.current = true;
    const cached = scopeCache[lastScope];
    if (!cached || cached.rows.length === 0) {
      void runScan(lastScope, false);
    }
    return () => {
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleExport = () => {
    const csv = buildGGExportCsv(filtered);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${modeLabel}-${latestDate || "export"}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${filtered.length} 只股票 CSV`);
  };

  const handleImportFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const { rows: imported, skipped } = parseGGCsv(String(reader.result || ""));
      setModeLabel("CSV导入");
      setRows(imported);
      setStatus(`CSV 导入完成：有效 ${imported.length} 只 · 跳过（不足56日） ${skipped} 只。`);
    };
    reader.readAsText(file, "utf-8");
  };

  const sortArrow = (key: GGSortKey) => (sortKey === key ? (sortDir === "asc" ? " ▲" : " ▼") : "");

  return (
    <div className="fixed inset-0 z-50 bg-[var(--tv-bg)] text-[var(--tv-text)] flex flex-col overflow-hidden" data-testid="gg-screener-view">
      <header className="shrink-0 h-12 px-3 sm:px-5 border-b border-[var(--tv-border)] bg-[var(--tv-panel)] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setGGFullscreen(false)}
            className="flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>返回看盘</span>
          </button>
          <div className="truncate font-bold text-sm">
            <span className="text-sky-400">Top 500</span>
            <span className="mx-1.5 text-[var(--tv-border)]">|</span>
            <span>GG 美股选股器</span>
          </div>
          {latestDate && (
            <span className="hidden md:inline text-[11px] text-[var(--tv-text-muted)] truncate">
              {modeLabel} · 最新数据日期 {latestDate}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            className="flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--tv-panel-hover)] text-xs text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer"
          >
            <Info className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">指标说明</span>
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1 px-2 py-1 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">导入 CSV</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleImportFile(file);
              e.target.value = "";
            }}
          />
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 space-y-3">
        <section className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <div ref={scopeMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setScopeOpen((o) => !o)}
                  aria-haspopup="listbox"
                  aria-expanded={scopeOpen}
                  className="h-8 px-3 rounded-md border border-[var(--tv-border)] bg-[var(--tv-bg)] hover:border-[#3b4f73] text-xs text-[var(--tv-text)] flex items-center justify-between gap-2.5 min-w-[164px] cursor-pointer transition"
                >
                  <span className="truncate">{activeScopeOption.label}</span>
                  <ChevronDown className={`w-3.5 h-3.5 text-[var(--tv-text-muted)] shrink-0 transition-transform ${scopeOpen ? "rotate-180" : ""}`} />
                </button>
                {scopeOpen && (
                  <div
                    role="listbox"
                    className="absolute left-0 top-9 z-40 w-56 rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] shadow-2xl py-1"
                  >
                    {scopeOptions.map((opt) => {
                      const active = opt.id === scope;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => handleSelectScope(opt.id)}
                          className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 cursor-pointer transition ${
                            active
                              ? "bg-[var(--tv-accent)]/15 text-sky-300"
                              : "text-[var(--tv-text)] hover:bg-[var(--tv-panel-hover)]"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium truncate">{opt.label}</div>
                            <div className="text-[10px] text-[var(--tv-text-muted)] truncate">{opt.desc}</div>
                          </div>
                          {active && <Check className="w-3.5 h-3.5 text-sky-400 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {scope === "custom" && (
                <input
                  value={customCodes}
                  onChange={(e) => setCustomCodes(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runScan("custom", forceRefresh);
                  }}
                  placeholder="NVDA, AAPL, MSFT..."
                  className="h-8 min-w-[240px] px-2.5 rounded-md border border-[var(--tv-border)] bg-[var(--tv-bg)] text-xs text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]"
                />
              )}

              <button
                type="button"
                role="checkbox"
                aria-checked={includeLive}
                onClick={() => {
                  const next = !includeLive;
                  setIncludeLive(next);
                  void runScan(scope, false, next);
                }}
                className="h-8 px-2.5 rounded-md border border-[var(--tv-border)] bg-[var(--tv-bg)] hover:border-[#3b4f73] inline-flex items-center gap-1.5 text-xs text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer transition select-none"
              >
                <span
                  className={`w-3.5 h-3.5 rounded flex items-center justify-center border transition ${
                    includeLive
                      ? "bg-emerald-500 border-emerald-500 text-white"
                      : "border-[var(--tv-border)] bg-[var(--tv-panel)]"
                  }`}
                >
                  {includeLive && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
                <span>含 24/5 最新价</span>
              </button>

              <button
                type="button"
                role="checkbox"
                aria-checked={forceRefresh}
                onClick={() => setForceRefresh((v) => !v)}
                className="h-8 px-2.5 rounded-md border border-[var(--tv-border)] bg-[var(--tv-bg)] hover:border-[#3b4f73] inline-flex items-center gap-1.5 text-xs text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer transition select-none"
              >
                <span
                  className={`w-3.5 h-3.5 rounded flex items-center justify-center border transition ${
                    forceRefresh
                      ? "bg-[var(--tv-accent)] border-[var(--tv-accent)] text-white"
                      : "border-[var(--tv-border)] bg-[var(--tv-panel)]"
                  }`}
                >
                  {forceRefresh && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
                <span>强制刷新缓存</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => void handleScan()}
              className={`h-8 px-3.5 rounded font-semibold text-xs text-white flex items-center gap-1.5 cursor-pointer transition ${
                scanning ? "bg-red-600 hover:bg-red-500" : "bg-[var(--tv-accent)] hover:opacity-90"
              }`}
            >
              {scanning ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{scanning ? "停止扫描" : "开始扫描"}</span>
            </button>
          </div>

          <div className="px-2.5 py-1.5 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-xs text-[var(--tv-text-muted)] flex items-center gap-2">
            {scanning && <RefreshCw className="w-3.5 h-3.5 animate-spin text-[var(--tv-accent)] shrink-0" />}
            <span>{status}</span>
          </div>
        </section>

        <section className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5">
          {stats.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setTab(c.id)}
              className={`flex items-center justify-between gap-2 p-3 rounded-lg border text-left cursor-pointer transition ${
                tab === c.id
                  ? "border-[var(--tv-accent)] bg-[var(--tv-panel-hover)]"
                  : "border-[var(--tv-border)] bg-[var(--tv-panel)] hover:border-[#3b4f73]"
              }`}
            >
              <div className="min-w-0">
                <div className="text-[11px] text-[var(--tv-text-muted)] truncate">{c.label}</div>
                <div className="text-xl font-bold tabular-nums leading-tight mt-0.5">{c.value}</div>
                <div className="text-[10px] text-[var(--tv-text-muted)] truncate">{c.sub}</div>
              </div>
              <MiniBars ratio={c.ratio} color={c.color} />
            </button>
          ))}
        </section>

        <section className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] overflow-hidden">
          <button
            type="button"
            onClick={() => setComboOpen((o) => !o)}
            className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-xs hover:bg-[var(--tv-panel-hover)] cursor-pointer transition"
          >
            <div className="flex items-center gap-2">
              <span className="text-[var(--tv-accent)] text-[10px]">{comboOpen ? "▼" : "▶"}</span>
              <span className="font-semibold text-[var(--tv-text)]">组合筛选</span>
              <span className={comboInvalid ? "text-red-400" : "text-[var(--tv-text-muted)]"}>
                {comboMsg || (comboInvalid ? "请检查偏离率上下限" : `${comboCount} 项条件 · 与下方标签同时生效`)}
              </span>
            </div>
            {comboCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-[var(--tv-accent)]/20 text-sky-300 border border-[var(--tv-accent)]/40">
                已启用
              </span>
            )}
          </button>
          {comboOpen && (
            <div className="px-3 pb-3 pt-1.5 border-t border-[var(--tv-border)] space-y-2.5 bg-[var(--tv-bg)]/30">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2 text-xs">
                {GG_COMBO_RULES.map((rule) => {
                  const checked = comboRules.includes(rule.key);
                  return (
                    <label key={rule.key} className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[var(--tv-text)] hover:text-sky-300">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleComboRule(rule.key)}
                        className="accent-sky-500 cursor-pointer"
                      />
                      <span>{rule.label}</span>
                    </label>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--tv-border)]/60">
                <div className="flex flex-wrap items-center gap-2.5 text-xs">
                  <label className="inline-flex items-center gap-1.5 text-[var(--tv-text-muted)]">
                    <span>偏离率下限 %</span>
                    <input
                      type="number"
                      step="any"
                      value={loGap}
                      onChange={(e) => {
                        setComboMsg("");
                        setLoGap(e.target.value);
                      }}
                      placeholder="不限"
                      className="h-7 w-20 px-2 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-xs text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[var(--tv-text-muted)]">
                    <span>上限 %</span>
                    <input
                      type="number"
                      step="any"
                      value={hiGap}
                      onChange={(e) => {
                        setComboMsg("");
                        setHiGap(e.target.value);
                      }}
                      placeholder="不限"
                      className="h-7 w-20 px-2 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-xs text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]"
                    />
                  </label>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleSaveCombo}
                    disabled={comboInvalid}
                    className="h-7 px-2.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] disabled:opacity-45 text-xs cursor-pointer"
                  >
                    保存方案
                  </button>
                  <button
                    type="button"
                    onClick={handleLoadCombo}
                    className="h-7 px-2.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs cursor-pointer"
                  >
                    载入
                  </button>
                  <button
                    type="button"
                    onClick={handleClearCombo}
                    className="h-7 px-2.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs text-[var(--tv-text-muted)] hover:text-[var(--tv-text)] cursor-pointer"
                  >
                    清空筛选
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>

        <section className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.35fr)_minmax(380px,0.9fr)] gap-3 items-start">
          <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] overflow-hidden">
            <div className="px-3 py-2.5 border-b border-[var(--tv-border)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold m-0">筛选结果</h2>
                <span className="px-2 py-0.5 rounded-full text-[11px] bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[var(--tv-text-muted)]">
                  {filtered.length} 只
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--tv-text-muted)]" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="搜索代码…"
                    className="h-7 w-36 pl-7 pr-2 rounded border border-[var(--tv-border)] bg-[var(--tv-bg)] text-xs text-[var(--tv-text)] outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleExport}
                  className="h-7 px-2.5 rounded border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>导出 CSV</span>
                </button>
              </div>
            </div>

            <div className="px-3 py-1.5 border-b border-[var(--tv-border)] flex flex-wrap items-center gap-2 bg-[var(--tv-bg)]/30 text-[11px]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[var(--tv-text)] font-medium">
                <input
                  type="checkbox"
                  checked={closedWeekOnly}
                  onChange={(e) => setClosedWeekOnly(e.target.checked)}
                  className="accent-sky-500 cursor-pointer"
                />
                <span>只看已收盘周</span>
              </label>
              <span className="text-[var(--tv-text-muted)]">未勾选时，本周信号随日线更新</span>
            </div>

            <div className="px-3 py-2 border-b border-[var(--tv-border)] flex flex-wrap gap-1.5 bg-[var(--tv-bg)]/40">
              {FILTER_TABS.map((t) => {
                const active = tab === t.id;
                const count = tabCounts[t.id] ?? 0;
                const toneCls =
                  t.tone === "up"
                    ? "border-emerald-500/45 text-emerald-300"
                    : t.tone === "down"
                      ? "border-rose-500/45 text-rose-300"
                      : "border-[var(--tv-border)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]";
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTab(t.id)}
                    className={`h-6 px-2 rounded-full text-[11px] border cursor-pointer transition inline-flex items-center gap-1 ${
                      active
                        ? "bg-[var(--tv-accent)]/20 border-[var(--tv-accent)] text-sky-300 font-semibold"
                        : toneCls
                    }`}
                  >
                    <span>{t.label}</span>
                    <span className="text-[10px] opacity-75 tabular-nums">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="max-h-[620px] overflow-auto">
              <table className="w-full border-collapse text-xs tabular-nums">
                <thead className="sticky top-0 z-10 bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] text-[11px]">
                  <tr>
                    <th onClick={() => handleSort("symbol")} className="sticky left-0 z-20 bg-[var(--tv-panel-hover)] px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">代码{sortArrow("symbol")}</th>
                    <th onClick={() => handleSort("signal")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">日线信号{sortArrow("signal")}</th>
                    <th onClick={() => handleSort("weekSignal")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">周线信号{sortArrow("weekSignal")}</th>
                    <th onClick={() => handleSort("weekState")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">周线状态{sortArrow("weekState")}</th>
                    <th onClick={() => handleSort("weekDate")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">周线日期{sortArrow("weekDate")}</th>
                    <th onClick={() => handleSort("close")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">最新价{sortArrow("close")}</th>
                    <th onClick={() => handleSort("chgPct")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">涨跌幅{sortArrow("chgPct")}</th>
                    <th onClick={() => handleSort("gg")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">日 GG{sortArrow("gg")}</th>
                    <th onClick={() => handleSort("wgg")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">周 GG{sortArrow("wgg")}</th>
                    <th onClick={() => handleSort("blueRank")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">日线蓝底{sortArrow("blueRank")}</th>
                    <th onClick={() => handleSort("redRank")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">顶部变红{sortArrow("redRank")}</th>
                    <th onClick={() => handleSort("ma271")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">MA271{sortArrow("ma271")}</th>
                    <th onClick={() => handleSort("devPct")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">偏离率{sortArrow("devPct")}</th>
                    <th onClick={() => handleSort("streak")} className="px-2.5 py-2 text-right cursor-pointer whitespace-nowrap">连蓝天数{sortArrow("streak")}</th>
                    <th onClick={() => handleSort("lastNewBlueDate")} className="px-2.5 py-2 text-left cursor-pointer whitespace-nowrap">近10日新蓝日期{sortArrow("lastNewBlueDate")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={15} className="py-10 text-center text-[var(--tv-text-muted)]">
                        当前筛选条件下暂无匹配股票
                      </td>
                    </tr>
                  ) : (
                    filtered.map((r) => {
                      const isSel = selectedRow?.symbol === r.symbol;
                      return (
                        <tr
                          key={r.symbol}
                          onClick={() => setSelectedSymbol(r.symbol)}
                          className={`border-b border-[var(--tv-border)]/50 cursor-pointer whitespace-nowrap ${
                            isSel ? "bg-[var(--tv-accent)]/15" : "hover:bg-[var(--tv-accent)]/8"
                          }`}
                        >
                          <td className={`sticky left-0 px-2.5 py-2 font-bold ${isSel ? "bg-[#1a2d4d]" : "bg-[var(--tv-panel)]"}`}>
                            <span>{r.symbol}</span>
                            {r.sessionTag && r.sessionTag !== "盘中" && (
                              <span className="ml-1 px-1 py-0 rounded text-[9px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                {r.sessionTag}
                              </span>
                            )}
                          </td>
                          <td className={`px-2.5 py-2 ${r.isHighTurnDown ? "text-rose-400" : r.isLowTurnUp ? "text-emerald-400" : "text-[var(--tv-text-muted)]"}`}>
                            {r.signal || "—"}
                          </td>
                          <td className={`px-2.5 py-2 ${r.weekSide === 1 ? "text-emerald-400 font-medium" : r.weekSide === -1 ? "text-rose-400 font-medium" : "text-[var(--tv-text-muted)]"}`}>
                            {r.weekSignal}
                          </td>
                          <td className="px-2.5 py-2 text-[var(--tv-text-muted)]">{r.weekState}</td>
                          <td className="px-2.5 py-2 text-[var(--tv-text-muted)]">{r.weekDate}</td>
                          <td className="px-2.5 py-2 text-right">{fmtNum(r.close)}</td>
                          <td className={`px-2.5 py-2 text-right ${r.chgPct >= 0 ? "text-emerald-400" : "text-red-400"}`}>{fmtPct(r.chgPct)}</td>
                          <td className={`px-2.5 py-2 text-right ${r.gg < 10 ? "text-amber-400 font-semibold" : r.gg > 90 ? "text-red-400 font-semibold" : ""}`}>{fmtNum(r.gg, 2)}</td>
                          <td className={`px-2.5 py-2 text-right ${r.wgg !== null ? (r.wgg < 10 ? "text-amber-400" : r.wgg > 90 ? "text-red-400" : "") : "text-[var(--tv-text-muted)]"}`}>{fmtNum(r.wgg, 2)}</td>
                          <td className="px-2.5 py-2"><BlueBadge row={r} /></td>
                          <td className="px-2.5 py-2"><RedBadge row={r} /></td>
                          <td className="px-2.5 py-2 text-right text-[var(--tv-text-muted)]">{fmtNum(r.ma271)}</td>
                          <td className={`px-2.5 py-2 text-right ${r.devPct !== null ? (r.devPct >= 0 ? "text-emerald-400" : "text-red-400") : "text-[var(--tv-text-muted)]"}`}>{fmtPct(r.devPct)}</td>
                          <td className="px-2.5 py-2 text-right">{r.streak || "—"}</td>
                          <td className="px-2.5 py-2 text-[var(--tv-text-muted)]">{r.lastNewBlueDate || "—"}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <aside className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] p-3.5 space-y-3">
            {!selectedRow ? (
              <div className="py-12 text-center text-xs text-[var(--tv-text-muted)]">请从左侧列表选择一只股票查看详情</div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-lg font-bold">{selectedRow.symbol}</span>
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[var(--tv-text-muted)]">
                        {selectedRow.source}
                      </span>
                      <a
                        href={buildRouteUrl({
                          view: "chart",
                          symbol: selectedRow.symbol,
                          interval: "1d",
                          sessionMode: "eth",
                          overview: false,
                          splitMode: "1",
                        })}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--tv-accent)]/20 border border-[var(--tv-accent)]/50 text-sky-300 text-[11px] hover:bg-[var(--tv-accent)]/30 cursor-pointer no-underline"
                        title="在新标签页打开 OpenView 看盘（支持右键打开）"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>在 OpenView 看盘</span>
                      </a>
                    </div>
                    <div className="flex flex-wrap gap-1 mt-2">
                      {([5, 20, 40, 60, "all"] as const).map((w) => (
                        <button
                          key={String(w)}
                          type="button"
                          onClick={() => setChartWin(w)}
                          className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer ${
                            chartWin === w
                              ? "bg-[var(--tv-accent)]/20 border-[var(--tv-accent)] text-sky-300"
                              : "border-[var(--tv-border)] bg-[var(--tv-bg)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
                          }`}
                        >
                          {w === "all" ? "全部" : `${w}日`}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="text-right tabular-nums">
                    <div className="text-lg font-bold">${fmtNum(selectedRow.close)}</div>
                    <div className={`text-xs ${selectedRow.chgPct >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                      {fmtPct(selectedRow.chgPct)} · {selectedRow.date}
                    </div>
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2.5 text-xs">
                  <div className="grid grid-cols-3 gap-2 tabular-nums">
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">271 日均线</div>
                      <div className="font-semibold">{selectedRow.ma271 !== null ? `$${fmtNum(selectedRow.ma271)}` : "—"}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">偏离率</div>
                      <div className={`font-semibold ${selectedRow.devPct !== null ? (selectedRow.devPct >= 0 ? "text-emerald-400" : "text-red-400") : "text-[var(--tv-text-muted)]"}`}>
                        {fmtPct(selectedRow.devPct)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">连续蓝底</div>
                      <div className="font-semibold">{selectedRow.streak} 日</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">日 GG</div>
                      <div className={`font-semibold ${selectedRow.gg < 10 ? "text-amber-400" : selectedRow.gg > 90 ? "text-red-400" : ""}`}>
                        {fmtNum(selectedRow.gg, 2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">周 GG</div>
                      <div className={`font-semibold ${selectedRow.wgg !== null ? (selectedRow.wgg < 10 ? "text-amber-400" : selectedRow.wgg > 90 ? "text-red-400" : "") : ""}`}>
                        {fmtNum(selectedRow.wgg, 2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">近10日新蓝</div>
                      <div className="font-semibold">{selectedRow.lastNewBlueDate || "—"}</div>
                    </div>
                  </div>
                  <div className="mt-2 pt-2 border-t border-[var(--tv-border)] text-[11px] text-[var(--tv-text-muted)]">
                    {selectedRow.blueReason}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2.5 text-xs space-y-2">
                  {selectedRow.weekIndex < 1 ? (
                    <div className="text-[var(--tv-text-muted)]">周 GG 数据不足，所选口径至少需要 56 周行情。</div>
                  ) : (
                    (() => {
                      const series = selectedRow.weekly.points.slice(0, selectedRow.weekIndex + 1);
                      const recent = series.slice(-3);
                      const hits = series.filter((p) => p.side !== 0).reverse();
                      return (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold">周 GG</span>
                              <span className={selectedRow.weekSide === 1 ? "text-emerald-400 font-medium" : selectedRow.weekSide === -1 ? "text-rose-400 font-medium" : "text-[var(--tv-text-muted)]"}>
                                {selectedRow.weekSignal === "—" ? "未触发" : selectedRow.weekSignal}
                              </span>
                            </div>
                            <span className="text-[10px] text-[var(--tv-text-muted)]">{selectedRow.weekState}</span>
                          </div>
                          <div className="grid grid-cols-3 gap-2 tabular-nums">
                            {recent.map((p) => (
                              <div key={p.date} className="rounded border border-[var(--tv-border)]/70 bg-[var(--tv-panel)]/60 px-2 py-1">
                                <div className="text-[10px] text-[var(--tv-text-muted)]">{p.date}</div>
                                <div className={`font-semibold ${p.side === 1 ? "text-emerald-400" : p.side === -1 ? "text-rose-400" : ""}`}>
                                  {fmtNum(p.value, 2)}
                                </div>
                              </div>
                            ))}
                          </div>
                          <details className="text-[11px] text-[var(--tv-text-muted)]">
                            <summary className="cursor-pointer hover:text-[var(--tv-text)]">周线拐头记录 · {hits.length} 次</summary>
                            <div className="mt-1.5 space-y-1 max-h-32 overflow-y-auto tabular-nums">
                              {hits.length === 0
                                ? "可计算区间内暂无拐头"
                                : hits.map((p) => (
                                    <div key={p.date} className="flex items-center justify-between gap-2">
                                      <span>{p.date}</span>
                                      <span className={p.side === 1 ? "text-emerald-400" : "text-rose-400"}>
                                        {p.side === 1 ? WEEK_UP_LABEL : WEEK_DOWN_LABEL}
                                      </span>
                                      <span>GG {fmtNum(p.value, 2)}{p.partial ? "（暂定）" : ""}</span>
                                    </div>
                                  ))}
                            </div>
                          </details>
                        </>
                      );
                    })()
                  )}
                </div>

                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2.5 text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-xs">DKQS 支撑与压力</div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">
                        前高前低截至 {selectedRow.dkqs.asof || "—"} · 距最近收盘价
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!selectedRow.dkqs.levels.some((l) => l.periods)}
                      onClick={() => setShowLevels((v) => !v)}
                      className={`h-6 px-2 rounded border text-[11px] cursor-pointer disabled:opacity-45 ${
                        showLevels
                          ? "bg-[var(--tv-accent)]/20 border-[var(--tv-accent)] text-sky-300"
                          : "border-[var(--tv-border)] bg-[var(--tv-panel)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
                      }`}
                    >
                      {showLevels ? "隐藏价位" : "显示价位"}
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 tabular-nums">
                    {[0, 1, 2].map((i) =>
                      [selectedRow.dkqs.levels[i], selectedRow.dkqs.levels[i + 3]].map((t) => (
                        <div key={t.id} className="rounded border border-[var(--tv-border)]/70 bg-[var(--tv-panel)]/50 px-2 py-1.5">
                          <div className="text-[10px]" style={{ color: t.tint }}>{t.id} {t.name}</div>
                          {t.periods ? (
                            <>
                              <div className="font-semibold text-[11px] truncate">{t.range}</div>
                              <div className="text-[10px] text-[var(--tv-text-muted)] truncate">
                                {t.source} · {t.periods.length > 1 ? "共振 · " : ""}{fmtPct(t.dist)}
                              </div>
                            </>
                          ) : (
                            <div className="text-[10px] text-[var(--tv-text-muted)]">— 暂无有效价位</div>
                          )}
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--tv-border)]/60">
                    <span className="text-[10px] text-[var(--tv-text-muted)]">均线参考</span>
                    <button
                      type="button"
                      onClick={() => setShowAverages((v) => !v)}
                      className={`h-6 px-2 rounded border text-[11px] cursor-pointer ${
                        showAverages
                          ? "bg-[var(--tv-accent)]/20 border-[var(--tv-accent)] text-sky-300"
                          : "border-[var(--tv-border)] bg-[var(--tv-panel)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
                      }`}
                    >
                      {showAverages ? "隐藏均线" : "显示均线"}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-3 text-[11px] tabular-nums">
                    {selectedRow.dkqs.averages.map((a) => (
                      <span key={a.name} className="inline-flex items-center gap-1" style={{ color: a.tint }}>
                        <span>{a.name}</span>
                        <strong className="text-[var(--tv-text)]">{fmtUsd(a.values[a.values.length - 1])}</strong>
                      </span>
                    ))}
                  </div>

                  <div className="space-y-1 text-[11px] text-[var(--tv-text-muted)]">
                    <details>
                      <summary className="cursor-pointer hover:text-[var(--tv-text)]">核对六个周期的原始高低点</summary>
                      <div className="mt-1 space-y-0.5 tabular-nums">
                        {selectedRow.dkqs.raw.map((a) => (
                          <div key={a.period} className={`flex items-center justify-between gap-2 ${a.period === 20 || a.period === 60 ? "text-[var(--tv-text)]" : ""}`}>
                            <span>{a.period} 日</span>
                            <span>R{a.period} {fmtUsd(a.R)}</span>
                            <span>S{a.period} {fmtUsd(a.S)}</span>
                          </div>
                        ))}
                        <div className="pt-1 text-[10px]">20、60 日沿用 DKQS V4 公式，其余为扩展周期。数据不足时显示横线。</div>
                      </div>
                    </details>
                    <details>
                      <summary className="cursor-pointer hover:text-[var(--tv-text)]">分档与共振规则</summary>
                      <p className="mt-1 text-[10px] leading-relaxed">
                        每个周期取最近一根日线之前的 N 个交易日最高价和最低价。仅取高于最近收盘的前高、低于收盘的前低，以美分比较。按距离从近到远列三档，相距不超过 {fmtUsd(selectedRow.dkqs.tol)}（0.25 × ATR14，按美分取整）的同侧价位合并。ATR14 为含最新日的 14 日真实波幅均值 {fmtUsd(selectedRow.dkqs.atr)}。均线单独展示，不参与排名。
                      </p>
                    </details>
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-1.5 space-y-1.5">
                  <div className="flex items-center justify-end gap-3 px-1 text-[10px]">
                    <span className="text-emerald-400">▲ 低位拐头向上</span>
                    <span className="text-rose-400">▼ 高位拐头向下</span>
                  </div>
                  <GGInteractiveChart
                    row={selectedRow}
                    chartWin={chartWin}
                    showLevels={showLevels}
                    showAverages={showAverages}
                  />
                </div>

                <div className="grid grid-cols-4 gap-2 text-xs tabular-nums">
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2">
                    <div className="text-[10px] text-[var(--tv-text-muted)]">昨日 GG</div>
                    <div className="font-semibold">{fmtNum(selectedRow.ggPrev, 1)}</div>
                  </div>
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2">
                    <div className="text-[10px] text-[var(--tv-text-muted)]">GG 变化</div>
                    <div className={`font-semibold ${selectedRow.ggDelta >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                      {selectedRow.ggDelta >= 0 ? "+" : ""}{fmtNum(selectedRow.ggDelta, 1)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2">
                    <div className="text-[10px] text-[var(--tv-text-muted)]">顶底状态</div>
                    <div className="mt-0.5">{selectedRow.isRed ? <RedBadge row={selectedRow} /> : <BlueBadge row={selectedRow} />}</div>
                  </div>
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] p-2">
                    <div className="text-[10px] text-[var(--tv-text-muted)]">JJMM 信号</div>
                    <div className="font-semibold text-[11px] mt-0.5 truncate">{selectedRow.signal || "—"}</div>
                  </div>
                </div>

                {(() => {
                  const winLen = chartWin === "all" ? selectedRow.bars.length : Math.min(chartWin, selectedRow.bars.length);
                  const startIdx = Math.max(0, selectedRow.bars.length - winLen);
                  const events: Array<{ t: string; side: -1 | 1; gg: number }> = [];
                  for (let i = selectedRow.bars.length - 1; i >= startIdx; i--) {
                    const s = selectedRow.turnSeries[i];
                    if (s === 1 || s === -1) {
                      events.push({ t: selectedRow.bars[i].t, side: s, gg: selectedRow.ggSeries[i] ?? 0 });
                    }
                  }
                  return (
                    <details className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)] px-2.5 py-2 text-[11px] text-[var(--tv-text-muted)]">
                      <summary className="cursor-pointer hover:text-[var(--tv-text)]">
                        近 {winLen} 日拐头记录 · {events.length} 次
                      </summary>
                      <div className="mt-1.5 space-y-1 max-h-36 overflow-y-auto tabular-nums">
                        {events.length === 0
                          ? "所选时段内未触发拐头信号"
                          : events.map((ev) => (
                              <div key={`${ev.t}-${ev.side}`} className="flex items-center justify-between gap-2">
                                <span>{ev.t}</span>
                                <span className={ev.side === 1 ? "text-emerald-400" : "text-rose-400"}>
                                  {ev.side === 1 ? "低位拐头向上" : "高位拐头向下"}
                                </span>
                                <span>GG {fmtNum(ev.gg, 2)}</span>
                              </div>
                            ))}
                      </div>
                    </details>
                  );
                })()}
              </>
            )}
          </aside>
        </section>
      </div>

      {helpOpen && (
        <div className="fixed inset-0 z-60 bg-black/60 flex items-center justify-center p-4" onClick={() => setHelpOpen(false)}>
          <div className="w-full max-w-xl rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-2.5 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold m-0">指标与算法说明</h3>
              <button type="button" onClick={() => setHelpOpen(false)} className="p-1 rounded hover:bg-[var(--tv-panel-hover)] cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-1.5 text-[var(--tv-text-muted)] leading-relaxed">
              <p><strong className="text-sky-400">1. JJMM V6 GG 指标：</strong>55 周期窗口计算 r = 100*(C-lo)/(hi-lo)，K = EMA(r, 0.2)，D = EMA(K, 1/3)，G = clamp(EMA(3K-2D, 0.5), 0, 100)。日线与周线共用。</p>
              <p><strong className="text-sky-400">2. 周线口径与「只看已收盘周」：</strong>周线默认含本周已收盘日线，未收周标为「周内暂定」。勾选「只看已收盘周」后，周 GG、周线信号、组合筛选和导出都切换为最近已收盘周。周线不足 56 周显示横线。</p>
              <p><strong className="text-sky-400">3. 拐头信号：</strong>低位拐头向上要求 GG &lt; 10 且高于前一周期、前一周期不高于前前周期。高位拐头向下要求 GG &gt; 90 且低于前一周期、动能柱正值部分缩小，两次向下信号至少间隔 9 个周期。</p>
              <p><strong className="text-sky-400">4. 日线蓝底 / 顶部变红：</strong>日线蓝底要求至少 271 根日线且 日 GG &lt; 10、收盘价 &gt; MA271。顶部变红要求 日 GG &gt; 90。</p>
              <p><strong className="text-sky-400">5. DKQS 支撑压力：</strong>取排除最新日的前 5/10/20/60/120/250 个交易日高低点，按距收盘价从近到远列出 R1–R3 / S1–S3 三档，相距 ≤ 0.25 × ATR14（按美分取整）合并共振。</p>
              <p><strong className="text-sky-400">6. 组合筛选：</strong>需同时满足所有勾选项（偏离率区间含边界），保存方案仅存储在当前浏览器。</p>
              <p><strong className="text-sky-400">7. 交互式 K 线与看盘：</strong>图上支持鼠标左右拖拽平移、滚轮缩放及十字光标联动。点击「在 OpenView 看盘」会在新标签页打开，也支持右键菜单打开。</p>
              <p><strong className="text-sky-400">8. CSV 导入：</strong>列顺序为 代码,日期,开盘,最高,最低,收盘,成交量,复权收盘（每只至少 56 日）。</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
