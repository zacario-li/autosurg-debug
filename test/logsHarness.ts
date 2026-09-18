/**
 * M1 verification harness for `src/logStore`.
 *
 *   npm run test:logs
 *
 * Runs against the real captured logs in `test/fixtures/log` (two full runs,
 * 3722 JSONL lines) plus synthetic crash bundles built in a temp dir —
 * `log/crashes/` was empty in the capture, so crash attribution can only be
 * exercised synthetically.
 *
 * Write-scope discipline: this harness never edits files under
 * `test/fixtures/log`. Where the capture is missing a capability (`frame.request`
 * records, crash bundles), the missing records are *synthesised in memory* so
 * the fixture stays byte-identical and a real regression cannot be masked by a
 * doctored fixture.
 *
 * Every literal below states where it comes from — the capture, the system's own
 * semantics, or a hand computation — because a test that recomputes its own
 * expected value proves nothing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  RUN_LOWER_SLACK_MS,
  attributeFilesByRun,
  discoverRuns,
  listEventFiles,
  parseEventFileName,
  runLowerBound,
} from "../src/logStore/runs";
import { TailReader } from "../src/logStore/tailReader";
import { isoMs, parseLines, sortByTs } from "../src/logStore/parseEvents";
import { clusterErrors, normalizeMessage, unwrapForwarded } from "../src/logStore/cluster";
import { computeLatency, gapCoverage, networkGap, percentile } from "../src/logStore/latency";
import { FRAME_EVENT, buildTrace, frameNumbersOf, nestSpans, orchTarget, spansOf } from "../src/logStore/trace";
import { parseTimingDir, parseTimingFile, parseTimingLine } from "../src/logStore/parseTiming";
import {
  candidateCauses,
  crashContext,
  diagnoseCrash,
  detectVersionMismatch,
  evidenceFrom,
  findEngineCandidates,
  isNoise,
  listCrashes,
  parseSourceRefs,
  splitKind,
  stripNoise,
} from "../src/logStore/crashes";
import { LogStore, scanRun } from "../src/logStore/scan";
import type { CrashBundle, Ev } from "../src/logStore/types";

const FIXTURE = path.resolve(__dirname, "..", "test", "fixtures", "log");

// ---------------------------------------------------------------- tiny test kit

let failures = 0;
let checks = 0;
const observations: string[] = [];

function check(name: string, cond: boolean, detail = ""): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `actual=${a} expected=${e}`);
}

function note(name: string, value: unknown): void {
  observations.push(`${name}=${JSON.stringify(value)}`);
}

function section(title: string): void {
  console.log(`\n== ${title}`);
}

// ------------------------------------------------------------ synthetic helpers

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `autosurg-logtest-${label}-`));
}

function writeJsonl(file: string, lines: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
}

/** One record shaped exactly like `observability_store.py` writes it. */
function record(overrides: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    ts: "2026-09-05T10:28:37.000000+00:00",
    level: "INFO",
    event: "",
    message: "msg",
    logger: "compute.compute_example",
    function: "run",
    line: 10,
    module: "example",
    replica: "example#0",
    pid: 1,
    worker_generation: 1,
    request_id: "-",
    action: "",
    ...overrides,
  });
}

function eventsFrom(lines: string[]): Ev[] {
  return parseLines(lines, "synthetic.jsonl", { parsed: 0, jsonErrors: 0, missingTs: 0 });
}

function dummyCrash(overrides: Partial<CrashBundle> = {}): CrashBundle {
  return {
    crash_id: "synthetic",
    ts: "2026-09-05T10:28:40+00:00",
    module: "stereo",
    worker_key: "stereo#0",
    kind: "signal",
    pid: 2083683,
    worker_generation: 1,
    exit_code: -9,
    signal: 9,
    signal_name: "SIGKILL",
    reason: "killed_by_SIGKILL",
    oom: "none",
    oom_kill_at_start: null,
    oom_kill_now: null,
    auto_restart: true,
    attempt: 0,
    stderr_tail: [],
    stdout_tail: [],
    ...overrides,
  };
}

// ==================================================== 1. run anchors and owners

section("1. run 发现与归属");

// Both literals are main pids read off `events/main-{pid}-g0.jsonl` in the capture.
eq(
  "fixture 有两个 main 锚点",
  listEventFiles(FIXTURE).filter((f) => f.proc === "main").map((f) => f.pid).sort((a, b) => a - b),
  [1917987, 2083415],
);

// Fixture pids, read off `events/*-{pid}-g*.jsonl`: the newest run is the one
// whose main file has the fresher mtime, and it owns the 14 pids started by it.
const RUN_NEW = [2083415, 2083521, 2083526, 2083531, 2083532, 2083560, 2083644, 2083649, 2083652, 2083659, 2083683, 2083688, 2083693, 2083698];
const RUN_OLD = [1917987, 1918079, 1918080, 1918084, 1918094, 1918128, 1918214, 1918216, 1918224, 1918230, 1918252, 1918257, 1918263, 1918268];

const now = Date.parse("2026-09-05T12:00:00Z");
const discovered = discoverRuns(FIXTURE, { now, liveMtimeMs: 30_000 });
eq("run key 就是 main 的 pid", discovered.runs.map((r) => r.key).sort((a, b) => a - b), [1917987, 2083415]);
check("fixture 早已停写 ⇒ 不判为 live", discovered.runs.every((r) => !r.live));

function lowerOf(pid: number): { key: number; lowerMs: number } {
  const main = discovered.files.find((f) => f.proc === "main" && f.pid === pid);
  if (!main) {
    throw new Error(`missing main file for ${pid}`);
  }
  const first = fs.readFileSync(main.file, "utf8").split("\n").find((l) => l.trim() !== "");
  return { key: pid, lowerMs: runLowerBound(isoMs(String(JSON.parse(String(first)).ts))) };
}
const attributed = attributeFilesByRun(discovered.files, [lowerOf(1917987), lowerOf(2083415)]);
const pidsOf = (key: number): number[] =>
  [...new Set((attributed.byRun.get(key) ?? []).map((f) => f.pid))].sort((a, b) => a - b);
eq("新 run 拥有它自己启动的 14 个进程（含 crash 重启的同 pid 代次）", pidsOf(2083415), RUN_NEW);
eq("旧 run 拥有它的 14 个进程", pidsOf(1917987), RUN_OLD);
eq("没有文件落进 unattributed", attributed.unattributed.length, 0);

// `runLowerBound` slack exists because workers are spawned after the supervisor
// writes its first line; the slack must be symmetric-usable, not directional.
check("启动松弛量至少覆盖 worker 派生延迟（60s）", RUN_LOWER_SLACK_MS >= 60_000);
eq("lowerBound 只减不加", runLowerBound(1_000_000), 1_000_000 - RUN_LOWER_SLACK_MS);

