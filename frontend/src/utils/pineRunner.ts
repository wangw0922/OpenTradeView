import type { Bar } from "../types/market";
import { executePineCore, type PineExecutionResult, type RunPineOptions } from "./pineCore";

export {
  aggregateBarsByMinutes,
  extractPineInputs,
  formatPineError,
  mapOpenViewIntervalToPine,
  mapPineTimeframeToOpenView,
  preprocessPineCode,
  type PineErrorDetail,
  type PineExecutionResult,
  type RunPineOptions,
} from "./pineCore";

const MAX_RUNS_PER_WORKER = 40;
const WORKER_IDLE_MS = 45_000;

let workerInst: Worker | null = null;
let workerRunCount = 0;
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRunId = 1;
const pendingRuns = new Map<
  number,
  { resolve: (r: PineExecutionResult) => void; reject: (e: Error) => void; fetchBars?: (s: string, iv: string) => Promise<Bar[]> }
>();

function clearWorkerIdleTimer() {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

/**
 * 主动销毁 PineTS Web Worker 并释放其占用的 V8 堆内存；挂起的任务会安全拒绝。
 */
export function terminatePineWorker(reason = "Pine Worker 已休眠释放"): void {
  clearWorkerIdleTimer();
  for (const [, j] of pendingRuns) j.reject(new Error(reason));
  pendingRuns.clear();
  if (workerInst) {
    try {
      workerInst.terminate();
    } catch {
      /* ignore */
    }
    workerInst = null;
  }
  workerRunCount = 0;
}

function scheduleWorkerIdleCleanup() {
  clearWorkerIdleTimer();
  if (pendingRuns.size > 0 || !workerInst) return;
  if (workerRunCount >= MAX_RUNS_PER_WORKER) {
    terminatePineWorker("worker_recycle");
    return;
  }
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null;
    if (pendingRuns.size === 0) {
      terminatePineWorker("worker_idle_timeout");
    }
  }, WORKER_IDLE_MS);
}

function getPineWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (workerInst) return workerInst;
  try {
    const w = new Worker(new URL("./pineWorker.ts", import.meta.url), { type: "module" });
    w.onmessage = async (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg.type === "fetchBars") {
        const jobId = Number(String(msg.reqId).split(":")[0]);
        const job = pendingRuns.get(jobId);
        try {
          const bars = job?.fetchBars ? await job.fetchBars(msg.symbol, msg.interval) : [];
          w.postMessage({ type: "fetchBarsResult", reqId: msg.reqId, bars });
        } catch (err) {
          w.postMessage({ type: "fetchBarsResult", reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      const job = pendingRuns.get(msg.id);
      if (!job) return;
      pendingRuns.delete(msg.id);
      workerRunCount += 1;
      if (msg.type === "done") job.resolve(msg.result);
      else job.reject(new Error(msg.error || "Pine Worker 执行失败"));
      scheduleWorkerIdleCleanup();
    };
    w.onerror = () => {
      terminatePineWorker("Pine Worker 异常中止");
    };
    workerInst = w;
    return w;
  } catch {
    return null;
  }
}

/**
 * 浏览器环境自动在 Web Worker 中异步执行 PineTS（零主线程 UI 阻塞），Node/Vitest 无 Worker 时回退主线程。
 */
export async function runPineScript(
  code: string,
  bars: Bar[],
  symbol = "AAPL",
  interval = "1d",
  options?: RunPineOptions
): Promise<PineExecutionResult> {
  const worker = getPineWorker();
  if (!worker) {
    return executePineCore(code, bars, symbol, interval, options);
  }
  clearWorkerIdleTimer();
  const id = nextRunId++;
  return new Promise<PineExecutionResult>((resolve, reject) => {
    pendingRuns.set(id, { resolve, reject, fetchBars: options?.fetchBars });
    worker.postMessage({
      type: "run", id, code, bars, symbol, interval,
      inputs: options?.inputs, hasFetcher: Boolean(options?.fetchBars),
    });
  });
}
