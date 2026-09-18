/**
 * Pure view-model layer for the Log Analysis panel.
 *
 * Deliberately free of `vscode`: it turns a `ScanResult` into the payloads the
 * webview renders, and it owns the strings that appear as notices, alerts and
 * exports. That keeps the honesty rules (see `docs/log-analysis-design.md` §9)
 * unit-testable in `test/logViewHarness.ts` instead of only observable by hand
 * inside a running editor.
 *
 * The three rules this layer exists to enforce:
 *  1. **Denominators never follow the filter.** A filtered table may only ever
 *     claim "matched N of the M rows we actually read".
 *  2. **Capability deficits are sentences, not empty lists.** A missing
 *     `frame.request` record or an unpairable orchestrator/worker request id is
 *     reported as "not measurable in this build".
 *  3. **Never strengthen a crash verdict.** Attribution text comes verbatim from
 *     `diagnoseCrash()`; this layer adds labels, not conclusions.
 */

import { crashContext, diagnoseCrash, splitKind } from "./logStore/crashes";
import { clusterBySignature } from "./logStore/cluster";
import { samplingNote } from "./logStore/latency";
import { buildTrace, type TraceMeta } from "./logStore/trace";
import type {
  CrashBundle,
  TraceRow,
  ErrorCluster,
  Ev,
  LatencyStat,
  ScanCoverage,
  ScanResult,
} from "./logStore/types";

/* ------------------------------------------------------------------ settings */

export interface LogSettings {
  /** Provenance of `dir`, surfaced in the panel bar. */
  dirVia: DirVia;
  /**
   * Set when `autosurg.logDir` was ignored (missing, or no usable `events/`
   * under it) and another candidate won. The bar labels the real source and
   * this becomes a warning notice: an override must never be silent.
   */
  dirNote: string;
  /** Total bytes read per refresh across all files of the run. */
  totalWindowBytes: number;
  /** Tail window per `*_timing.log` stage dump. */
  timingWindowBytes: number;
  /** Absolute log dir, or `""` when it could not be derived. */
  dir: string;
  windowBytes: number;
  refreshMs: number;
  alertOnCrash: boolean;
  /** 0 disables the p95 alert entirely. */
  alertP95Ms: number;
  alertP95Overrides: Record<string, number>;
  alertBurstWindowMs: number;
  alertBurstMinCount: number;
}

export const DEFAULT_SETTINGS: Omit<LogSettings, "dir"> = {
  dirVia: "none",
  dirNote: "",
  totalWindowBytes: 12 * 1024 * 1024,
  timingWindowBytes: 2 * 1024 * 1024,
  /**
   * 4 MB/file is a measured choice, not a guess: on the live capture
   * (`log/events` = 42 JSONL / 143 MB, `main-*.jsonl` 74 MB) a 32 MB window
   * costs 1507 ms of *synchronous* read per refresh (≈39k rows at 4 MB costs
   * 398 ms). With `refreshMs=2000` that kept the extension host ~75% busy, and
   * every button press then felt dead. Denominators stay honest via
   * `coverage.estimated`.
   */
  windowBytes: 4 * 1024 * 1024,
  refreshMs: 5000,
  alertOnCrash: true,
  alertP95Ms: 500,
  alertP95Overrides: {},
  alertBurstWindowMs: 5000,
  alertBurstMinCount: 15,
};

/** Where the log directory came from. Shown in the panel bar, because "did my
 * setting take effect?" must never again be answered by reading source code.
 * `env` = taken from the framework's own AUTOSURG_* variables, which is how a
 * log tree outside the checkout (or on a differently laid-out box) gets found
 * without anyone copying an absolute path into settings.json. */
export type DirVia =
  | "setting"
  | "env"
  | "modules.yaml"
  | "workspace"
  | "search"
  | "none";

export interface DirCandidate {
  dir: string;
  via: DirVia;
  /** Human trail, e.g. `~/ws/system/log` ← workspaceFolder + system/log. */
  how: string;
}

/**
 * The probe the filesystem side supplies to `pickLogDir`: does this directory
 * actually hold the structured log system *at the level we expect*?
 * `events` = has `events/` with a `main-*` file; `bare` = has `events/` only;
 * `missing` = unusable.
 */
export type DirProbe = "events" | "bare" | "missing";

/**
 * Expand what users actually paste into `autosurg.logDir`. Bugs this kills:
 * a path relative to the extension-host cwd (not the workspace!), `~`,
 * `${workspaceFolder}`, and the extremely common "I pasted the `events` dir
 * itself" — we read `<dir>/events`, so `…/log/events` would find nothing.
 */
