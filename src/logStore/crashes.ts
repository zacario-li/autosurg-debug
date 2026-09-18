import * as fs from "node:fs";
import * as path from "node:path";
import type { CrashBundle, Ev } from "./types";
import { CRASHES_SUBDIR } from "./runs";

export const CONTEXT_BEFORE_MS = 30_000;
export const CONTEXT_AFTER_MS = 5_000;

/**
 * Events in `[ts-30s, ts+5s]`, for the crashed process *only*.
 *
 * Both `pid` and `worker_generation` must match: pid alone would blend a
 * restarted generation into the old one, generation alone would blend every
 * replica (`stereo#0` and `stereo#1` are both generation 1). The 30s lookback
 * matters because TensorRT/CUDA diagnostics surface asynchronously — the fatal
 * native line is usually well above the wrapper that noticed it.
 */
export function crashContext(
  events: Ev[],
  bundle: CrashBundle,
  opts: { excludeRid?: string } = {},
): Ev[] {
  const at = Date.parse(bundle.ts);
  if (Number.isNaN(at)) {
    return [];
  }
  const lower = at - CONTEXT_BEFORE_MS;
  const upper = at + CONTEXT_AFTER_MS;
  return events.filter((ev) => {
    if (opts.excludeRid !== undefined && ev.request_id === opts.excludeRid) {
      return false;
    }
    if (ev.pid !== bundle.pid || ev.worker_generation !== bundle.worker_generation) {
      return false;
    }
    const ms = Date.parse(ev.ts);
    return ms >= lower && ms <= upper;
  });
}

export interface KindSplit {
  exitKind: string;
  moduleKind: string;
}

/**
 * `_record_worker_crash()` sets `kind` to `spec.kind` (`ingress|compute|gateway`)
 * and then spreads `**classified`, and `classify_exit()` also returns a `kind`
 * (`ok|signal|error|running`) — so the classified value wins and the module
 * kind is lost from the bundle. We keep both by convention instead of silently
 * labeling a compute worker as "signal".
 */
export function splitKind(bundle: Pick<CrashBundle, "kind"> & Record<string, unknown>): KindSplit {
  const explicit = bundle["module_kind"] ?? bundle["spec_kind"];
  return {
    exitKind: String(bundle.kind ?? ""),
    moduleKind: String(explicit ?? ""),
  };
}

/**
 * TensorRT's own logger line: `[09/05/2026-18:28:26] [TRT] [W] …`. The timestamp
 * prefix is optional because the same tag also lands in `stderr_tail` without
 * it. Severity `W`/`I` lines are noise; `E`/`C` lines are evidence.
 */
const TRT_LOGGER_RE = /^(?:\[[^\]]*\]\s*)?\[TRT\]\s*\[([WICE])\]/;

/** Engine-loading lines that happen to come from the TRT logger are evidence. */
const ENGINE_SIGNAL_RE =
  /deserialize|engine|execution context|version MISMATCH|not found|checksum|cuda/i;

/**
 * Noise = TRT logger `W`/`I` lines, Python warnings, and blanks.
 *
 * NOT a fixed vocabulary of engine bookkeeping phrases: a worker that dies
 * during engine load prints the TRT logger's warnings last, so "show the tail"
 * alone blames TensorRT's bookkeeping for a failure that happened elsewhere.
 * Severity `E` lines survive even when they come from the same logger.
 */
export function isNoise(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "") {
    return true;
  }
  const m = TRT_LOGGER_RE.exec(trimmed);
  if (m) {
    const severity = m[1] as string;
    if (severity === "E" || severity === "C") {
      return false;
    }
    return !ENGINE_SIGNAL_RE.test(trimmed);
  }
  return /^(?:\S*\/)?(?:warnings?|DeprecationWarning|FutureWarning|UserWarning|SyntaxWarning|PendingDeprecationWarning)\b/.test(
    trimmed,
  );
}

export function stripNoise(lines: string[]): string[] {
  return lines.filter((line) => !isNoise(line));
}

function toInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    return value.split("\n");
  }
  return [];
}

function asIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Read one crash bundle, coercing the loose types the writer emits. */
export function readCrashBundle(file: string): CrashBundle | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const bundle: CrashBundle = {
    crash_id: String(obj.crash_id ?? path.basename(file, ".json")),
    ts: String(obj.ts ?? ""),
    module: String(obj.module ?? ""),
    worker_key: String(obj.worker_key ?? ""),
    kind: String(obj.kind ?? ""),
    pid: toInt(obj.pid, -1),
    worker_generation: toInt(obj.worker_generation, 0),
    exit_code: asIntOrNull(obj.exit_code),
    signal: asIntOrNull(obj.signal),
    signal_name: obj.signal_name == null ? null : String(obj.signal_name),
    reason: String(obj.reason ?? ""),
    oom: String(obj.oom ?? ""),
    oom_kill_at_start: asIntOrNull(obj.oom_kill_at_start),
    oom_kill_now: asIntOrNull(obj.oom_kill_now),
    auto_restart: Boolean(obj.auto_restart),
    attempt: toInt(obj.attempt, 0),
    stderr_tail: asStringArray(obj.stderr_tail),
    stdout_tail: asStringArray(obj.stdout_tail),
  };
  for (const key of ["stderr_path", "stdout_path"] as const) {
    if (typeof obj[key] === "string") {
      bundle[key] = obj[key] as string;
    }
  }
  if (obj.last_request && typeof obj.last_request === "object") {
    bundle.last_request = obj.last_request as Record<string, unknown>;
  }
  if (obj.drop_stats && typeof obj.drop_stats === "object") {
    bundle.drop_stats = obj.drop_stats as Record<string, unknown>;
  }
  return bundle;
}

/** Newest first: the panel's first question is "what broke last?". */
export function listCrashes(dir: string, limit = 100): CrashBundle[] {
  const abs = path.join(dir, CRASHES_SUBDIR);
  let names: string[] = [];
  try {
    names = fs.readdirSync(abs);
  } catch {
    return [];
  }
  const out: CrashBundle[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const bundle = readCrashBundle(path.join(abs, name));
    if (bundle && bundle.ts !== "") {
      out.push(bundle);
    }
  }
  return out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, limit);
}

/** Crashes whose timestamp falls inside a run's span. */
export function crashesForRun(
  crashes: CrashBundle[],
  run: { minTs: string; maxTs: string },
): CrashBundle[] {
  const lower = Date.parse(run.minTs) - CONTEXT_BEFORE_MS;
  const upper = Date.parse(run.maxTs) + 60_000;
  return crashes.filter((bundle) => {
    const at = Date.parse(bundle.ts);
    return !Number.isNaN(at) && at >= lower && at <= upper;
  });
}

export interface SourceRef {
  file: string;
  line?: number;
  func?: string;
  raw: string;
}

const PY_FRAME_RE = /File\s+"([^"]+\.py)",\s*line\s+(\d+)(?:,\s*in\s+([\w.<>]+))?/g;

