import {
  Activity, AlertTriangle, ArrowLeft, Bot, CheckCircle2, Coins, Database, ExternalLink, FlaskConical,
  KeyRound, Lock, OctagonAlert, Pause, Play, RefreshCw, ShieldAlert, ShieldCheck,
  Sparkles, Trash2, TrendingUp, Unlock, Wallet, Wrench, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useAppStore } from "../store/useAppStore";
import { isTabHidden } from "../utils/tabVisibility";
import type {
  BacktestEquityPoint,
  BacktestGate,
  Interval,
  MacroShieldResponse,
  QuantBacktestResponse,
  QuantBot,
  QuantDashboardSnapshot,
  QuantEnv,
  QuantEquityPoint,
  QuantExecutionMode,
  QuantHistorySyncStatus,
  QuantInstrumentMode,
  QuantInstrumentRule,
  QuantLeverageMode,
  QuantStrategyType,
  QuantWalkForwardResponse,
  ScriptTradeMarker,
} from "../types/market";
import { formatPrice, formatUnixTime } from "../utils/time";

type ConsoleTab = "bots" | "workshop" | "orders" | "settings";

const STRATEGY_CARDS: Array<{
  id: QuantStrategyType;
  title: string;
  subtitle: string;
  badge: string;
  desc: string;
  defaultInterval: Interval;
  defaultMode: QuantInstrumentMode;
}> = [
  {
    id: "trend_breakout",
    title: "顺势突破 + 移动止盈止损",
    subtitle: "多空双向趋势追踪 · 支持 1~50x 逐仓动态杠杆",
    badge: "进取波段",
    desc: "均线多空排列且放量突破近期高低点时顺势建仓，开仓同时在欧易挂载服务端硬止损，盈利后自动移动止损锁住利润。",
    defaultInterval: "15m",
    defaultMode: "swap",
  },
  {
    id: "spot_grid",
    title: "震荡区间自动网格",
    subtitle: "7×24 自动低买高卖收差价 · 无爆仓风险",
    badge: "稳健套利",
    desc: "在上下价格区间内等分网格，每跌一格自动买、涨回一格自动卖，适合横盘震荡或科技股长期波段高抛低吸。",
    defaultInterval: "15m",
    defaultMode: "spot",
  },
  {
    id: "momentum_rotation",
    title: "美股 + 币圈强弱轮动",
    subtitle: "同台对比美股与加密动量 · 全跌自动空仓避险",
    badge: "省心低频",
    desc: "定期对篮子内美股与加密货币评分，只持有处于均线之上的最强品种；市场全盘转弱时自动卖出空仓持有 USDT 躲避暴跌。",
    defaultInterval: "1h",
    defaultMode: "spot",
  },
];

const STRATEGY_LABEL: Record<QuantStrategyType, string> = {
  trend_breakout: "顺势突破",
  spot_grid: "自动网格",
  momentum_rotation: "强弱轮动",
};

const ACTION_LABEL: Record<string, string> = {
  open_long: "开多/买入",
  open_short: "开空",
  close: "平仓/卖出",
  update_sl: "移止损",
};

type BacktestDatePreset = "7d" | "30d" | "90d" | "1y" | "3y" | "10y" | "custom";

function toLocalDateInputValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftDaysDateInput(daysBack: number): string {
  const dt = new Date();
  dt.setDate(dt.getDate() - daysBack);
  return toLocalDateInputValue(dt);
}

const INTERVAL_SEC_MAP: Record<string, number> = {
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
  "1wk": 604800,
  "1mo": 2592000,
};

