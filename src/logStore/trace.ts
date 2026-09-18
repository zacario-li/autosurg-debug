import type { Ev, TraceRow } from "./types";
import { tsMs } from "./parseEvents";

export const FRAME_EVENT = "frame.request";
export const REQUEST_END = "compute.request.end";
export const ORCH_RPC = "orch.compute.rpc";
/** `orch.compute.rpc module=stereo action=init status=success duration_ms=5.12` */
const ORCH_FIELD_RE = /module=(\S+)\s+action=(\S+)\s+status=(\S+)\s+duration_ms=([\d.]+)/;

export interface Span {
  rid: string;
  module: string;
  action: string;
  source: "compute" | "orch";
  startMs: number;
  endMs: number;
  durMs: number;
  status: string;
  ts: string;
  /** Set by `nestSpans`. */
  depth: number;
}

/**
 * Orchestrator RPC records carry the target module only in the message text,
 * so the real subject module has to be read from there (verified record):
 * `orch.compute.rpc module=stereo action=init status=success duration_ms=5.12`
 */
export function orchTarget(ev: Ev): { module: string; action: string } {
  const m = ORCH_FIELD_RE.exec(ev.message);
  if (m) {
    return { module: m[1] as string, action: m[2] as string };
  }
  return { module: ev.module, action: ev.action };
}

/**
 * `duration_ms` is logged on the **response**, but the span began
 * `duration_ms` earlier. Anchoring a span at the log line's own timestamp
 * would shift every picture right by exactly that duration and make the
 * waterfall look like nothing overlapped.
 */
