/**
 * Shared shapes for the log-analysis store.
 *
 * These mirror the on-disk schemas produced by the AutoSurg system
 * (`system/infra/observability_store.py`) one-for-one. Nothing here is
 * invented: a missing field stays missing, and `-` keeps its meaning
 * ("no request id") instead of being normalised away.
 */

export interface LogSource {
  /** Absolute path to `AUTOSURG_LOG_DIR` (usually `<repo>/system/log`). */
  dir: string;
  /** Selected run; `undefined` means "latest run". */
  runKey?: number;
  /**
   * Optional epoch-millis window. Applied after files are chosen and parsed, so
   * it slices the *already-scanned* window; it does not reduce how much is
   * read from disk (run selection and the byte budget do that).
   */
  sinceMs?: number;
  untilMs?: number;
}

export interface Ev {
  ts: string;
  /** Loguru level name; unknown levels pass through unchanged. */
  level: string;
  /** `""` for a plain log line, else `compute.request.end` / `orch.compute.rpc` / `frame.request` / … */
  event: string;
  message: string;
  logger: string;
  function: string;
  line: number;
  module: string;
  replica: string;
  worker_key?: string;
  pid: number;
  /** `null` when the record carried `""`/absent (the main process logs `""`). */
  worker_generation: number | null;
  /** `"-"` means no correlated request: such events never join a trace. */
  request_id: string;
  action: string;
  duration_ms?: number;
  status?: string;
  frame_number?: number;
  dropped?: number;
  crash_id?: string;
  stream?: string;
  exception?: { type: string; value: string; stack: string };
  /** Absolute path of the JSONL file this line came from. */
  file: string;
}

export interface Run {
  /** Run key = pid of the `main` process (see ADR-0001). */
  key: number;
  files: string[];
  /**
   * Time span of what was *read*, which the byte window can make narrower than
   * the run itself — `coverage.estimated` says when that happened. Never
   * extrapolated: an invented boundary would silently move crash attribution.
   */
  minTs: string;
  maxTs: string;
  /** Only drives refresh; file reads happen either way. */
  live: boolean;
  /**
   * Files we could not attribute to any run (no `main-*` anchor, or a window
   * that overlaps none). Surfaces as a banner instead of being merged silently.
   */
  unattributed: string[];
}

export interface Burst {
  firstTs: string;
  lastTs: string;
  count: number;
}

export interface ErrorCluster {
  signature: string;
  level: string;
  /**
   * Module the failure belongs to. For lines forwarded by
   * `runtime.managed_worker` this is taken from the forwarded tag, not from the
   * forwarder, so forwarded and native copies of one incident share a cluster.
   */
  module: string;
  logger: string;
  function: string;
  /** Line number, or null when only a forwarded tag describes it.
   */
  line: number | null;
  count: number;
  /**
   * How many of `count` came from the supervisor's stderr forwarder vs the
   * module's own file. Kept visible because a forwarded copy is still one
   * record: the panel must not imply the incident was louder than it was.
   */
  forwardedCopies: number;
  nativeCopies: number;
  firstTs: string;
  lastTs: string;
  /** True when at least one gap-free burst reached `foldMin`. */
  burst: boolean;
  bursts: Burst[];
  /** Representative events: first / middle / last of the largest burst. */
  sample: Ev[];
  /** Normalized message, so `net CRITICAL #ms (ema=#ms fn=#)` shows once. */
  template: string;
}

export interface LatencyStat {
  module: string;
  action: string;
  /** `compute` = worker-side `compute.request.end`, `orch` = orchestrator RPC view. */
  source: "compute" | "orch";
  count: number;
  failed: number;
  p50: number;
  p90: number;
  p95: number;
  max: number;
  /** 20 equal-width buckets over `[0, max]`. */
  buckets: number[];
  series: Array<[ts: number, ms: number]>;
  estimated: boolean;
}