function MiniEquitySparkline({ points, base }: { points: Array<QuantEquityPoint | BacktestEquityPoint>; base: number }) {
  if (!points || points.length < 2) {
    return <div className="h-14 flex items-center justify-center text-[11px] text-[var(--tv-text-muted)]">等待净值采样...</div>;
  }
  const vals = points.map((p) => ("equity_usdt" in p ? p.equity_usdt : p.equity));
  const minV = Math.min(base, ...vals);
  const maxV = Math.max(base, ...vals);
  const span = Math.max(1e-6, maxV - minV);
  const W = 280;
  const H = 56;
  const P = 4;
  const toY = (v: number) => P + (1 - (v - minV) / span) * (H - P * 2);
  const pts = vals.map((v, i) => `${(P + (i / (vals.length - 1)) * (W - P * 2)).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
  const up = vals[vals.length - 1] >= base;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-14">
      <line x1={P} y1={toY(base)} x2={W - P} y2={toY(base)} stroke="var(--tv-border)" strokeDasharray="3 3" strokeWidth={1} />
      <polyline fill="none" stroke={up ? "#26a69a" : "#ef5350"} strokeWidth={2} points={pts} />
    </svg>
  );
}

function OverfitGateBanner({ gate }: { gate?: BacktestGate | null }) {
  if (!gate) return null;
  const badgeCls =
    gate.grade === "PASS"
      ? "bg-[#26a69a]/15 text-[#26a69a] border-[#26a69a]/40"
      : gate.grade === "WARN"
        ? "bg-[#f59e0b]/15 text-[#f59e0b] border-[#f59e0b]/40"
        : "bg-[#ef5350]/15 text-[#ef5350] border-[#ef5350]/40";
  const badgeText = gate.grade === "PASS" ? "通过防过拟合门禁" : gate.grade === "WARN" ? "边缘风险（建议小仓观察）" : "未过关（防过拟合拦截）";
  return (
    <div data-testid="quant-overfit-gate" className="p-2.5 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)] space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`px-2 py-0.5 rounded border text-[11px] font-bold ${badgeCls}`}>{badgeText}</span>
          <span className="text-[11px] text-[var(--tv-text-muted)]">{gate.summary}</span>
        </div>
        <span className="text-[10px] font-mono text-[var(--tv-text-muted)]">累计试错 N={gate.n_trials}</span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
        {gate.checks.map((c) => {
          const cls = c.severity === "pass" ? "border-[#26a69a]/35 text-[#26a69a]" : c.severity === "warn" ? "border-[#f59e0b]/35 text-[#f59e0b]" : "border-[#ef5350]/35 text-[#ef5350]";
          return (
            <div key={c.name} className={`px-2 py-1 rounded border bg-[var(--tv-panel)]/60 ${cls}`}>
              <div className="text-[9.5px] text-[var(--tv-text-muted)] flex items-center justify-between">
                <span>{c.name}</span>
                <span>{c.threshold}</span>
              </div>
              <div className="text-xs font-mono font-bold mt-0.5">{c.value}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function QuantConsoleView() {
  const { timezone, quantUpdateSeq, setQuantFullscreen, setQuantRunningCount, jumpToChartWithMarkers, showToast } = useAppStore(
    useShallow((s) => ({
      timezone: s.timezone,
      quantUpdateSeq: s.quantUpdateSeq,
      setQuantFullscreen: s.setQuantFullscreen,
      setQuantRunningCount: s.setQuantRunningCount,
      jumpToChartWithMarkers: s.jumpToChartWithMarkers,
      showToast: s.showToast,
    }))
  );

  const [tab, setTab] = useState<ConsoleTab>("bots");
  const [snapshot, setSnapshot] = useState<QuantDashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  // 实盘二次解锁弹框
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [unlockPhrase, setUnlockPhrase] = useState("");

  // 策略工坊状态
  const [botName, setBotName] = useState("10美金-顺势突破1号");
  const [botEnv, setBotEnv] = useState<QuantEnv>("simulated");
  const [strategyType, setStrategyType] = useState<QuantStrategyType>("trend_breakout");
  const [instMode, setInstMode] = useState<QuantInstrumentMode>("swap");
  const [basketId, setBasketId] = useState("balanced_allstar");
  const [selectedSymbols, setSelectedSymbols] = useState<string[]>(["NVDA-USDT-SWAP", "QQQ-USDT-SWAP", "SOL-USDT-SWAP"]);
  const [interval, setInterval] = useState<Interval>("15m");
  const [budgetUsdt, setBudgetUsdt] = useState("10");
  const [leverageMode, setLeverageMode] = useState<QuantLeverageMode>("volatility_target");
  const [maxLeverage, setMaxLeverage] = useState(20);
  const [riskPerTradePct, setRiskPerTradePct] = useState("3");
  const [maxDailyLossPct, setMaxDailyLossPct] = useState("8");
  const [maxDrawdownPct, setMaxDrawdownPct] = useState("15");
  const [gridLower, setGridLower] = useState("");
  const [gridUpper, setGridUpper] = useState("");
  const [gridCount, setGridCount] = useState("8");
  const [autoStartOnCreate, setAutoStartOnCreate] = useState(false);
  const [instruments, setInstruments] = useState<QuantInstrumentRule[]>([]);
  const [instLoading, setInstLoading] = useState(false);
  const [backtestRes, setBacktestRes] = useState<QuantBacktestResponse | null>(null);
  const [backtestLoading, setBacktestLoading] = useState(false);
  const [wfRes, setWfRes] = useState<QuantWalkForwardResponse | null>(null);
  const [wfLoading, setWfLoading] = useState(false);
  const [backtestPreset, setBacktestPreset] = useState<BacktestDatePreset>("30d");
  const [backtestStartDate, setBacktestStartDate] = useState(() => shiftDaysDateInput(30));
  const [backtestEndDate, setBacktestEndDate] = useState(() => toLocalDateInputValue(new Date()));
  const [executionMode, setExecutionMode] = useState<QuantExecutionMode>("taker_market");
  const [includeFunding, setIncludeFunding] = useState(true);
  const [regimeFilter, setRegimeFilter] = useState(true);
  const [historyStatus, setHistoryStatus] = useState<QuantHistorySyncStatus | null>(null);
  const [historySyncBusy, setHistorySyncBusy] = useState(false);

  // 密钥与飞书/电报设置表单
  const [simKey, setSimKey] = useState({ apiKey: "", secretKey: "", passphrase: "" });
  const [liveKey, setLiveKey] = useState({ apiKey: "", secretKey: "", passphrase: "" });
  const [feishuEnabled, setFeishuEnabled] = useState(true);
  const [feishuUrl, setFeishuUrl] = useState("");
  const [feishuSecret, setFeishuSecret] = useState("");
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [telegramToken, setTelegramToken] = useState("");
  const [telegramChatId, setTelegramChatId] = useState("");
  const [telegramApiBase, setTelegramApiBase] = useState("");
  const [dailyReportEnabled, setDailyReportEnabled] = useState(true);
  const [maxSpreadBps, setMaxSpreadBps] = useState("25");
  const [macroShieldEnabled, setMacroShieldEnabled] = useState(true);
  const [macroShield, setMacroShield] = useState<MacroShieldResponse | null>(null);

  const loadDashboard = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [data, shRes] = await Promise.all([
        api.getQuantDashboard(),
        api.getMacroShield(false).catch(() => null),
      ]);
      setSnapshot(data);
      if (shRes) setMacroShield(shRes);
      setQuantRunningCount(data.bots.filter((b) => b.status === "running").length);
      setFeishuEnabled(data.global_config.feishu_enabled);
      setFeishuUrl(data.global_config.feishu_webhook_url);
      setTelegramEnabled(data.global_config.telegram_enabled);
      setTelegramChatId(data.global_config.telegram_chat_id);
      setTelegramApiBase(data.global_config.telegram_api_base);
      setDailyReportEnabled(data.global_config.daily_report_enabled);
      setMaxSpreadBps(String(data.global_config.max_spread_bps));
      setMacroShieldEnabled(data.global_config.macro_shield_enabled ?? true);
      setErrMsg(null);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "加载量化控制台数据失败");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [setQuantRunningCount]);

  useEffect(() => {
    void loadDashboard(false);
  }, [loadDashboard]);

  useEffect(() => {
    if (quantUpdateSeq > 0) void loadDashboard(true);
  }, [quantUpdateSeq, loadDashboard]);

  const loadInstruments = useCallback(async (env: QuantEnv) => {
    setInstLoading(true);
    try {
      const list = await api.listQuantInstruments(env);
      setInstruments(list);
    } catch {
      setInstruments([]);
    } finally {
      setInstLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "workshop") void loadInstruments(botEnv);
  }, [tab, botEnv, loadInstruments]);

  const loadHistoryStatus = useCallback(async (syms: string[], iv: string) => {
    if (!syms.length) return;
    try {
      const st = await api.getQuantHistoryStatus(syms, iv);
      setHistoryStatus(st);
    } catch {
      // 忽略临时查询失败
    }
  }, []);

  useEffect(() => {
    if (tab !== "workshop") return;
    void loadHistoryStatus(selectedSymbols, interval);
  }, [tab, selectedSymbols, interval, loadHistoryStatus]);

  useEffect(() => {
    if (tab !== "workshop" || historyStatus?.status !== "running") return;
    const timer = window.setInterval(() => {
      if (isTabHidden()) return;
      void loadHistoryStatus(selectedSymbols, interval);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [tab, historyStatus?.status, selectedSymbols, interval, loadHistoryStatus]);

  const cfg = snapshot?.global_config;
  const creds = snapshot?.credentials;
  const baskets = snapshot?.baskets ?? [];
  const bots = snapshot?.bots ?? [];
  const orders = snapshot?.recent_orders ?? [];

  const activeBalance = useMemo(() => {
    if (!creds || !cfg) return null;
    return creds[cfg.active_env]?.last_balance_usdt ?? null;
  }, [creds, cfg]);

  const totalBotSummary = useMemo(() => {
    let budget = 0;
    let equity = 0;
    for (const b of bots) {
      budget += b.budget_usdt;
      equity += Number(b.state?.equity_usdt ?? b.budget_usdt);
    }
    const pnl = equity - budget;
    return { budget, equity, pnl, pct: budget > 0 ? (pnl / budget) * 100 : 0 };
  }, [bots]);

  const filteredInstruments = useMemo(() => {
    return instruments.filter((it) => (instMode === "swap" ? it.inst_type === "SWAP" : it.inst_type === "SPOT"));
  }, [instruments, instMode]);

  const estimatedBacktestBars = useMemo(() => {
    if (!backtestStartDate || !backtestEndDate) return 0;
    const startMs = new Date(`${backtestStartDate}T00:00:00`).getTime();
    const endMs = Math.min(Date.now(), new Date(`${backtestEndDate}T23:59:59`).getTime());
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
    const stepSec = INTERVAL_SEC_MAP[interval] ?? 900;
    return Math.max(1, Math.round((endMs - startMs) / 1000 / stepSec));
  }, [backtestStartDate, backtestEndDate, interval]);

  const handleSelectBacktestPreset = (preset: Exclude<BacktestDatePreset, "custom">) => {
    const daysMap: Record<Exclude<BacktestDatePreset, "custom">, number> = {
      "7d": 7,
      "30d": 30,
      "90d": 90,
      "1y": 365,
      "3y": 1095,
      "10y": 3650,
    };
    setBacktestPreset(preset);
    setBacktestStartDate(shiftDaysDateInput(daysMap[preset]));
    setBacktestEndDate(toLocalDateInputValue(new Date()));
  };

  const applyBasket = (bid: string, targetMode: QuantInstrumentMode = instMode) => {
    setBasketId(bid);
    const b = baskets.find((x) => x.id === bid);
    if (!b) return;
    setSelectedSymbols(targetMode === "swap" ? [...b.swap_symbols] : [...b.spot_symbols]);
  };

  const selectStrategyPreset = (card: (typeof STRATEGY_CARDS)[number]) => {
    setStrategyType(card.id);
    setInstMode(card.defaultMode);
    setInterval(card.defaultInterval);
    setBotName(`10美金-${card.title.slice(0, 4)}`);
    setExecutionMode(card.id === "spot_grid" ? "maker_limit" : "taker_market");
    if (card.id === "spot_grid") {
      setSelectedSymbols(card.defaultMode === "spot" ? ["SOL-USDT"] : ["SOL-USDT-SWAP"]);
    } else {
      applyBasket(basketId, card.defaultMode);
    }
    setBacktestRes(null);
    setWfRes(null);
  };

  const toggleSymbol = (instId: string) => {
    setSelectedSymbols((prev) => {
      if (strategyType === "spot_grid") return [instId];
      if (prev.includes(instId)) return prev.length > 1 ? prev.filter((s) => s !== instId) : prev;
      return [...prev, instId];
    });
  };

  const handleRecommendGrid = async () => {
    const sym = selectedSymbols[0];
    if (!sym) return;
    setBusyAction("grid_rec");
    try {
      const rec = await api.recommendQuantGrid({ symbol: sym, interval, grid_count: Number(gridCount) || 8 });
      setGridLower(String(rec.lower_price));
      setGridUpper(String(rec.upper_price));
      showToast(`已按 ${sym} 近期波动推荐区间 ${rec.lower_price} ~ ${rec.upper_price}（每格约赚 ${rec.profit_per_grid_pct}%）`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "智能推荐网格区间失败");
    } finally {
      setBusyAction(null);
    }
  };

  const buildParamsPayload = (): Record<string, unknown> => {
    const base: Record<string, unknown> = {
      execution_mode: executionMode,
      regime_filter: regimeFilter,
      include_funding: includeFunding,
    };
    if (strategyType !== "spot_grid") return base;
    return {
      ...base,
      grid_count: Math.max(3, Math.min(30, Number(gridCount) || 8)),
      ...(Number(gridLower) > 0 ? { lower_price: Number(gridLower) } : {}),
      ...(Number(gridUpper) > 0 ? { upper_price: Number(gridUpper) } : {}),
    };
  };

  const resolveBacktestTimestamps = (): { startSec: number; endSec: number } | null => {
    if (!backtestStartDate || !backtestEndDate) {
      setErrMsg("请选择回测开始和结束日期");
      return null;
    }
    const startSec = Math.floor(new Date(`${backtestStartDate}T00:00:00`).getTime() / 1000);
    const rawEndSec = Math.floor(new Date(`${backtestEndDate}T23:59:59`).getTime() / 1000);
    const endSec = Math.min(Math.floor(Date.now() / 1000), rawEndSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      setErrMsg("回测结束日期必须晚于开始日期");
      return null;
    }
    return { startSec, endSec };
  };

  const handleSyncHistory = async () => {
    const range = resolveBacktestTimestamps();
    if (!range) return;
    setHistorySyncBusy(true);
    setErrMsg(null);
    try {
      const st = await api.syncQuantHistory({
        symbols: selectedSymbols,
        interval,
        start_time: range.startSec,
        end_time: range.endSec,
        include_funding: includeFunding,
      });
      setHistoryStatus(st);
      showToast("已启动后台历史 K 线断点续传同步，可观察下方实时进度");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "启动历史数据同步失败");
    } finally {
      setHistorySyncBusy(false);
    }
  };

  const handleCancelHistorySync = async () => {
    setHistorySyncBusy(true);
    try {
      const st = await api.cancelQuantHistorySync();
      setHistoryStatus(st);
      showToast("已停止同步，已拉取的 K 线已保存在本地库");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "取消同步失败");
    } finally {
      setHistorySyncBusy(false);
    }
  };

  const handleRunBacktest = async () => {
    const range = resolveBacktestTimestamps();
    if (!range) return;
    setBacktestLoading(true);
    setErrMsg(null);
    try {
      const res = await api.runQuantBacktest({
        strategy_type: strategyType,
        instrument_mode: instMode,
        symbols: selectedSymbols,
        interval,
        budget_usdt: Math.max(1, Number(budgetUsdt) || 10),
        leverage_mode: leverageMode,
        max_leverage: instMode === "spot" ? 1 : maxLeverage,
        risk_per_trade_pct: Math.max(0.5, Number(riskPerTradePct) || 3),
        max_daily_loss_pct: Math.max(1, Number(maxDailyLossPct) || 8),
        max_drawdown_pct: Math.max(2, Number(maxDrawdownPct) || 15),
        execution_mode: executionMode,
        include_funding: includeFunding,
        regime_filter: regimeFilter,
        start_time: range.startSec,
        end_time: range.endSec,
        params: buildParamsPayload(),
      });
      setBacktestRes(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "回测执行失败");
    } finally {
      setBacktestLoading(false);
    }
  };

  const handleRunWalkForward = async () => {
    const range = resolveBacktestTimestamps();
    if (!range) return;
    setWfLoading(true);
    setErrMsg(null);
    try {
      const res = await api.runQuantWalkForward({
        strategy_type: strategyType,
        instrument_mode: instMode,
        symbols: selectedSymbols,
        interval,
        budget_usdt: Math.max(1, Number(budgetUsdt) || 10),
        leverage_mode: leverageMode,
        max_leverage: instMode === "spot" ? 1 : maxLeverage,
        risk_per_trade_pct: Math.max(0.5, Number(riskPerTradePct) || 3),
        max_daily_loss_pct: Math.max(1, Number(maxDailyLossPct) || 8),
        max_drawdown_pct: Math.max(2, Number(maxDrawdownPct) || 15),
        execution_mode: executionMode,
        include_funding: includeFunding,
        regime_filter: regimeFilter,
        start_time: range.startSec,
        end_time: range.endSec,
        folds: 4,
        train_ratio: 0.7,
        params: buildParamsPayload(),
      });
      setWfRes(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "样本外滚动验证失败");
    } finally {
      setWfLoading(false);
    }
  };

  const handleCreateBot = async () => {
    setBusyAction("create_bot");
    setErrMsg(null);
    try {
      await api.createQuantBot({
        name: botName.trim() || "欧易量化机器人",
        env: botEnv,
        strategy_type: strategyType,
        instrument_mode: instMode,
        basket_id: basketId,
        symbols: selectedSymbols,
        interval,
        budget_usdt: Math.max(1, Number(budgetUsdt) || 10),
        leverage_mode: leverageMode,
        max_leverage: instMode === "spot" ? 1 : maxLeverage,
        risk_per_trade_pct: Math.max(0.5, Number(riskPerTradePct) || 3),
        max_daily_loss_pct: Math.max(1, Number(maxDailyLossPct) || 8),
        max_drawdown_pct: Math.max(2, Number(maxDrawdownPct) || 15),
        params: buildParamsPayload(),
        auto_start: autoStartOnCreate,
      });
      await loadDashboard(true);
      setTab("bots");
      showToast(autoStartOnCreate ? "机器人已创建并启动" : "机器人已保存到看板");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "创建机器人失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleBotAction = async (bot: QuantBot, act: "start" | "pause" | "close" | "delete") => {
    if (act === "close" && !window.confirm(`确认立即市价平掉「${bot.name}」的全部持仓？`)) return;
    if (act === "delete" && !window.confirm(`确认删除机器人「${bot.name}」及其本地记录？`)) return;
    setBusyAction(`${act}:${bot.id}`);
    setErrMsg(null);
    try {
      if (act === "start") await api.startQuantBot(bot.id);
      else if (act === "pause") await api.pauseQuantBot(bot.id);
      else if (act === "close") await api.closeQuantBotAll(bot.id);
      else await api.deleteQuantBot(bot.id);
      await loadDashboard(true);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEmergencyStop = async () => {
    if (!window.confirm("⚠️ 紧急确认：将立即市价平掉所有运行中机器人的持仓、停机锁死全部策略，并锁定实盘开关！确认执行？")) return;
    setBusyAction("emergency_stop");
    setErrMsg(null);
    try {
      const res = await api.emergencyStopQuant();
      await loadDashboard(true);
      showToast(`已紧急停机，共处理 ${res.stopped_count} 台机器人`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "紧急停机失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleEnv = async (target: QuantEnv) => {
    if (target === "live" && !cfg?.live_unlocked) {
      setUnlockPhrase("");
      setUnlockModalOpen(true);
      return;
    }
    setBusyAction("switch_env");
    try {
      await api.patchQuantConfig(target === "simulated" ? { lock_live: true } : { active_env: "live" });
      await loadDashboard(true);
      showToast(target === "simulated" ? "已切回模拟盘并锁定实盘安全锁" : "已切换为实盘展示环境");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "切换环境失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmLiveUnlock = async () => {
    setBusyAction("unlock_live");
    setErrMsg(null);
    try {
      await api.patchQuantConfig({ active_env: "live", unlock_confirm_phrase: unlockPhrase.trim() });
      setUnlockModalOpen(false);
      setBotEnv("live");
      await loadDashboard(true);
      showToast("实盘安全锁已解锁，请谨慎核对预算与风控红线");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "解锁失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveAndVerifyCred = async (env: QuantEnv) => {
    const form = env === "simulated" ? simKey : liveKey;
    setBusyAction(`cred:${env}`);
    setErrMsg(null);
    try {
      if (form.apiKey.trim() || form.secretKey.trim() || form.passphrase.trim()) {
        await api.saveQuantCredentials({
          env,
          api_key: form.apiKey.trim(),
          secret_key: form.secretKey.trim(),
          passphrase: form.passphrase.trim(),
        });
      }
      const status = await api.verifyQuantCredentials(env);
      if (env === "simulated") setSimKey({ apiKey: "", secretKey: "", passphrase: "" });
      else setLiveKey({ apiKey: "", secretKey: "", passphrase: "" });
      await loadDashboard(true);
      showToast(`${env === "simulated" ? "模拟盘" : "实盘"}连通测试成功，可用余额 ${status.last_balance_usdt ?? 0} USDT`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "密钥保存或连通测试失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleJumpBotToChart = (bot: QuantBot) => {
    const targetSym = Object.keys((bot.state?.positions as Record<string, unknown>) || {})[0] || bot.symbols[0];
    if (!targetSym) return;
    const markers: ScriptTradeMarker[] = orders
      .filter((o) => o.bot_id === bot.id && o.symbol === targetSym && o.status === "filled")
      .map((o) => ({
        time: o.created_at,
        position: o.side === "buy" ? ("belowBar" as const) : ("aboveBar" as const),
        shape: o.side === "buy" ? ("arrowUp" as const) : ("arrowDown" as const),
        color: o.side === "buy" ? "#26a69a" : "#ef5350",
        text: ACTION_LABEL[o.action] || o.action,
      }))
      .sort((a, b) => a.time - b.time);
    jumpToChartWithMarkers(targetSym, bot.interval as Interval, {
      name: `量化成交标记 (${bot.name})`,
      visible: true,
      plots: [],
      markers,
    });
  };

  const handleJumpBacktestToChart = () => {
    if (!backtestRes || !backtestRes.symbols.length) return;
    const sym = backtestRes.symbols[0];
    const markers: ScriptTradeMarker[] = [];
    for (const tr of backtestRes.trades.filter((t) => t.symbol === sym)) {
      markers.push({
        time: tr.entry_time,
        position: tr.side === "long" ? "belowBar" : "aboveBar",
        shape: tr.side === "long" ? "arrowUp" : "arrowDown",
        color: tr.side === "long" ? "#26a69a" : "#ef5350",
        text: tr.side === "long" ? `多 ${tr.leverage}x` : `空 ${tr.leverage}x`,
      });
      markers.push({
        time: tr.exit_time,
        position: tr.side === "long" ? "aboveBar" : "belowBar",
        shape: tr.side === "long" ? "arrowDown" : "arrowUp",
        color: tr.pnl_usdt >= 0 ? "#26a69a" : "#f59e0b",
        text: `${tr.pnl_usdt >= 0 ? "+" : ""}${tr.pnl_usdt.toFixed(2)}`,
      });
    }
    markers.sort((a, b) => a.time - b.time);
    jumpToChartWithMarkers(sym, backtestRes.interval as Interval, {
      name: `量化回测 (${STRATEGY_LABEL[backtestRes.strategy_type]})`,
      visible: true,
      plots: [],
      markers,
    });
  };

  const hasAnyVerified = Boolean(creds?.simulated?.verified || creds?.live?.verified);

  return (
    <div className="fixed inset-0 z-50 bg-[var(--tv-bg)] text-[var(--tv-text)] flex flex-col overflow-hidden select-none">
      {/* 顶部安全状态栏 */}
      <header className="shrink-0 border-b border-[var(--tv-border)] bg-[var(--tv-panel)] px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setQuantFullscreen(false)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-xs cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>返回看盘</span>
          </button>
          <div className="flex items-center gap-2">
            <Bot className="w-5 h-5 text-[var(--tv-accent)]" />
            <div>
              <div className="text-sm font-bold leading-tight">欧易全自动量化控制台</div>
              <div className="text-[10px] text-[var(--tv-text-muted)]">美股现货/永续 + 加密货币 · 7×24 自动巡检风控</div>
            </div>
          </div>

          <div className="hidden md:flex items-center gap-1 ml-2 p-0.5 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)] text-xs">
            <button
              type="button"
              onClick={() => void handleToggleEnv("simulated")}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-md cursor-pointer transition ${
                cfg?.active_env !== "live" ? "bg-[#26a69a] text-white font-semibold" : "text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>模拟盘演练（安全）</span>
            </button>
            <button
              type="button"
              onClick={() => void handleToggleEnv("live")}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-md cursor-pointer transition ${
                cfg?.active_env === "live" && cfg?.live_unlocked
                  ? "bg-[#ef5350] text-white font-semibold"
                  : "text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
              }`}
            >
              {cfg?.live_unlocked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>{cfg?.live_unlocked ? "实盘真金（已解锁）" : "切换到实盘"}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {macroShield && (
            <div
              data-testid="quant-macro-shield-pill"
              className={`hidden md:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border font-medium ${
                !macroShieldEnabled
                  ? "bg-[var(--tv-bg)] border-[var(--tv-border)] text-[var(--tv-text-muted)]"
                  : macroShield.regime === "OFFENSIVE"
                    ? "bg-[#26a69a]/12 border-[#26a69a]/40 text-[#26a69a]"
                    : macroShield.regime === "NEUTRAL"
                      ? "bg-[#f59e0b]/12 border-[#f59e0b]/40 text-[#f59e0b]"
                      : "bg-[#ef5350]/12 border-[#ef5350]/40 text-[#ef5350]"
              }`}
              title={macroShield.summary}
            >
              {macroShield.regime === "DEFENSIVE" ? <ShieldAlert className="w-3.5 h-3.5" /> : <ShieldCheck className="w-3.5 h-3.5" />}
              <span>{macroShieldEnabled ? `宏观护盾: ${macroShield.label} (${macroShield.score.toFixed(0)}分 · ${macroShield.size_multiplier}x)` : "宏观护盾已关闭"}</span>
            </div>
          )}
          <div className="hidden sm:flex items-center gap-3 px-3 py-1.5 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)]">
            <span className="flex items-center gap-1 text-[var(--tv-text-muted)]">
              <Wallet className="w-3.5 h-3.5 text-[var(--tv-accent)]" />
              <span>欧易可用:</span>
              <strong className="font-mono text-[var(--tv-text)]">
                {activeBalance !== null ? `${activeBalance.toFixed(2)} USDT` : "未测连通"}
              </strong>
            </span>
            <span className="h-3.5 w-px bg-[var(--tv-border)]" />
            <span className="text-[var(--tv-text-muted)]">
              机器人总净值:
              <strong className="ml-1 font-mono text-[var(--tv-text)]">{totalBotSummary.equity.toFixed(2)}</strong>
              <span className={`ml-1 font-mono ${totalBotSummary.pnl >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>
                ({totalBotSummary.pct >= 0 ? "+" : ""}{totalBotSummary.pct.toFixed(2)}%)
              </span>
            </span>
          </div>

          <button
            type="button"
            onClick={() => void loadDashboard(false)}
            className="p-2 rounded-lg border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] text-[var(--tv-text-muted)] cursor-pointer"
            title="刷新最新状态"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-[var(--tv-accent)]" : ""}`} />
          </button>

          <button
            type="button"
            disabled={busyAction === "emergency_stop"}
            onClick={() => void handleEmergencyStop()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#ef5350] hover:bg-[#e53935] text-white font-semibold shadow-sm cursor-pointer disabled:opacity-60"
          >
            <OctagonAlert className="w-4 h-4" />
            <span>一键全平 / 紧急停机</span>
          </button>
        </div>
      </header>

      {/* 二级分页栏 */}
      <nav className="shrink-0 border-b border-[var(--tv-border)] bg-[var(--tv-panel)]/70 px-3 sm:px-5 flex items-center gap-1 overflow-x-auto no-scrollbar text-xs">
        {([
          { id: "bots", icon: TrendingUp, label: `机器人看板 (${bots.length})` },
          { id: "workshop", icon: Wrench, label: "策略工坊 · 新建与回测" },
          { id: "orders", icon: Activity, label: `成交与风控日志 (${orders.length})` },
          { id: "settings", icon: KeyRound, label: "密钥与通知设置" },
        ] as const).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`flex items-center gap-1.5 px-3.5 py-2.5 border-b-2 shrink-0 cursor-pointer transition ${
              tab === item.id
                ? "border-[var(--tv-accent)] text-[var(--tv-accent)] font-semibold"
                : "border-transparent text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
            }`}
          >
            <item.icon className="w-3.5 h-3.5" />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      {/* 错误提示横条 */}
      {errMsg && (
        <div className="shrink-0 mx-4 mt-3 px-3.5 py-2 rounded-lg border border-[#ef5350]/40 bg-[#ef5350]/12 text-[#ef5350] text-xs flex items-center justify-between gap-2">
          <span className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 shrink-0" /><span>{errMsg}</span></span>
          <button type="button" onClick={() => setErrMsg(null)} className="p-0.5 cursor-pointer"><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      {/* 主体滚动区 */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-5 select-text">
        {/* ==================== TAB 1: 机器人看板 ==================== */}
        {tab === "bots" && (
          <div className="max-w-7xl mx-auto space-y-4">
            {!hasAnyVerified && (
              <div className="rounded-xl border border-[#2962ff]/40 bg-[#2962ff]/8 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="text-sm font-semibold text-[var(--tv-text)] flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-[var(--tv-accent)]" />
                    <span>新手三步极速上手（先跑模拟盘，零风险练手）</span>
                  </div>
                  <div className="text-xs text-[var(--tv-text-muted)] leading-relaxed">
                    ① 在欧易网页切换到「模拟交易」申请一组模拟盘 API Key（仅勾「读取+交易」，千万别勾提币） →
                    ② 点右侧按钮填好并测试连通 → ③ 去「策略工坊」用 10 美金跑一遍历史回测，再同时启动三套策略 PK！
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setTab("settings")}
                    className="px-3 py-1.5 rounded-lg bg-[var(--tv-accent)] text-white text-xs font-medium cursor-pointer"
                  >
                    去填模拟盘密钥
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("workshop")}
                    className="px-3 py-1.5 rounded-lg border border-[var(--tv-border)] bg-[var(--tv-panel)] text-xs cursor-pointer"
                  >
                    先试历史回测
                  </button>
                </div>
              </div>
            )}

            {bots.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--tv-border)] bg-[var(--tv-panel)]/50 p-10 text-center space-y-3">
                <Bot className="w-10 h-10 text-[var(--tv-text-muted)] mx-auto opacity-60" />
                <div className="text-sm font-medium">还没有创建量化机器人</div>
                <div className="text-xs text-[var(--tv-text-muted)]">
                  你可以去「策略工坊」选择顺势突破、自动网格或强弱轮动模板，给每台机器人配 10 USDT 预算同时对比效果。
                </div>
                <button
                  type="button"
                  onClick={() => setTab("workshop")}
                  className="px-4 py-2 rounded-lg bg-[var(--tv-accent)] text-white text-xs font-medium cursor-pointer"
                >
                  进入策略工坊创建第一台机器人
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {bots.map((bot) => {
                  const eq = Number(bot.state?.equity_usdt ?? bot.budget_usdt);
                  const pnl = eq - bot.budget_usdt;
                  const pct = bot.budget_usdt > 0 ? (pnl / bot.budget_usdt) * 100 : 0;
                  const positions = Object.entries((bot.state?.positions as Record<string, Record<string, unknown>>) || {});
                  const gridCountHolding = Object.keys((bot.state?.grid_lots as Record<string, unknown>) || {}).length;
                  const statusBadge =
                    bot.status === "running"
                      ? { txt: "运行中", cls: "bg-[#26a69a]/20 text-[#26a69a]" }
                      : bot.status === "halted"
                        ? { txt: "风控熔断", cls: "bg-[#ef5350]/20 text-[#ef5350]" }
                        : { txt: "已暂停", cls: "bg-[var(--tv-bg)] text-[var(--tv-text-muted)]" };

                  return (
                    <div key={bot.id} className="rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 flex flex-col gap-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${bot.env === "live" ? "bg-[#ef5350]/20 text-[#ef5350]" : "bg-[#26a69a]/20 text-[#26a69a]"}`}>
                              {bot.env === "live" ? "实盘" : "模拟盘"}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${statusBadge.cls}`}>
                              {statusBadge.txt}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--tv-bg)] border border-[var(--tv-border)]">
                              {STRATEGY_LABEL[bot.strategy_type]}
                            </span>
                          </div>
                          <h3 className="mt-1.5 text-sm font-bold truncate">{bot.name}</h3>
                          <div className="text-[11px] text-[var(--tv-text-muted)] truncate">
                            {bot.interval} · {bot.instrument_mode === "swap" ? `永续逐仓(≤${bot.max_leverage}x)` : "现货零杠杆"} · {bot.symbols.join(", ")}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-base font-mono font-bold">{eq.toFixed(2)} <span className="text-[10px] font-normal text-[var(--tv-text-muted)]">USDT</span></div>
                          <div className={`text-xs font-mono font-medium ${pnl >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>
                            {pnl >= 0 ? "+" : ""}{pnl.toFixed(2)} ({pct >= 0 ? "+" : ""}{pct.toFixed(2)}%)
                          </div>
                        </div>
                      </div>

                      <div className="rounded-lg bg-[var(--tv-bg)]/60 border border-[var(--tv-border)]/60 px-2 py-1">
                        <MiniEquitySparkline points={bot.equity_curve} base={bot.budget_usdt} />
                      </div>

                      <div className="text-[11px] space-y-1">
                        <div className="flex justify-between text-[var(--tv-text-muted)]">
                          <span>预算本金: {bot.budget_usdt.toFixed(2)} USDT</span>
                          <span>风控: 日亏{bot.max_daily_loss_pct}% / 回撤{bot.max_drawdown_pct}%</span>
                        </div>
                        {positions.length > 0 ? (
                          <div className="space-y-1 pt-1">
                            {positions.map(([sym, pos]) => (
                              <div key={sym} className="px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] flex items-center justify-between text-[11px]">
                                <span className="font-mono font-medium">
                                  {sym} <span className={pos.side === "long" ? "text-[#26a69a]" : "text-[#ef5350]"}>{pos.side === "long" ? "多" : "空"} {String(pos.leverage ?? 1)}x</span>
                                </span>
                                <span className="font-mono text-[var(--tv-text-muted)]">
                                  均价 {formatPrice(Number(pos.entry_px ?? 0))} · 止损 {pos.stop_loss ? formatPrice(Number(pos.stop_loss)) : "--"}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : gridCountHolding > 0 ? (
                          <div className="px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[11px] text-[var(--tv-text-muted)]">
                            当前网格已低吸持有 <strong className="text-[var(--tv-text)]">{gridCountHolding}</strong> 格现货筹码，等待涨破格线止盈
                          </div>
                        ) : (
                          <div className="text-[var(--tv-text-muted)] truncate">
                            状态备注：{bot.halt_reason || String(bot.state?.last_note || "空仓待机中")}
                          </div>
                        )}
                      </div>

                      <div className="pt-2 border-t border-[var(--tv-border)] flex flex-wrap items-center justify-between gap-1.5 text-xs">
                        <div className="flex items-center gap-1.5">
                          {bot.status === "running" ? (
                            <button
                              type="button"
                              disabled={busyAction === `pause:${bot.id}`}
                              onClick={() => void handleBotAction(bot, "pause")}
                              className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#f59e0b]/18 text-[#f59e0b] hover:bg-[#f59e0b]/28 cursor-pointer"
                            >
                              <Pause className="w-3.5 h-3.5" /><span>暂停</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busyAction === `start:${bot.id}`}
                              onClick={() => void handleBotAction(bot, "start")}
                              className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#26a69a] text-white hover:opacity-90 cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5" /><span>启动</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyAction === `close:${bot.id}`}
                            onClick={() => void handleBotAction(bot, "close")}
                            className="px-2.5 py-1 rounded border border-[#ef5350]/40 text-[#ef5350] hover:bg-[#ef5350]/12 cursor-pointer"
                          >
                            平仓
                          </button>
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleJumpBotToChart(bot)}
                            className="flex items-center gap-1 px-2 py-1 rounded border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[11px] cursor-pointer"
                            title="跳到 K 线图查看实时走势与买卖点"
                          >
                            <ExternalLink className="w-3 h-3" /><span>看 K 线</span>
                          </button>
                          {bot.status !== "running" && (
                            <button
                              type="button"
                              disabled={busyAction === `delete:${bot.id}`}
                              onClick={() => void handleBotAction(bot, "delete")}
                              className="p-1.5 rounded text-[var(--tv-text-muted)] hover:text-[#ef5350] cursor-pointer"
                              title="删除机器人"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ==================== TAB 2: 策略工坊 ==================== */}
        {tab === "workshop" && (
          <div className="max-w-7xl mx-auto space-y-5">
            {/* Step 1: 选策略卡片 */}
            <section className="space-y-2">
              <div className="text-xs font-semibold text-[var(--tv-text-muted)]">第一步：选择免代码策略模板（可分别建机器人同时运行 PK）</div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {STRATEGY_CARDS.map((card) => {
                  const active = strategyType === card.id;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      onClick={() => selectStrategyPreset(card)}
                      className={`text-left rounded-xl border p-3.5 cursor-pointer transition ${
                        active
                          ? "border-[var(--tv-accent)] bg-[#2962ff]/10 shadow-sm"
                          : "border-[var(--tv-border)] bg-[var(--tv-panel)] hover:border-[var(--tv-accent)]/50"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-sm">{card.title}</span>
                        <span className="px-2 py-0.5 rounded-full bg-[var(--tv-bg)] border border-[var(--tv-border)] text-[10px] text-[var(--tv-accent)] shrink-0">
                          {card.badge}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#26a69a] mt-1">{card.subtitle}</div>
                      <p className="text-[11px] text-[var(--tv-text-muted)] mt-2 leading-relaxed">{card.desc}</p>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Step 2 & 3: 参数与标的包配置 */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* 左侧：参数设置 */}
              <div className="lg:col-span-5 rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-3.5 text-xs">
                <div className="font-bold text-sm">第二步：设置资金、动态杠杆与风控红线</div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[11px] text-[var(--tv-text-muted)]">机器人名称</label>
                    <input
                      value={botName}
                      onChange={(e) => setBotName(e.target.value)}
                      className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] outline-none focus:border-[var(--tv-accent)]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-[var(--tv-text-muted)]">运行环境</label>
                    <div className="mt-1 grid grid-cols-2 gap-1 p-0.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)]">
                      <button
                        type="button"
                        onClick={() => setBotEnv("simulated")}
                        className={`py-1 rounded cursor-pointer ${botEnv === "simulated" ? "bg-[#26a69a] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}
                      >
                        模拟盘
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!cfg?.live_unlocked) {
                            setUnlockPhrase("");
                            setUnlockModalOpen(true);
                          } else {
                            setBotEnv("live");
                          }
                        }}
                        className={`py-1 rounded cursor-pointer ${botEnv === "live" ? "bg-[#ef5350] text-white font-medium" : "text-[var(--tv-text-muted)]"}`}
                      >
                        实盘
                      </button>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  <div>
                    <label className="text-[11px] text-[var(--tv-text-muted)]">分配预算 (USDT)</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={budgetUsdt}
                      onChange={(e) => setBudgetUsdt(e.target.value)}
                      className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-[var(--tv-text-muted)]">交易品种类型</label>
                    <select
                      value={instMode}
                      onChange={(e) => {
                        const next = e.target.value as QuantInstrumentMode;
                        setInstMode(next);
                        applyBasket(basketId, next);
                      }}
                      className="mt-1 w-full px-2 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] outline-none"
                    >
                      <option value="swap">永续合约 (可做空)</option>
                      <option value="spot">现货 (零杠杆不爆仓)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-[var(--tv-text-muted)]">K 线周期</label>
                    <select
                      value={interval}
                      onChange={(e) => setInterval(e.target.value as Interval)}
                      className="mt-1 w-full px-2 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] outline-none"
                    >
                      <option value="5m">5 分钟</option>
                      <option value="15m">15 分钟 (推荐)</option>
                      <option value="1h">1 小时 (推荐)</option>
                      <option value="4h">4 小时</option>
                      <option value="1d">日线</option>
                    </select>
                  </div>
                </div>

                {instMode === "swap" && (
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)]/60 p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">动态杠杆模式（强制逐仓）</span>
                      <span className="font-mono text-[var(--tv-accent)] font-bold">最高允许 {maxLeverage}x</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => setLeverageMode("volatility_target")}
                        className={`p-2 rounded border text-left cursor-pointer ${
                          leverageMode === "volatility_target" ? "border-[var(--tv-accent)] bg-[#2962ff]/12" : "border-[var(--tv-border)]"
                        }`}
                      >
                        <div className="font-semibold">波动率稳健反推 (默认)</div>
                        <div className="text-[10px] text-[var(--tv-text-muted)]">窄止损自动配高倍，震荡大自动降倍保本金</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setLeverageMode("signal_strength")}
                        className={`p-2 rounded border text-left cursor-pointer ${
                          leverageMode === "signal_strength" ? "border-[var(--tv-accent)] bg-[#2962ff]/12" : "border-[var(--tv-border)]"
                        }`}
                      >
                        <div className="font-semibold">强信号激进放大</div>
                        <div className="text-[10px] text-[var(--tv-text-muted)]">均线与量能强共振突破时自动拉高杠杆猛攻</div>
                      </button>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={50}
                      value={maxLeverage}
                      onChange={(e) => setMaxLeverage(Number(e.target.value))}
                      className="w-full accent-[#2962ff]"
                    />
                    <div className="flex justify-between text-[10px] text-[var(--tv-text-muted)]">
                      <span>1x 保守</span>
                      <span>10x</span>
                      <span>25x</span>
                      <span>50x 极速（自动按欧易单品种封顶）</span>
                    </div>
                  </div>
                )}

                {strategyType === "spot_grid" && (
                  <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)]/60 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">自动网格区间设置（留空自动算）</span>
                      <button
                        type="button"
                        disabled={busyAction === "grid_rec"}
                        onClick={() => void handleRecommendGrid()}
                        className="px-2 py-1 rounded bg-[var(--tv-accent)]/20 text-[var(--tv-accent)] hover:bg-[var(--tv-accent)]/30 text-[11px] cursor-pointer"
                      >
                        {busyAction === "grid_rec" ? "计算中..." : "一键智能推荐区间"}
                      </button>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <label className="text-[10px] text-[var(--tv-text-muted)]">下限价格</label>
                        <input value={gridLower} onChange={(e) => setGridLower(e.target.value)} placeholder="自动" className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] font-mono" />
                      </div>
                      <div>
                        <label className="text-[10px] text-[var(--tv-text-muted)]">上限价格</label>
                        <input value={gridUpper} onChange={(e) => setGridUpper(e.target.value)} placeholder="自动" className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] font-mono" />
                      </div>
                      <div>
                        <label className="text-[10px] text-[var(--tv-text-muted)]">网格数量</label>
                        <input type="number" min={3} max={30} value={gridCount} onChange={(e) => setGridCount(e.target.value)} className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] font-mono" />
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="text-[10px] text-[var(--tv-text-muted)]">单笔风险 (%)</label>
                    <input type="number" step="0.5" value={riskPerTradePct} onChange={(e) => setRiskPerTradePct(e.target.value)} className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono" />
                  </div>
                  <div>
                    <label className="text-[10px] text-[var(--tv-text-muted)]">单日亏损红线 (%)</label>
                    <input type="number" step="1" value={maxDailyLossPct} onChange={(e) => setMaxDailyLossPct(e.target.value)} className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono" />
                  </div>
                  <div>
                    <label className="text-[10px] text-[var(--tv-text-muted)]">最大回撤熔断 (%)</label>
                    <input type="number" step="1" value={maxDrawdownPct} onChange={(e) => setMaxDrawdownPct(e.target.value)} className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono" />
                  </div>
                </div>

                <div className="text-[11px] text-[var(--tv-text-muted)] bg-[var(--tv-bg)]/50 px-2.5 py-2 rounded border border-[var(--tv-border)]/70">
                  风控保护说明：{instMode === "swap" ? "永续合约触及亏损红线将立即自动全平并停机防爆仓。" : "无杠杆现货触及亏损红线将只停新买单、保留已有现货绝不割地板价。"}
                </div>

                {/* 专业量化执行与风控选项 */}
                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)]/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">专业机构级增强选项（回测/实盘同步生效）</span>
                    <div className="flex items-center gap-1 p-0.5 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] text-[10px]">
                      <button
                        type="button"
                        onClick={() => setExecutionMode("maker_limit")}
                        className={`px-2 py-0.5 rounded cursor-pointer ${executionMode === "maker_limit" ? "bg-[#26a69a] text-white font-semibold" : "text-[var(--tv-text-muted)]"}`}
                      >
                        Maker 限价 (0.02%低费)
                      </button>
                      <button
                        type="button"
                        onClick={() => setExecutionMode("taker_market")}
                        className={`px-2 py-0.5 rounded cursor-pointer ${executionMode === "taker_market" ? "bg-[var(--tv-accent)] text-white font-semibold" : "text-[var(--tv-text-muted)]"}`}
                      >
                        Taker 市价成交
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-4 text-[11px]">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={includeFunding} onChange={(e) => setIncludeFunding(e.target.checked)} />
                      <span>永续 8h 资金费率模拟</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={regimeFilter} onChange={(e) => setRegimeFilter(e.target.checked)} />
                      <span>行情状态机防单边保护 (ADX+EMA)</span>
                    </label>
                  </div>
                </div>

                {/* 回测时间段与海量本地历史仓设置 */}
                <div className="rounded-lg border border-[var(--tv-border)] bg-[var(--tv-bg)]/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">回测时间段（支持 5m 周期 1年~10年本地仓）</span>
                    <div className="flex flex-wrap items-center gap-1">
                      {([
                        { id: "7d", label: "近 7 天" },
                        { id: "30d", label: "近 30 天" },
                        { id: "90d", label: "近 90 天" },
                        { id: "1y", label: "近 1 年" },
                        { id: "3y", label: "近 3 年" },
                        { id: "10y", label: "近 10 年" },
                      ] as const).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleSelectBacktestPreset(item.id)}
                          className={`px-2 py-0.5 rounded text-[10px] border cursor-pointer transition ${
                            backtestPreset === item.id
                              ? "border-[var(--tv-accent)] bg-[#2962ff]/15 text-[var(--tv-accent)] font-semibold"
                              : "border-[var(--tv-border)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
                          }`}
                        >
                          {item.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setBacktestPreset("custom")}
                        className={`px-2 py-0.5 rounded text-[10px] border cursor-pointer transition ${
                          backtestPreset === "custom"
                            ? "border-[var(--tv-accent)] bg-[#2962ff]/15 text-[var(--tv-accent)] font-semibold"
                            : "border-[var(--tv-border)] text-[var(--tv-text-muted)] hover:text-[var(--tv-text)]"
                        }`}
                      >
                        自定义
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-[var(--tv-text-muted)]">开始日期</label>
                      <input
                        type="date"
                        max={toLocalDateInputValue(new Date())}
                        value={backtestStartDate}
                        onChange={(e) => {
                          setBacktestStartDate(e.target.value);
                          setBacktestPreset("custom");
                        }}
                        className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] font-mono text-[11px] outline-none focus:border-[var(--tv-accent)]"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-[var(--tv-text-muted)]">结束日期</label>
                      <input
                        type="date"
                        max={toLocalDateInputValue(new Date())}
                        value={backtestEndDate}
                        onChange={(e) => {
                          setBacktestEndDate(e.target.value);
                          setBacktestPreset("custom");
                        }}
                        className="mt-0.5 w-full px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] font-mono text-[11px] outline-none focus:border-[var(--tv-accent)]"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--tv-text-muted)]">
                    <span>
                      预计约 <strong className="font-mono text-[var(--tv-text)]">{estimatedBacktestBars.toLocaleString("zh-CN")}</strong> 根 {interval} K线
                      {estimatedBacktestBars > 3500 ? " · 超 3500 根需先同步入本地仓" : " · 可直接秒拉回测"}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {historyStatus?.status === "running" ? (
                        <button
                          type="button"
                          disabled={historySyncBusy}
                          onClick={() => void handleCancelHistorySync()}
                          className="px-2 py-1 rounded border border-[#f59e0b]/50 text-[#f59e0b] hover:bg-[#f59e0b]/10 cursor-pointer"
                        >
                          暂停同步 (断点续传)
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={historySyncBusy}
                          onClick={() => void handleSyncHistory()}
                          className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--tv-panel)] border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[var(--tv-text)] cursor-pointer"
                        >
                          <Database className="w-3 h-3 text-[var(--tv-accent)]" />
                          <span>后台同步所选区间数据</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {historyStatus && (historyStatus.status === "running" || historyStatus.message || historyStatus.coverage.length > 0) && (
                    <div className="rounded bg-[var(--tv-panel)]/80 border border-[var(--tv-border)]/70 p-2 space-y-1.5 text-[10px]">
                      {historyStatus.status === "running" && (
                        <div className="space-y-1">
                          <div className="flex justify-between text-[var(--tv-accent)] font-medium">
                            <span>{historyStatus.message || "正在同步历史数据..."}</span>
                            <span className="font-mono">{historyStatus.progress_pct.toFixed(1)}%</span>
                          </div>
                          <div className="w-full h-1.5 rounded bg-[var(--tv-bg)] overflow-hidden">
                            <div className="h-full bg-[var(--tv-accent)] transition-all" style={{ width: `${Math.min(100, historyStatus.progress_pct)}%` }} />
                          </div>
                        </div>
                      )}
                      {historyStatus.status !== "running" && historyStatus.message && (
                        <div className={historyStatus.status === "error" ? "text-[#ef5350]" : "text-[#26a69a]"}>
                          {historyStatus.message}
                        </div>
                      )}
                      {historyStatus.coverage.length > 0 && (
                        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[var(--tv-text-muted)]">
                          {historyStatus.coverage.slice(0, 4).map((cov) => (
                            <span key={cov.symbol} className="font-mono">
                              {cov.symbol}: <strong className="text-[var(--tv-text)]">{cov.bar_count.toLocaleString("zh-CN")}</strong> 根
                              {cov.min_ts && cov.max_ts ? ` (${formatUnixTime(cov.min_ts, timezone).split(" ")[0]}~${formatUnixTime(cov.max_ts, timezone).split(" ")[0]})` : " (未同步)"}
                              {cov.funding_count > 0 ? ` · 费率${cov.funding_count}条` : ""}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                    <input type="checkbox" checked={autoStartOnCreate} onChange={(e) => setAutoStartOnCreate(e.target.checked)} />
                    <span>创建后立即启动运行</span>
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={backtestLoading}
                      onClick={() => void handleRunBacktest()}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[var(--tv-accent)] text-[var(--tv-accent)] hover:bg-[#2962ff]/10 font-medium cursor-pointer disabled:opacity-50"
                    >
                      <FlaskConical className="w-3.5 h-3.5" />
                      <span>{backtestLoading ? "正在极速计算..." : `先用 ${budgetUsdt || 10} 美金回测`}</span>
                    </button>
                    <button
                      type="button"
                      disabled={wfLoading}
                      onClick={() => void handleRunWalkForward()}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#26a69a] text-[#26a69a] hover:bg-[#26a69a]/10 font-medium cursor-pointer disabled:opacity-50"
                      title="自动切分多折样本内寻优+样本外盲测，检测策略是否过拟合"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>{wfLoading ? "滚动验证中..." : "样本外防过拟合验证"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyAction === "create_bot"}
                      onClick={() => void handleCreateBot()}
                      className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[var(--tv-accent)] text-white font-semibold hover:opacity-90 cursor-pointer disabled:opacity-50"
                    >
                      <Coins className="w-3.5 h-3.5" />
                      <span>保存并创建机器人</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* 右侧：一键标的包 + 实时门槛勾选器 */}
              <div className="lg:col-span-7 rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 flex flex-col gap-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-sm">第三步：一键套用标的包或自由增删（已选 {selectedSymbols.length} 个）</div>
                  <span className="text-[11px] text-[var(--tv-text-muted)]">
                    {instLoading ? "正在同步欧易实时门槛..." : `已显示${botEnv === "simulated" ? "模拟盘" : "实盘"}可交易${instMode === "swap" ? "永续" : "现货"}清单`}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {baskets.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => applyBasket(b.id, instMode)}
                      className={`p-2.5 rounded-lg border text-left cursor-pointer transition ${
                        basketId === b.id ? "border-[var(--tv-accent)] bg-[#2962ff]/10" : "border-[var(--tv-border)] bg-[var(--tv-bg)] hover:border-[var(--tv-accent)]/50"
                      }`}
                    >
                      <div className="font-semibold">{b.name}</div>
                      <div className="text-[10px] text-[var(--tv-text-muted)] mt-0.5 line-clamp-2">{b.description}</div>
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {selectedSymbols.map((sym) => (
                    <span key={sym} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--tv-accent)]/15 text-[var(--tv-accent)] font-mono text-[11px]">
                      <span>{sym}</span>
                      <button type="button" onClick={() => toggleSymbol(sym)} className="hover:text-[#ef5350] cursor-pointer"><X className="w-3 h-3" /></button>
                    </span>
                  ))}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-72 overflow-y-auto pr-1">
                  {filteredInstruments.map((rule) => {
                    const checked = selectedSymbols.includes(rule.inst_id);
                    const budgetNum = Math.max(1, Number(budgetUsdt) || 10);
                    const maxNotional = budgetNum * (rule.inst_type === "SWAP" ? Math.min(maxLeverage, rule.max_lever) : 1);
                    const overBudget = rule.min_notional_usdt !== null && rule.min_notional_usdt > maxNotional;
                    return (
                      <button
                        key={rule.inst_id}
                        type="button"
                        onClick={() => toggleSymbol(rule.inst_id)}
                        className={`p-2 rounded-lg border text-left cursor-pointer transition ${
                          checked ? "border-[var(--tv-accent)] bg-[#2962ff]/12" : "border-[var(--tv-border)] bg-[var(--tv-bg)]/60 hover:bg-[var(--tv-panel-hover)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono font-semibold truncate">{rule.inst_id}</span>
                          {rule.inst_type === "SWAP" && <span className="text-[10px] text-[var(--tv-text-muted)]">≤{rule.max_lever}x</span>}
                        </div>
                        <div className="text-[10px] text-[var(--tv-text-muted)] truncate mt-0.5">{rule.display_name}</div>
                        <div className="flex items-center justify-between mt-1 text-[10px] font-mono">
                          <span>{rule.last_price ? `$${formatPrice(rule.last_price)}` : "--"}</span>
                          <span className={overBudget ? "text-[#f59e0b]" : "text-[#26a69a]"}>
                            门槛 {rule.min_notional_usdt !== null ? `${rule.min_notional_usdt.toFixed(2)}U` : "--"}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* 样本外滚动验证报告面板 */}
            {wfRes && (
              <div className="rounded-xl border border-[#26a69a]/40 bg-[var(--tv-panel)] p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-sm flex items-center gap-2">
                      <span>Walk-Forward 样本外滚动防过拟合报告 · {STRATEGY_LABEL[wfRes.strategy_type]}</span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        wfRes.overfit_risk === "low"
                          ? "bg-[#26a69a]/20 text-[#26a69a]"
                          : wfRes.overfit_risk === "medium"
                            ? "bg-[#f59e0b]/20 text-[#f59e0b]"
                            : "bg-[#ef5350]/20 text-[#ef5350]"
                      }`}>
                        过拟合风险：{wfRes.overfit_risk === "low" ? "低（稳健）" : wfRes.overfit_risk === "medium" ? "中（需观察）" : "高（谨慎）"}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--tv-text-muted)] mt-0.5">{wfRes.summary}</div>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--tv-text-muted)]">
                    共 {(wfRes.bar_count ?? 0).toLocaleString("zh-CN")} 根 {wfRes.interval} · {wfRes.folds.length} 折盲测
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  {[
                    { k: "样本外复利总收益", v: `${wfRes.oos_metrics.total_return_pct >= 0 ? "+" : ""}${wfRes.oos_metrics.total_return_pct.toFixed(2)}%`, cls: wfRes.oos_metrics.total_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]" },
                    { k: "样本外平均收益", v: `${wfRes.avg_out_sample_return_pct >= 0 ? "+" : ""}${wfRes.avg_out_sample_return_pct.toFixed(2)}%`, cls: "" },
                    { k: "样本内平均收益", v: `${wfRes.avg_in_sample_return_pct >= 0 ? "+" : ""}${wfRes.avg_in_sample_return_pct.toFixed(2)}%`, cls: "" },
                    { k: "WFE 效率比", v: wfRes.wfe_ratio.toFixed(2), cls: wfRes.wfe_ratio >= 0.5 ? "text-[#26a69a]" : "text-[#f59e0b]" },
                    { k: "样本外最大回撤", v: `-${wfRes.oos_metrics.max_drawdown_pct.toFixed(2)}%`, cls: "text-[#ef5350]" },
                  ].map((item) => (
                    <div key={item.k} className="p-2 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)]">
                      <div className="text-[10px] text-[var(--tv-text-muted)]">{item.k}</div>
                      <div className={`text-sm font-mono font-bold mt-0.5 ${item.cls}`}>{item.v}</div>
                    </div>
                  ))}
                </div>

                <OverfitGateBanner gate={wfRes.oos_metrics.overfit_gate} />

                <div className="rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)] p-2">
                  <MiniEquitySparkline points={wfRes.oos_equity_curve} base={wfRes.budget_usdt} />
                </div>

                <div className="overflow-x-auto border border-[var(--tv-border)] rounded-lg">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-[var(--tv-bg)] text-[var(--tv-text-muted)]">
                      <tr>
                        <th className="p-2">折数</th>
                        <th className="p-2">样本内训练区间</th>
                        <th className="p-2">样本外盲测区间</th>
                        <th className="p-2">样本内最优参数</th>
                        <th className="p-2">样本内收益</th>
                        <th className="p-2">样本外收益</th>
                        <th className="p-2">样本外回撤 / 笔数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {wfRes.folds.map((f) => (
                        <tr key={f.fold_index} className="border-t border-[var(--tv-border)]/60">
                          <td className="p-2 font-mono font-semibold">第 {f.fold_index} 折</td>
                          <td className="p-2 font-mono text-[var(--tv-text-muted)]">{formatUnixTime(f.train_start, timezone).split(" ")[0]} ~ {formatUnixTime(f.train_end, timezone).split(" ")[0]}</td>
                          <td className="p-2 font-mono text-[var(--tv-text-muted)]">{formatUnixTime(f.test_start, timezone).split(" ")[0]} ~ {formatUnixTime(f.test_end, timezone).split(" ")[0]}</td>
                          <td className="p-2 font-mono text-[10px] text-[var(--tv-text-muted)] max-w-xs truncate">{JSON.stringify(f.best_params)}</td>
                          <td className={`p-2 font-mono ${f.in_sample_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{f.in_sample_return_pct >= 0 ? "+" : ""}{f.in_sample_return_pct.toFixed(2)}%</td>
                          <td className={`p-2 font-mono font-semibold ${f.out_sample_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{f.out_sample_return_pct >= 0 ? "+" : ""}{f.out_sample_return_pct.toFixed(2)}%</td>
                          <td className="p-2 font-mono">-{f.out_sample_max_dd_pct.toFixed(2)}% / {f.out_sample_trades} 笔</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 回测结果面板 */}
            {backtestRes && (
              <div className="rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-sm">
                      真实历史 K 线回测成绩单 · {STRATEGY_LABEL[backtestRes.strategy_type]}（初始本金 {backtestRes.budget_usdt} USDT · 含真实手续费与滑点）
                    </div>
                    {backtestRes.start_time && backtestRes.end_time && (
                      <div className="text-[11px] text-[var(--tv-text-muted)] mt-0.5">
                        实际回测区间：{formatUnixTime(backtestRes.start_time, timezone)} ~ {formatUnixTime(backtestRes.end_time, timezone)} · 共 {(backtestRes.bar_count ?? 0).toLocaleString("zh-CN")} 根 {backtestRes.interval} K线
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleJumpBacktestToChart}
                    className="flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--tv-accent)] text-[var(--tv-accent)] hover:bg-[#2962ff]/10 cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>把买卖点画到 K 线图上查看</span>
                  </button>
                </div>

                {backtestRes.warnings.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-[#f59e0b]/12 border border-[#f59e0b]/35 text-[#f59e0b] space-y-1">
                    {backtestRes.warnings.map((w, idx) => (
                      <div key={idx}>• {w}</div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
                  {[
                    { k: "总收益率", v: `${backtestRes.metrics.total_return_pct >= 0 ? "+" : ""}${backtestRes.metrics.total_return_pct.toFixed(2)}%`, cls: backtestRes.metrics.total_return_pct >= 0 ? "text-[#26a69a]" : "text-[#ef5350]" },
                    { k: "期末净值", v: `${backtestRes.metrics.final_equity.toFixed(2)} U`, cls: "text-[var(--tv-accent)]" },
                    { k: "胜率", v: `${backtestRes.metrics.win_rate_pct.toFixed(1)}%`, cls: "" },
                    { k: "盈亏比", v: backtestRes.metrics.profit_factor.toFixed(2), cls: "" },
                    { k: "最大回撤", v: `-${backtestRes.metrics.max_drawdown_pct.toFixed(2)}%`, cls: "text-[#ef5350]" },
                    { k: "夏普比率", v: backtestRes.metrics.sharpe_ratio.toFixed(2), cls: "" },
                    { k: "年化参考", v: `${backtestRes.metrics.annual_return_pct.toFixed(1)}%`, cls: "" },
                    { k: "成交笔数", v: String(backtestRes.metrics.total_trades), cls: "" },
                    { k: "撮合模式", v: backtestRes.execution_mode === "maker_limit" ? "Maker 限价" : "Taker 市价", cls: "" },
                    { k: "累计手续费", v: `-${(backtestRes.total_fee_usdt ?? 0).toFixed(4)} U`, cls: "text-[#f59e0b]" },
                    { k: "8h资金费率净值", v: `${(backtestRes.total_funding_usdt ?? 0) >= 0 ? "+" : ""}${(backtestRes.total_funding_usdt ?? 0).toFixed(4)} U`, cls: (backtestRes.total_funding_usdt ?? 0) >= 0 ? "text-[#26a69a]" : "text-[#ef5350]" },
                    { k: "状态机拦截", v: `${backtestRes.regime_skips ?? 0} 次`, cls: "" },
                  ].map((item) => (
                    <div key={item.k} className="p-2 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)]">
                      <div className="text-[10px] text-[var(--tv-text-muted)]">{item.k}</div>
                      <div className={`text-sm font-mono font-bold mt-0.5 ${item.cls}`}>{item.v}</div>
                    </div>
                  ))}
                </div>

                <OverfitGateBanner gate={backtestRes.metrics.overfit_gate} />

                <div className="rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)] p-2">
                  <MiniEquitySparkline points={backtestRes.equity_curve} base={backtestRes.budget_usdt} />
                </div>

                {backtestRes.trades.length > 0 && (
                  <div className="max-h-52 overflow-y-auto border border-[var(--tv-border)] rounded-lg">
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead className="bg-[var(--tv-bg)] text-[var(--tv-text-muted)] sticky top-0">
                        <tr>
                          <th className="p-2">标的</th>
                          <th className="p-2">开仓时间</th>
                          <th className="p-2">平仓时间</th>
                          <th className="p-2">方向/杠杆</th>
                          <th className="p-2">开仓价</th>
                          <th className="p-2">平仓价</th>
                          <th className="p-2">手续费</th>
                          <th className="p-2">资金费率</th>
                          <th className="p-2">净盈亏</th>
                          <th className="p-2">平仓原因</th>
                        </tr>
                      </thead>
                      <tbody>
                        {backtestRes.trades.slice(-20).reverse().map((tr, i) => (
                          <tr key={i} className="border-t border-[var(--tv-border)]/60">
                            <td className="p-2 font-mono font-medium">{tr.symbol}</td>
                            <td className="p-2 font-mono text-[var(--tv-text-muted)] whitespace-nowrap">{formatUnixTime(tr.entry_time, timezone, true, true)}</td>
                            <td className="p-2 font-mono text-[var(--tv-text-muted)] whitespace-nowrap">{formatUnixTime(tr.exit_time, timezone, true, true)}</td>
                            <td className={`p-2 ${tr.side === "long" ? "text-[#26a69a]" : "text-[#ef5350]"}`}>{tr.side === "long" ? "做多" : "做空"} {tr.leverage}x</td>
                            <td className="p-2 font-mono">{formatPrice(tr.entry_price)}</td>
                            <td className="p-2 font-mono">{formatPrice(tr.exit_price)}</td>
                            <td className="p-2 font-mono text-[var(--tv-text-muted)]">{tr.fee_usdt.toFixed(4)}</td>
                            <td className={`p-2 font-mono ${(tr.funding_usdt ?? 0) >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>
                              {(tr.funding_usdt ?? 0) >= 0 ? "+" : ""}{(tr.funding_usdt ?? 0).toFixed(4)}
                            </td>
                            <td className={`p-2 font-mono font-medium ${tr.pnl_usdt >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>
                              {tr.pnl_usdt >= 0 ? "+" : ""}{tr.pnl_usdt.toFixed(3)} ({tr.return_pct >= 0 ? "+" : ""}{tr.return_pct.toFixed(1)}%)
                            </td>
                            <td className="p-2 text-[var(--tv-text-muted)]">{tr.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ==================== TAB 3: 成交与风控日志 ==================== */}
        {tab === "orders" && (
          <div className="max-w-7xl mx-auto rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] overflow-hidden text-xs">
            {orders.length === 0 ? (
              <div className="p-10 text-center text-[var(--tv-text-muted)]">暂无自动交易委托记录</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="bg-[var(--tv-bg)] text-[var(--tv-text-muted)]">
                    <tr>
                      <th className="p-2.5">时间</th>
                      <th className="p-2.5">环境</th>
                      <th className="p-2.5">标的</th>
                      <th className="p-2.5">动作</th>
                      <th className="p-2.5">数量 / 杠杆</th>
                      <th className="p-2.5">成交均价</th>
                      <th className="p-2.5">盈亏 (USDT)</th>
                      <th className="p-2.5">欧易单号</th>
                      <th className="p-2.5">状态 / 详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((o) => (
                      <tr key={o.id} className="border-t border-[var(--tv-border)]/60 hover:bg-[var(--tv-panel-hover)]/40">
                        <td className="p-2.5 font-mono text-[var(--tv-text-muted)] whitespace-nowrap">{formatUnixTime(o.created_at, timezone)}</td>
                        <td className="p-2.5">{o.env === "live" ? <span className="text-[#ef5350] font-medium">实盘</span> : <span className="text-[#26a69a]">模拟</span>}</td>
                        <td className="p-2.5 font-mono font-medium">{o.symbol}</td>
                        <td className="p-2.5">{ACTION_LABEL[o.action] || o.action}</td>
                        <td className="p-2.5 font-mono">{o.sz} ({o.leverage}x)</td>
                        <td className="p-2.5 font-mono">{o.fill_price ? formatPrice(o.fill_price) : "--"}</td>
                        <td className={`p-2.5 font-mono ${o.realized_pnl_usdt === null ? "" : o.realized_pnl_usdt >= 0 ? "text-[#26a69a]" : "text-[#ef5350]"}`}>
                          {o.realized_pnl_usdt === null ? "--" : `${o.realized_pnl_usdt >= 0 ? "+" : ""}${o.realized_pnl_usdt.toFixed(4)}`}
                        </td>
                        <td className="p-2.5 font-mono text-[var(--tv-text-muted)]">{o.okx_ord_id || "--"}</td>
                        <td className="p-2.5 max-w-xs truncate" title={o.error_msg || o.reason}>
                          {o.status === "error" ? <span className="text-[#ef5350]">{o.error_msg || "失败"}</span> : <span className="text-[var(--tv-text-muted)]">{o.reason}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ==================== TAB 4: 密钥与通知设置 ==================== */}
        {tab === "settings" && (
          <div className="max-w-5xl mx-auto space-y-5 text-xs">
            <div className="rounded-xl border border-[#f59e0b]/40 bg-[#f59e0b]/8 p-3.5 text-[#f59e0b] flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <strong>欧易 API 申请安全提醒：</strong>① 欧易的「模拟盘密钥」和「实盘密钥」是分开申请的，不能混用；② 申请时权限<strong>只勾选「读取」和「交易」</strong>，<strong>绝对不要勾选「提币」</strong>；③ 实盘密钥建议绑定你家宽带的固定 IP；④ 本系统会在后台数据库加密保存密钥，网页端永远不会明文回显。
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {([
                { env: "simulated" as const, title: "模拟盘 API 密钥（零资金风险练手）", form: simKey, setForm: setSimKey },
                { env: "live" as const, title: "实盘 API 密钥（真金白银交易）", form: liveKey, setForm: setLiveKey },
              ]).map(({ env, title, form, setForm }) => {
                const st = creds?.[env];
                return (
                  <div key={env} className="rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm">{title}</span>
                      {st?.verified ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#26a69a]/20 text-[#26a69a] text-[10px] font-medium">
                          <CheckCircle2 className="w-3 h-3" /><span>已连通</span>
                        </span>
                      ) : st?.has_credentials ? (
                        <span className="px-2 py-0.5 rounded-full bg-[#f59e0b]/20 text-[#f59e0b] text-[10px]">待测连通</span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--tv-bg)] text-[var(--tv-text-muted)] text-[10px]">未配置</span>
                      )}
                    </div>

                    {st?.has_credentials && (
                      <div className="px-2.5 py-2 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] flex items-center justify-between text-[11px]">
                        <span>已保存 Key: <strong className="font-mono">{st.api_key_mask}</strong></span>
                        <span>余额: <strong className="font-mono">{st.last_balance_usdt !== null ? `${st.last_balance_usdt.toFixed(2)} USDT` : "--"}</strong></span>
                      </div>
                    )}

                    <div className="space-y-2">
                      <input
                        value={form.apiKey}
                        onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                        placeholder={st?.has_credentials ? "如需更换，输入新的 API Key（留空则直接测试已存密钥）" : "粘贴欧易 API Key"}
                        className="w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                      />
                      <input
                        type="password"
                        value={form.secretKey}
                        onChange={(e) => setForm({ ...form, secretKey: e.target.value })}
                        placeholder="粘贴 Secret Key"
                        className="w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                      />
                      <input
                        type="password"
                        value={form.passphrase}
                        onChange={(e) => setForm({ ...form, passphrase: e.target.value })}
                        placeholder="输入申请时自定义的 Passphrase（口令）"
                        className="w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyAction === `cred:${env}`}
                        onClick={() => void handleSaveAndVerifyCred(env)}
                        className="px-3 py-1.5 rounded-lg bg-[var(--tv-accent)] text-white font-medium hover:opacity-90 cursor-pointer disabled:opacity-50"
                      >
                        {busyAction === `cred:${env}` ? "正在连接欧易..." : "保存并测试连通"}
                      </button>
                      {st?.has_credentials && (
                        <button
                          type="button"
                          onClick={async () => {
                            if (!window.confirm(`确认删除${env === "simulated" ? "模拟盘" : "实盘"}密钥？`)) return;
                            await api.deleteQuantCredentials(env);
                            await loadDashboard(true);
                          }}
                          className="px-2.5 py-1.5 rounded border border-[#ef5350]/40 text-[#ef5350] hover:bg-[#ef5350]/10 cursor-pointer"
                        >
                          清除密钥
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 飞书与防滑点保护 */}
            <div className="rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-3">
              <div className="font-bold text-sm">飞书机器人战报推送与盘口防滑点保护</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] text-[var(--tv-text-muted)]">飞书自定义机器人 Webhook 地址（留空沿用系统默认配置）</label>
                  <input
                    value={feishuUrl}
                    onChange={(e) => setFeishuUrl(e.target.value)}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-[var(--tv-text-muted)]">飞书签名密钥 Secret（{cfg?.has_feishu_secret ? "已加密保存，留空不修改" : "可选"}）</label>
                  <input
                    type="password"
                    value={feishuSecret}
                    onChange={(e) => setFeishuSecret(e.target.value)}
                    placeholder="飞书安全设置里的签名秘钥"
                    className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-1">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={feishuEnabled} onChange={(e) => setFeishuEnabled(e.target.checked)} />
                  <span>开启开平仓与风控熔断飞书推送</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={dailyReportEnabled} onChange={(e) => setDailyReportEnabled(e.target.checked)} />
                  <span>每日早 08:00 自动推送昨日盈亏战报</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={macroShieldEnabled} onChange={(e) => setMacroShieldEnabled(e.target.checked)} />
                  <span>联动 5 维大盘宏观风控护盾（防守区自动停开多单）</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <span className="text-[var(--tv-text-muted)]">点差防滑点保护线 (bps):</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={maxSpreadBps}
                    onChange={(e) => setMaxSpreadBps(e.target.value)}
                    className="w-16 px-2 py-1 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await api.patchQuantConfig({
                        feishu_enabled: feishuEnabled,
                        feishu_webhook_url: feishuUrl,
                        ...(feishuSecret.trim() ? { feishu_webhook_secret: feishuSecret.trim() } : {}),
                        daily_report_enabled: dailyReportEnabled,
                        max_spread_bps: Math.max(1, Number(maxSpreadBps) || 25),
                        macro_shield_enabled: macroShieldEnabled,
                      });
                      setFeishuSecret("");
                      await loadDashboard(true);
                      showToast("通知与风控配置已保存");
                    } catch (err) {
                      setErrMsg(err instanceof Error ? err.message : "保存失败");
                    }
                  }}
                  className="px-3.5 py-1.5 rounded-lg bg-[var(--tv-accent)] text-white font-medium cursor-pointer"
                >
                  保存推送与风控配置
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const r = await api.testQuantFeishu();
                      showToast(r.detail);
                    } catch (err) {
                      setErrMsg(err instanceof Error ? err.message : "飞书测试失败");
                    }
                  }}
                  className="px-3.5 py-1.5 rounded-lg border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] cursor-pointer"
                >
                  发送测试卡片到飞书
                </button>
              </div>
            </div>

            {/* 电报 (Telegram) 机器人推送 */}
            <div className="rounded-xl border border-[var(--tv-border)] bg-[var(--tv-panel)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-bold text-sm">电报 (Telegram) 机器人战报推送</div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                    cfg?.has_telegram_token && cfg?.telegram_chat_id
                      ? cfg.telegram_enabled
                        ? "bg-[#26a69a]/15 text-[#26a69a]"
                        : "bg-amber-500/15 text-amber-300"
                      : "bg-white/5 text-[var(--tv-text-muted)]"
                  }`}
                >
                  {cfg?.has_telegram_token && cfg?.telegram_chat_id
                    ? cfg.telegram_enabled
                      ? "已配置并开启推送"
                      : "已配置（未开启推送开关）"
                    : "未配置"}
                </span>
              </div>
              <p className="text-[11px] text-[var(--tv-text-muted)] leading-relaxed">
                在 Telegram 中向 <span className="font-mono text-[var(--tv-text)]">@BotFather</span> 发送 <span className="font-mono text-[var(--tv-text)]">/newbot</span> 创建机器人获取 Bot Token；再给自己的机器人发送一次 <span className="font-mono text-[var(--tv-text)]">/start</span>，并通过 <span className="font-mono text-[var(--tv-text)]">@userinfobot</span>（个人）或群聊工具获取 Chat ID（群组一般为 <span className="font-mono text-[var(--tv-text)]">-100...</span>）。
              </p>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="text-[11px] text-[var(--tv-text-muted)]">
                    Bot Token（{cfg?.has_telegram_token ? "已加密保存，留空不修改" : "必填"}）
                  </label>
                  <input
                    type="password"
                    value={telegramToken}
                    onChange={(e) => setTelegramToken(e.target.value)}
                    placeholder={cfg?.has_telegram_token ? "留空保持原 Token，或输入新 Token" : "例如 1234567890:AAH..."}
                    className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-[var(--tv-text-muted)]">Chat ID（个人或群组会话 ID）</label>
                  <input
                    value={telegramChatId}
                    onChange={(e) => setTelegramChatId(e.target.value)}
                    placeholder="个人如 123456789 或群组如 -1001234567890"
                    className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-[var(--tv-text-muted)]">自定义 API 代理地址（可选，默认官方直连）</label>
                  <input
                    value={telegramApiBase}
                    onChange={(e) => setTelegramApiBase(e.target.value)}
                    placeholder="https://api.telegram.org"
                    className="mt-1 w-full px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] font-mono outline-none focus:border-[var(--tv-accent)]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-1">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={telegramEnabled}
                    onChange={(e) => setTelegramEnabled(e.target.checked)}
                  />
                  <span>开启开平仓、风控熔断与每日战报电报推送</span>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busyAction === "tg:save" || busyAction === "tg:test"}
                  onClick={async () => {
                    setBusyAction("tg:save");
                    try {
                      await api.patchQuantConfig({
                        telegram_enabled: telegramEnabled,
                        telegram_chat_id: telegramChatId.trim(),
                        telegram_api_base: telegramApiBase.trim(),
                        ...(telegramToken.trim() ? { telegram_bot_token: telegramToken.trim() } : {}),
                      });
                      setTelegramToken("");
                      await loadDashboard(true);
                      showToast("电报推送配置已保存");
                    } catch (err) {
                      setErrMsg(err instanceof Error ? err.message : "保存电报配置失败");
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="px-3.5 py-1.5 rounded-lg bg-[var(--tv-accent)] text-white font-medium cursor-pointer disabled:opacity-50"
                >
                  {busyAction === "tg:save" ? "保存中..." : "保存电报配置"}
                </button>
                <button
                  type="button"
                  disabled={busyAction === "tg:test" || busyAction === "tg:save"}
                  onClick={async () => {
                    setBusyAction("tg:test");
                    try {
                      const hasUnsavedChanges =
                        telegramToken.trim() !== "" ||
                        telegramChatId.trim() !== (cfg?.telegram_chat_id ?? "") ||
                        telegramApiBase.trim() !== (cfg?.telegram_api_base ?? "") ||
                        telegramEnabled !== (cfg?.telegram_enabled ?? false);
                      if (hasUnsavedChanges) {
                        await api.patchQuantConfig({
                          telegram_enabled: telegramEnabled,
                          telegram_chat_id: telegramChatId.trim(),
                          telegram_api_base: telegramApiBase.trim(),
                          ...(telegramToken.trim() ? { telegram_bot_token: telegramToken.trim() } : {}),
                        });
                        setTelegramToken("");
                        await loadDashboard(true);
                      }
                      const r = await api.testQuantTelegram();
                      showToast(r.detail);
                    } catch (err) {
                      setErrMsg(err instanceof Error ? err.message : "电报测试发送失败");
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="px-3.5 py-1.5 rounded-lg border border-[var(--tv-border)] hover:bg-[var(--tv-panel-hover)] cursor-pointer disabled:opacity-50"
                >
                  {busyAction === "tg:test" ? "正在发送测试..." : "发送测试消息到电报"}
                </button>
                {cfg?.has_telegram_token && (
                  <button
                    type="button"
                    disabled={busyAction === "tg:clear"}
                    onClick={async () => {
                      if (!window.confirm("确认清除已保存的电报 Bot Token？")) return;
                      setBusyAction("tg:clear");
                      try {
                        await api.patchQuantConfig({ telegram_bot_token: "" });
                        setTelegramToken("");
                        await loadDashboard(true);
                        showToast("已清除电报 Bot Token");
                      } catch (err) {
                        setErrMsg(err instanceof Error ? err.message : "清除失败");
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-[#ef5350]/40 text-[#ef5350] hover:bg-[#ef5350]/10 cursor-pointer disabled:opacity-50"
                  >
                    清除 Token
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 实盘解锁二次确认弹窗 */}
      {unlockModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[1px] flex items-center justify-center p-4" onClick={() => setUnlockModalOpen(false)}>
          <div className="w-full max-w-md rounded-xl border border-[#ef5350]/50 bg-[var(--tv-panel)] p-5 space-y-3.5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 text-[#ef5350] font-bold text-sm">
              <ShieldAlert className="w-5 h-5" />
              <span>解锁实盘交易模式（真金白银确认）</span>
            </div>
            <p className="text-xs text-[var(--tv-text-muted)] leading-relaxed">
              解锁后，你在实盘环境创建的机器人将使用真实欧易资金自动下单。建议先在模拟盘观察 1~2 周，并用 10 USDT 小资金起步。
            </p>
            <div>
              <label className="text-[11px] text-[var(--tv-text-muted)]">请输入 <strong className="text-[var(--tv-text)]">确认实盘</strong> 四个字以继续：</label>
              <input
                value={unlockPhrase}
                onChange={(e) => setUnlockPhrase(e.target.value)}
                placeholder="输入：确认实盘"
                className="mt-1.5 w-full px-3 py-2 rounded-lg bg-[var(--tv-bg)] border border-[var(--tv-border)] text-xs outline-none focus:border-[#ef5350]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1 text-xs">
              <button type="button" onClick={() => setUnlockModalOpen(false)} className="px-3 py-1.5 rounded-lg border border-[var(--tv-border)] cursor-pointer">取消</button>
              <button
                type="button"
                disabled={busyAction === "unlock_live"}
                onClick={() => void handleConfirmLiveUnlock()}
                className="px-3.5 py-1.5 rounded-lg bg-[#ef5350] text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                确认解锁实盘
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