export function spansOf(events: Ev[]): Span[] {
  const spans: Span[] = [];
  for (const ev of events) {
    if (ev.duration_ms === undefined) {
      continue;
    }
    let source: Span["source"];
    let module = ev.module;
    let action = ev.action;
    if (ev.event === ORCH_RPC) {
      source = "orch";
      const target = orchTarget(ev);
      module = target.module || module;
      action = target.action || action;
    } else if (ev.event === REQUEST_END) {
      source = "compute";
    } else {
      continue;
    }
    const endMs = tsMs(ev);
    spans.push({
      rid: ev.request_id,
      module,
      action,
      source,
      startMs: endMs - ev.duration_ms,
      endMs,
      durMs: ev.duration_ms,
      status: ev.status ?? "",
      ts: ev.ts,
      depth: 0,
    });
  }
  return spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/**
 * Nest spans with a stack, so a call depth is *derived* rather than stored.
 *
 * The producer would need a parent-id extra for exact parenthood and none
 * exists, so the rule is geometric: a span is a child of the innermost span
 * still open when it started. This is exact for sequential calls, where the
 * caller sits inside its callees (the orchestrator issues `action=init` to
 * `stereo` and only then issues `action=run_point_cloud`), degrades to
 * siblings when spans truly overlap, and can never cycle because a stack only
 * grows downward.
 */
export function nestSpans(spans: Span[]): Span[] {
  const stack: Span[] = [];
  for (const span of spans) {
    while (stack.length > 0 && (stack[stack.length - 1] as Span).endMs < span.startMs) {
      stack.pop();
    }
    span.depth = Math.min(stack.length, 8);
    stack.push(span);
  }
  return spans;
}

export interface TraceMeta {
  frameNumber?: number;
  rids: string[];
  /** True when the run produced no `frame.request` record at all. */
  frameTraceUnsupported: boolean;
  /** True when the frame never triggered a request (a plain idle frame). */
  frameHasNoRequest: boolean;
  /** Frames outside the scanned byte window; `-1` when unknown. */
  minFrame: number;
  maxFrame: number;
  truncatedRids: boolean;
}

export interface Trace {
  rows: TraceRow[];
  spans: Span[];
  meta: TraceMeta;
}

const MAX_TRACE_RIDS = 512;

/** Distinct real rids among `events` (dash placeholders never count). */
function ridsOf(events: Ev[]): string[] {
  const out = new Set<string>();
  for (const ev of events) {
    if (ev.request_id !== "-") {
      out.add(ev.request_id);
    }
  }
  return Array.from(out);
}

export function frameNumbersOf(events: Ev[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const ev of events) {
    if (ev.frame_number !== undefined && !seen.has(ev.frame_number)) {
      seen.add(ev.frame_number);
      out.push(ev.frame_number);
    }
  }
  return out.sort((a, b) => a - b);
}

function sourceOf(ev: Ev): TraceRow["source"] {
  if (ev.event === FRAME_EVENT) {
    return "frame";
  }
  if (ev.event === ORCH_RPC) {
    return "orch";
  }
  if (ev.event === REQUEST_END || ev.module !== "") {
    return "compute";
  }
  return "other";
}

/**
 * Build one trace: by `request_id`, or by `frame_number` through the
 * `frame.request` records that bind a frame to the request(s) it triggered.
 *
 * Two failure modes have to stay distinguishable, because the user's next action
 * differs completely:
 *  - `frameTraceUnsupported`: the build emits no frame↔rid record at all, so
 *    frame lookup can never work; surfacing rows for "nearby" requests instead
 *    would fabricate parentage across concurrent replicas.
 *  - `frameHasNoRequest`: the mechanism exists but this frame triggered nothing
 *    (dropped / not routed) — which is itself the answer.
 *
 * Events with `request_id === "-"` never join a trace.
 */
export function buildTrace(
  events: Ev[],
  query: { rid?: string; frameNumber?: number; maxRids?: number },
): Trace {
  const cap = query.maxRids ?? MAX_TRACE_RIDS;
  let rids: string[] = [];
  let frameTraceUnsupported = false;
  let frameHasNoRequest = false;
  let truncatedRids = false;

  // Only `frame.request` records may associate a frame with a request.
  const mapping = events.filter((ev) => ev.event === FRAME_EVENT);
  const ridPresent = (rid: string): boolean =>
    rid !== "-" && events.some((ev) => ev.request_id === rid);

  if (query.frameNumber !== undefined) {
    const wanted = query.frameNumber;
    const hits = mapping.filter((ev) => ev.frame_number === wanted);
    frameTraceUnsupported = mapping.length === 0;
    frameHasNoRequest = !frameTraceUnsupported && hits.length > 0 && ridsOf(hits).length === 0;
    rids = ridsOf(hits);
  } else if (query.rid !== undefined && query.rid !== "-") {
    // An unknown rid must yield nothing, not an empty association to hang on.
    rids = ridPresent(query.rid) ? [query.rid] : [];
  }

  if (query.rid === undefined && query.frameNumber === undefined) {
    // No query: summarise the last requests instead of showing an empty panel.
    const recent = new Set<string>();
    for (let i = events.length - 1; i >= 0 && recent.size < cap; i -= 1) {
      const rid = (events[i] as Ev).request_id;
      if (rid !== "-") {
        recent.add(rid);
      }
    }
    rids = Array.from(recent).reverse();
    truncatedRids = rids.length >= cap;
  } else if (rids.length > cap) {
    truncatedRids = true;
    rids = rids.slice(0, cap);
  }

  const wanted = new Set(rids);
  const rows: TraceRow[] = [];
  for (const ev of events) {
    const isMappingOfInterest =
      query.frameNumber !== undefined &&
      ev.event === FRAME_EVENT &&
      ev.frame_number === query.frameNumber;
    if (!isMappingOfInterest && !wanted.has(ev.request_id)) {
      continue;
    }
    rows.push({
      ts: ev.ts,
      durMs: ev.duration_ms ?? null,
      module: ev.module || orchTarget(ev).module,
      replica: ev.replica,
      action: ev.action || orchTarget(ev).action,
      event: ev.event,
      message: ev.message,
      level: ev.level,
      requestId: ev.request_id,
      status: ev.status,
      source: sourceOf(ev),
    });
  }
  rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  const spans = nestSpans(spansOf(events).filter((span) => wanted.has(span.rid)));
  const framesAll = frameNumbersOf(events);
  return {
    rows,
    spans,
    meta: {
      frameNumber: query.frameNumber,
      rids,
      frameTraceUnsupported,
      frameHasNoRequest,
      minFrame: framesAll.length > 0 ? (framesAll[0] as number) : -1,
      maxFrame: framesAll.length > 0 ? (framesAll[framesAll.length - 1] as number) : -1,
      truncatedRids,
    },
  };
}
