import type { Ev, LatencyStat } from "./types";
import { spansOf, type Span } from "./trace";
import { tsMs } from "./parseEvents";

export const LATENCY_BUCKETS = 20;

/**
 * Nearest-rank percentile: `ceil(q·n) − 1`, index clamped into range.
 *
 * Exact and hand-checkable, which matters more than smoothness here: a kkk
 * quantile the user can verify against the raw table is worth more than a
 * interpolated estimate nobody can reproduce. Input MUST be ascending.
 */
export function percentile(ascending: number[], q: number): number {
  if (ascending.length === 0) {
    return 0;
  }
  const rank = Math.max(0, Math.ceil(q * ascending.length) - 1);
  return ascending[Math.min(rank, ascending.length - 1)] as number;
}

export function histogram(values: number[], buckets = LATENCY_BUCKETS): number[] {
  const out = new Array<number>(buckets).fill(0);
  if (values.length === 0) {
    return out;
  }
  const max = Math.max(...values);
  if (max <= 0) {
    out[0] = values.length;
    return out;
  }
  const width = max / buckets;
  for (const value of values) {
    const index = Math.min(buckets - 1, Math.floor(value / width));
    out[index] = (out[index] ?? 0) + 1;
  }
  return out;
}

const FAILED = (status: string): boolean => status !== "" && status !== "success";

/**
 * Per `module × action × source` duration statistics.
 *
 * Two rules that are easy to get wrong and change the numbers:
 *  1. `duration_ms` from the log is the real worker duration, so no
 *     window/arithmetic reconstruction is used here.
 *  2. `orch` and `compute` spans are kept in **separate groups** — they measure
 *     different things (caller-perceived vs worker-executed). Merging them
 *     into one p95 invents a number that neither side ever observed; the
 *     difference is exposed on purpose by `networkGap`.
 */
export function latencyStats(
  events: Ev[],
  opts: { estimated?: boolean; source?: Span["source"] } = {},
): LatencyStat[] {
  return computeLatency(spansOf(events), opts);
}