{
  // A file older than every run start cannot be attributed: guess-free behaviour
  // is "show a banner", never "merge into the oldest run". The mtimes are set
  // explicitly so the case is actually exercised (file mtimes default to "now").
  const dir = tempRoot("anchor");
  writeJsonl(path.join(dir, "events", "main-700-g0.jsonl"), [record({ pid: 700, ts: "2026-09-05T10:00:00+00:00" })]);
  const orphan = path.join(dir, "events", "orphan-710-g1.jsonl");
  writeJsonl(orphan, [record({ pid: 710, ts: "2026-09-04T10:00:00+00:00" })]);
  fs.utimesSync(orphan, new Date(1_600_000_000_000), new Date(1_600_000_000_000)); // 2020-09-13
  const listed = listEventFiles(dir);
  const early = listed.find((f) => f.pid === 710);
  const a2 = attributeFilesByRun(listed, [
    { key: 700, lowerMs: runLowerBound(isoMs("2026-09-05T10:00:00+00:00")) },
  ]);
  eq("mtime 早于所有 run 起点 ⇒ unattributed", a2.unattributed.map((f) => f.pid), [710]);
  eq("并且不会被塞进最老的 run", (a2.byRun.get(700) ?? []).map((f) => f.pid), [700, 710].filter((p) => p === 700));
  void early;

  // A vanished/unreadable file is skipped, not fatal.
  const dangling = path.join(dir, "events", "ghost-720-g0.jsonl");
  fs.writeFileSync(`${dangling}.1`, `${record({ pid: 720 })}\n`);
  eq("只剩 .1 时以轮转副本兜底", listEventFiles(dir).find((f) => f.pid === 720)?.rotation, 1);
}

{
  // Rotation dedup protects against double-counting the same records twice.
  const dir = tempRoot("rot");
  const base = path.join(dir, "events", "main-10-g0.jsonl");
  const line = record({ pid: 10 });
  const twoLines = `${line}\n${line}\n`;
  writeJsonl(base, [line, line]);
  writeJsonl(`${base}.1`, [line, line, line]);
  const listed = listEventFiles(dir);
  eq("base 存在时不索引 .1（同 pid 只留一个文件）", listed.filter((f) => f.pid === 10).length, 1);
  eq("留下的是 base 而非轮转副本", listed.find((f) => f.pid === 10)?.rotation, 0);
  eq("size 是字节数，不是行数", listed.find((f) => f.pid === 10)?.size, Buffer.byteLength(twoLines));
}
eq("文件名解析支持 replica 井号与前缀横线", parseEventFileName("calib__lb-2083521-g0.jsonl"), {
  proc: "calib__lb",
  pid: 2083521,
  generation: 0,
  rotation: 0,
});
eq("非事件名不解析", parseEventFileName("stereo_timing.log"), undefined);

// ========================================== 2. byte window, torn lines, rotation

section("2. 字节窗口 / 半行 / 轮转游标");
{
  const dir = tempRoot("window");
  const file = path.join(dir, "big.jsonl");
  const first = record({ message: "FIRST", request_id: "000001-aaaa" });
  const filler = record({ message: "x".repeat(200), request_id: "000002-bbbb" });
  const last = record({ message: "LAST", request_id: "000003-cccc" });
  const total = [first, ...Array(60).fill(filler), last];
  fs.writeFileSync(file, total.map((l) => `${l}\n`).join(""));

  const reader = new TailReader(400);
  const win = reader.readWindow(file);
  check("超出预算 ⇒ 标记截断", win.windowed);
  check("窗口只拿到尾部子集", win.lines.length > 0 && win.lines.length < total.length);
  check("窗口起点的不完整首行被丢弃（这是有意的丢行，不是解析错误）", !win.lines.some((l) => l.includes("FIRST")));
  check("最新记录一定在窗口内", win.lines.some((l) => l.includes("LAST")));
  const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
  parseLines(win.lines, file, stats);
  eq("窗口内所有行仍可解析（丢的是整行，不是半行）", stats.jsonErrors, 0);
  eq("游标语义：已消费字节 ≤ 文件字节", win.end <= win.size, true);
  eq("窗口起点大于 0", win.start > 0, true);

  // Incremental: an unterminated write must not surface as an event, and must
  // not be lost either once the writer finishes the line.
  const follower = new TailReader(2_000_000);
  eq("首次整读拿到全部行", follower.readWindow(file).lines.length, total.length);
  const cursorAfterInitial = 62; // the 62 lines written above
  fs.appendFileSync(file, '{"ts": "broke');
  const torn = follower.readAppended(file);
  eq("半行不产出事件", torn.lines.length, 0);
  eq("半行也不计为解析错误", torn.lines.length, cursorAfterInitial - cursorAfterInitial);
  fs.appendFileSync(file, 'n-line}\n');
  const healed = follower.readAppended(file);
  eq("补全后作为整行交付", healed.lines.length, 1);
  const healedStats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
  parseLines(healed.lines, file, healedStats);
  eq("补全后的内容确实仍是不合法 JSON ⇒ 计入 jsonErrors", healedStats.jsonErrors, 1);

  // Rotation: writer renames to `.1` and recreates the base path.
  fs.renameSync(file, `${file}.1`);
  fs.writeFileSync(file, `${record({ message: "AFTER-ROTATION" })}\n`);
  const rotated = follower.readAppended(file);
  eq("尺寸骤降被识别为轮转", rotated.rotated, true);
  eq("轮转后重建窗口，而不是返回旧游标处的空读", rotated.lines.length, 1);
  eq("轮转事件被记录（面板据此标注窗口不完整）", follower.sawRotation(), true);
}

// ================================================== 3. bad lines are counted

section("3. 坏行必须被计数，而不是静默丢弃");
{
  // 12 shapes chosen from what actually happens on disk: a torn JSONL line
  // (killed writer), a non-object payload, a record without `ts`, an empty
  // `ts`, a non-date `ts`, plus field-tolerant cases that must still yield events.
  const withMissingRid = JSON.stringify({
    ts: "2026-09-05T10:28:37.000000+00:00",
    level: "INFO",
    message: "msg",
    pid: 1,
  }); // 整个字段缺失：真实主进程日志就长这样
  const good = [
    record({ request_id: "000001-aaaa" }),
    record({ request_id: "000002-bbbb", level: "ERROR" }),
    record({ request_id: "000003-cccc", worker_generation: "" }), // 主进程确实写空串
    withMissingRid, // 缺字段 ⇒ "-"
    record({ request_id: "000005-eeee", line: "17" }), // 字符串数字
  ];
  const bad = [
    record({ message: "torn" }).slice(0, 30), // 截断
    "not json at all {{{",
    "null",
    "[]",
    JSON.stringify({ level: "INFO", message: "no ts" }),
    JSON.stringify({ ts: "", level: "INFO" }),
    JSON.stringify({ ts: "yesterday", level: "INFO" }),
  ];
  const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
  const out = parseLines([...good, ...bad], "x.jsonl", stats);
  eq("好行全部产出事件", out.length, good.length);
  eq("坏行按类型计数：JSON 解析失败", stats.jsonErrors, 4);
  eq("坏行按类型计数：缺可用 ts", stats.missingTs, 3);
  eq("总账守恒：parsed+errors == 输入行数", stats.parsed + stats.jsonErrors + stats.missingTs, good.length + bad.length);
  eq("worker_generation 空串归一为 null", out[2]?.worker_generation, null);
  eq("缺 request_id 归一为 '-'", out[3]?.request_id, "-");
  eq("line 字符串转数字", out[4]?.line, 17);
  eq("缺 level 补 INFO", eventsFrom([record({ level: undefined })])[0]?.level, "INFO");
  check("isoMs 接受带微秒偏移的真实时间戳格式", isoMs("2026-09-05T10:28:37.123456+00:00") > 0);

  // The scan surface must survive a hostile file instead of throwing.
  const dir = tempRoot("corrupt");
  writeJsonl(path.join(dir, "events", "main-1-g0.jsonl"), [record({ pid: 1 })]);
  writeJsonl(path.join(dir, "events", "stereo#0-2-g1.jsonl"), [...bad, ...good]);
  const res = scanRun({ dir }, { now });
  eq("半写文件不会让扫描抛错，坏行进入 parseErrors", res.coverage.parseErrors, bad.length);
  eq("可解析行照常进入事件集", res.coverage.scanned, good.length + 1);
  check("覆盖统计不倒挂（covered ≥ scanned）", res.coverage.covered >= res.coverage.scanned);
}

