import { GitCompare, Plus, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../services/api";
import { useActivePane, useAppStore } from "../store/useAppStore";
import type { SearchResult } from "../types/market";
import { ModalShell } from "./ui/Primitives";

const BENCHMARKS = ["SPY", "QQQ", "NVDA", "AAPL", "MSFT", "GC=F", "BTC-USD"];

export function CompareSymbolModal() {
  const pane = useActivePane();
  const { compareModalOpen, compareSymbols, setCompareModalOpen, addCompareSymbol, removeCompareSymbol } = useAppStore(
    useShallow((s) => ({
      compareModalOpen: s.compareModalOpen, compareSymbols: s.compareSymbols,
      setCompareModalOpen: s.setCompareModalOpen, addCompareSymbol: s.addCompareSymbol, removeCompareSymbol: s.removeCompareSymbol,
    }))
  );
  const [query, setQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!compareModalOpen || isComposing) return;
    let dead = false;
    const t = window.setTimeout(async () => {
      setLoading(true);
      try { const r = await api.searchSymbols(query.trim()); if (!dead) setResults(r); }
      catch { if (!dead) setResults([]); }
      finally { if (!dead) setLoading(false); }
    }, 180);
    return () => { dead = true; window.clearTimeout(t); };
  }, [compareModalOpen, query, isComposing]);

  if (!compareModalOpen) return null;

  return (
    <ModalShell onClose={() => setCompareModalOpen(false)} maxWidth="max-w-md" title={<><GitCompare className="w-4 h-4 text-[var(--tv-accent)]" /><span>对比或叠加标的（主图：{pane.symbol}）</span></>}>
      <div className="p-3 border-b border-[var(--tv-border)] space-y-2.5 text-xs">
        <div className="flex items-center gap-2 px-2.5 py-1.5 rounded bg-[var(--tv-bg)] border border-[var(--tv-border)] focus-within:border-[var(--tv-accent)]">
          <Search className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            placeholder="输入股票 / ETF / 期货 / 加密货币代码..."
            className="flex-1 bg-transparent outline-none text-base sm:text-xs text-[var(--tv-text)]"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {BENCHMARKS.filter((s) => s !== pane.symbol).map((sym) => {
            const added = compareSymbols.some((c) => c.symbol === sym);
            return (
              <button key={sym} type="button" disabled={added} onClick={() => void addCompareSymbol(sym)} className={`px-2 py-1 rounded border text-[11px] cursor-pointer ${added ? "border-[#26a69a]/50 bg-[#26a69a]/15 text-[#26a69a]" : "border-[var(--tv-border)] bg-[var(--tv-bg)] hover:border-[var(--tv-accent)] text-[var(--tv-text)]"}`}>
                {added ? `✓ ${sym}` : `+ ${sym}`}
              </button>
            );
          })}
        </div>
      </div>

      {compareSymbols.length > 0 && (
        <div className="px-3 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-bg)]/50 space-y-1 text-xs">
          <div className="text-[10px] font-semibold text-[var(--tv-text-muted)]">当前已叠加（自动切换百分比基准）</div>
          <div className="flex flex-wrap gap-1.5">
            {compareSymbols.map((c) => (
              <div key={c.symbol} className="flex items-center gap-1.5 px-2 py-1 rounded border border-[var(--tv-border)] bg-[var(--tv-panel)]">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: c.color }} /><span className="font-medium">{c.symbol}</span>
                <button type="button" onClick={() => removeCompareSymbol(c.symbol)} className="text-[var(--tv-text-muted)] hover:text-[#ef5350] cursor-pointer" title={`移除 ${c.symbol}`}><Trash2 className="w-3 h-3" /></button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="divide-y divide-[var(--tv-border)]/50 text-xs">
        {loading ? <div className="p-4 text-center text-[var(--tv-text-muted)]">正在搜索标的...</div>
          : results.filter((r) => r.symbol !== pane.symbol).slice(0, 20).map((it) => {
            const added = compareSymbols.some((c) => c.symbol === it.symbol);
            return (
              <button key={it.symbol} type="button" disabled={added} onClick={() => void addCompareSymbol(it.symbol)} className="w-full px-4 py-2 flex items-center justify-between hover:bg-[var(--tv-panel-hover)] text-left cursor-pointer disabled:opacity-50">
                <div className="min-w-0"><div className="font-semibold text-[var(--tv-text)]">{it.symbol}</div><div className="text-[11px] text-[var(--tv-text-muted)] truncate">{it.name}</div></div>
                <span className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#2962ff20] text-[var(--tv-accent)] text-[11px] shrink-0"><Plus className="w-3 h-3" />{added ? "已叠加" : "叠加"}</span>
              </button>
            );
          })}
      </div>
    </ModalShell>
  );
}
