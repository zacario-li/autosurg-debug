import type { Ev } from "./types";

export interface ParseStats {
  parsed: number;
  /** Lines that were not JSON objects. */
  jsonErrors: number;
  /** Lines that parsed but had no usable `ts`. */
  missingTs: number;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * One JSONL line → `Ev`, or `undefined` when unusable.
 *
 * Tolerant by design: the writer adds fields over time and a partially
 * formatted record must never abort a scan. Only a missing/unparseable `ts`
 * makes a record useless, because every view orders and windows by time.
 */
export function parseLine(line: string, file: string, stats: ParseStats): Ev | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    stats.jsonErrors += 1;
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    stats.jsonErrors += 1;
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const ts = asString(obj.ts);
  if (!ts || Number.isNaN(Date.parse(ts))) {
    stats.missingTs += 1;
    return undefined;
  }
  const ev: Ev = {
    ts,
    level: asString(obj.level) || "INFO",
    event: asString(obj.event),
    message: asString(obj.message),
    logger: asString(obj.logger),
    function: asString(obj.function),
    line: asNumber(obj.line) ?? 0,
    module: asString(obj.module),
    replica: asString(obj.replica),
    pid: asNumber(obj.pid) ?? -1,
    worker_generation:
      obj.worker_generation === undefined || obj.worker_generation === ""
        ? null
        : (asNumber(obj.worker_generation) ?? null),
    request_id: obj.request_id === undefined ? "-" : asString(obj.request_id) || "-",
    action: asString(obj.action),
    file,
  };
  const workerKey = asString(obj.worker_key);
  if (workerKey) {
    ev.worker_key = workerKey;
  }
  for (const key of ["duration_ms", "frame_number", "dropped"] as const) {
    const n = asNumber(obj[key]);
    if (n !== undefined) {
      ev[key] = n;
    }
  }
  for (const key of ["status", "crash_id", "stream"] as const) {
    const s = asString(obj[key]);
    if (s) {
      ev[key] = s;
    }
  }
  const exc = obj.exception;
  if (exc && typeof exc === "object") {
    const e = exc as Record<string, unknown>;
    ev.exception = {
      type: asString(e.type),
      value: asString(e.value),
      stack: asString(e.stack),
    };
  }
  stats.parsed += 1;
  return ev;
}

/** Parse a block of lines in bulk (used by the full-window first pass). */
export function parseLines(lines: string[], file: string, stats: ParseStats): Ev[] {
  const out: Ev[] = [];
  for (const line of lines) {
    const ev = parseLine(line, file, stats);
    if (ev) {
      out.push(ev);
    }
  }
  return out;
}

/** Stable chronology for events merged across processes. */
export function sortByTs(events: Ev[]): Ev[] {
  return events.sort((a, b) => {
    const d = Date.parse(a.ts) - Date.parse(b.ts);
    return d !== 0 ? d : a.pid - b.pid;
  });
}

/** Monotonic-ish epoch used by windows, histograms and the webview charts. */
export function tsMs(ev: Ev): number {
  return isoMs(ev.ts);
}

/** Same parsing as `tsMs`, for bare ISO strings (spans carry no `Ev`). */
export function isoMs(ts: string): number {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}