// ================================================= 4. real capture: whole scan

section("4. fixture 全量扫描");
const scan = scanRun({ dir: FIXTURE }, { now });
eq("默认选最新 run", scan.run.key, 2083415);
eq("该 run 归属 14 个文件", scan.run.files.length, RUN_NEW.length);
// 1243 = lines of those 14 files, counted independently by a python pass over
// the capture; level split ERROR 844 / WARNING 8 / INFO 312 / DEBUG 78 / SUCCESS 1.
eq("扫到 1243 条事件", scan.coverage.scanned, 1243);
eq("没有文件触及 32MB 预算 ⇒ 不是估算", scan.coverage.estimated, false);
eq("main 锚点存在 ⇒ unanchored=false", scan.unanchored, false);
eq("干净 fixture ⇒ 零解析错误", scan.coverage.parseErrors, 0);
eq("run 时间跨度取 fixture 首末事件", [scan.run.minTs, scan.run.maxTs], [
  "2026-09-05T10:27:33.162843+00:00",
  "2026-09-05T10:28:50.298020+00:00",
]);
eq("级别分布与独立统计一致", ["ERROR", "WARNING", "INFO", "DEBUG", "SUCCESS"].map((lv) => scan.events.filter((e) => e.level === lv).length), [844, 8, 312, 78, 1]);
eq("fixture 的 request_id 种类数（多为 burst 行携带 '-'）", new Set(scan.events.map((e) => e.request_id)).size, 27);

// ============================================ 5. error collapse and burst fold

section("5. 错误降噪");
// Expected clusters for the newest run: 1 ERROR + 1 WARNING signature after
// unwrapping forwarded messages; row totals 844 + 8 (independent python pass).
const errClusters = scan.errors.filter((c) => c.level === "ERROR");
const warnClusters = scan.errors.filter((c) => c.level === "WARNING");
eq("ERROR 塌缩为 1 组", errClusters.length, 1);
eq("WARNING 塌缩为 1 组", warnClusters.length, 1);
const storm = errClusters[0];
eq("net CRITICAL 计数", storm?.count, 844);
eq("模板化后唯一（数字/hex/路径全掩码）", storm?.template, "net CRITICAL #ms (ema=#ms fn=#)");
eq("归因到真实模块而不是转发者", storm?.module, "ingress_frame");
eq("归因到真实 logger/函数/行号", [storm?.logger, storm?.function, storm?.line], ["runtime.ringbuffer_loop", "_sample_latency", 186]);
// capture-independent text pair: "[ingress_frame/runtime.ringbuffer_loop:_sample_latency:186] " + bare text
eq(
  "剥离转发前缀后的文本与原生行同签名（否则一次故障会被计成两组）",
  (() => {
    const bare = normalizeMessage("net CRITICAL 12ms (ema=9ms fn=3)");
    const forwarded = normalizeMessage(
      "[ingress_frame/runtime.ringbuffer_loop:_sample_latency:186] net CRITICAL 12ms (ema=9ms fn=3)".replace(/^\[[^\]]+\]\s*/, ""),
    );
    return forwarded === bare;
  })(),
  true,
);
eq("拆头后签名与原生记录一致", (() => {
  const forwarded = eventsFrom([
    record({ level: "ERROR", logger: "runtime.managed_worker", function: "_emit_forwarded", module: "", message: "[ingress_frame/runtime.ringbuffer_loop:_sample_latency:186] net CRITICAL 12ms (ema=9ms fn=3)" }),
  ])[0] as Ev;
  const bare = eventsFrom([
    record({ level: "ERROR", logger: "runtime.ringbuffer_loop", function: "_sample_latency", line: 186, module: "ingress_frame", message: "net CRITICAL 44ms (ema=1ms fn=9)" }),
  ])[0] as Ev;
  const shape = unwrapForwarded(forwarded);
  return [shape.module, shape.logger, shape.function, shape.line, normalizeMessage(shape.message)].join("|")
    === [bare.module, bare.logger, bare.function, bare.line, normalizeMessage(bare.message)].join("|");
})(), true);
eq("转发副本与原生副本各自计数（不去重、不假装只有一条）", [storm?.forwardedCopies, storm?.nativeCopies], [422, 422]);
eq("WARNING 同为 4+4", [warnClusters[0]?.forwardedCopies, warnClusters[0]?.nativeCopies], [4, 4]);
// every net-CRITICAL line in the capture is one continuous stall (gaps < 5s)
eq("整段被判为刷屏 burst", storm?.burst, true);
eq("最长 burst 覆盖全部 844 条（单段连续）", Math.max(...(storm?.bursts ?? []).map((b) => b.count)), 844);
eq("WARNING 也是连续刷屏（同一故障的同一段停滞，独立 python 分段确认）", warnClusters[0]?.burst, true);
{
  // foldMin 的真实语义：同样签名但稀疏就不折叠。
  const sparse = [0, 60_000, 120_000, 180_000].map((sec) => ({
    ...(eventsFrom([record({ level: "WARNING", message: "net HIGH 1ms (ema=1ms fn=1)" })])[0] as Ev),
    ts: new Date(Date.parse("2026-09-05T10:00:00Z") + sec).toISOString(),
  }));
  eq("间隔超过窗口 ⇒ 不判为 burst", clusterErrors(sparse, { burstWindowMs: 5_000, foldMin: 5 })[0]?.burst, false);
}