export function computeLatency(
  spans: Span[],
  opts: { estimated?: boolean; source?: Span["source"] } = {},
): LatencyStat[] {
  const groups = new Map<string, { module: string; action: string; source: Span["source"]; ok: number[]; failed: number; series: Array<[number, number]> }>();
  for (const span of spans) {
    if (opts.source && span.source !== opts.source) {
      continue;
    }
    const key = `${span.source}|${span.module}|${span.action}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        module: span.module,
        action: span.action,
        source: span.source,
        ok: [],
        failed: 0,
        series: [],
      };
      groups.set(key, group);
    }
    if (FAILED(span.status)) {
      group.failed += 1;
      continue;
    }
    group.ok.push(span.durMs);
    group.series.push([tsMs({ ts: span.ts } as Ev), span.durMs]);
  }

  const out: LatencyStat[] = [];
  for (const group of groups.values()) {
    const ascending = group.ok.slice().sort((a, b) => a - b);
    out.push({
      module: group.module,
      action: group.action,
      source: group.source,
      count: group.ok.length + group.failed,
      failed: group.failed,
      p50: percentile(ascending, 0.5),
      p90: percentile(ascending, 0.9),
      p95: percentile(ascending, 0.95),
      max: ascending.length > 0 ? (ascending[ascending.length - 1] as number) : 0,
      buckets: histogram(group.ok),
      series: group.series,
      estimated: opts.estimated ?? false,
    });
  }
  return out.sort((a, b) => b.count - a.count || b.p95 - a.p95);
}

/** Mirrors `ScanGap` in `types.ts` (kept separate so `ScanResult` consumers need not import this module). */
/** Mirrors `ScanGap` in `types.ts` (kept distinct so `ScanResult` consumers need not import this module). */
export interface NetworkGap {
  module: string;
  action: string;
  count: number;
  /** Orchestrator-side minus worker-side, in ms, per matched request. */
  p50: number;
  p95: number;
  max: number;
  /** Requests where the orchestrator saw *less* time than the worker. */
  negative: number;
}

/**
 * Transport + queueing time: orchestrator-perceived duration minus worker
 * duration, matched per `(request_id, module, action)`.
 *
 * `negative` is reported instead of clamped to zero. A negative gap means the
 * two sides disagree about the same request — either a pairing mistake or a
 * clock/unit problem — and hiding that behind `Math.max(0, …)` would remove
 * the only signal that the join is wrong.
 */
export function networkGap(spans: Span[]): NetworkGap[] {
  const compute = new Map<string, number>();
  for (const span of spans) {
    if (span.source === "compute") {
      compute.set(`${span.rid}|${span.module}|${span.action}`, span.durMs);
    }
  }
  const gaps = new Map<string, number[]>();
  for (const span of spans) {
    if (span.source !== "orch") {
      continue;
    }
    const worker = compute.get(`${span.rid}|${span.module}|${span.action}`);
    if (worker === undefined) {
      continue;
    }
    const key = `${span.module}|${span.action}`;
    const list = gaps.get(key) ?? [];
    list.push(span.durMs - worker);
    gaps.set(key, list);
  }
  const out: NetworkGap[] = [];
  for (const [key, list] of gaps) {
    const [module = "", action = ""] = key.split("|");
    const ascending = list.slice().sort((a, b) => a - b);
    out.push({
      module: module as string,
      action: action as string,
      count: list.length,
      p50: percentile(ascending, 0.5),
      p95: percentile(ascending, 0.95),
      max: ascending.length > 0 ? (ascending[ascending.length - 1] as number) : 0,
      negative: list.filter((value) => value < 0).length,
    });
  }
  return out.sort((a, b) => b.count - a.count);
}

/** Sub-sample resolution marker used by the latency chart captions. */
export function samplingNote(count: number): string {
  return count < 20
    ? `n=${count}：样本过少，分位数仅供参考`
    : `n=${count}`;
}

/** Mirrors `GapCoverage` in `types.ts`; shapes must stay in lockstep. */
export interface GapCoverage {
  orchSpans: number;
  computeSpans: number;
  /** Orchestrator spans whose `(rid, module, action)` found no worker span. */
  orchUnmatched: number;
  computeUnmatched: number;
}

/**
 * How well the two sides of a request can be joined at all.
 *
 * This exists because the captured logs pair *nothing*: the orchestrator and
 * each worker keep their own process-local `request_id` sequence
 * (`system/infra/request_context.py` uses a per-process counter), so an
 * orchestrator rid never equals the worker rid of the same request. A latency
 * view that silently showed only one side, or that paired rows by time
 * proximity, would look fine while describing a join that never happened. When
 * `orchUnmatched === orchSpans`, transport/queueing time is simply not
 * measurable in this build and the panel must say exactly that.
 */
export function gapCoverage(spans: Span[]): GapCoverage {
  const computeKeys = new Set<string>();
  const orchKeys = new Set<string>();
  let orchSpans = 0;
  let computeSpans = 0;
  for (const span of spans) {
    if (span.source === "compute") {
      computeSpans += 1;
      computeKeys.add(`${span.rid}|${span.module}|${span.action}`);
    } else {
      orchSpans += 1;
      orchKeys.add(`${span.rid}|${span.module}|${span.action}`);
    }
  }
  let orchUnmatched = 0;
  let computeUnmatched = 0;
  for (const span of spans) {
    const key = `${span.rid}|${span.module}|${span.action}`;
    if (span.source === "orch" && !computeKeys.has(key)) {
      orchUnmatched += 1;
    } else if (span.source === "compute" && !orchKeys.has(key)) {
      computeUnmatched += 1;
    }
  }
  return { orchSpans, computeSpans, orchUnmatched, computeUnmatched };
}