export interface CrashBundle {
  crash_id: string;
  ts: string;
  module: string;
  worker_key: string;
  kind: string;
  pid: number;
  worker_generation: number;
  exit_code: number | null;
  signal: number | null;
  signal_name: string | null;
  /** From `classify_exit()`: `killed_by_SIGKILL` / `nonzero_exit` / `exited` / … */
  reason: string;
  /** From `classify_oom()`: `oom_kill` | `unknown` | `none`. */
  oom: string;
  oom_kill_at_start: number | null;
  oom_kill_now: number | null;
  auto_restart: boolean;
  attempt: number;
  stderr_tail: string[];
  stdout_tail: string[];
  stderr_path?: string;
  stdout_path?: string;
  /** `breadcrumbs/{worker}.json` contents captured at crash time. */
  last_request?: Record<string, unknown>;
  drop_stats?: Record<string, unknown>;
}

export interface TraceRow {
  ts: string;
  durMs: number | null;
  module: string;
  replica: string;
  action: string;
  event: string;
  message: string;
  level: string;
  requestId: string;
  status?: string;
  source: "compute" | "orch" | "frame" | "other";
}

export interface StageSample {
  /** Timing files carry no timestamp: this is the file mtime, shared per hourglass. */
  ts: number;
  file: string;
  lineNo: number;
  kind: string;
  /** `PBVS_TOTAL …` for the named breakdown key. */
  stages: Record<string, number>;
}

export interface ScanCoverage {
  /** Events parsed and kept. */
  scanned: number;
  /** Lines actually read in this slice, bad ones included (`≥ scanned`). */
  covered: number;
  /** Estimate of the real total in this slice (byte-budget aware). */
  totalEstimate: number;
  /** Lines that failed JSON parse or lacked a usable timestamp. */
  parseErrors: number;
  windowBytes: number;
  /** Total per-pass read budget across files (0/undefined = unlimited). */
  totalWindowBytes?: number;
  /** Owned files skipped because the total budget ran out (newest read first). */
  skippedFiles: number;
  /** Bytes of those skipped files — still part of the estimated universe. */
  skippedBytes: number;
  /** Tail window used per `*_timing.log` file. */
  timingWindowBytes: number;
  /** Stage dumps larger than that window (so stage statistics are a sample). */
  timingTruncatedFiles: number;
  timingBytesRead: number;
  timingBytesTotal: number;
  estimated: boolean;
  /** True when a file shrank under our offset (rotation/truncation happened). */
  rotated: boolean;
}

export interface ScanResult {
  run: Run;
  runs: Run[];
  events: Ev[];
  coverage: ScanCoverage;
  errors: ErrorCluster[];
  latency: LatencyStat[];
  /**
   * Transport/queueing estimates and, more importantly, whether the two sides
   * of a request can be paired at all in this build. Never a silent empty list:
   * `gap.orchUnmatched === gap.orchSpans` means rides are unmeasurable here, not
   * that transport time is zero.
   */
  gaps: ScanGap[];
  gap: GapCoverage;
  stages: StageSample[];
  crashes: CrashBundle[];
  /** True when no `main-*` file anchored the run. */
  unanchored: boolean;
}

/**
 * Transport + queueing estimate for one `(module, action)`: orchestrator-perceived
 * duration minus worker duration, matched per request.
 *
 * Mirrors `NetworkGap` in `latency.ts`; kept here so consumers of `ScanResult`
 * do not have to import the module that computes it.
 */
export interface ScanGap {
  module: string;
  action: string;
  count: number;
  p50: number;
  p95: number;
  max: number;
  /** Requests where the orchestrator saw *less* time than the worker. */
  negative: number;
}

export interface GapCoverage {
  orchSpans: number;
  computeSpans: number;
  /** Orchestrator spans whose `(rid, module, action)` found no worker span. */
  orchUnmatched: number;
  computeUnmatched: number;
}

/** Default scan window: 32 MB per JSONL file, newest bytes first. */
export const DEFAULT_WINDOW_BYTES = 32 * 1024 * 1024;