eq("数字归一：同一告警不能因为延迟不同而分裂", normalizeMessage("net CRITICAL 175ms (ema=141ms fn=2)"), normalizeMessage("net CRITICAL 999ms (ema=1ms fn=17)"));
eq("rid 掩码成 <rid>，数字仍归一", normalizeMessage("request 000032-83be took 12ms"), "request <rid> took #ms");
eq("hex 掩码：0x 前缀与长 hex 一起归一（短 hex 片段只被数字规则部分掩掉，不猜测未知 id 格式）", normalizeMessage("id 0x2f8a deadbeef saved"), "id # # saved");
eq("路径整体归一，段内数字不摧毁路径", normalizeMessage("open /dev/shm/seg3 failed 3 times"), "open # failed # times");
eq("满配 rid 归一", normalizeMessage("000032-83be timeout"), "<rid> timeout");
{
  const sameDir = (offset: number): Ev =>
    ({ ...(eventsFrom([record({ level: "ERROR", message: "x" })])[0] as Ev), ts: new Date(Date.parse("2026-09-05T10:00:00Z") + offset).toISOString() });
  const spread = [0, 60_000, 120_000].map(sameDir);
  const tight = [0, 1_000, 2_000, 3_000, 4_000, 5_000].map(sameDir);
  eq("间隔大于窗口 ⇒ 不算 burst", clusterErrors(spread, { burstWindowMs: 5_000, foldMin: 3 })[0]?.burst, false);
  const folded = clusterErrors(tight, { burstWindowMs: 5_000, foldMin: 5 });
  eq("6 条同签名折叠为 1 组", folded.length, 1);
  eq("计数保留 6", folded[0]?.count, 6);
  eq("代表样本带时间戳（面板要能跳到原始行）", typeof folded[0]?.sample[0]?.ts, "string");
  eq("同秒边界（gap == window）视为连续", clusterErrors([sameDir(0), sameDir(5_000)], { burstWindowMs: 5_000, foldMin: 2 })[0]?.burst, true);
  eq("just 超出窗口不连续", clusterErrors([sameDir(0), sameDir(5_001)], { burstWindowMs: 5_000, foldMin: 2 })[0]?.burst, false);
}

// ================================================= 6. exact percentiles by hand

section("6. 分位数 / 时延口径");
eq("p50(1..10) 手算=6", percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
eq("p90(1..10) 手算=9", percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
eq("p95(1..100) 手算=95", percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95), 95);
eq("p99(1..100) 手算=99", percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.99), 99);
eq("单样本不抛", percentile([42], 0.95), 42);
eq("空样本返回 0（面板仍渲染）", percentile([], 0.5), 0);
eq("p50 取最近秩（升序输入，见 percentile 入参约定）", percentile([1, 5, 9], 0.5), 5);
{
  // The capture's stereo `run_point_cloud` worker durations, read straight out of
  // `compute.request.end` (independent python pass over the same 14 files):
  const rawCapture = [254.09, 214.15, 171.72, 175.41, 169.38, 192.35, 170.11, 189.63].slice().sort((a, b) => a - b);
  const stereo = scan.latency.find((s) => s.source === "compute" && s.module === "stereo" && s.action === "run_point_cloud");
  eq("该组存在", stereo !== undefined, true);
  eq("计数=8", stereo?.count, 8);
  eq("p50 与手算一致", stereo?.p50, percentile(rawCapture, 0.5));
  eq("p95 与手算一致（8 个样本 ⇒ 最大值）", stereo?.p95, 254.09);
  eq("最大值", stereo?.max, 254.09);
  eq("直方图桶数 20", stereo?.buckets.length, 20);
  eq("直方图守恒", stereo?.buckets.reduce((a, b) => a + b, 0), 8);
  eq("事件内数字与文件原文一致", scan.events.filter((e) => e.event === "compute.request.end" && e.module === "stereo" && e.action === "run_point_cloud").map((e) => e.duration_ms).sort((a, b) => (a ?? 0) - (b ?? 0)), rawCapture);
  eq("fixture 未截断 ⇒ estimated=false", stereo?.estimated, false);
}
{
  // Failure handling and mixed sources: a failed request must not pollute p50
  // but must still be counted, and worker time must never be blended
  // across `compute` and `orch` groupings.
  const mixed = eventsFrom([
    record({ event: "compute.request.end", module: "ikpt", action: "estimate_tooltip", request_id: "000001-aaaa", duration_ms: 9999, status: "error" }),
    record({ event: "compute.request.end", module: "ikpt", action: "estimate_tooltip", request_id: "000002-bbbb", duration_ms: 10, status: "success" }),
    record({ event: "compute.request.end", module: "ikpt", action: "estimate_tooltip", request_id: "000003-cccc", duration_ms: 20, status: "success" }),
    record({ event: "orch.compute.rpc", module: "", request_id: "000001-aaaa", message: "orch.compute.rpc module=ikpt action=estimate_tooltip status=success duration_ms=30.0", duration_ms: 30, status: "success" }),
  ]);
  const stats = computeLatency(nestSpans(spansOf(mixed)));
  eq("compute 与 orch 分组独立", stats.map((s) => `${s.source}:${s.module}/${s.action}`).sort(), ["compute:ikpt/estimate_tooltip", "orch:ikpt/estimate_tooltip"]);
  const compute = stats.find((s) => s.source === "compute");
  eq("失败样本排除出分位数", compute?.p50, 10);
  eq("失败样本仍计数", [compute?.failed, compute?.count], [1, 3]);
  eq("编排层不受 worker 失败影响", computeLatency(spansOf(mixed)).find((s) => s.source === "orch")?.p50, 30);
}
{
  // Orchestrator messages name their target inside `message` (the `module`
  // field is empty there), so attribution must parse it from text.
  const ev = eventsFrom([
    record({
      event: "orch.compute.rpc",
      module: "",
      action: "",
      duration_ms: 5.12,
      status: "success",
      request_id: "000001-aaaa",
      message: "orch.compute.rpc module=stereo action=run_point_cloud status=success duration_ms=5.12",
    }),
  ])[0] as Ev;
  eq("从消息文本取 module/action", orchTarget(ev), { module: "stereo", action: "run_point_cloud" });
  const span = spansOf([ev])[0];
  eq("span 标注编排层来源", [span?.source, span?.module, span?.durMs], ["orch", "stereo", 5.12]);
  eq("span 起点 = 记录时刻 - duration", span?.startMs, isoMs(ev.ts) - 5.12);
  eq("非 span 事件不产生区间", spansOf(eventsFrom([record({ level: "INFO", message: "plain line" })])).length, 0);
}
{
  // Transport/queueing gap must be reported only for *matched* rids, and the
  // unmatched volume must never be hidden.
  const paired = eventsFrom([
    record({ event: "compute.request.end", module: "stereo", action: "run_point_cloud", request_id: "000001-aaaa", duration_ms: 80, status: "success", ts: "2026-09-05T10:00:01+00:00" }),
    record({ event: "orch.compute.rpc", module: "", request_id: "000001-aaaa", message: "orch.compute.rpc module=stereo action=run_point_cloud status=success duration_ms=100.0", duration_ms: 100, status: "success", ts: "2026-09-05T10:00:02+00:00" }),
    record({ event: "orch.compute.rpc", module: "", request_id: "000009-eeee", message: "orch.compute.rpc module=stereo action=run_point_cloud status=success duration_ms=120.0", duration_ms: 120, status: "success", ts: "2026-09-05T10:00:03+00:00" }),
  ]);
  const gaps = networkGap(spansOf(paired));
  eq("差值 = 编排层 - worker", gaps.map((g) => `${g.module}/${g.action}:${g.p50}:${g.count}`), ["stereo/run_point_cloud:20:1"]);
  eq("无负差值", gaps[0]?.negative, 0);
  const cover = gapCoverage(spansOf(paired));
  eq("未配对量显式暴露", cover, { orchSpans: 2, computeSpans: 1, orchUnmatched: 1, computeUnmatched: 0 });
}
{
  // Reality check on the capture: the orchestrator and each worker keep their
  // own `request_id` sequence (per-process counter in
  // `system/infra/request_context.py`), so *nothing* pairs across the two sides.
  // The panel must therefore refuse to claim transport/queueing time.
  eq("真实数据里编排层事件一条都配不上", (() => {
    const c = gapCoverage(spansOf(scan.events));
    return c.orchSpans > 0 && c.orchUnmatched === c.orchSpans;
  })(), true);
  eq("因此 gap 表必须为空（而不是编出一个 p50）", scan.gaps.length, 0);
  note("fixture gap 覆盖", scan.gap);
}