export function normalizeLogDirInput(
  raw: string,
  ctx: { workspaceFolders: string[]; homedir: string; cwd: string },
): { dir: string; expanded: boolean } {
  let v = String(raw || "").trim().replace(/^["']|["']$/g, "");
  if (!v) return { dir: "", expanded: false };
  let expanded = v !== raw;
  const subst = (from: string, to: string) => {
    if (to && v.includes(from)) {
      v = v.split(from).join(to);
      expanded = true;
    }
  };
  if (v === "~" || v.startsWith("~/")) {
    v = ctx.homedir + v.slice(1);
    expanded = true;
  }
  const ws = ctx.workspaceFolders[0] || "";
  subst("${workspaceFolder}", ws);
  subst("${workspaceRoot}", ws);
  // Trailing slashes, then a pasted `events/` level.
  v = v.replace(/[\\/]+$/, "");
  if (/(^|[\\/])events$/.test(v)) {
    v = v.replace(/[\\/]?events$/, "");
    expanded = true;
  }
  if (!/^(\/|[A-Za-z]:[\\/])/.test(v)) {
    // Relative: resolve against the first workspace folder, then cwd. The
    // extension-host cwd is not what the user means by a relative path.
    const base = ws || ctx.cwd;
    if (base) {
      v = `${base.replace(/[\\/]+$/, "")}/${v}`.replace(/[\\/]+/g, "/");
      expanded = true;
    }
  }
  return { dir: v.replace(/[\\/]+$/, ""), expanded };
}

/**
 * Candidate directories in priority order. The point of listing them rather
 * than requiring one setting: the panel must work with **zero configuration**
 * in this repo's layout (`<workspaceFolder>/system/log`), because a setting
 * that silently failed to apply used to mean a permanently empty panel.
 */
export function logDirCandidates(
  input: {
    raw: string;
    derived?: string;
    workspaceFolders: string[];
    /** One-level subdirectories of each workspace folder, if already listed. */
    folderChildren?: Record<string, string[]>;
    homedir: string;
    cwd: string;
    /** `AUTOSURG_LOG_DIR` as the extension host sees it. */
    envLogDir?: string;
    /** `AUTOSURG_WORKSPACE`: the framework puts its log tree at `<ws>/log`. */
    envWorkspace?: string;
  },
): DirCandidate[] {
  const out: DirCandidate[] = [];
  const seen = new Set<string>();
  const push = (dir: string, via: DirVia, how: string) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    out.push({ dir, via, how });
  };
  const norm = normalizeLogDirInput(input.raw, {
    workspaceFolders: input.workspaceFolders,
    homedir: input.homedir,
    cwd: input.cwd,
  });
  if (norm.dir) push(norm.dir, "setting", norm.expanded ? "autosurg.logDir（已展开写法）" : "autosurg.logDir");
  // The framework writes where AUTOSURG_LOG_DIR says (falling back to
  // <AUTOSURG_WORKSPACE>/log), so a launch that sets them needs no setting of
  // its own; trusting them here is what keeps the panel pointed at the tree the
  // running system actually used. An explicit `autosurg.logDir` still wins,
  // because that is the user's deliberate override.
  if (input.envLogDir?.trim()) push(input.envLogDir.trim(), "env", "环境变量 AUTOSURG_LOG_DIR");
  if (input.envWorkspace?.trim()) {
    push(
      `${input.envWorkspace.trim().replace(/[\\/]+$/, "")}/log`,
      "env",
      "环境变量 AUTOSURG_WORKSPACE + log",
    );
  }
  if (input.derived) push(input.derived, "modules.yaml", "由 modules.yaml 位置推导");
  for (const folder of input.workspaceFolders) {
    const base = folder.replace(/[\\/]+$/, "");
    push(`${base}/system/log`, "workspace", "工作区 + system/log");
    push(`${base}/log`, "workspace", "工作区 + log");
    for (const child of input.folderChildren?.[base] || []) {
      push(`${base}/${child}/system/log`, "search", `工作区下一层 ${child}/system/log`);
    }
  }
  return out;
}

/**
 * Best candidate: prefer one that really has `events/main-*`, then one that has
 * `events/`, then (only so the bar can show *something* actionable) the first
 * configured/derived candidate. Never invents a directory out of nothing.
 */
/**
 * Plain-text first paint, embedded into the webview HTML itself.
 *
 * Rationale: every diagnostic so far required the page's `message` listener to
 * work. Embedding the first scan result means a broken message channel, a
 * blocked inline script, or a lost handshake can no longer present as "the
 * panel shows nothing" — the numbers are in the HTML before any script runs.
 */
export function staticSummaryLines(
  res: ScanResult | undefined,
  settings: LogSettings,
  options: { scanMs: number; blocked: boolean; candidates: string[] },
): string[] {
  const VIA: Record<DirVia, string> = {
    setting: "手动设置",
    env: "环境变量",
    "modules.yaml": "modules.yaml 推导",
    workspace: "工作区默认",
    search: "工作区搜索",
    none: "无",
  };
  const out: string[] = [];
  out.push(`目录：${settings.dir || "（未能确定）"} · 来源 ${VIA[settings.dirVia] || settings.dirVia}`);
  if (settings.dirNote) {
    out.push(`注意：${settings.dirNote}`);
  }
  if (!res || options.blocked) {
    out.push(`未能开始扫描。找过的候选：${options.candidates.slice(0, 5).join(" , ") || "（无）"}`);
    out.push("面板读 <目录>/events/main-{pid}-g0.jsonl，请确认该子目录存在。");
    return out;
  }
  out.push(
    `扫描：${options.scanMs >= 0 ? options.scanMs + " ms" : "未计时"} · 会话 ${res.runs.length} 个 pid [${res.runs
      .slice(0, 6)
      .map((r) => `${r.key}${r.live ? "·在跑" : ""}`)
      .join(", ") || "无"}] · 当前 ${res.run.key || "-"}`,
  );
  out.push(
    `计数：读取 ${res.coverage.covered} 行（事件 ${res.coverage.scanned}，解析失败 ${res.coverage.parseErrors}）/ 估算 ${res.coverage.totalEstimate} 行 · 错误簇 ${res.errors.length} · 崩溃包 ${res.crashes.length} · 耗时项 ${res.latency.length}`,
  );
  for (const notice of coverageNotices(res, settings).slice(0, 4)) {
    out.push(`说明（${notice.level}）：${notice.text}`);
  }
  for (const c of res.errors.slice(0, 3)) {
    out.push(`错误 ×${c.count}：${c.signature.slice(0, 160)}`);
  }
  out.push("如果这段文字 You 能看到但下面的图表是空的，说明是页面脚本被拦，不是没有数据。".replace("You", "你"));
  return out;
}

/**
 * Explain a *non-silent* directory override. `""` = nothing to explain (nothing
 * configured, or the configured directory won). A discoverable default is fine;
 * a quiet replacement of what the user typed is not.
 */
export function dirFallbackNote(
  rawSetting: string,
  normalizedSetting: string,
  chosen: (DirCandidate & { probe: DirProbe }) | undefined,
): string {
  const want = (rawSetting || "").trim();
  if (!want) {
    return "";
  }
  if (chosen && chosen.dir === normalizedSetting && chosen.probe !== "missing") {
    return "";
  }
  const used = chosen ? `${chosen.dir}（来源：${chosen.via}）` : "无（面板会说明原因）";
  return `autosurg.logDir = ${want} 没有被采用（该目录下没有 events/main-*.jsonl，或路径不存在）；面板实际使用 ${used}。若确要用你填的那个，请核对它下面有 events/ 子目录。`;
}

export function pickLogDir(
  candidates: DirCandidate[],
  probe: (dir: string) => DirProbe,
): (DirCandidate & { probe: DirProbe }) | undefined {
  let bare: (DirCandidate & { probe: DirProbe }) | undefined;
  let first: (DirCandidate & { probe: DirProbe }) | undefined;
  for (const c of candidates) {
    const p = probe(c.dir);
    const hit = { ...c, probe: p };
    if (p === "events") return hit;
    if (p === "bare" && !bare) bare = hit;
    if (!first) first = hit;
  }
  return bare || first;
}

/** What to tell the page when there is nothing to scan. */
export interface BlockedPayload {
  type: "blocked";
  dir: string;
  via: DirVia;
  hints: string[];
}

export function blockedPayload(
  chosen: (DirCandidate & { probe: DirProbe }) | undefined,
  candidates: DirCandidate[],
): BlockedPayload {
  const hints = [
    "这个面板读 `<日志目录>/events/main-{pid}-g0.jsonl`（同一 events/ 下还有各工作进程的 `{proc}-{pid}-g{gen}.jsonl`），以及顶层的 `crashes/*.json`、`breadcrumbs/*.json` 和 `*_timing.log`。",
    "把 `autosurg.logDir` 指到包含 `events/` 子目录的那一层（不是 `events` 本身）。",
    "命令面板里的 `AutoSurg: 日志分析自检` 会逐层列出设置作用域，并搜索工作区里真正放日志的目录。",
  ];
  for (const c of candidates.slice(0, 6)) {
    hints.push(`候选：${c.dir}（${c.how}）`);
  }
  return {
    type: "blocked",
    dir: chosen && chosen.probe !== "missing" ? chosen.dir : (chosen?.dir || ""),
    via: chosen?.via || "none",
    hints,
  };
}

/**
 * What the scan depends on. The panel re-reads its settings on every refresh
 * and only rebuilds the store when this changes: the settings *event* was not
 * trustworthy enough to be the only path (the panel used to cache `logDir` from
 * activation time, so a directory configured later never took effect until a
 * window reload — that is what produced an empty run dropdown with a correct
 * `autosurg.logDir` on disk).
 */
export function scanSettingsKey(s: LogSettings): string {
  return [
    s.dir,
    s.windowBytes,
    s.totalWindowBytes,
    s.timingWindowBytes,
    s.alertBurstWindowMs,
    s.alertBurstMinCount,
  ].join("|");
}

/** `alertP95Overrides["module.action"] → alertP95Ms` (design §12). */
export function effectiveP95(
  settings: Pick<LogSettings, "alertP95Ms" | "alertP95Overrides">,
  module: string,
  action: string,
): number {
  const key = `${module}.${action}`;
  const override = settings.alertP95Overrides?.[key];
  return typeof override === "number" && Number.isFinite(override)
    ? override
    : settings.alertP95Ms;
}

/* -------------------------------------------------------------- ui plumbing */

export type ViewName = "crashes" | "errors" | "latency" | "trace" | "table";

export interface Notice {
  level: "info" | "warn" | "error";
  text: string;
}

/** Directory-level failure: a banner plus a pointer to the setting. */
export function dirMissingNotice(): Notice {
  return {
    level: "error",
    text: "找不到日志目录。请设置 autosurg.logDir（留空时按 modules.yaml 同级 log/ 推导）。",
  };
}

export function scanErrorNotice(error: unknown): Notice {
  return {
    level: "error",
    text: `读取日志失败：${String(error instanceof Error ? error.message : error)}`,
  };
}

/**
 * Every reason the numbers below are not the whole truth, in one honest list.
 * `coverage.estimated` is not a warning about correctness — reading a byte
 * window is the intended behaviour — so it is `info`, while anything that can
 * hide evidence is `warn`.
 */
export function coverageNotices(res: ScanResult, settings: LogSettings): Notice[] {
  const out: Notice[] = [];
  if (res.coverage.skippedFiles > 0) {
    const mb = (n: number) => Math.round((n / 1024 / 1024) * 10) / 10;
    out.push({
      level: "warn",
      text: `本轮读取有总预算（每文件 ${mb(res.coverage.windowBytes)} MB / 合计 ${mb(res.coverage.totalWindowBytes || settings.totalWindowBytes)} MB）：跳过 ${res.coverage.skippedFiles} 个较旧文件（约 ${mb(res.coverage.skippedBytes)} MB），先读最新的那些。分母仍按属主全集估算，所以数字是采样而非全量。`,
    });
  }

  if (res.coverage.timingTruncatedFiles > 0) {
    const mb = (n: number) => Math.round((n / 1024 / 1024) * 10) / 10;
    out.push({
      level: "info",
      text: `阶段耗时只解析了 ${res.coverage.timingTruncatedFiles} 个 timing 文件末尾各 ${mb(res.coverage.timingWindowBytes)} MB（共 ${mb(res.coverage.timingBytesTotal)} MB 里读了 ${mb(res.coverage.timingBytesRead)} MB）：这些文件没有时间戳，全量重读会把面板卡住，所以按尾部窗口采样。`,
    });
  }
  if (settings.dirNote) {
    // Directory override: first thing the user should read.
    out.push({ level: "warn", text: settings.dirNote });
  }
  if (res.runs.length === 0 && res.run.unattributed.length === 0) {
    // The most common "panel shows nothing" cause: wrong directory (or the log
    // root itself instead of the dir holding the JSONL files). Saying "0 rows"
    // without this reads exactly like a broken panel.
    out.push({
      level: "warn",
      text: `没有读到任何日志文件：检查一下设置里的日志目录（当前：${settings.dir || "（未设置）"}）。面板读 <log>/events/*.jsonl，请先确认该子目录存在且有 main-{pid}-g0.jsonl。`,
    });
    return out;
  }
  if (res.unanchored) {
    out.push({
      level: "warn",
      text: `没有 main-* 锚点文件：本次扫描没有 run 边界，崩溃列表按已读区间全量显示（${res.run.unattributed.length} 个文件无法归属）。`,
    });
  } else if (res.run.unattributed.length > 0) {
    out.push({
      level: "warn",
      text: `${res.run.unattributed.length} 个事件文件无法归属到任何 run，已从本次统计中排除（而不是并入最新 run）。`,
    });
  }
  if (res.coverage.estimated) {
    out.push({
      level: "info",
      text: `按每文件 ${Math.round(settings.windowBytes / 1024 / 1024)} MB 字节窗口读取尾部，总行数是估算值：已读 ${res.coverage.covered} / 保留 ${res.coverage.scanned} / 估算总量 ${res.coverage.totalEstimate}。`,
    });
  }
  if (res.coverage.rotated) {
    out.push({
      level: "warn",
      text: "检测到日志轮转/截断：窗口起点之前的内容已不在本次读到的字节里。",
    });
  }
  if (res.coverage.parseErrors > 0) {
    out.push({
      level: "warn",
      text: `${res.coverage.parseErrors} 行没能解析（含 timing 未命中行），已计数而不是静默跳过。`,
    });
  }
  return out;
}

/* ----------------------------------------------------------------- snapshot */

export interface RunRow {
  key: number;
  files: number;
  minTs: string;
  maxTs: string;
  live: boolean;
  unattributed: number;
  selected: boolean;
}

export interface Liveness {
  /** `/api/system` reachable right now. */
  reachable: boolean;
  crashCount?: number;
  lastCrashId?: string;
  error?: string;
}

export interface SnapshotPayload {
  type: "snapshot";
  dir: string;
  dirVia: DirVia;
  runKey: number;
  runs: RunRow[];
  coverage: ScanCoverage;
  /** Inline with the coverage line so a threshold can never be guessed. */
  thresholds: { default: number; overrides: Record<string, number> };
  activeView: ViewName;
  refreshMs: number;
  notices: Notice[];
  liveness: Liveness | null;
  counts: {
    errors: number;
    crashCount: number;
    latencyRows: number;
    matchedRows?: number;
    traceRows?: number;
  };
}

function runRow(
  run: ScanResult["run"],
  selectedKey: number,
): RunRow {
  return {
    key: run.key,
    files: run.files.length,
    minTs: run.minTs,
    maxTs: run.maxTs,
    live: run.live,
    unattributed: run.unattributed.length,
    selected: run.key === selectedKey,
  };
}

export function snapshotPayload(
  res: ScanResult,
  settings: LogSettings,
  options: {
    activeView: ViewName;
    liveness: Liveness | null;
    matchedRows?: number;
    traceRows?: number;
  },
): SnapshotPayload {
  return {
    type: "snapshot",
    dir: settings.dir,
    dirVia: settings.dirVia,
    runKey: res.run.key,
    runs: res.runs.map((run) => runRow(run, res.run.key)),
    coverage: res.coverage,
    thresholds: {
      default: settings.alertP95Ms,
      overrides: { ...settings.alertP95Overrides },
    },
    activeView: options.activeView,
    refreshMs: settings.refreshMs,
    notices: coverageNotices(res, settings),
    liveness: options.liveness,
    counts: {
      errors: res.errors.length,
      crashCount: res.crashes.length,
      latencyRows: res.latency.length,
      matchedRows: options.matchedRows,
      traceRows: options.traceRows,
    },
  };
}

/* ---------------------------------------------------------------- the table */

export interface TableFilter {
  text?: string;
  regex?: boolean;
  levels?: string[];
  modules?: string[];
  /** Restrict to the `[ts-30s, ts+5s]` window of one crash bundle. */
  contextCrashId?: string;
}

export interface TableRow {
  ts: string;
  level: string;
  module: string;
  logger: string;
  function: string;
  line: number;
  event: string;
  /** Truncated for rendering; CSV export always uses the full line. */
  message: string;
  truncated: boolean;
  requestId: string;
  action: string;
  durationMs?: number;
  status?: string;
  pid: number;
  generation: number | null;
  frameNumber?: number;
  file: string;
  /** `-` never joins a trace; the row says so instead of looking blank. */
  noRequestId: boolean;
}

export interface TablePayload {
  type: "view:table";
  rows: TableRow[];
  offset: number;
  hasMore: boolean;
  /** Rows matching the filter — never presented as a total. */
  matched: number;
  /** Unfiltered denominators (design §6: filters must not move these). */
  coverage: ScanCoverage;
  filter: TableFilter;
  contextOf?: { crashId: string; pid: number; generation: number };
  filterError?: string;
}

export const TABLE_PAGE = 1000;
const DISPLAY_MESSAGE_MAX = 600;

function basename(file: string): string {
  const parts = file.split(/[\\/]/);
  return parts[parts.length - 1] ?? file;
}

function rowOf(ev: Ev): TableRow {
  const message = ev.message ?? "";
  const truncated = message.length > DISPLAY_MESSAGE_MAX;
  return {
    ts: ev.ts,
    level: ev.level,
    module: ev.module,
    logger: ev.logger,
    function: ev.function,
    line: ev.line,
    event: ev.event,
    message: truncated ? message.slice(0, DISPLAY_MESSAGE_MAX) : message,
    truncated,
    requestId: ev.request_id,
    action: ev.action,
    durationMs: ev.duration_ms,
    status: ev.status,
    pid: ev.pid,
    generation: ev.worker_generation,
    frameNumber: ev.frame_number,
    file: basename(ev.file),
    noRequestId: ev.request_id === "-",
  };
}

/**
 * Newest-first paging over the events that pass the filter.
 *
 * Walks the sorted array from the end, so a page costs `offset + limit` work
 * instead of filtering a possibly 300k-row window on every refresh.
 */
export function tablePayload(
  res: ScanResult,
  filter: TableFilter,
  offset = 0,
  limit = TABLE_PAGE,
): TablePayload {
  let source = res.events;
  let contextOf: TablePayload["contextOf"];
  if (filter.contextCrashId) {
    const bundle = res.crashes.find((c) => c.crash_id === filter.contextCrashId);
    if (bundle) {
      source = crashContext(source, bundle);
      contextOf = {
        crashId: bundle.crash_id,
        pid: bundle.pid,
        generation: bundle.worker_generation,
      };
    }
  }

  let matcher: (haystack: string) => boolean = () => true;
  let filterError: string | undefined;
  const text = filter.text?.trim();
  if (text) {
    if (filter.regex) {
      try {
        const re = new RegExp(text, "i");
        matcher = (haystack) => re.test(haystack);
      } catch (error) {
        filterError = `正则无法编译：${String(error instanceof Error ? error.message : error)}（已忽略文本条件）`;
      }
    } else {
      const lower = text.toLowerCase();
      matcher = (haystack) => haystack.toLowerCase().includes(lower);
    }
  }
  const levels = filter.levels && filter.levels.length > 0 ? new Set(filter.levels) : undefined;
  const modules = filter.modules && filter.modules.length > 0 ? new Set(filter.modules) : undefined;

  const passes = (ev: Ev): boolean => {
    if (levels && !levels.has(ev.level)) {
      return false;
    }
    if (modules && !modules.has(ev.module)) {
      return false;
    }
    if (!matcher(
      `${ev.message} ${ev.module} ${ev.logger} ${ev.function} ${ev.event} ${ev.action} ${ev.request_id} ${ev.level}`,
    )) {
      return false;
    }
    return true;
  };

  let matched = 0;
  const rows: TableRow[] = [];
  // Reverse iteration, but `matched` still counts the whole set because the
  // panel has to show "过滤后 N / 已读 M".
  for (let i = source.length - 1; i >= 0; i -= 1) {
    const ev = source[i] as Ev;
    if (!passes(ev)) {
      continue;
    }
    if (matched >= offset && rows.length < limit) {
      rows.push(rowOf(ev));
    }
    matched += 1;
  }

  return {
    type: "view:table",
    rows,
    offset,
    hasMore: matched > offset + rows.length,
    matched,
    coverage: res.coverage,
    filter,
    contextOf,
    filterError,
  };
}

/* ------------------------------------------------------------ error clusters */

export interface ErrorRow {
  signature: string;
  level: string;
  module: string;
  logger: string;
  function: string;
  line: number | null;
  count: number;
  forwardedCopies: number;
  nativeCopies: number;
  firstTs: string;
  lastTs: string;
  burst: boolean;
  bursts: ErrorCluster["bursts"];
  template: string;
  sample: Array<{ ts: string; message: string; level: string; module: string; requestId: string }>;
}

export interface ErrorsPayload {
  type: "view:errors";
  clusters: ErrorRow[];
  truncated: boolean;
  scanned: number;
  estimated: boolean;
  /** Forwarded/native split explained, because it changes how loud an incident was. */
  forwardedNote?: string;
  burstsNote: string;
  foldNote: string;
}

const ERRORS_PAGE = 40;

function errorRow(cluster: ErrorCluster): ErrorRow {
  return {
    signature: cluster.signature,
    level: cluster.level,
    module: cluster.module,
    logger: cluster.logger,
    function: cluster.function,
    line: cluster.line,
    count: cluster.count,
    forwardedCopies: cluster.forwardedCopies,
    nativeCopies: cluster.nativeCopies,
    firstTs: cluster.firstTs,
    lastTs: cluster.lastTs,
    burst: cluster.burst,
    bursts: cluster.bursts,
    template: cluster.template,
    sample: cluster.sample.slice(0, 5).map((ev) => ({
      ts: ev.ts,
      message: ev.message.length > DISPLAY_MESSAGE_MAX
        ? `${ev.message.slice(0, DISPLAY_MESSAGE_MAX)}…`
        : ev.message,
      level: ev.level,
      module: ev.module,
      requestId: ev.request_id,
    })),
  };
}

export function errorsPayload(
  res: ScanResult,
  settings: LogSettings,
): ErrorsPayload {
  const clusters = res.errors.slice(0, ERRORS_PAGE).map(errorRow);
  const forwarded = res.errors.reduce((sum, c) => sum + c.forwardedCopies, 0);
  return {
    type: "view:errors",
    clusters,
    truncated: res.errors.length > ERRORS_PAGE,
    scanned: res.coverage.scanned,
    estimated: res.coverage.estimated,
    forwardedNote:
      forwarded > 0
        ? `其中 ${forwarded} 行是 runtime.managed_worker 转发的子进程输出，已按消息文本与子进程自身记录合并，不重复计一次故障。`
        : undefined,
    burstsNote:
      "时间带来自连续 burst 段本身（不是等宽分桶直方图），避免把突发计数投影成虚构的分布。",
    foldNote: `同签名折叠条件：相邻间隔 ≤ ${settings.alertBurstWindowMs} ms 且单段计数 ≥ ${settings.alertBurstMinCount}。不设持久静音规则——静音会遮蔽证据。`,
  };
}

/** Rows behind one cluster, for "展开全量". */
export function clusterExpandPayload(
  res: ScanResult,
  signature: string,
  limit = 200,
): { type: "view:clusterExpand"; signature: string; rows: TableRow[]; total: number } {
  const events = clusterBySignature(res.events, signature);
  return {
    type: "view:clusterExpand",
    signature,
    rows: events.slice(Math.max(0, events.length - limit)).map(rowOf),
    total: events.length,
  };
}

/* ------------------------------------------------------------------ latency */

export interface LatencyRow {
  module: string;
  action: string;
  source: LatencyStat["source"];
  count: number;
  failed: number;
  p50: number;
  p90: number;
  p95: number;
  max: number;
  buckets: number[];
  threshold: number;
  over: boolean;
  note: string;
}

export interface StageRow {
  kind: string;
  file: string;
  samples: number;
  stages: Array<{ key: string; n: number; p50: number; p95: number; max: number }>;
  /** The largest sub-stage, used for the stacked bar. */
  dominant: string;
}

export interface LatencyPayload {
  type: "view:latency";
  stats: LatencyRow[];
  gap: ScanResult["gap"];
  /** Sentence, not an empty list: see `latency.ts` header comment. */
  gapNote: string;
  stages: StageRow[];
  stagesNote: string;
  sourceNote: string;
}

export function latencyPayload(
  res: ScanResult,
  settings: LogSettings,
): LatencyPayload {
  const stats = res.latency.map((stat): LatencyRow => {
    const threshold = effectiveP95(settings, stat.module, stat.action);
    return {
      module: stat.module,
      action: stat.action,
      source: stat.source,
      count: stat.count,
      failed: stat.failed,
      p50: round2(stat.p50),
      p90: round2(stat.p90),
      p95: round2(stat.p95),
      max: round2(stat.max),
      buckets: stat.buckets,
      threshold,
      over: threshold > 0 && stat.p95 > threshold,
      note: samplingNote(stat.count),
    };
  });

  const unmeasurable =
    res.gap.orchSpans > 0 && res.gap.orchUnmatched === res.gap.orchSpans;
  const gapNote = unmeasurable
    ? `传输/排队时间在本构建不可测：编排层与 worker 各用独立 request_id 计数器，${res.gap.orchSpans} 条编排 span 没有一条能和 worker span 对上（不是传输为 0）。需要系统侧 frame.request（设计 §10）。`
    : res.gap.orchSpans === 0
      ? "窗口内没有编排层 RPC 样本。"
      : `编排层 ${res.gap.orchSpans} 条 span，${res.gap.orchUnmatched} 条找不到对应 worker span。`;

  const byKind = new Map<string, { file: string; rows: typeof res.stages }>();
  for (const sample of res.stages) {
    const existing = byKind.get(sample.kind);
    if (existing) {
      existing.rows.push(sample);
    } else {
      byKind.set(sample.kind, { file: sample.file, rows: [sample] });
    }
  }
  const stages: StageRow[] = [];
  for (const [kind, group] of byKind) {
    const keys = new Map<string, number[]>();
    for (const sample of group.rows) {
      for (const [key, value] of Object.entries(sample.stages)) {
        const list = keys.get(key) ?? [];
        list.push(value);
        keys.set(key, list);
      }
    }
    const rows = [...keys.entries()]
      .map(([key, values]) => {
        const ascending = [...values].sort((a, b) => a - b);
        return {
          key,
          n: ascending.length,
          p50: round2(ascending[Math.floor(ascending.length / 2)] ?? 0),
          p95: round2(ascending[Math.min(ascending.length - 1, Math.ceil(ascending.length * 0.95) - 1)] ?? 0),
          max: round2(ascending[ascending.length - 1] ?? 0),
        };
      })
      .sort((a, b) => b.p95 - a.p95);
    stages.push({
      kind,
      file: group.file,
      samples: group.rows.length,
      stages: rows,
      dominant: rows.length > 0 ? (rows[0] as StageRow["stages"][number]).key : "",
    });
  }
  stages.sort((a, b) => b.samples - a.samples);

  return {
    type: "view:latency",
    stats,
    gap: res.gap,
    gapNote,
    stages,
    stagesNote:
      "timing 文件不带时间戳：时间轴是按文件 mtime 投影的，只能看量级分布，不能当成事件真实发生时刻。",
    sourceNote:
      "compute = worker 侧 compute.request.end；orch = 编排层 orch.compute.rpc 视角。两者口径不同，永远不合并成一个 p95。",
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/* -------------------------------------------------------------------- trace */

export interface TracePayload {
  type: "view:trace";
  query: { rid?: string; frameNumber?: number };
  mode: "recent" | "rid" | "frame";
  rows: Array<TraceRow & { widthPct: number; tickOnly: boolean }>;
  truncatedRows: number;
  meta: TraceMeta;
  notes: Notice[];
}

const TRACE_ROWS_MAX = 800;
/** Deliberately small: an unbounded recent view would flood the webview. */
const RECENT_RIDS = 30;

export function tracePayload(
  res: ScanResult,
  query: { rid?: string; frameNumber?: number },
): TracePayload {
  const trace = buildTrace(res.events, {
    rid: query.rid,
    frameNumber: query.frameNumber,
    maxRids: query.rid || query.frameNumber !== undefined ? undefined : RECENT_RIDS,
  });
  const maxMs = trace.rows.reduce((max, row) => Math.max(max, row.durMs ?? 0), 0);
  const rows = trace.rows.slice(0, TRACE_ROWS_MAX).map((row) => ({
    ...row,
    durMs: row.durMs === undefined ? null : row.durMs,
    widthPct: maxMs > 0 && row.durMs ? Math.max((row.durMs / maxMs) * 100, 0.5) : 0.5,
    tickOnly: row.durMs === null || row.durMs === undefined,
  }));

  const notes: Notice[] = [];
  if (query.frameNumber !== undefined && trace.meta.frameTraceUnsupported) {
    notes.push({
      level: "warn",
      text: "按帧号关联在本构建不可用：日志里没有任何 frame.request 记录（设计 §10 的系统侧改动未实现）。这里不做时间邻近猜测。",
    });
  } else if (query.frameNumber !== undefined && trace.meta.frameHasNoRequest) {
    notes.push({
      level: "info",
      text: `帧 ${query.frameNumber} 存在，但没有触发任何 request（丢帧或未路由）——这本身就是答案。`,
    });
  }
  if (query.rid && rows.length === 0) {
    notes.push({
      level: "warn",
      text: `没有找到 request_id ${query.rid}：可能不在字节窗口内，或本就与编排层不同源（两套独立计数器）。`,
    });
  }
  if (trace.meta.truncatedRids) {
    notes.push({
      level: "info",
      text: `rid 数量超过上限 ${RECENT_RIDS}，已截断（换 rid 精确查询可看全）。`,
    });
  }
  if (rows.length > TRACE_ROWS_MAX || trace.rows.length > TRACE_ROWS_MAX) {
    notes.push({ level: "info", text: `瀑布行超过 ${TRACE_ROWS_MAX} 条已截断。` });
  }
  notes.push({
    level: "info",
    text: "request_id 为 \"-\" 的事件不参与瀑布（它们没有关联请求）。",
  });

  return {
    type: "view:trace",
    query,
    mode: query.frameNumber !== undefined ? "frame" : query.rid ? "rid" : "recent",
    rows,
    truncatedRows: Math.max(0, trace.rows.length - TRACE_ROWS_MAX),
    meta: trace.meta,
    notes,
  };
}

/* ------------------------------------------------------------------- crashes */

/** `splitKind` reads extra keys the bundle may or may not carry. */
function kindOf(bundle: CrashBundle) {
  return splitKind(bundle as unknown as Record<string, unknown> & { kind: string });
}

export interface CrashRow {
  crashId: string;
  ts: string;
  module: string;
  workerKey: string;
  exitKind: string;
  moduleKind: string;
  kindRaw: string;
  reason: string;
  signalName: string | null;
  exitCode: number | null;
  oom: string;
  oomAtStart: number | null;
  oomNow: number | null;
  generation: number;
  attempt: number;
  autoRestart: boolean;
  pid: number;
  /** Verbatim from `diagnoseCrash()`. */
  verdict: string;
  hint: string;
  action?: string;
  contextCount: number;
}

export interface CrashDetail extends CrashRow {
  stderrTail: string[];
  stdoutTail: string[];
  lastRequest: string;
  dropStats: string;
  mismatch?: { runtime: string; builder: string; runtimeLabel?: string; builderLabel?: string };
  engineCandidates: string[];
  ambiguousEngine: boolean;
  evidence: string[];
  causes: Array<{ line: string; why: string }>;
  refs: Array<{ file: string; line?: number; func?: string; raw: string }>;
  lastRequestText: string;
  stderrPath?: string;
  stdoutPath?: string;
}

export interface CrashesPayload {
  type: "view:crashes";
  items: CrashRow[];
  activeId?: string;
  detail?: CrashDetail;
  kindNote: string;
  emptyNote?: string;
}

/**
 * `kind` is clobbered in the bundle itself: `_record_worker_crash()` sets it to
 * `spec.kind` and then spreads `**classified`, and `classify_exit()` also
 * returns a `kind`. The panel shows both halves rather than picking one.
 */
const KIND_NOTE =
  "kind 有两个来源：系统 `_record_worker_crash()` 先写 spec.kind，再被 classify_exit() 的 kind 覆盖，所以面板同时显示「退出分类」和「模块类别」。当前系统不把 spec.kind 单独落盘，因此「模块类别」一列是空的 —— 这是采集侧的信息丢失，不是没加载出来（module/worker_key 仍可用于定位）。";

function crashRow(bundle: CrashBundle, events: Ev[]): CrashRow {
  const split = kindOf(bundle);
  const diagnosis = diagnoseCrash(bundle);
  return {
    crashId: bundle.crash_id,
    ts: bundle.ts,
    module: bundle.module,
    workerKey: bundle.worker_key,
    exitKind: split.exitKind,
    moduleKind: split.moduleKind,
    kindRaw: bundle.kind,
    reason: bundle.reason,
    signalName: bundle.signal_name,
    exitCode: bundle.exit_code,
    oom: bundle.oom,
    oomAtStart: bundle.oom_kill_at_start,
    oomNow: bundle.oom_kill_now,
    generation: bundle.worker_generation,
    attempt: bundle.attempt,
    autoRestart: bundle.auto_restart,
    pid: bundle.pid,
    verdict: diagnosis.verdict,
    hint: diagnosis.hint,
    action: diagnosis.action,
    contextCount: crashContext(events, bundle).length,
  };
}

export function crashesPayload(
  res: ScanResult,
  activeId?: string,
): CrashesPayload {
  const items = res.crashes.map((bundle) => crashRow(bundle, res.events));
  const chosen = activeId
    ? res.crashes.find((bundle) => bundle.crash_id === activeId) ?? res.crashes[0]
    : res.crashes[0];
  const payload: CrashesPayload = {
    type: "view:crashes",
    items,
    kindNote: KIND_NOTE,
    emptyNote:
      res.crashes.length === 0
        ? "这个 run 的 crashes/ 目录里没有崩溃包。（system/log/crashes 为空 ≠ 系统从未崩过：只说明窗口内没有崩溃包落盘。）这一页只讲崩溃；要看日志行点「原始事件」，要看报错集中度点「错误聚类」，要看快慢点「耗时分布」。"
        : undefined,
  };
  if (chosen) {
    const base = items.find((item) => item.crashId === chosen.crash_id) ?? items[0];
    if (base) {
      const diagnosis = diagnoseCrash(chosen);
      payload.activeId = base.crashId;
      payload.detail = {
        ...base,
        stderrTail: chosen.stderr_tail,
        stdoutTail: chosen.stdout_tail,
        lastRequest: JSON.stringify(chosen.last_request ?? {}, null, 2),
        dropStats: JSON.stringify(chosen.drop_stats ?? {}, null, 2),
        mismatch: diagnosis.mismatch
          ? {
              runtime: diagnosis.mismatch.runtime,
              builder: diagnosis.mismatch.builder,
              runtimeLabel: diagnosis.mismatch.runtimeLabel,
              builderLabel: diagnosis.mismatch.builderLabel,
            }
          : undefined,
        engineCandidates: diagnosis.engineCandidates,
        ambiguousEngine: diagnosis.ambiguousEngine,
        evidence: diagnosis.evidence,
        causes: diagnosis.causes.map((cause) => ({ line: cause.message, why: `${cause.name}（${cause.stream}）` })),
        refs: diagnosis.refs,
        lastRequestText: describeLastRequestSafe(chosen),
        stderrPath: chosen.stderr_path,
        stdoutPath: chosen.stdout_path,
      };
    }
  }
  return payload;
}

function describeLastRequestSafe(bundle: CrashBundle): string {
  const request = bundle.last_request;
  if (!request || Object.keys(request).length === 0) {
    return "（崩溃包里没有 last_request 快照）";
  }
  return JSON.stringify(request);
}

/* ------------------------------------------------------------------- exports */

const CSV_HEADER = [
  "ts",
  "level",
  "module",
  "logger",
  "function",
  "line",
  "event",
  "action",
  "request_id",
  "duration_ms",
  "status",
  "pid",
  "worker_generation",
  "frame_number",
  "file",
  "message",
];

function csvCell(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function collectFilteredEvents(res: ScanResult, filter: TableFilter): Ev[] {
  let source = res.events;
  if (filter.contextCrashId) {
    const bundle = res.crashes.find((c) => c.crash_id === filter.contextCrashId);
    if (bundle) {
      source = crashContext(source, bundle);
    }
  }
  let matcher: (haystack: string) => boolean = () => true;
  const text = filter.text?.trim();
  if (text) {
    if (filter.regex) {
      try {
        const re = new RegExp(text, "i");
        matcher = (haystack) => re.test(haystack);
      } catch {
        matcher = () => true;
      }
    } else {
      const lower = text.toLowerCase();
      matcher = (haystack) => haystack.toLowerCase().includes(lower);
    }
  }
  const levels =
    filter.levels && filter.levels.length > 0 ? new Set(filter.levels) : undefined;
  const modules =
    filter.modules && filter.modules.length > 0 ? new Set(filter.modules) : undefined;
  return source.filter((ev) => {
    if (levels && !levels.has(ev.level)) {
      return false;
    }
    if (modules && !modules.has(ev.module)) {
      return false;
    }
    return matcher(
      `${ev.message} ${ev.module} ${ev.logger} ${ev.function} ${ev.event} ${ev.action} ${ev.request_id} ${ev.level}`,
    );
  });
}

/** Full messages, no display truncation, CRLF-safe; newest row first. */
export function tableCsv(res: ScanResult, filter: TableFilter): string {
  const events = [...collectFilteredEvents(res, filter)].reverse();
  const lines = [CSV_HEADER.join(",")];
  for (const ev of events) {
    lines.push(
      [
        ev.ts,
        ev.level,
        ev.module,
        ev.logger,
        ev.function,
        ev.line,
        ev.event,
        ev.action,
        ev.request_id,
        ev.duration_ms,
        ev.status,
        ev.pid,
        ev.worker_generation,
        ev.frame_number,
        basename(ev.file),
        ev.message,
      ].map(csvCell).join(","),
    );
  }
  return lines.join("\r\n");
}

/**
 * Crash report. The front matter keeps the *raw classified fields* verbatim so a
 * reader can re-derive the verdict; the prose verdict is appended unchanged.
 */
export function crashMarkdown(res: ScanResult, crashId: string): string {
  const bundle = res.crashes.find((c) => c.crash_id === crashId);
  if (!bundle) {
    return "";
  }
  const diagnosis = diagnoseCrash(bundle);
  const split = kindOf(bundle);
  const context = crashContext(res.events, bundle);
  const front = [
    "---",
    `crash_id: ${bundle.crash_id}`,
    `ts: ${bundle.ts}`,
    `module: ${bundle.module}`,
    `worker_key: ${bundle.worker_key}`,
    `pid: ${bundle.pid}`,
    `worker_generation: ${bundle.worker_generation}`,
    `reason: ${bundle.reason}`,
    `kind: ${bundle.kind}`,
    `kind_exit_classification: ${split.exitKind}`,
    `kind_module: ${split.moduleKind}`,
    `exit_code: ${bundle.exit_code ?? ""}`,
    `signal: ${bundle.signal ?? ""}`,
    `signal_name: ${bundle.signal_name ?? ""}`,
    `oom: ${bundle.oom}`,
    `oom_kill_at_start: ${bundle.oom_kill_at_start ?? ""}`,
    `oom_kill_now: ${bundle.oom_kill_now ?? ""}`,
    `auto_restart: ${bundle.auto_restart}`,
    `attempt: ${bundle.attempt}`,
    `source_run: ${res.run.key}`,
    `scanned_events: ${res.coverage.scanned}`,
    "---",
  ];
  const body = [
    "",
    "## 判定",
    "",
    diagnosis.verdict,
    "",
    diagnosis.hint,
    "",
    diagnosis.action ? `建议：${diagnosis.action}` : "",
    "",
    "## 证据（bundle 自带字段与系统原文）",
    "",
    ...diagnosis.evidence.map((line) => `- ${line}`),
    "",
    "## 可疑原因行",
    "",
    ...diagnosis.causes.map((cause) => `- \`${cause.message}\` — ${cause.name}（${cause.stream}）`),
    "",
    "## stderr_tail",
    "",
    "```",
    ...bundle.stderr_tail,
    "```",
    "",
    "## stdout_tail",
    "",
    "```",
    ...bundle.stdout_tail,
    "```",
    "",
    "## last_request",
    "",
    "```json",
    JSON.stringify(bundle.last_request ?? {}, null, 2),
    "```",
    "",
    `## 上下文事件（pid ${bundle.pid} · gen ${bundle.worker_generation} · -30s/+5s，共 ${context.length} 条）`,
    "",
    "| ts | level | module | logger:function:line | event | rid | message |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...context
      .slice(Math.max(0, context.length - 200))
      .map((ev) =>
        `| ${ev.ts} | ${ev.level} | ${ev.module} | ${ev.logger}:${ev.function}:${ev.line} | ${ev.event} | ${ev.request_id} | ${inline(ev.message, 200)} |`,
      ),
    "",
  ];
  return `${front.join("\n")}\n${body.join("\n")}`;
}

function inline(text: string, max: number): string {
  const flat = text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/* ------------------------------------------------------------------- alerts */

export interface CrashAlert {
  crashId: string;
  text: string;
}

/** Only bundles not seen before (`seen` is updated by the caller). */
export function newCrashAlerts(
  res: ScanResult,
  seen: ReadonlySet<string>,
): { alerts: CrashAlert[]; next: Set<string> } {
  const next = new Set(seen);
  const alerts: CrashAlert[] = [];
  for (const bundle of res.crashes) {
    if (seen.has(bundle.crash_id)) {
      continue;
    }
    next.add(bundle.crash_id);
    alerts.push({
      crashId: bundle.crash_id,
      text: `新崩溃：${bundle.module || bundle.worker_key || "?"} ${bundle.reason || bundle.kind}${bundle.signal_name ? ` (${bundle.signal_name})` : ""}`,
    });
  }
  return { alerts, next };
}

export function burstAlerts(
  res: ScanResult,
  settings: LogSettings,
  seen: ReadonlySet<string>,
): { alerts: Array<{ signature: string; text: string }>; next: Set<string> } {
  const next = new Set(seen);
  const alerts: Array<{ signature: string; text: string }> = [];
  for (const cluster of res.errors) {
    if (!cluster.burst || cluster.count < settings.alertBurstMinCount) {
      continue;
    }
    if (seen.has(cluster.signature)) {
      continue;
    }
    next.add(cluster.signature);
    alerts.push({
      signature: cluster.signature,
      text: `错误刷屏：${cluster.module || cluster.logger || "?"} ${cluster.count}× ${cluster.template}`.slice(0, 300),
    });
  }
  return { alerts, next };
}

/**
 * p95 must breach the threshold on three consecutive refreshes before it is
 * worth a notification; one spike (e.g. first frame) is normal here.
 */
export function p95Alerts(
  res: ScanResult,
  settings: LogSettings,
  streaks: Readonly<Record<string, number>>,
): { alerts: Array<{ key: string; text: string }>; next: Record<string, number> } {
  const next: Record<string, number> = {};
  const alerts: Array<{ key: string; text: string }> = [];
  for (const stat of res.latency) {
    const key = `${stat.source}|${stat.module}.${stat.action}`;
    const threshold = effectiveP95(settings, stat.module, stat.action);
    if (threshold <= 0 || stat.count < 5) {
      continue;
    }
    if (stat.p95 <= threshold) {
      continue;
    }
    const streak = (streaks[key] ?? 0) + 1;
    next[key] = streak;
    if (streak === 3) {
      alerts.push({
        key,
        text: `${stat.module}.${stat.action}（${stat.source}）p95 ${round2(stat.p95)}ms 连续 3 次超过阈值 ${threshold}ms`,
      });
    }
  }
  return { alerts, next };
}
