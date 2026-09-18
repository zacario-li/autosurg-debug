/**
 * Log-directory discovery harness.
 *
 * Exists because of a real failure: a correct `autosurg.logDir` produced an
 * empty panel, and nothing in the earlier suites could see it — discovery needs
 * the filesystem shape, so it gets its own gate. The last section runs against
 * the *real* sibling checkout (`../srt-h/system/log`) and asserts the scanner
 * finds runs with **zero configuration**; if that checkout is absent the section
 * prints a loud SKIP instead of silently going green.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  blockedPayload,
  dirFallbackNote,
  logDirCandidates,
  normalizeLogDirInput,
  pickLogDir,
  type DirProbe,
} from "../src/logAnalysisModel";
import { scanRun } from "../src/logStore/scan";

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}${detail ? ` → ${detail}` : ""}`);
  } else {
    fails.push(name + (detail ? ` → ${detail}` : ""));
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ""}`);
  }
}
function eq(name: string, got: unknown, want: unknown): void {
  ok(name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

/** Same rule the panel uses, duplicated here on purpose: this file must not
 *  pass by trusting the production probe. */
function probeDir(dir: string): DirProbe {
  if (!dir) return "missing";
  try {
    const events = path.join(dir, "events");
    if (!fs.statSync(events).isDirectory()) return "missing";
    return fs.readdirSync(events).some((f) => /^main-.*\.jsonl$/i.test(f)) ? "events" : "bare";
  } catch {
    return "missing";
  }
}

const HOME = os.homedir();
const CWD = process.cwd();

/* ------------------------------------------------------------- input shapes */
{
  const WS = "/ws";
  const ctx = { workspaceFolders: [WS], homedir: HOME, cwd: CWD };
  const cases: Array<[string, string, string]> = [
    ["相对路径按工作区解析", "system/log", `${WS}/system/log`],
    ["${workspaceFolder} 写法", "${workspaceFolder}/system/log", `${WS}/system/log`],
    ["${workspaceRoot} 写法", "${workspaceRoot}/system/log", `${WS}/system/log`],
    ["~ 展开", "~/logs", path.join(HOME, "logs")],
    ["粘到 events 那一层会纠回上级", `${WS}/system/log/events`, `${WS}/system/log`],
    ["尾部斜杠", `${WS}/system/log/`, `${WS}/system/log`],
    ["引号包裹", `"${WS}/system/log"`, `${WS}/system/log`],
    ["绝对路径原样保留", "/abs/log", "/abs/log"],
    ["空输入不造目录", "", ""],
  ];
  for (const [name, raw, want] of cases) eq(name, normalizeLogDirInput(raw, ctx).dir, want);
  ok(
    "没有工作区时相对路径退回 cwd",
    normalizeLogDirInput("system/log", { workspaceFolders: [], homedir: HOME, cwd: "/cwd" }).dir ===
      "/cwd/system/log",
  );
}

/* ------------------------------------------------------- candidate ordering */
{
  const WS = "/ws";
  const ctx = { workspaceFolders: [WS], folderChildren: { [WS]: ["srt-h"] }, homedir: HOME, cwd: CWD };
  const empty = logDirCandidates({ raw: "", ...ctx });
  ok("零配置候选包含 <工作区>/system/log", empty.some((c) => c.dir === `${WS}/system/log` && c.via === "workspace"));
  ok("候选包含下一层子目录的 system/log", empty.some((c) => c.dir === `${WS}/srt-h/system/log`));
  ok("候选不重复", new Set(empty.map((c) => c.dir)).size === empty.length);
  ok(
    "手填值排在最前",
    logDirCandidates({ raw: "/mine", ...ctx })[0].dir === "/mine",
  );
  // The framework logs wherever AUTOSURG_LOG_DIR points (else
  // <AUTOSURG_WORKSPACE>/log), so a launch that sets them should need no
  // `autosurg.logDir`; an explicit setting still has to win, or the override
  // stops being an override.
  const withEnv = logDirCandidates({
    raw: "",
    envLogDir: "/env/logs",
    envWorkspace: "/env/ws",
    ...ctx,
  });
  ok(
    "AUTOSURG_LOG_DIR 排在推导 / 工作区候选之前",
    withEnv[0].dir === "/env/logs" && withEnv[0].via === "env",
  );
  ok(
    "AUTOSURG_WORKSPACE 派生出 <ws>/log",
    withEnv.some((c) => c.dir === "/env/ws/log" && c.via === "env"),
  );
  ok(
    "手填设置仍压过环境变量",
    logDirCandidates({ raw: "/mine", envLogDir: "/env/logs", ...ctx })[0].dir === "/mine",
  );
  eq(
    "环境变量目录真有 events/ 时就被采用",
    pickLogDir(withEnv, (d) => (d === "/env/logs" ? "events" : "missing"))?.dir,
    "/env/logs",
  );
  ok(
    "带环境变量的候选仍不重复",
    new Set(withEnv.map((c) => c.dir)).size === withEnv.length,
  );
  const probe = (d: string): DirProbe =>
    d === `${WS}/srt-h/system/log` ? "events" : d === `${WS}/log` ? "bare" : "missing";
  eq("带 events/main-* 的候选优先", pickLogDir(empty, probe)?.dir, `${WS}/srt-h/system/log`);
  eq(
    "只有空 events/ 时用它",
    pickLogDir(empty, (d) => (d === `${WS}/log` ? "bare" : "missing"))?.dir,
    `${WS}/log`,
  );
  eq(
    "全都不可用时保留第一个候选（不让目录凭空消失）",
    pickLogDir(logDirCandidates({ raw: "/bad", workspaceFolders: [], homedir: HOME, cwd: CWD }), () => "missing")?.dir,
    "/bad",
  );
  eq("没有候选就返回 undefined", pickLogDir([], () => "missing"), undefined);
}