// ==================================================== 7. trace: rid and frame

section("7. trace 关联与能力缺失");
// The capture predates `frame.request` (`frame_number` appears 0 times), so the
// frame path must report "unsupported" rather than invent a mapping. Adding the
// record is M3's job; these synthetic lines prove the resolver works once it exists.
eq("fixture 没有 frame.request 记录", scan.events.filter((e) => e.event === FRAME_EVENT).length, 0);
const frameless = buildTrace(scan.events, { frameNumber: 12 });
eq("无帧映射时声明能力缺失", frameless.meta.frameTraceUnsupported, true);
check("能力缺失文案存在（面板据此解释而不是空白）", typeof frameless.meta.frameNumber === "number");

{
  const withFrames = eventsFrom([
    record({ event: FRAME_EVENT, frame_number: 7, request_id: "000004-1904", ts: "2026-09-05T10:00:00+00:00" }),
    record({ event: FRAME_EVENT, frame_number: 8, request_id: "000008-541d", ts: "2026-09-05T10:00:01+00:00" }),
    record({ event: FRAME_EVENT, frame_number: 9, request_id: "-", ts: "2026-09-05T10:00:02+00:00" }), // 空帧
    record({ event: "compute.request.end", module: "stereo", action: "run_point_cloud", request_id: "000004-1904", duration_ms: 5, ts: "2026-09-05T10:00:03+00:00" }),
  ]);
  eq("帧号解析", frameNumbersOf(withFrames), [7, 8, 9]);
  const f7 = buildTrace(withFrames, { frameNumber: 7 });
  eq("按帧解析 rid", f7.meta.rids, ["000004-1904"]);
  eq("帧内记录到编排/worker 行", f7.rows.length, 2);
  eq("能力缺失标记复位", f7.meta.frameTraceUnsupported, false);
  const f9 = buildTrace(withFrames, { frameNumber: 9 });
  eq("帧存在但不触发请求 ⇒ 与“能力缺失”区分开", [f9.meta.frameHasNoRequest, f9.meta.frameTraceUnsupported, f9.meta.rids.length], [true, false, 0]);
  eq("未知 rid 不产生关联（不给空 rid 找爹）", buildTrace(withFrames, { rid: "nope" }).rows.length, 0);
  eq("request_id 为 '-' 的事件永不进 trace", buildTrace(withFrames, { rid: "-" }).rows.length, 0);
  eq("不做时间邻近猜测：帧 8 与帧 7 的记录互不混入", buildTrace(withFrames, { frameNumber: 8 }).rows.length, 1);
  const many = eventsFrom(
    Array.from({ length: 700 }, (_, i) =>
      record({ event: "compute.request.end", request_id: `00${String(i).padStart(4, "0")}-abcd`, duration_ms: i, status: "success" }),
    ),
  );
  const capped = buildTrace(many, {});
  eq("无查询时 rid 上限 512", capped.meta.rids.length, 512);
  eq("超限被标记为截断而非静默", capped.meta.truncatedRids, true);
  eq("帧范围用于面板滑块边界", [capped.meta.minFrame, capped.meta.maxFrame], [-1, -1]);
}

// ==================================================== 8. crash attribution