/** Python frames anywhere in the text (traceback lines or embedded messages). */
export function parseSourceRefs(text: string): SourceRef[] {
  const out: SourceRef[] = [];
  const seen = new Set<string>();
  const re = new RegExp(PY_FRAME_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const file = match[1];
    if (!file) {
      continue;
    }
    const lineNo = Number(match[2]);
    const ref: SourceRef = {
      file,
      line: Number.isFinite(lineNo) ? lineNo : undefined,
      func: match[3],
      raw: match[0],
    };
    const key = `${ref.file}:${ref.line ?? -1}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

/**
 * Engine/model path candidates, keyed on the strings this system actually
 * prints rather than a list of plausible key names:
 *  - `Failed to deserialize TensorRT engine: <path>`   (`common/base.py:258`)
 *  - `TensorRT failed to deserialize engine <path>; …` (`common/base.py:231`)
 *  - `Failed to create TRT execution context: <path>`
 *  - `TensorRT engine not found: <path>`
 *  - `engines=[…], onnx=[…]` from the load/build failure and the
 *    "at most one .engine" ambiguity error
 */
const ENGINE_PATH_RES: RegExp[] = [
  /deserialize TensorRT engine:\s*([^\s,;]+)/gi,
  /deserialize engine\s+([^\s,;]+);/gi,
  /create TRT execution context:\s*([^\s,;]+)/gi,
  /TensorRT engine not found:\s*([^\s,;]+)/gi,
  /failed to deserialize TensorRT engine:\s*([^\s,;]+)/gi,
];
const LIST_RES: RegExp[] = [/engines?=\[([^\]]*)\]/gi, /onnx=\[([^\]]*)\]/gi];

export function findEngineCandidates(lines: string[], limit = 6): string[] {
  const out: string[] = [];
  const add = (value: string): void => {
    const clean = value.trim().replace(/^['"]|['"]$/g, "");
    if (clean !== "" && !clean.startsWith("[") && !out.includes(clean)) {
      out.push(clean);
    }
  };
  for (const line of lines) {
    for (const re of ENGINE_PATH_RES) {
      re.lastIndex = 0;
      let match = re.exec(line);
      while (match) {
        add(match[1] ?? "");
        match = re.exec(line);
      }
    }
    for (const re of LIST_RES) {
      re.lastIndex = 0;
      const match = re.exec(line);
      if (match) {
        for (const item of String(match[1] ?? "").split(",")) {
          add(item);
        }
      }
    }
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

/** Written only by the builder guard (`build_trt_engines.py:_check_versions_match`). */
const VERSION_MISMATCH_RE =
  /TensorRT version MISMATCH:[\s\S]*?has\s+(\d+(?:\.\d+)*)[\s\S]*?builder[\s\S]*?is\s+(\d+(?:\.\d+)*)/i;
/** Two adjacent informational lines from the same guard. */
const VERSION_PAIR_RE =
  /TensorRT version \(runtime ([^)]*)\):\s*(\d+(?:\.\d+)*)[\s\S]{0,200}?TensorRT version \(builder ([^)]*)\):\s*(\d+(?:\.\d+)*)/i;

export interface VersionMismatch {
  runtime: string;
  builder: string;
  runtimeLabel: string;
  builderLabel: string;
}

/**
 * Which TensorRT version loaded the engine, which built it.
 *
 * The two labelled informational lines are preferred over the MISMATCH message
 * because `MISMATCH: … has A … builder B` puts both numbers on one line: a
 * single capture there can silently bind the builder version to the runtime.
 * Same labels, same meaning, richer source.
 */
export function detectVersionMismatch(text: string): VersionMismatch | undefined {
  const pair = VERSION_PAIR_RE.exec(text);
  if (pair) {
    return {
      runtimeLabel: String(pair[1]),
      runtime: String(pair[2]),
      builderLabel: String(pair[3]),
      builder: String(pair[4]),
    };
  }
  const oneLine = VERSION_MISMATCH_RE.exec(text);
  if (oneLine) {
    return {
      runtimeLabel: "runtime",
      runtime: String(oneLine[1]),
      builderLabel: "builder",
      builder: String(oneLine[2]),
    };
  }
  return undefined;
}

const EXC_LINE_RE = /^\s*(?:[\w.]*\.)?([A-Z]\w*(?:Error|Exception|Interrupt|Abort|NotFound))\s*:?\s*(.*)$/;

/** Lines naming a hard failure — real system strings plus exception shapes. */
export function isFailureLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "" || isNoise(trimmed)) {
    return false;
  }
  return (
    EXC_LINE_RE.test(trimmed) ||
    /segmentation fault|core dumped|out of memory|CUDA error|terminate called|what\(\):/i.test(
      trimmed,
    ) ||
    /Failed to deserialize TensorRT engine|failed to load\/build TensorRT engine|TensorRT engine not found|Failed to create TRT execution context|TensorRT version MISMATCH|different TensorRT version|at most one \.engine/i.test(
      trimmed,
    )
  );
}

export interface CandidateCause {
  name: string;
  message: string;
  stream: "stderr" | "stdout";
  refs: SourceRef[];
}

/** Candidate root causes, noise stripped, most recent last. */
export function candidateCauses(bundle: CrashBundle, limit = 6): CandidateCause[] {
  const out: CandidateCause[] = [];
  const feeds: Array<["stderr" | "stdout", string[]]> = [
    ["stderr", bundle.stderr_tail],
    ["stdout", bundle.stdout_tail],
  ];
  for (const [stream, lines] of feeds) {
    for (const line of stripNoise(lines)) {
      if (!isFailureLine(line)) {
        continue;
      }
      const message = line.trim();
      if (out.some((item) => item.message === message)) {
        continue;
      }
      const exc = EXC_LINE_RE.exec(message);
      out.push({
        name: exc?.[1] ?? "",
        message,
        stream,
        refs: parseSourceRefs(message),
      });
      if (out.length >= limit) {
        return out;
      }
    }
  }
  return out;
}

/** The readable tail with noise stripped — never includes TRT `W` chatter. */
export function evidenceFrom(bundle: CrashBundle, limit = 8): string[] {
  const out: string[] = [];
  const collect = (lines: string[]): void => {
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const line = String(lines[i] ?? "").trim();
      if (isNoise(line)) {
        continue;
      }
      out.unshift(line);
    }
  };
  collect(bundle.stderr_tail);
  if (out.length === 0) {
    collect(bundle.stdout_tail);
  }
  return out;
}

export interface Diagnosis {
  verdict: string;
  hint: string;
  action?: string;
  mismatch?: VersionMismatch;
  engineCandidates: string[];
  ambiguousEngine: boolean;
  evidence: string[];
  causes: CandidateCause[];
  refs: SourceRef[];
}

/**
 * Attribution using only the bundle's own classified fields plus the strings
 * the system really prints.
 *
 * The OOM branches are deliberately asymmetric: `SIGKILL` alone is **not** OOM.
 * `classify_oom()` (`system/infra/exit_classifier.py`) yields `oom_kill` only
 * when the cgroup counter rose while the process was alive, and `unknown` when
 * it cannot tell. Printing either as "OOM" would send users to resize memory
 * pools for what was an external `kill -9`.
 */
export function diagnoseCrash(bundle: CrashBundle): Diagnosis {
  const text = [...bundle.stderr_tail, ...bundle.stdout_tail].join("\n");
  const base: Omit<Diagnosis, "verdict" | "hint"> = {
    engineCandidates: findEngineCandidates([...bundle.stderr_tail, ...bundle.stdout_tail]),
    ambiguousEngine: /at most one \.engine/i.test(text),
    evidence: evidenceFrom(bundle),
    causes: candidateCauses(bundle),
    refs: parseSourceRefs(text),
  };
  const mismatch = detectVersionMismatch(text);
  const sigkill = bundle.signal === 9 || bundle.signal_name === "SIGKILL";

  if (sigkill && bundle.oom === "oom_kill") {
    return {
      ...base,
      verdict: "SIGKILL，且 cgroup oom_kill 在进程存活期间增加",
      hint: `OOM 确认（oom_kill ${bundle.oom_kill_at_start ?? "?"}→${bundle.oom_kill_now ?? "?"}）。先查整机显存/内存与同刻其它进程，而不是本模块代码。`,
      action: "对比同窗口内其它 worker 是否也报 oom_kill",
      mismatch,
    };
  }
  if (sigkill && bundle.oom === "none") {
    return {
      ...base,
      verdict: "SIGKILL，但 cgroup oom_kill 未增加 → 不是 OOM",
      hint: "更像外部 kill（脚本、容器编排、人工）。",
      action: "查宿主 dmesg / 容器事件与 kill 来源",
      mismatch,
    };
  }
  if (sigkill) {
    return {
      ...base,
      verdict: "SIGKILL，OOM 状态未知（cgroup 计数不可读）",
      hint: "既不能确认也不能排除 OOM；系统侧刻意不允许在这种情况上下 OOM 结论。",
      action: "读 /sys/fs/cgroup/memory.events 与 dmesg 后再判定",
      mismatch,
    };
  }
  if (bundle.signal === 11 || bundle.signal_name === "SIGSEGV") {
    return {
      ...base,
      verdict: "段错误（SIGSEGV）",
      hint: "从最后一条非噪声行与其指向的 native 库（TensorRT / CUDA / 自定义算子）入手。",
      action: "下方给出源码帧与非噪声证据行",
      mismatch,
    };
  }
  if (mismatch) {
    return {
      ...base,
      verdict: `TensorRT 版本不匹配：runtime(${mismatch.runtimeLabel}) ${mismatch.runtime} vs builder(${mismatch.builderLabel}) ${mismatch.builder}`,
      hint: "engine 必须由加载它的同一 TensorRT 版本构建：重新构建 engine，或把运行时对齐到 builder 版本。",
      action: base.engineCandidates.length > 0 ? `engine 候选：${base.engineCandidates.join(", ")}` : undefined,
      mismatch,
    };
  }
  if (base.ambiguousEngine) {
    return {
      ...base,
      verdict: `模型目录里有多个引擎/ONNX 候选：${base.engineCandidates.join(", ") || "见 stderr"}`,
      hint: "系统期望该目录最多一个 .engine 与一个 .onnx；请删除或改用明确目录。",
      action: "清理 engine 候选后重启该模块",
      mismatch,
    };
  }
  if (/deserialize TensorRT engine|failed to load\/build TensorRT engine|TensorRT engine not found|execution context/i.test(text)) {
    return {
      ...base,
      verdict: "TensorRT 引擎加载/构建失败",
      hint: "常见原因：engine 由不同 TensorRT/CUDA/GPU 架构或插件集构建；或 engine 文件损坏/缺失。",
      action: base.engineCandidates.length > 0 ? `engine 候选：${base.engineCandidates.join(", ")}` : undefined,
      mismatch,
    };
  }
  if (bundle.reason === "nonzero_exit") {
    return {
      ...base,
      verdict: `退出码 ${bundle.exit_code}（Python 异常或初始化失败）`,
      hint: "以最后一段 traceback 与异常类型为线索；无 traceback 时看 stdout 最后的本地化诊断。",
      mismatch,
    };
  }
  return {
    ...base,
    verdict: `未识别的退出组合：exit=${bundle.exit_code} signal=${bundle.signal_name ?? "-"}`,
    hint: "bundle 里没有可归因文本，请打开完整 stderr。",
    action: bundle.stderr_path ? `读完整 stderr：${bundle.stderr_path}` : undefined,
    mismatch,
  };
}

/** `last_request` breadcrumb as one line for the details pane. */
export function describeLastRequest(bundle: CrashBundle): string {
  const lr = bundle.last_request;
  if (!lr) {
    return "无 last_request（崩溃时尚未处理过请求）";
  }
  const parts = ["state", "action", "request_id", "status", "duration_ms", "ts"]
    .filter((key) => lr[key] !== undefined && lr[key] !== "")
    .map((key) => `${key}=${String(lr[key])}`);
  return parts.join(" · ") || "last_request 为空";
}
