/**
 * M2 verification harness for the Log Analysis *view model* (`src/logAnalysisModel.ts`).
 *
 *   npm run test:views
 *
 * This covers the layer that decides what the panel is allowed to say. The
 * vscode-facing shell (`src/logAnalysis.ts`) is not exercised here on purpose:
 * everything worth regressing was pushed down into the pure model, and a test
 * that has to fake `vscode` to run tends to test the fake.
 *
 * Sources of expected values, stated per assertion:
 *   - `test/fixtures/log` (the real capture): denominators, cluster counts,
 *     percentiles, gap coverage. Nothing here writes into that directory.
 *   - synthetic crash bundles in a temp dir, because `crashes/` was empty in
 *     the capture; the bundles are written as the system's writer would emit
 *     them, including the `kind` field that `classify_exit()` clobbers.
 *   - hand computation, labelled as such.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { DirCandidate, DirProbe } from "../src/logAnalysisModel";
import { scanRun } from "../src/logStore/scan";
import type { ScanResult } from "../src/logStore/types";
import {
  burstAlerts,
  clusterExpandPayload,
  crashMarkdown,
  crashesPayload,
  DEFAULT_SETTINGS,
  dirMissingNotice,
  effectiveP95,
  errorsPayload,
  latencyPayload,
  newCrashAlerts,
  p95Alerts,
  scanErrorNotice,
  blockedPayload,
  dirFallbackNote,
  logDirCandidates,
  normalizeLogDirInput,
  pickLogDir,
  scanSettingsKey,
  staticSummaryLines,
  snapshotPayload,
  tableCsv,
  tablePayload,
  tracePayload,
  type LogSettings,
} from "../src/logAnalysisModel";

const FIXTURE = path.resolve(__dirname, "..", "test", "fixtures", "log");
// Well past the capture, so nothing is accidentally "live".
const NOW = Date.parse("2026-10-01T00:00:00Z");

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

function settings(overrides: Partial<LogSettings> = {}): LogSettings {
  return { dir: FIXTURE, ...DEFAULT_SETTINGS, ...overrides };
}

const RES: ScanResult = scanRun(
  { dir: FIXTURE },
  { now: NOW, burstWindowMs: 5_000, foldMin: 15 },
);

// ------------------------------------------------------- 1. threshold plumbing

section("1. 阈值生效顺序");

eq(
  "override 命中 module.action",
  effectiveP95(
    { alertP95Ms: 500, alertP95Overrides: { "stereo.run_point_cloud": 300 } },
    "stereo",
    "run_point_cloud",
  ),
  300,
);
eq(
  "未命中回落到默认值",
  effectiveP95(
    { alertP95Ms: 500, alertP95Overrides: { "stereo.run_point_cloud": 300 } },
    "stereo",
    "estimate_tooltip",
  ),
  500,
);
eq(
  "空 override 表不产生 NaN",
  effectiveP95({ alertP95Ms: 500, alertP95Overrides: {} }, "ikpt", "x"),
  500,
);

// --------------------------------------------------- 2. snapshot and honesty

section("2. snapshot 与诚实分母");

const base = settings();
const snap = snapshotPayload(RES, base, {
  activeView: "errors",
  liveness: { reachable: false },
  matchedRows: 42,
});
eq("run 数量来自捕获（两个 main 锚点）", snap.runs.length, 2);
eq(
  "选中 run = 最新 run 的 pid（字面值取自 events/main-{pid}-g0.jsonl）",
  snap.runKey,
  2083415,
);
check("只有一个 run 标 selected", snap.runs.filter((r) => r.selected).length === 1);
eq("已读行数透传（字面值同 M1 harness：1243）", snap.coverage.scanned, 1243);
// The capture's run fits inside 32 MB, so no truncation happened and no
// "estimated" banner may appear either — an unconditional banner lies both ways.
eq("未超预算时不谎称估算", snap.notices.some((n) => n.text.includes("估算")), false);
{
  const tinyScan = scanRun({ dir: FIXTURE }, { now: NOW, windowBytes: 64 * 1024 });
  const tiny = snapshotPayload(tinyScan, settings({ windowBytes: 64 * 1024 }), {
    activeView: "errors",
    liveness: null,
  });
  eq("超预算时明确标估算", tinyScan.coverage.estimated, true);
  check("估算说明给出三个分母", tiny.notices.some((n) => n.text.includes("估算总量") && n.text.includes("已读")));
  check("小窗口确实读得少", tinyScan.coverage.scanned < 1243);
  note("64KB窗口已读/估算总量", [tinyScan.coverage.scanned, tinyScan.coverage.totalEstimate]);
}
{
  // 默认窗口是从 32 MB 降到 4 MB 的：真实活动日志目录上 32 MB = 1507 ms 同步读，
  // 和 2s 计时器一起把宿主吃满（实测数字见 DEFAULT_SETTINGS 注释）。
  eq("默认窗口 = 4MB", DEFAULT_SETTINGS.windowBytes, 4 * 1024 * 1024);
  // ---- 静态首屏（写进 HTML 的那段，脚本挂了也要能看清状况）----------------
  {
    const sum = staticSummaryLines(RES, base, { scanMs: 123, blocked: false, candidates: ["/a", "/b"] });
    check("静态首屏写出生效目录", sum.some((l) => l.includes(base.dir)));
    check("静态首屏写出耗时", sum.some((l) => l.includes("123 ms")));
    check("静态首屏写出 pid 列表", sum.some((l) => l.includes(String(RES.runs[0] ? RES.runs[0].key : "¶"))));
    check("静态首屏的错误簇数与结果一致", sum.some((l) => l.includes(`错误簇 ${RES.errors.length}`)));
    check("静态首屏的读取行数与结果一致", sum.some((l) => l.includes(`读取 ${RES.coverage.covered} 行`)));
    const blocked = staticSummaryLines(RES, base, { scanMs: -1, blocked: true, candidates: ["/a/log"] });
    check("阻断时说明没扫并列出候选", blocked.some((l) => l.includes("未能开始扫描") && l.includes("/a/log")));
    check("阻断时不假装报计数", !blocked.some((l) => l.includes("计数：")));
    check("无结果对象时走同一分支", staticSummaryLines(undefined, base, { scanMs: -1, blocked: false, candidates: [] }).some((l) => l.includes("未能开始扫描")));
    eq("不存在的目录写出「未能确定」", staticSummaryLines(undefined, { ...base, dir: "" }, { scanMs: -1, blocked: true, candidates: [] }).some((l) => l.includes("（未能确定）")), true);
    check("目录覆盖说明也进静态首屏", staticSummaryLines(RES, { ...base, dirNote: "改用工作区默认" }, { scanMs: 1, blocked: false, candidates: [] }).some((l) => l.includes("注意：改用工作区默认")));
  }

  // ---- 目录发现：零配置也要能工作，且覆盖必须可见 --------------------------
  {
    const WS = "/ws";
    const HOME = "/home/u";
    const ctx = { workspaceFolders: [WS], homedir: HOME, cwd: "/cwd" };
    eq("相对路径按工作区展开", normalizeLogDirInput("system/log", ctx).dir, `${WS}/system/log`);
    eq("~ 展开", normalizeLogDirInput("~/x", ctx).dir, `${HOME}/x`);
    eq("${workspaceFolder} 展开", normalizeLogDirInput("${workspaceFolder}/system/log", ctx).dir, `${WS}/system/log`);
    eq("粘错 events 层时纠回上级", normalizeLogDirInput(`${WS}/system/log/events`, ctx).dir, `${WS}/system/log`);
    eq("忽略首尾空白/引号/尾斜杠", normalizeLogDirInput(` "${WS}/system/log/" `, ctx).dir, `${WS}/system/log`);
    eq("空输入不造目录", normalizeLogDirInput("", ctx).dir, "");
    check("展开过会标记出来", normalizeLogDirInput("system/log", ctx).expanded === true);
    eq("绝对路径原样保留", normalizeLogDirInput("/abs/log", ctx).dir, "/abs/log");

    const cands = logDirCandidates({
      raw: "",
      workspaceFolders: [WS],
      folderChildren: { [WS]: ["srt-h", "other"] },
      homedir: HOME,
      cwd: "/cwd",
    });
    check("手填顺序在最前", logDirCandidates({ raw: "/mine", workspaceFolders: [WS], homedir: HOME, cwd: "/cwd" })[0].dir === "/mine");
    check("零配置候选含 <工作区>/system/log", cands.some((c) => c.dir === `${WS}/system/log` && c.via === "workspace"));
    check("候选含下一层子目录的 system/log", cands.some((c) => c.dir === `${WS}/srt-h/system/log`));
    check("候选去重", new Set(cands.map((c) => c.dir)).size === cands.length);
    const probe = (d: string): DirProbe =>
      d === `${WS}/srt-h/system/log` ? "events" : d === `${WS}/log` ? "bare" : "missing";
    eq("有 events/main-* 的候选胜出", pickLogDir(cands, probe)?.dir, `${WS}/srt-h/system/log`);
    eq("只有 events/ 空目录时退而求其次", pickLogDir(cands, (d) => (d === `${WS}/log` ? "bare" : "missing"))?.dir, `${WS}/log`);
    eq("全不可用时保留手填值（不凭空换）", pickLogDir(
      logDirCandidates({ raw: "/bad", workspaceFolders: [], homedir: HOME, cwd: "/cwd" }),
      () => "missing",
    )?.dir, "/bad");
    eq("没有候选就是没有", pickLogDir([], () => "missing"), undefined);

    const win = { dir: `${WS}/system/log`, via: "workspace", how: "x", probe: "events" } as DirCandidate & { probe: DirProbe };
    eq("没填设置 ⇒ 无覆盖说明", dirFallbackNote("", `${WS}/system/log`, win), "");
    eq("填的就是赢家 ⇒ 无覆盖说明", dirFallbackNote(`${WS}/system/log`, `${WS}/system/log`, win), "");
    const note = dirFallbackNote("/bad", "/bad", win);
    check("覆盖说明同时点出填的值和实际用的值", note.includes("/bad") && note.includes(`${WS}/system/log`));
    check("覆盖说明解释为什么", /events/.test(note));
    const withNote = snapshotPayload(RES, { ...base, dirNote: "目录被替换成了 /ws/system/log" }, { activeView: "crashes", liveness: null });
    eq("覆盖说明排在 notices 第一位", withNote.notices[0]?.text, "目录被替换成了 /ws/system/log");
    const plain = snapshotPayload(RES, base, { activeView: "crashes", liveness: null });
    eq("dirNote 只多加一条 notice", withNote.notices.length, plain.notices.length + 1);

    const blocked = blockedPayload(undefined, cands);
    eq("blocked 不假装扫到了目录", blocked.dir, "");
    eq("blocked 的类型", blocked.type, "blocked");
    check("blocked 告诉用户面板读什么", blocked.hints.some((x) => x.includes("events/main-")));
    check("blocked 列出找过的候选", blocked.hints.filter((x) => x.startsWith("候选：")).length >= 2);
  }

  // 面板每轮刷新都会重读设置；只有这个键变了才重建 store（曾经只靠配置事件，
  // 结果 activate 时读到的空目录被一直用下去 → 空 run 下拉）。
  const keyOf = (o: Partial<LogSettings>) => scanSettingsKey({ ...base, ...o });
  eq("只有告警阈值变化不改键（不必重扫）", keyOf({ alertP95Ms: 123 }), keyOf({}));
  check("换目录改键", keyOf({ dir: "/tmp/other" }) !== keyOf({}));
  check("换窗口大小改键", keyOf({ windowBytes: 8 * 1024 * 1024 }) !== keyOf({}));
  check("换 burst 口径改键", keyOf({ alertBurstMinCount: 30 }) !== keyOf({}));
  check("换总预算改键", keyOf({ totalWindowBytes: 6 * 1024 * 1024 }) !== keyOf({}));
  check("换 timing 窗口改键", keyOf({ timingWindowBytes: 8 * 1024 * 1024 }) !== keyOf({}));
  eq("默认总预算 = 12MB", DEFAULT_SETTINGS.totalWindowBytes, 12 * 1024 * 1024);
  eq("默认 timing 窗口 = 2MB", DEFAULT_SETTINGS.timingWindowBytes, 2 * 1024 * 1024);
  check("timing 截断会进 notices", snapshotPayload(
    { ...RES, coverage: { ...RES.coverage, timingTruncatedFiles: 2, timingBytesRead: 2 * 1024 * 1024, timingBytesTotal: 40 * 1024 * 1024, timingWindowBytes: 1024 * 1024 } },
    base,
    { activeView: "crashes", liveness: null },
  ).notices.some((x) => x.text.includes("timing") && x.text.includes("采样")));
  eq("键里带目录本身", keyOf({ dir: "/a" }).split("|")[0], "/a");
  eq("默认刷新间隔 = 5s", DEFAULT_SETTINGS.refreshMs, 5000);
  const full = scanRun({ dir: FIXTURE }, { now: NOW, windowBytes: DEFAULT_SETTINGS.windowBytes });
  const wide = snapshotPayload(full, settings({ windowBytes: DEFAULT_SETTINGS.windowBytes }), {
    activeView: "errors",
    liveness: null,
  });
  check(
    "默认窗口下提示口径用的是 4 MB 而不是硬写 32 MB",
    !wide.notices.some((n) => n.text.includes("32 MB")),
  );
  // 空崩溃页必须给出下一步（"没有 log 信息"的头号误读来源）。
  const emptyCrashes = crashesPayload(RES);
  check("空崩溃页说明带出其它视图的名字", ["原始事件", "错误聚类", "耗时分布"].every((n) => (emptyCrashes.emptyNote ?? "").includes(n)));
}
eq("覆盖数没被面板压低", snap.coverage.covered >= snap.coverage.scanned, true);
eq("counts 与内核一致", snap.counts, {
  errors: RES.errors.length,
  crashCount: 0,
  latencyRows: RES.latency.length,
  matchedRows: 42,
  traceRows: undefined,
});
eq("阈值随快照一起下发（图上标红必须能解释）", snap.thresholds, {
  default: 500,
  overrides: {},
});
eq("dirMissing 是 error 级而不是静默空面板", dirMissingNotice().level, "error");
check("dirMissing 指向设置名", dirMissingNotice().text.includes("autosurg.logDir"));
check("扫描错误保留内核原文（日志目录不存在）", scanErrorNotice(new Error("日志目录不存在: /x")).text.includes("/x"));

{
  // "面板白屏"的头号真实成因：目录指对了但里面根本没文件（指到了 log 根目录、
  // 或刚装好还没跑过系统）。只说 0 行会被读成面板坏了，所以给可执行的下一步。
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "autosurg-empty-"));
  const emptyScan = scanRun({ dir: emptyDir }, { now: NOW });
  // dir 传空目录本身：文案里的“当前目录”必须等于真实扫描的那个目录。
  const empty = snapshotPayload(emptyScan, settings({ dir: emptyDir }), {
    activeView: "crashes",
    liveness: null,
  });
  eq("空目录没有任何 run", emptyScan.runs.length, 0);
  check(
    "空目录说明指向 events/ 与 settings 名",
    empty.notices.some((n) => n.text.includes("events") && n.text.includes("main-")),
  );
  check("空目录不是静默空面板（有 warn 级文案）", empty.notices.some((n) => n.level === "warn"));
  // 反向护栏：有文件的正常捕获绝不能报“没读到文件”。
  check(
    "真实捕获不会误报空目录",
    !snap.notices.some((n) => n.text.includes("没有读到任何日志文件")),
  );
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

// ---------------------------------------------------------- 3. table + filter

section("3. 原始表与过滤");

const all = tablePayload(RES, {}, 0, 5);
eq("首页只发 5 行", all.rows.length, 5);
check("还有更多", all.hasMore);
eq("未过滤 matched = 已读", all.matched, 1243);
eq("coverage 永远来自内核", all.coverage.scanned, RES.coverage.scanned);
eq("首行是最新的（倒序）", all.rows[0]?.ts >= all.rows[4]?.ts, true);
check(
  "request_id 为 - 的行显式标注，不做时间邻近猜测",
  all.rows.some((r) => r.noRequestId) === all.rows.some((r) => r.requestId === "-"),
);

const errors = tablePayload(RES, { levels: ["ERROR"] }, 0, 1_000);
eq("ERROR 行数（独立 python 扫描：844）", errors.matched, 844);
eq("过滤不改分母（关键：否则绝不报总数）", errors.coverage.scanned, 1243);
check("matched 一定 ≤ 分母", errors.matched <= errors.coverage.scanned);

check(
  "WARNING 行数为 8（独立 python 扫描）",
  tablePayload(RES, { levels: ["WARNING"] }, 0, 10).matched === 8,
);
check(
  "INFO=312 / DEBUG=78 / SUCCESS=1（同一份独立扫描）",
  tablePayload(RES, { levels: ["INFO"] }, 0, 1).matched === 312 &&
    tablePayload(RES, { levels: ["DEBUG"] }, 0, 1).matched === 78 &&
    tablePayload(RES, { levels: ["SUCCESS"] }, 0, 1).matched === 1,
);
eq("不存在的 module 过滤后为 0，而不是回落成全部", tablePayload(RES, { modules: ["nope"] }, 0, 10).matched, 0);

const textFiltered = tablePayload(RES, { text: "net critical" }, 0, 10);
eq("文本匹配命中风暴模板（844 条同一条消息）", textFiltered.matched, 844);
const regexFiltered = tablePayload(RES, { text: "^net CRITICAL \\d+ms", regex: true }, 0, 10);
// 422, not 844: anchored `^` legitimately misses the 422 supervisor-forwarded
// copies, whose text starts with the `[module/logger:function:line]` tag. The
// cluster view merges them; a raw-text regex honestly cannot.
eq("锚定正则只命中原生行（转发行有前缀）", regexFiltered.matched, 422);
eq("同一正则去掉锚点后两类都命中", tablePayload(RES, { text: "net CRITICAL \\d+ms", regex: true }, 0, 10).matched, 844);
check(
  "坏正则为文本条件给出错误说明而不是崩掉",
  (() => {
    const bad = tablePayload(RES, { text: "net ((", regex: true }, 0, 10);
    return bad.filterError !== undefined && bad.matched === 1243;
  })(),
);
check(
  "组合过滤 = 级别 ∩ 文本",
  tablePayload(RES, { levels: ["ERROR"], text: "net CRITICAL" }, 0, 1).matched === 844 &&
    tablePayload(RES, { levels: ["WARNING"], text: "net CRITICAL" }, 0, 1).matched === 0,
);
eq("offset 分页不重叠：第二页与第一页首个不同", tablePayload(RES, {}, 5, 5).rows[0]?.ts !== all.rows[0]?.ts, true);
eq("matched 在全量翻页时保持不变", tablePayload(RES, { levels: ["ERROR"] }, 800, 1_000).matched, 844);

// ----------------------------------------------------------------- 4. errors

section("4. 错误聚类与降噪");

const ep = errorsPayload(RES, settings({ alertBurstWindowMs: 4321, alertBurstMinCount: 9 }));
eq("风暴塌缩到 2 组（转发拆分后的独立结论）", ep.clusters.length, 2);
eq("最大簇计数", ep.clusters[0]?.count, 844);
eq("转发/原生各半", [ep.clusters[0]?.forwardedCopies, ep.clusters[0]?.nativeCopies], [422, 422]);
eq("模板已归一", ep.clusters[0]?.template, "net CRITICAL #ms (ema=#ms fn=#)");
eq("折叠口径写入面板文案（不隐藏规则）", ep.foldNote.includes("4321") && ep.foldNote.includes("9"), true);
// 426 = 422 (storm) + 4 (WARNING cluster), summed over all clusters.
eq("全部转发副本数量可见", ep.forwardedNote, "其中 426 行是 runtime.managed_worker 转发的子进程输出，已按消息文本与子进程自身记录合并，不重复计一次故障。");
check("时间带说明来自 burst 段而不是虚构直方图", ep.burstsNote.includes("不是等宽分桶"));
eq("分母仍是已读行数", ep.scanned, 1243);

const expanded = clusterExpandPayload(RES, ep.clusters[0]?.signature ?? "");
eq("展开全量的条数与簇计数一致（折叠不吞事件）", expanded.total, 844);
check("展开后确实抽样到尾部", expanded.rows.length === 200 && expanded.rows[0].level === "ERROR");
check("WARNING 簇未达 foldMin=9 ⇒ 不折叠（4 条以下不折叠也不告警）", ep.clusters[1]?.burst === false);

// ---------------------------------------------------------------- 5. latency

section("5. 耗时分布");

const lp = latencyPayload(RES, settings({ alertP95Ms: 300 }));
const orch = lp.stats.find((s) => s.source === "orch" && s.module === "stereo" && s.action === "run_point_cloud");
const compute = lp.stats.find((s) => s.source === "compute" && s.module === "stereo" && s.action === "run_point_cloud");
check("编排层 stereo.run_point_cloud 存在", orch !== undefined);
eq("编排层 p95（独立计算：311.28）", orch?.p95, 311.28);
eq("worker 侧 p95（独立计算：254.09）不被编排层污染", compute?.p95, 254.09);
// The tell-tale of "two views, never merged": at the *same* 300 ms threshold the
// orchestrator side is red while the worker side is fine.
eq("同一阈值下两侧判定可以不同（证明没有合并成一个 p95）", [orch?.over, compute?.over], [true, false]);
{
  const raised = latencyPayload(RES, settings({ alertP95Ms: 300, alertP95Overrides: { "stereo.run_point_cloud": 10_000 } }));
  const o = raised.stats.find((s) => s.source === "orch" && s.module === "stereo" && s.action === "run_point_cloud");
  const c = raised.stats.find((s) => s.source === "compute" && s.module === "stereo" && s.action === "run_point_cloud");
  eq("override 按 module.action 生效（设计 §12：不区分 source）", [o?.threshold, c?.threshold], [10_000, 10_000]);
  eq("抬高阈值后两侧都不再超标", [o?.over, c?.over], [false, false]);
}
eq("compute 与 orch 两行永远分开", lp.stats.filter((s) => s.module === "stereo" && s.action === "run_point_cloud").length, 2);
check(
  "over 判定完全由生效阈值决定（无任何硬编码）",
  lp.stats.every((s) => s.over === (s.threshold > 0 && s.p95 > s.threshold)),
);
check("样本不足要标注", lp.stats.some((s) => s.note.includes("样本过少")));
eq("n=8（8 次 compute 调用，独立计数）", compute?.count, 8);
check(
  "传输时间在捕获里不可测：17 条编排 span 全落空，面板必须这么说",
  lp.gap.orchSpans === 17 && lp.gap.orchUnmatched === 17 && lp.gapNote.includes("不可测"),
);
check("timing 的 mtime 投影被标为警告色来源说明", latencyPayload(RES, base).stagesNote.includes("mtime"));
check(
  "阶段分位数自洽且只展示真实出现的子阶段",
  latencyPayload(RES, base).stages.every((s) =>
    s.stages.every((st) => st.p50 <= st.p95 && st.p95 <= st.max && st.n > 0),
  ),
);
eq("族数量与独立扫描一致（10 个 kind）", latencyPayload(RES, base).stages.length, 10);

// ----------------------------------------------------------------- 6. trace

section("6. Request 瀑布");

const recent = tracePayload(RES, {});
eq("无查询时给最近请求摘要", recent.mode, "recent");
check("摘要非空", recent.rows.length > 0);
check("说明 - 请求不参与瀑布", recent.notes.some((n) => n.text.includes("\"-\"")));
const byFrame = tracePayload(RES, { frameNumber: 12 });
eq("按帧号进入 frame 模式", byFrame.mode, "frame");
eq("捕获里没有 frame.request ⇒ 明确报能力缺失", byFrame.meta.frameTraceUnsupported, true);
check("提示指向系统侧改动而不是伪造关联", byFrame.notes.some((n) => n.text.includes("frame.request")));
check("帧查询没有任何行", byFrame.rows.length === 0);
const byRid = tracePayload(RES, { rid: "999999-zzzz" });
check("未知 rid 返回空 + 解释（不做邻近猜测）", byRid.rows.length === 0 && byRid.notes.some((n) => n.text.includes("没有找到")));
const knownRid = RES.events.find((e) => e.request_id !== "-")?.request_id ?? "";
check(
  "真实 rid 能查出行",
  tracePayload(RES, { rid: knownRid }).rows.length > 0,
);
const ridTrace = tracePayload(RES, { rid: knownRid });
check("每行都有非零条宽（时长 0 也要看得见）", ridTrace.rows.every((r) => r.widthPct > 0));
check("tick 与非 tick 区分依据是 durMs 是否存在", ridTrace.rows.every((r) => r.tickOnly === (r.durMs === null)));

section("6b. 有 frame.request 时按帧关联真的能用（M3 系统侧契约）");

{
  // Synthetic dir that DOES carry `frame.request`, mirroring the record
  // `orchestrators/base.py` writes (top-level `event`/`frame_number`/`request_id`
  // out of `serialize_log_record`'s whitelist). The capture has none — it
  // predates the system-side change — so this cannot be a fixture test.
  const framedDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "autosurg-framed-")), "log");
  fs.mkdirSync(path.join(framedDir, "events"), { recursive: true });
  // Fractional seconds must stay a legal ISO-8601 string: `0${4.1}` would build
  // "04.1.000000", which the parser rejects and the store counts as a bad line.
  const at = (sec: number): string => {
    const whole = Math.floor(sec);
    const frac = Math.round((sec - whole) * 1e6);
    return `2026-09-05T10:00:${String(whole).padStart(2, "0")}.${String(frac).padStart(6, "0")}+00:00`;
  };
  const row = (over: Record<string, unknown>): Record<string, unknown> => ({
    level: "DEBUG",
    event: "",
    message: "msg",
    logger: "runtime.ringbuffer_loop",
    function: "_run",
    line: 120,
    module: "srth",
    replica: "srth#0",
    pid: 7001,
    worker_generation: 0,
    request_id: "-",
    action: "",
    ...over,
  });
  const lines: Record<string, unknown>[] = [
    row({ ts: at(1), message: "boot" }),
    // frame 42 → 000007 (written before the RPC, like the real emitter)
    row({
      ts: at(2),
      event: "frame.request",
      frame_number: 42,
      request_id: "000007-abcd",
      action: "lookup_3d",
      message: "frame.request frame=42 rid=000007-abcd module=stereo action=lookup_3d",
    }),
    row({
      ts: at(3),
      level: "INFO",
      event: "orch.compute.rpc",
      action: "lookup_3d",
      request_id: "000007-abcd",
      duration_ms: 30,
      status: "success",
      message: "orch.compute.rpc module=stereo action=lookup_3d status=success duration_ms=30.0",
    }),
    // frame 42 also spent time in the tracking module with no timing row at all.
    row({ ts: at(4), level: "INFO", logger: "runtime.timing", message: "tracking start", request_id: "000007-abcd", frame_number: 42 }),
    row({
      ts: at(5),
      level: "INFO",
      event: "orch.compute.rpc",
      action: "locate",
      request_id: "000007-abcd",
      duration_ms: 100,
      status: "success",
      message: "orch.compute.rpc module=tracker action=locate status=success duration_ms=100.0",
    }),
    // A second request in flight, closer in time to frame 42's rows than the
    // mapping row is: time-proximity guesswork would drag it into frame 42.
    row({
      ts: at(4.1),
      event: "frame.request",
      frame_number: 43,
      request_id: "000008-eeee",
      action: "locate",
      message: "frame.request frame=43 rid=000008-eeee module=tracker action=locate",
    }),
    row({
      ts: at(4.2),
      level: "INFO",
      event: "orch.compute.rpc",
      action: "locate",
      request_id: "000008-eeee",
      duration_ms: 12,
      status: "success",
      message: "orch.compute.rpc module=tracker action=locate status=success duration_ms=12.0",
    }),
    // frame 43 really issued request 000008; frame 99 never issued anything
    // (an unissued frame is announced by the absence of a mapping row).
    row({ ts: at(6), level: "WARNING", message: "frames dropped", dropped: 1, frame_number: 99 }),
  ];
  fs.writeFileSync(
    path.join(framedDir, "events", "main-7001-g0.jsonl"),
    lines.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );
  const framedRes = scanRun({ dir: framedDir }, { now: NOW });

  const f42 = tracePayload(framedRes, { frameNumber: 42 });
  eq("帧 42 查出自己的全部请求", [...new Set(f42.rows.map((r) => r.requestId))], ["000007-abcd"]);
  eq("映射行 + 无时长行 + 两次 RPC 都进瀑布", f42.rows.length, 4);
  check("无时长的事件画刻度而不是编造 durMs", f42.rows.some((r) => r.tickOnly && r.event === ""));
  eq("mode 记为帧查询", f42.mode, "frame");
  eq("该构建支持帧关联 ⇒ 不再报能力缺失", f42.meta.frameTraceUnsupported, false);
  eq("帧确实触发了请求 ⇒ 不说 frameHasNoRequest", f42.meta.frameHasNoRequest, false);

  const f43 = tracePayload(framedRes, { frameNumber: 43 });
  eq("按映射关联，不按时间邻近：43 只拿到 000008", [...new Set(f43.rows.map((r) => r.requestId))], ["000008-eeee"]);
  eq("43 只有自己这一条链（含映射行本身）", f43.rows.length, 2);
  check("帧 42 的行没有渗进 43（42 的行时间上更靠近 43）", f43.rows.every((r) => r.requestId === "000008-eeee"));

  const unknown = tracePayload(framedRes, { frameNumber: 99 });
  eq("从未触发请求的帧 ⇒ 空结果", unknown.rows.length, 0);
  eq("机制存在，所以不能报能力缺失", unknown.meta.frameTraceUnsupported, false);

  const badRid = tracePayload(framedRes, { rid: "999999-zzzz" });
  eq("未知 rid 诚实报未找到", [badRid.rows.length, badRid.notes.some((n) => n.text.includes("没有找到"))], [0, true]);
  // rid 直查看到 4 行 = 映射行（它本身就携带该 rid）+ 无 duration 的刻度行 + 2×RPC。
  eq("按 rid 直查仍可用", tracePayload(framedRes, { rid: "000007-abcd" }).rows.length, 4);
  check("rid 直查也带出映射行（帧号因此可见）", tracePayload(framedRes, { rid: "000007-abcd" }).rows.some((r) => r.event === "frame.request"));
  eq("坏时间戳被计数而不是静默消失", framedRes.coverage.parseErrors, 0);
  note("合成帧关联：42 的行数", f42.rows.length);
}

// --------------------------------------------------- 7. crashes（合成 bundle）

section("7. 崩溃归因（合成 bundle + 上下文窗口）");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "autosurg-views-"));
const logDir = path.join(tmp, "log");
fs.mkdirSync(path.join(logDir, "events"), { recursive: true });
fs.mkdirSync(path.join(logDir, "crashes"), { recursive: true });

function line(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    ts: "2026-09-05T10:02:00.000000+00:00",
    level: "INFO",
    event: "",
    message: "msg",
    logger: "compute.compute_stereo",
    function: "run",
    line: 10,
    module: "stereo",
    replica: "stereo#0",
    pid: 4002,
    worker_generation: 3,
    request_id: "-",
    action: "",
    ...overrides,
  });
}
function writeJsonl(file: string, lines: string[]): void {
  fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
}

writeJsonl(
  path.join(logDir, "events", "main-4001-g0.jsonl"),
  [
    line({ pid: 4001, worker_generation: 0, ts: "2026-09-05T10:00:00+00:00", module: "", logger: "runtime.supervisor" }),
    line({ pid: 4001, worker_generation: 0, ts: "2026-09-05T10:02:00+00:00", module: "", logger: "runtime.supervisor" }),
  ],
);
writeJsonl(
  path.join(logDir, "events", "stereo-4002-g3.jsonl"),
  [
    line({ ts: "2026-09-05T09:00:00+00:00", message: "too early, must be excluded" }),
    // Same pid, different generation: a restart boundary must not be merged in.
    line({ worker_generation: 4, ts: "2026-09-05T10:01:59+00:00", message: "next generation, excluded" }),
    line({ level: "ERROR", ts: "2026-09-05T10:01:55+00:00", message: 'he said "hi", ok\nsecond line' }),
    line({ level: "ERROR", ts: "2026-09-05T10:01:58+00:00", message: "create_execution_context failed" }),
    line({ level: "ERROR", ts: "2026-09-05T10:03:00+00:00", message: "one minute later, excluded" }),
  ],
);

const killBundle = {
  crash_id: "c-kill",
  ts: "2026-09-05T10:02:00+00:00",
  module: "stereo",
  worker_key: "stereo#0",
  // The captured bundle really looks like this: `_record_worker_crash()` writes
  // `kind = spec.kind` and then spreads `**classified`, so `signal` wins.
  kind: "signal",
  module_kind: "compute",
  pid: 4002,
  worker_generation: 3,
  exit_code: -9,
  signal: 9,
  signal_name: "SIGKILL",
  reason: "killed_by_SIGKILL",
  oom: "none",
  oom_kill_at_start: 3,
  oom_kill_now: 3,
  auto_restart: true,
  attempt: 1,
  stderr_tail: ['he said "hi", ok', "second line", "TensorRT 8.6 note"],
  stdout_tail: [],
  last_request: { frame_number: 12 },
  drop_stats: { dropped: 2 },
};
const unknownBundle = {
  crash_id: "c-unk",
  ts: "2026-09-05T10:01:59+00:00",
  module: "ikpt",
  worker_key: "ikpt#0",
  kind: "signal",
  pid: 4002,
  worker_generation: 3,
  exit_code: -9,
  signal: 9,
  signal_name: "SIGKILL",
  reason: "killed_by_SIGKILL",
  oom: "unknown",
  oom_kill_at_start: null,
  oom_kill_now: null,
  auto_restart: true,
  attempt: 2,
  stderr_tail: [],
  stdout_tail: [],
};
const segvBundle = {
  crash_id: "c-segv",
  ts: "2026-09-05T09:30:00+00:00",
  module: "tracker",
  worker_key: "tracker#0",
  kind: "signal",
  pid: 4003,
  worker_generation: 1,
  exit_code: -11,
  signal: 11,
  signal_name: "SIGSEGV",
  reason: "killed_by_SIGSEGV",
  oom: "unknown",
  oom_kill_at_start: null,
  oom_kill_now: null,
  auto_restart: false,
  attempt: 0,
  stderr_tail: ['Traceback (most recent call last):\n  File "/repo/system/compute/tracker.py", line 42, in run\n    x = 1'],
  stdout_tail: [],
};
fs.writeFileSync(path.join(logDir, "crashes", "c-kill.json"), JSON.stringify(killBundle));
fs.writeFileSync(path.join(logDir, "crashes", "c-unk.json"), JSON.stringify(unknownBundle));
fs.writeFileSync(path.join(logDir, "crashes", "c-segv.json"), JSON.stringify(segvBundle));

const CRASH_RES = scanRun({ dir: logDir }, { now: NOW });
const cp = crashesPayload(CRASH_RES);
eq("三个 bundle 都读到", cp.items.length, 3);
eq("默认展开最新的那个", cp.activeId, "c-kill");
eq("退出分类来自 bundle.kind（被 classify_exit 覆盖后的值）", cp.items[0]?.exitKind, "signal");
// Honest limitation: the system never writes `spec.kind` to disk, so
// `module_kind` cannot be recovered from a real bundle. `splitKind` does read the
// field when present, so verify both halves separately.
eq("从磁盘读到的 bundle 无法恢复模块类别 ⇒ 留空而不是猜", [cp.items[0]?.moduleKind, cp.items[1]?.moduleKind, cp.items[2]?.moduleKind], ["", "", ""]);
check("面板文案把这列的空值解释成采集侧丢失", cp.kindNote.includes("spec.kind"));
check("module/worker_key 仍用于定位", cp.items[0]?.module === "stereo" && cp.items.length === 3);
{
  const withKind = {
    ...CRASH_RES,
    crashes: CRASH_RES.crashes.map((b) =>
      b.crash_id === "c-kill" ? ({ ...b, module_kind: "compute" } as typeof b) : b,
    ),
  };
  eq("bundle 若带 module_kind 就能恢复该列（splitKind 正确）", crashesPayload(withKind).items[0]?.moduleKind, "compute");
}
eq(
  "SIGKILL + oom_kill 未增加 ⇒ 结论必须是否定式（classify_oom 语义）",
  cp.items[0]?.verdict,
  "SIGKILL，但 cgroup oom_kill 未增加 → 不是 OOM",
);
eq("SIGKILL + oom 不可读 ⇒ 只能写未知", cp.items[1]?.verdict, "SIGKILL，OOM 状态未知（cgroup 计数不可读）");
eq("真正的段错误结论就是段错误", cp.items[2]?.verdict, "段错误（SIGSEGV）");
check(
  "段错误结论不出 OOM 字样",
  !crashesPayload(CRASH_RES, "c-segv").detail?.verdict.includes("OOM"),
);
eq("上下文只认同 pid 且同 gen：窗口内 2 条（早期/下一 gen/之后都要排除）", cp.items[0]?.contextCount, 2);
eq("同 pid 同 gen 的第二个 bundle 也算得到上下文", cp.items[1]?.contextCount, 2);
eq("另一 pid 的 bundle 上下文为 0", cp.items[2]?.contextCount, 0);
eq("默认 detail 跟着 activeId", crashesPayload(CRASH_RES).detail?.crashId, "c-kill");
eq("指定 crashId 切换 detail", crashesPayload(CRASH_RES, "c-segv").detail?.crashId, "c-segv");
check("stderr_tail 原样可见：导致错误行面板不能洗白", (cp.detail?.stderrTail ?? []).length === 3);
eq("last_request 出现在详情", cp.detail?.lastRequest.includes("frame_number"), true);
check(
  "kindNote 公开解释为什么有两列 kind",
  cp.kindNote.includes("classify_exit"),
);

const contextTable = tablePayload(CRASH_RES, { contextCrashId: "c-kill" }, 0, 10);
eq("上下文模式命中同 2 条", contextTable.matched, 2);
eq("上下文元信息带 pid/gen，面板才能说明口径", [contextTable.contextOf?.pid, contextTable.contextOf?.generation], [4002, 3]);
eq("上下文模式的 count 只是过滤结果", contextTable.matched, 2);
eq("未知 crashId 不炸：回落成全部", tablePayload(CRASH_RES, { contextCrashId: "ghost" }, 0, 10).matched, 7);

const md = crashMarkdown(CRASH_RES, "c-kill");
check("front matter 保留原始分类字段（供人复测）", md.includes("reason: killed_by_SIGKILL") && md.includes("oom: none"));
check("front matter 同时给出两列 kind（当前是空值也照实写）", md.includes("kind_module: ") && md.includes("kind_exit_classification: signal"));
check("判定文本原样进报告（面板不加戏）", md.includes("→ 不是 OOM"));
check("上下文表进 markdown", md.includes("create_execution_context failed"));
check("上下文消息进表格（空白被压平，表格不塌）", md.includes("he said \"hi\", ok second line"));
eq("不存在的 crashId 返回空串", crashMarkdown(CRASH_RES, "ghost"), "");
check("空 crashes 时面板给出解释而不是空白", crashesPayload(RES).emptyNote?.includes("crashes/") === true);

// ----------------------------------------------------------------- 8. exports

section("8. 导出");

const csv = tableCsv(CRASH_RES, {});
const csvLines = csv.split("\r\n");
eq("CSV 表头字段数", csvLines[0]?.split(",").length, 16);
check("引号按 RFC 转义", csv.includes('"he said ""hi"", ok\nsecond line"'));
eq("逻辑记录数 = 7 事件 + 表头（多行 message 不会多算一条）", csvLines.filter((l) => l.startsWith("2026-09-05T") || l === csvLines[0]).length, 8);
const errCsv = tableCsv(RES, { levels: ["ERROR"] });
eq("过滤导出的行数（844 + 表头）", errCsv.split("\r\n").length, 845);
check(
  "导出用完整 message，绝不用表格的 600 字截断",
  !tableCsv(CRASH_RES, { text: "second line" }).includes("…"),
);

// ---------------------------------------------------------------- 9. alerts

section("9. 告警");

const first = newCrashAlerts(CRASH_RES, new Set<string>());
eq("首次见到三个 bundle ⇒ 三条告警", first.alerts.length, 3);
check("告警文案带模块与 reason", first.alerts[0]?.text.includes("stereo"));
eq("告警顺序按时间从新到旧", first.alerts.map((a) => a.crashId), ["c-kill", "c-unk", "c-segv"]);
eq("同一批不再重复告警", newCrashAlerts(CRASH_RES, first.next).alerts.length, 0);

const burst1 = burstAlerts(RES, settings({ alertBurstMinCount: 15 }), new Set<string>());
eq("风暴触发一条 burst 告警", burst1.alerts.length, 1);
check("文案带倍数与模板", burst1.alerts[0]?.text.includes("844×"));
eq("已告警的签名不重复", burstAlerts(RES, settings({ alertBurstMinCount: 15 }), burst1.next).alerts.length, 0);
eq(
  "foldMin 提到 900 以上 ⇒ 不告警（阈值由用户设定，而非写死 5）",
  burstAlerts(RES, settings({ alertBurstMinCount: 900 }), new Set<string>()).alerts.length,
  0,
);

const slow = settings({ alertP95Ms: 1 });
const s1 = p95Alerts(RES, slow, {});
const s2 = p95Alerts(RES, slow, s1.next);
const s3 = p95Alerts(RES, slow, s2.next);
const s4 = p95Alerts(RES, slow, s3.next);
eq("第 1 次不告警", s1.alerts.length, 0);
eq("第 2 次不告警", s2.alerts.length, 0);
check("第 3 次连续超阈值才告警", s3.alerts.length > 0);
check("告警文案写明口径（source + 阈值）", s3.alerts[0]?.text.includes("连续 3 次"));
eq("第 4 次不重复刷屏", s4.alerts.length, 0);
const healed = p95Alerts(RES, settings({ alertP95Ms: 100_000 }), s3.next);
eq("恢复正常后 streak 清零", Object.keys(healed.next).length, 0);
eq("阈值 0 ⇒ 关闭 p95 告警", p95Alerts(RES, settings({ alertP95Ms: 0 }), {}).alerts.length, 0);

// ------------------------------------------------------------------ summary

note("fixture 阈值表", latencyPayload(RES, settings()).stats.length);
note("错误簇", [ep.clusters.length, ep.clusters[0]?.count, ep.clusters[1]?.count]);
console.log("\n观测值：");
for (const o of observations) {
  console.log(`  ${o}`);
}
console.log(`\n${checks - failures}/${checks} 通过`);
if (failures > 0) {
  console.log(`${failures} 个断言失败`);
  process.exitCode = 1;
}
fs.rmSync(tmp, { recursive: true, force: true });