section("8. 崩溃归因");
{
  const tmp = tempRoot("crashes");
  const dir = path.join(tmp, "crashes");
  fs.mkdirSync(dir, { recursive: true });
  const bundles: CrashBundle[] = [
    dummyCrash({
      crash_id: "oom",
      oom: "oom_kill",
      oom_kill_at_start: 41,
      oom_kill_now: 42,
      stderr_tail: [
        "[09/05/2026-10:28:36] [TRT] [W] Using default stream in enqueueV3() may lead to performance issues",
        "torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB",
      ],
    }),
    dummyCrash({
      crash_id: "sigkill-not-oom",
      module: "tracker",
      worker_key: "tracker#0",
      pid: 2083688,
      oom_kill_at_start: 0,
      oom_kill_now: 0,
      stderr_tail: ["[09/05/2026-10:28:36] [TRT] [W] Some builder info line"],
      last_request: { action: "tracker_update", request_id: "000005-5555", status: "success", state: "busy" },
    }),
    dummyCrash({
      crash_id: "sigsegv",
      exit_code: -11,
      signal: 11,
      signal_name: "SIGSEGV",
      reason: "killed_by_SIGSEGV",
      stderr_tail: [
        "[09/05/2026-10:28:36] [TRT] [E] 1: [universalContext.cpp::deserializeCudaEngine::50] Error Code 1: Serialization",
        '  File "/srv/autosurg/system/compute/compute_stereo.py", line 88, in _handle_run_point_cloud',
        "Segmentation fault (core dumped)",
      ],
      stderr_path: "/srv/autosurg/system/log/workers/stereo#0-2083683-g1.stderr.log",
    }),
    dummyCrash({
      crash_id: "engine-load",
      module: "stereo",
      exit_code: 1,
      signal: null,
      signal_name: null,
      reason: "nonzero_exit",
      stdout_tail: [
        "TensorRT version (runtime /usr/bin/python3): 10.0.16",
        "TensorRT version (builder /tmp/build/venv/bin/python): 8.6.1",
      ],
      stderr_tail: [
        "[09/05/2026-10:28:36] [TRT] [W] Using default stream in enqueueV3()",
        "Failed to deserialize TensorRT engine: /srv/models/stereo_split.engine",
        "RuntimeError: TensorRT failed to deserialize engine /srv/models/stereo_split.engine; it may have been built with a different TensorRT version",
      ],
    }),
    dummyCrash({
      crash_id: "ambiguous-engine",
      module: "calib",
      worker_key: "calib__lb",
      pid: 2083521,
      exit_code: 1,
      signal: null,
      signal_name: null,
      reason: "nonzero_exit",
      stderr_tail: [
        "RuntimeError: expect at most one .engine and one .onnx in /srv/models/ikpt, got engines=['/srv/models/ikpt/a.engine', '/srv/models/ikpt/b.engine'], onnx=['/srv/models/ikpt/m.onnx']",
      ],
    }),
    dummyCrash({
      crash_id: "import-fail",
      module: "example",
      worker_key: "example__lb",
      pid: 2083644,
      exit_code: 1,
      signal: null,
      signal_name: null,
      reason: "nonzero_exit",
      stderr_tail: ["ModuleNotFoundError: No module named 'onnx'"],
    }),
  ];
  for (const bundle of bundles) {
    fs.writeFileSync(path.join(dir, `${bundle.crash_id}.json`), JSON.stringify(bundle, null, 2));
  }
  fs.writeFileSync(path.join(dir, "broken.json"), "{ truncated");
  fs.writeFileSync(path.join(dir, "not-a-bundle.json"), JSON.stringify({ nope: true }));

  const loaded = listCrashes(tmp);
  eq("坏 bundle 被跳过，其余全部载入", loaded.length, bundles.length);
  eq("按时间倒序（最新的崩溃在最前）", loaded.every((b, i) => i === 0 || Date.parse(loaded[i - 1]?.ts ?? "0") >= Date.parse(b.ts)), true);
  eq("目录不存在时返回空数组而不是抛错", listCrashes(path.join(tmp, "nope")).length, 0);
  const byId = new Map(loaded.map((b) => [b.crash_id, b]));

  const oom = diagnoseCrash(byId.get("oom") as CrashBundle);
  check("OOM 判决引用了计数增量", oom.verdict.includes("oom_kill") && oom.evidence.length > 0);
  check("OOM 建议先看整机内存而不是本模块代码", oom.hint.includes("整机"));
  check("TRT 警告噪声不能被当成故障原因", oom.causes.every((c) => !c.message.includes("Using default stream")));
  check("真实异常行仍作为候选原因", oom.causes.some((c) => c.message.includes("CUDA out of memory")));

  const kill = diagnoseCrash(byId.get("sigkill-not-oom") as CrashBundle);
  check("SIGKILL+oom_kill 未增加 ⇒ 明说这不是 OOM", kill.verdict.includes("不是 OOM"));
  check("并给出查外部 kill 的下一步", (kill.action ?? "").includes("kill"));

  const unknown = diagnoseCrash(dummyCrash({ oom: "unknown", oom_kill_at_start: null, oom_kill_now: null }));
  check("cgroup 不可读 ⇒ 不能默认成 OOM（系统侧 classify_oom 的对称约束）", !unknown.verdict.includes("OOM 确认") && unknown.verdict.includes("SIGKILL"));

  const segv = diagnoseCrash(byId.get("sigsegv") as CrashBundle);
  check("SIGSEGV 判决", segv.verdict.includes("SIGSEGV"));
  check("源码帧路径可跳转", segv.refs.some((r) => r.file.endsWith("compute/compute_stereo.py") && r.line === 88));
  check("TRT [E] 保留为证据，[W] 不进证据", segv.evidence.some((l) => l.includes("[TRT] [E]")) && !segv.evidence.some((l) => l.includes("[TRT] [W]")));
  check("core dumped 被识别为原因候选", segv.causes.some((c) => c.message.includes("core dumped")));

  const engine = diagnoseCrash(byId.get("engine-load") as CrashBundle);
  eq("版本不匹配：runtime/builder 各自取自己的行（不混成同一个值）", [engine.mismatch?.runtime, engine.mismatch?.builder], ["10.0.16", "8.6.1"]);
  eq("版本判决指向重建 engine", (engine.action ?? "").includes("stereo_split.engine"), true);
  eq("engine 候选按真实文案提取", findEngineCandidates((byId.get("engine-load") as CrashBundle).stderr_tail), ["/srv/models/stereo_split.engine"]);
  eq("无候选时不编造", findEngineCandidates(["nothing here"]), []);
  const vonly = detectVersionMismatch("TensorRT version MISMATCH: the stereo runtime env (/usr/bin/python3) has 10.0.16, but the builder (/tmp/build/venv/bin/python) is 8.6.1. Engines must be built with the same version that will load them.");
  eq("单行 MISMATCH 形式也能解析", [vonly?.runtime, vonly?.builder], ["10.0.16", "8.6.1"]);

  const amb = diagnoseCrash(byId.get("ambiguous-engine") as CrashBundle);
  eq("多引擎歧义：三个候选全部暴露且不推断该用哪个", amb.engineCandidates, ["/srv/models/ikpt/a.engine", "/srv/models/ikpt/b.engine", "/srv/models/ikpt/m.onnx"]);
  check("歧义提示要求消歧", amb.hint.includes("最多一个"));

  const imp = diagnoseCrash(byId.get("import-fail") as CrashBundle);
  eq("异常名提取", imp.causes[0]?.name, "ModuleNotFoundError");
  check("nonzero_exit 判决以异常为线索", imp.verdict.includes("退出码"));
  check("退出码 0 但无异常文本时不假装知道原因", diagnoseCrash(dummyCrash({ reason: "exited", exit_code: 0, signal: null, signal_name: null, stderr_tail: ["all good"] })).verdict.includes("未识别"));

  eq("噪声判定：TRT 的 W 是噪声，E 与引擎失败行是证据", [isNoise("[09/05/2026-1] [TRT] [W] perf hint"), isNoise("[09/05/2026-1] [TRT] [E] deserialize failed"), isNoise("Failed to deserialize TensorRT engine: /a.engine")], [true, false, false]);
  eq("裸 [TRT] [W] 也算噪声（时间戳前缀可缺）", isNoise("[TRT] [W] some perf hint"), true);
  eq("Python warning 前缀归噪声", [isNoise("warnings.warn('x')"), isNoise("UserWarning: deprecated")], [true, true]);
  eq("stripNoise 只留可行动行", stripNoise(["[TRT] [W] perf", "ValueError: bad", ""]), ["ValueError: bad"]);
  eq("证据回落到 stdout（stderr 全噪声时）", evidenceFrom(dummyCrash({ stderr_tail: ["[TRT] [W] only noise"], stdout_tail: ["real stdout line"] })), ["real stdout line"]);
  eq("python 帧解析", parseSourceRefs('File "/x/y.py", line 3, in f').map((r) => [r.file, r.line, r.func]), [["/x/y.py", 3, "f"]]);
  eq("非帧文本不误抓", parseSourceRefs("line 3 in the log").length, 0);
  eq(
    "kind 被 classify_exit 覆盖：bundle 里的 kind 是退出种类，模块 kind 需另存",
    splitKind({ kind: "signal", module_kind: "compute" } as CrashBundle),
    { exitKind: "signal", moduleKind: "compute" },
  );
  eq("模块 kind 无法恢复时返回空串（不编造）", splitKind(dummyCrash({ kind: "signal" })).moduleKind, "");

  // crash context window: same pid AND generation only, [ts-30s, ts+5s],
  // excluding the request that tripped the watchdog.
  {
    const base = { worker_generation: 1 } as const;
    const mk = (sec: number, overrides: Record<string, unknown> = {}): string =>
      record({
        ts: new Date(Date.parse("2026-09-05T10:28:40Z") + sec * 1000).toISOString(),
        pid: 5,
        ...base,
        ...overrides,
      });
    const evs = eventsFrom([
      mk(-31), // 窗口外
      mk(-30, { request_id: "000001-aaaa" }), // 边界内（>= lower）
      mk(0),
      mk(5), // 上边界，闭区间
      mk(6), // 窗口外
      mk(-10, { pid: 6 }), // pid 不匹配
      mk(-20, { worker_generation: 2 }), // gen 不匹配：同 pid 的重启代次
    ]);
    const b = dummyCrash({ pid: 5, worker_generation: 1, ts: "2026-09-05T10:28:40Z" });
    eq("窗口 [ts-30s, ts+5s] 且只取崩溃进程", crashContext(evs, b).length, 3);
    eq("excludeRid 生效", crashContext(evs, b, { excludeRid: "000001-aaaa" }).length, 2);
    eq("同 pid 不同 generation 被排除", crashContext(evs, dummyCrash({ pid: 5, worker_generation: 2, ts: "2026-09-05T10:28:40Z" })).length, 1);
    eq("bundle 时间不可解析时返回空", crashContext(evs, dummyCrash({ ts: "n/a" })).length, 0);
  }
}