/* -------------------------------------------------- overrides are never quiet */
{
  const win = { dir: "/ws/system/log", via: "workspace", how: "h", probe: "events" } as const;
  eq("没填设置 ⇒ 无说明", dirFallbackNote("", "/ws/system/log", win), "");
  eq("填的就是赢家 ⇒ 无说明", dirFallbackNote("/ws/system/log", "/ws/system/log", win), "");
  const note = dirFallbackNote("/bad", "/bad", win);
  ok("覆盖说明点出填的值", note.includes("/bad"));
  ok("覆盖说明点出实际用的值与来源", note.includes("/ws/system/log") && note.includes("workspace"));
  const blocked = blockedPayload(undefined, logDirCandidates({ raw: "", workspaceFolders: ["/ws"], homedir: HOME, cwd: CWD }));
  eq("blocked 不假装找到目录", blocked.dir, "");
  ok("blocked 说明面板读什么文件", blocked.hints.some((h) => h.includes("events/main-")));
  ok("blocked 列出找过的候选", blocked.hints.filter((h) => h.startsWith("候选：")).length >= 1);
}

/* ------------------------------------------- real layout, zero configuration */
{
  const repoRoot = path.resolve(__dirname, "..");
  const realWs = path.resolve(repoRoot, "..", "srt-h");
  const realLog = path.join(realWs, "system", "log");
  if (!fs.existsSync(realLog)) {
    console.log(
      `\nSKIP 真实布局用例：找不到 ${realLog}\n` +
        "     （这条 SKIP 是有意显式的：本套件最有价值的断言没有跑。）",
    );
  } else {
    const children: Record<string, string[]> = {
      [realWs]: fs
        .readdirSync(realWs, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
        .slice(0, 80)
        .map((d) => d.name),
    };
    const picked = pickLogDir(
      logDirCandidates({ raw: "", workspaceFolders: [realWs], folderChildren: children, homedir: HOME, cwd: CWD }),
      probeDir,
    );
    eq("零配置在工作区里找到 system/log", picked?.dir, realLog);
    eq("找到的目录确实带 events/main-*.jsonl", picked?.probe, "events");
    const res = scanRun({ dir: realLog }, { now: Date.now() });
    ok(
      "用这个目录真能扫出 run（面板零配置就有数据）",
      res.runs.length > 0,
      `runs=${res.runs.length} [${res.runs.map((r) => r.key).join(", ")}] events=${res.events.length}`,
    );
    const bad = pickLogDir(
      logDirCandidates({ raw: `${realLog}/does-not-exist`, workspaceFolders: [realWs], folderChildren: children, homedir: HOME, cwd: CWD }),
      probeDir,
    );
    eq("手填无效目录时回落到可用目录", bad?.dir, realLog);
    ok(
      "该回落会产生一条说明（不静默）",
      dirFallbackNote(`${realLog}/does-not-exist`, `${realLog}/does-not-exist`, bad).length > 0,
    );
  }
}

console.log(`\n${pass}/${pass + fails.length} 通过`);
if (fails.length) {
  for (const f of fails) console.log("FAIL " + f);
  process.exitCode = 1;
}