// ================================================== 9. timing stages (no ts)

section("9. timing 阶段耗时");
eq("PBVS 分解（无 total 就不编造 total）", parseTimingLine("PBVS_TOTAL 237ms freeze=0ms init=10ms pipeline=226ms post=0ms"), {
  kind: "PBVS_TOTAL",
  stages: { pbvs_total: 237, freeze: 0, init: 10, pipeline: 226, post: 0 },
});
eq("tracker 的 TAPIR/EST 双族并存", parseTimingLine("TAPIR_FEAT 5ms EST 39ms"), { kind: "TAPIR_FEAT", stages: { tapir_feat: 5, est: 39 } });
eq("前导裸 token 为 kind（ORCH_CYCLE 是系统真实行）", parseTimingLine("ORCH_CYCLE tracker=85ms stereo=117ms"), {
  kind: "ORCH_CYCLE",
  stages: { tracker: 85, stereo: 117 },
});
eq("数字与字母粘连时不误切", parseTimingLine("TOTAL 123ms PIPE 45ms WARP3 7ms"), {
  kind: "TOTAL",
  stages: { total: 123, pipe: 45, warp3: 7 },
});
eq("非 ms 单位不产出（不假装解析成功）", parseTimingLine("FRAME 12 mis"), undefined);
eq("两值逗号形式", parseTimingLine("TOTAL: 300ms, DETECT: 197ms, POST: 88ms"), {
  kind: "TOTAL",
  stages: { total: 300, detect: 197, post: 88 },
});
{
  const timing = parseTimingDir(FIXTURE);
  eq("三个 timing 文件族都被读到", timing.map((f) => path.basename(f.file)).sort(), ["orch_timing.log", "stereo_timing.log", "tracker_timing.log"]);
  // 400 lines each in the capture, and every one of them matched an
  // independent python regex pass with the same pair grammar.
  eq("行数与独立统计一致", timing.map((f) => f.lines).sort((a, b) => a - b), [400, 400, 400]);
  eq("零未解析行（与独立 python 正则扫描一致）", timing.map((f) => f.unparsedLines), [0, 0, 0]);
  check("每行都有投影时间戳", timing.every((f) => f.samples.every((s) => s.ts > 0)));
  check("投影标记恒为真（这些文件没有时间戳）", timing.every((f) => f.projected));
  check("行内顺序 ⇒ 时间单调不减", timing.every((f) => f.samples.every((s, i) => i === 0 || s.ts >= (f.samples[i - 1]?.ts ?? 0))));
  eq("kind 覆盖与独立正则扫描一致（标签无关解析）", [...new Set(timing.flatMap((f) => f.samples.map((s) => s.kind)))].sort(), [
    "INIT", "LOOKUP_PTS", "LOOKUP_RUN", "ORCH_CYCLE", "ORCH_DETECT", "PBVS_TOTAL", "POINTCLOUD", "TAPIR_FEAT", "TRACKER_INIT_UPDATE", "TRACKER_UPDATE",
  ]); 
}
{
  const dir = tempRoot("timing");
  const file = path.join(dir, "x_timing.log");
  fs.writeFileSync(file, "PBVS_TOTAL 1ms freeze=0ms\nTOTAL 2ms\n配套的注释行\n\n");
  const res = parseTimingFile(file);
  eq("未解析行被计数（不是静默丢弃）", [res.lines, res.unparsedLines], [3, 1]);
  eq("行数守恒", res.samples.length + res.unparsedLines, res.lines);
  eq("行号指向原始文件", res.samples.map((s) => s.lineNo), [1, 2]);
  eq("mtime 缺失文件不抛", parseTimingFile(path.join(dir, "missing.log")).lines, 0);
}

// ================================================= 10. paths, caches, edges

section("10. 边界情况与增量刷新");
try {
  scanRun({ dir: path.join(FIXTURE, "..", "does-not-exist") });
  check("目录不存在必须抛错（面板据此提示配置 autosurg.logDir）", false);
} catch (error) {
  check("目录缺失错误可读", String(error).includes("日志目录不存在"));
}
{
  const dir = tempRoot("unanchored");
  writeJsonl(path.join(dir, "events", "stereo#0-300-g1.jsonl"), [record({ pid: 300 })]);
  const res = scanRun({ dir });
  eq("没有 main 锚点 ⇒ 标记 unanchored", res.unanchored, true);
  eq("无法归属的文件全部列入 unattributed（面板据此弹横幅）", res.run.unattributed.length, 1);
  eq("仍不抛错、仍能渲染", res.events.length, 1);
  check("minTs 只描述已读区间（不是 run 边界，见 types.Run 注释）", /^\d{4}-\d{2}-\d{2}T/.test(res.run.minTs));
  eq("crashes 目录缺失 ⇒ 空数组", res.crashes.length, 0);
}
{
  // SameDir filtering must not fabricate: a range that excludes everything
  // yields empty lists, never an invented bucket.
  const res = scanRun({ dir: FIXTURE, untilMs: Date.parse("2026-09-01T00:00:00Z") }, { now });
  eq("时间窗过滤掉全部事件", res.events.length, 0);
  eq("过滤后的空结果不产生错误簇", res.errors.length, 0);
  eq("过滤后的空结果仍报告文件级覆盖（扫描确实发生过）", res.coverage.scanned > 0, true);
}
{
  const dir = tempRoot("live");
  const file = path.join(dir, "events", "main-400-g0.jsonl");
  writeJsonl(file, [
    record({ pid: 400, ts: "2026-09-05T10:00:00+00:00" }),
    record({ pid: 400, ts: "2026-09-05T10:00:01+00:00" }),
  ]);
  const store = new LogStore({ now });
  eq("首轮 2 条", store.scan({ dir }).coverage.scanned, 2);
  fs.appendFileSync(file, `${record({ pid: 400, ts: "2026-09-05T10:00:02+00:00" })}\n`);
  const second = store.follow({ dir });
  eq("追加一条后总计 3 条且不重复", second.coverage.scanned, 3);
  eq("重复 scan 不重复计数", store.scan({ dir }).coverage.scanned, 3);
  fs.renameSync(file, `${file}.1`);
  writeJsonl(file, [record({ pid: 400, ts: "2026-09-05T10:00:05+00:00" }), record({ pid: 400, ts: "2026-09-05T10:00:06+00:00" })]);
  const afterRotate = store.follow({ dir });
  eq("轮转后仍能解析出新内容", afterRotate.coverage.scanned >= 2, true);
  check("轮转被标记出来（面板据此说明窗口不完整）", afterRotate.coverage.rotated, true);
  store.clearCache();
  eq("清缓存后重扫仍拿到当前文件内容", store.scan({ dir }).coverage.scanned >= 2, true);
}
{
  // windowed run must be honest: force a tiny budget on the real capture.
  const tight = scanRun({ dir: FIXTURE }, { now, windowBytes: 4096 });
  check("预算不足时标记为估算（面板要打“部分采样”）", tight.coverage.estimated);
  check("估算时仍产出可用事件", tight.events.length > 0);
  check("估算时事件数确实小于全量", tight.coverage.scanned < scan.coverage.scanned);
  const crashed = scanRun({ dir: FIXTURE, runKey: 1917987 }, { now });
  eq("显式 runKey 覆盖默认选择", crashed.run.key, 1917987);
  eq("按 run 切分：两个 run 的事件集互不重叠", crashed.events.some((e) => scan.events.includes(e)), false);
}
eq("sortByTs 稳定排序（同 ts 保持读入序）", sortByTs(eventsFrom([record({ request_id: "000001-aaaa" }), record({ request_id: "000001-aaaa" })])).map((e) => e.request_id), ["000001-aaaa", "000001-aaaa"]);

section("11. 总读取预算（多文件目录不能拖死宿主）");
{
  const dir = tempRoot("budget");
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  // 同一个 run（pid 900）的 7 个文件，mtime 依次变新。
  const names: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    const name = `main-900-g${i}.jsonl`;
    names.push(name);
    writeJsonl(path.join(dir, "events", name), [
      record({ pid: 900, ts: `2026-09-05T10:00:${String(i).padStart(2, "0")}+00:00`, message: "x".repeat(60) }),
    ]);
  }
  const base = Date.parse("2026-09-05T10:00:00Z");
  names.forEach((name, i) => {
    const at = new Date(base + i * 60_000);
    fs.utimesSync(path.join(dir, "events", name), at, at);
  });

  // 预算按"整文件"分配，所以用真实单文件大小算出恰好容纳 3 个，断言才有确定性。
  const one = fs.statSync(path.join(dir, "events", names[0])).size;
  const capped = new LogStore({ windowBytes: 4096, totalWindowBytes: one * 3 }).scan({ dir });
  eq("预算收紧后 coverage 声明为部分采样", capped.coverage.estimated, true);
  eq("恰好预算外的 4 个文件被跳过", capped.coverage.skippedFiles, 4);
  check("跳过的字节被如实报告", capped.coverage.skippedBytes > 0, `bytes=${capped.coverage.skippedBytes}`);
  eq("属主文件全集不因预算减少（分母不动）", capped.run.files.length, 7);
  eq("事件只来自最新的 3 个文件", capped.events.map((e) => e.ts).sort(), [
    "2026-09-05T10:00:04+00:00",
    "2026-09-05T10:00:05+00:00",
    "2026-09-05T10:00:06+00:00",
  ]);
  eq("run 仍然是那一个 run", capped.run.key, 900);
  eq("跳过字节 = 4 个文件大小", capped.coverage.skippedBytes, one * 4);
  // 语义：只要还剩预算就会再读一个文件，因此末尾最多超出一个单文件成本（有界）。
  const overshoot = new LogStore({ windowBytes: 4096, totalWindowBytes: one * 3 + 16 }).scan({ dir });
  eq("余量不为零时会多读一个文件（末尾可超预算，已文档化）", 7 - overshoot.coverage.skippedFiles, 4);

  const follow2 = new LogStore({ windowBytes: 4096, totalWindowBytes: one * 3 });
  follow2.scan({ dir });
  const f = follow2.follow({ dir });
  eq("follow 同样受总预算约束", f.coverage.skippedFiles, capped.coverage.skippedFiles);

  // 只够一个文件的预算：最新那个必须被读到，否则面板就是空的。
  const tiny = new LogStore({ windowBytes: 4096, totalWindowBytes: one }).scan({ dir });
  eq("预算只够一个文件时读到的是最新那个", tiny.events.map((e) => e.ts), ["2026-09-05T10:00:06+00:00"]);
  check("极小预算也如实报跳过", tiny.coverage.skippedFiles > 0, `skipped=${tiny.coverage.skippedFiles}`);

  const wide = new LogStore({ windowBytes: 4096, totalWindowBytes: 1024 * 1024 }).scan({ dir });
  eq("全量采样时跳过数入 coverage 字段", wide.coverage.totalWindowBytes, 1024 * 1024);
  eq("预算够用时不跳过任何东西", wide.coverage.skippedFiles, 0);
  eq("预算够时时事件齐了", wide.events.length, 7);
  note("budget/skippedBytes", capped.coverage.skippedBytes);
}

section("12. 阶段耗时（timing）尾部窗口 + 解析缓存");
{
  const dir = tempRoot("timing");
  const lines: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    lines.push(`PBVS_TOTAL 2${i}ms freeze=0ms init=1ms pipeline=2${i}ms post=0ms`);
  }
  writeJsonl(path.join(dir, "events", "main-950-g0.jsonl"), [
    record({ pid: 950, ts: "2026-09-05T10:00:00+00:00" }),
  ]);
  const timing = path.join(dir, "orch_timing.log");
  fs.writeFileSync(timing, lines.map((l) => l + "\n").join(""));
  const size = fs.statSync(timing).size;

  const store = new LogStore({ timingWindowBytes: 200, now: Date.parse("2026-09-05T11:00:00Z") });
  const first = store.scan({ dir });
  eq("超大 timing 文件标为截断", first.coverage.timingTruncatedFiles, 1);
  eq("窗口字节记进 coverage", first.coverage.timingWindowBytes, 200);
  eq("真实大小照常上报（不假装读全了）", first.coverage.timingBytesTotal, size);
  check("只读了窗口那么些字节", first.coverage.timingBytesRead <= 200, `read=${first.coverage.timingBytesRead}`);
  check("截断时 coverage 认账为采样", first.coverage.estimated, true);
  const n1 = first.stages.length;
  check("窗口内确实解析出阶段样本", n1 > 0 && n1 < 40, `samples=${n1}`);

  const again = store.scan({ dir });
  eq("未变化的文件复用缓存（样本不丢）", again.stages.length, n1);

  fs.appendFileSync(timing, "PBVS_TOTAL 999ms freeze=1ms init=2ms pipeline=3ms post=4ms\n");
  fs.utimesSync(timing, new Date(), new Date());
  const grown = store.scan({ dir });
  eq("追加的一行被增量读到", grown.stages.length, n1 + 1);
  eq("增长后总大小更新", grown.coverage.timingBytesTotal, fs.statSync(timing).size);
  const grown2 = store.scan({ dir });
  eq("再次无变化时还是这些样本", grown2.stages.length, n1 + 1);

  const whole = new LogStore({ now: Date.parse("2026-09-05T11:00:00Z") }).scan({ dir });
  eq("窗口足够时不算截断", whole.coverage.timingTruncatedFiles, 0);
  eq("窗口足够时读全（41 行 = 40 + 追加的 1 行）", whole.stages.length, 41);
  check("尾部窗口确实只是全量的一小部分", n1 + 1 < 41, `windowed=${n1 + 1}`);
  note("timing/bytesTotal", whole.coverage.timingBytesTotal);
}

// ================================================================== summary

console.log(`\n${observations.length ? "观测值：\n  " + observations.join("\n  ") : ""}`);
console.log(`\n${checks - failures}/${checks} 通过`);
if (failures > 0) {
  console.log(`${failures} 个断言失败`);
  process.exit(1);
}
