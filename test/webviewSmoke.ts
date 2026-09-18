/**
 * M2 verification harness for the Log Analysis **webview script** — the layer
 * `test/logViewHarness.ts` deliberately does not touch.
 *
 *   npm run test:webview        (needs jsdom: JSDOM_MODULES_DIR=/path/to/node_modules)
 *
 * Why this exists: the pure view model can be 100% green while the panel still
 * shows a blank page, because everything the user actually clicks lives in the
 * inline `<script>` inside `src/logAnalysis.ts`. That script was extracted from
 * the source (content anchors, not line numbers) and executed in a real DOM,
 * which found three problems no model test could see:
 *   - no page-loaded handshake, so messages posted right after `show()` were
 *     silently dropped by VS Code (`postMessage` before the page registers its
 *     `message` listener goes nowhere) — the panel looked dead;
 *   - no path for a render-time exception to reach the host;
 *   - no version marker, so an outdated install is indistinguishable.
 *
 * It is NOT a VS Code integration test: `acquireVsCodeApi()` and the host are
 * stubs, layout/CSS is unverified, and real editor reload semantics are not
 * exercised. Recorded limitation: jsdom is not a workspace dependency, so the
 * suite skips itself (exit 0, loud message) when `JSDOM_MODULES_DIR` is absent.
 */
/* One-off DOM smoke: executes the *actual* webview script from src/logAnalysis.ts. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { scanRun } from "../src/logStore/scan";
import {
  crashesPayload,
  DEFAULT_SETTINGS,
  errorsPayload,
  latencyPayload,
  snapshotPayload,
  tablePayload,
  tracePayload,
  type LogSettings,
} from "../src/logAnalysisModel";
import { renderPanelHtml } from "../src/panelHtml";

// Indirected so esbuild cannot statically resolve jsdom (its internals use
// dynamic requires that do not survive bundling).
const JSDOM_DIR = String(process.env.JSDOM_MODULES_DIR || "");
if (!JSDOM_DIR) {
  console.log("跳过 test:webview —— 需要 jsdom：JSDOM_MODULES_DIR=/path/to/node_modules npm run test:webview\n" + "  例如：mkdir -p /tmp/jsdom && cd /tmp/jsdom && npm i jsdom@24");
  process.exit(0);
}
const jsdom = (0, module.require)(JSDOM_DIR + "/" + "jsdom");
const { JSDOM, VirtualConsole } = jsdom;

// The bundle lands in `.test/`, so `__dirname` is not the source dir. Walk up
// to the repo root by locating this very file's source instead of guessing.
function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, "src", "logAnalysis.ts"))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error("repo root not found from " + start);
}
const ROOT = findRoot(__dirname);
const FIXTURE = path.join(ROOT, "test", "fixtures", "log");
const NOW = Date.parse("2026-10-01T00:00:00Z");

// ---- 2. payloads from the real capture
const settings = (o: Partial<LogSettings> = {}): LogSettings => ({
  ...DEFAULT_SETTINGS,
  dir: FIXTURE,
  ...o,
});
const base = settings();
const RES = scanRun({ dir: FIXTURE }, { now: NOW, burstWindowMs: 5_000, foldMin: 15 });
// First-paint frames embedded in the HTML itself: opening the panel must not
// depend on winning the postMessage race.
const BOOT_FRAMES = [
  errorsPayload(RES, base),
  snapshotPayload(RES, base, { activeView: "errors", liveness: null }),
];
// renderPanelHtml escapes `<` in the embedded JSON itself; asserted below via the
// rendered document instead of a hand-built copy.

const problems: string[] = [];
let expectedProblems = 0;
// ---- 1. extract the panel HTML the same way the extension renders it
// The document is produced by the SAME function the panel calls. An earlier
// version of this harness cut the template out of `logAnalysis.ts` and
// reassembled it by hand — so it asserted on a *different string* than the one
// the webview actually loads, which is how several "all green" runs stayed
// broken for the user. Do not go back to slicing source.
const html = renderPanelHtml("9.9.9-smoke", { frames: BOOT_FRAMES, lines: ["静态首屏测试行"] }, "n0nce");
// Backticks are the other way a page script dies silently: a stray one inside
// the template terminates the JS string and VS Code writes a SyntaxError page.
// Counting the rendered document is only meaningful if it equals the module's
// own count minus the two template delimiters — that holds exactly when the
// substituted data (version, embedded frames, static lines) contains no
// backtick, which is the case JSON.stringify guarantees and we assert directly.
const modSrc = fs.readFileSync(path.join(ROOT, "src", "panelHtml.ts"), "utf8");
const expectedTicks = modSrc.split("`").length - 2;
const gotTicks = html.split("`").length - 1;
if (html.includes("`")) {
  if (gotTicks !== expectedTicks) {
    problems.push(`渲染文档反引号 ${gotTicks} ≠ 模块模板 ${expectedTicks}：模板可能被截断或数据里混进了反引号`);
  }
}
for (const f of JSON.stringify(BOOT_FRAMES)) if (f === "`") problems.push("内嵌帧里含反引号：会破坏模板字符串");
// The once-per-window rule is the failure this panel actually shipped with for
// nine releases, so a structural guard backs up the runtime enforcement below.
const acquires = html
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n")
  .split("acquireVsCodeApi(")
  .length - 1;
if (acquires > 2) problems.push("acquireVsCodeApi 守卫本身可疑：调用点超过 2 处");
if (acquires !== 1) {
  problems.push(`页面里 acquireVsCodeApi() 被调用了 ${acquires} 次：VS Code 只允许每个 window 一次，第二次抛异常会当场弄死整个面板脚本`);
}
// Every `$` in a data-derived replacement string is a live rewrite hazard: with
// a *string* replacement, String.replace expands $&, $`, $' and $1 into parts of
// this very document — for a webview that VS Code injects via document.write
// that is a SyntaxError that kills the page script while the host keeps logging
// frames as "sent". Production must therefore use function replacers only.
const badMode = /@\w+@\/g,\s+(?:version|bootJson|bootTxt)\)/.exec(modSrc);
if (badMode) {
    problems.push("panelHtml.ts 用字符串形式做了数据替换(" + badMode![0].slice(0, 26) + ")：日志里的 $& $` $' 会被展开进文档，必须改成函数式替换");
}
if (/@BOOTTXT@/.test(html)) problems.push("文档里还有 @BOOTTXT@ 占位符：替换链没跑");
// Poison the two data slots and compare against a same-length control render.
// String-mode replacement would inflate the document by whole copies of itself;
// function-mode growth is exactly `tok` appearing twice, and this line states
// that expectation instead of hard-coding a number.
for (const tok of ["$&", "$`", "$'", "$1", "$$", "</script>", "9".repeat(40)]) {
  const poisoned = renderPanelHtml("9.9.9-" + tok, { frames: BOOT_FRAMES, lines: ["目录 /x " + tok + " 说明"] }, "n0nce");
  // The document must not be duplicated into itself, whatever the data says.
  const nDoctype = (poisoned.match(/<!doctype/gi) || []).length;
  const nScript = (poisoned.match(/<script[^>]*>/g) || []).length;
  const nHtmlClose = (poisoned.match(/<\/html>/g) || []).length;
  if (nDoctype !== 1) problems.push(`注入 ${JSON.stringify(tok)} 后出现 ${nDoctype} 个 doctype：文档被自我复制`);
  if (nScript !== 4) problems.push(`注入 ${JSON.stringify(tok)} 后脚本块变成 ${nScript} 个（应 4）`);
  if (nHtmlClose !== 1) problems.push(`注入 ${JSON.stringify(tok)} 后 </html> 出现 ${nHtmlClose} 次`);
  // Data has to survive verbatim in the JSON slot and escaped in the text slot.
  // Correct per-slot escaping differs by design (text slot HTML-escapes, JSON
  // slot \\u-escapes), so assert the outcome instead of a byte-for-byte copy:
  // the version prefix must be present and the document must still be one page.
  if (!poisoned.includes("9.9.9-")) problems.push(`注入 ${JSON.stringify(tok)} 后版本槽消失`);
  if ((poisoned.match(/<script[^>]*>/g) || []).length !== 4) {
    problems.push(`注入 ${JSON.stringify(tok)} 后脚本块数变了：结构被数据破坏`);
  }
  if (/@(BOOT|BOOTTXT|VER)@/.test(poisoned)) problems.push(`注入 ${JSON.stringify(tok)} 后残留占位符`);
}
const posted: any[] = [];
const vc = new VirtualConsole();
vc.on("jsdomError", (e: any) => problems.push(`jsdomError: ${e.detail?.stack || e.message}`));
vc.on("error", (...a: unknown[]) => problems.push(`console.error: ${a.map(String).join(" ")}`));

const dom = new JSDOM(html, {
  runScripts: "dangerously",
  url: "vscode-webview://abc/index.html",
  virtualConsole: vc,
  beforeParse(w: any) {
    // Real VS Code semantics: `acquireVsCodeApi()` may be called ONCE per
    // window. A second call throws — which is exactly how a head probe plus a
    // main script that also acquires kills the main script silently.
    let acquired = 0;
    w.acquireVsCodeApi = () => {
      acquired += 1;
      if (acquired > 1) {
        throw new Error("acquireVsCodeApi() API should only be called once per window");
      }
      return {
        postMessage: (m: unknown) => posted.push(m),
        getState: () => undefined,
        setState: () => undefined,
      };
    };
  },
});
const win: any = dom.window;
win.addEventListener("error", (ev: any) =>
  problems.push(`window.error: ${ev.error?.stack || ev.message}`),
);

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const fire = (data: unknown) => win.dispatchEvent(new win.MessageEvent("message", { data }));

(async () => {
  await sleep(30);
  console.log("boot problems:", problems.length ? problems : "none");
  // Actual page→host order: the head probe fires while parsing (before the
  // panel script exists at all), then the panel script sends boot.
  const booted = posted.find((m) => m.type === "boot");
  console.log("首两帧:", JSON.stringify(posted.slice(0, 2)));
if (html.includes("@VER@")) problems.push("HTML still contains @VER@ marker");
{
  const blocks = html.split(/<script[^>]*>/).slice(1).map((c) => c.split("</script>")[0]);
  if (blocks.length !== 4) problems.push(`内联脚本块 ${blocks.length} 个，预期 4（head/boot/主脚本/验尸）`);
  for (const b of blocks) if (b.includes("</")) problems.push("内联脚本里出现 </ —— 可提前闭合 script 元素");
}
if (!html.includes("window.__AUTOSURG_BOOT__ = [")) problems.push("HTML 里没有内嵌首帧脚本（内嵌首屏失效）");
if (!html.includes("静态首屏测试行")) problems.push("静态兜底文本没进 HTML");
if (/@(BOOT|BOOTTXT)@/.test(html)) problems.push("HTML 里还留着 @BOOT@/@BOOTTXT@ 占位符");

if (/\$\{/.test(html)) problems.push("HTML still contains an unrendered ${...}");
  console.log("tabs rendered:", win.document.querySelectorAll(".tab").length);
  console.log(
    "empty-state text:",
    JSON.stringify((win.document.getElementById("view")?.textContent || "").slice(0, 120)),
  );

  // The real host protocol: clicking a tab answers *two* messages — the view
  // payload and then a snapshot carrying the new activeView. Feeding only the
  // payload would leave state.view behind and fake a "nothing happens" panel.
  const snapFor = (activeView: any) =>
    snapshotPayload(RES, base, { activeView, liveness: { reachable: false }, matchedRows: 42 });
  const flows: Array<[string, any, any]> = [
    ["crashes tab", crashesPayload(RES), "crashes"],
    ["errors tab", errorsPayload(RES, base), "errors"],
    ["latency tab", latencyPayload(RES, base), "latency"],
    ["trace tab", tracePayload(RES, {}), "trace"],
    ["table tab", tablePayload(RES, {}), "table"],
    ["table+filter", tablePayload(RES, { text: "net", levels: ["ERROR"] }), "table"],
    ["table+badregex", tablePayload(RES, { text: "(", regex: true }), "table"],
  ];
  const payloads: Array<[string, any]> = [];
  for (const [label, payload, view] of flows) {
    payloads.push([`${label} (payload)`, payload]);
    payloads.push([`${label} (snapshot)`, snapFor(view)]);
  }
  for (const [label, payload] of payloads) {
    const before = problems.length;
    try {
      fire(payload);
    } catch (e: any) {
      problems.push(`dispatch ${label}: ${e?.stack}`);
    }
    await sleep(20);
    const view = win.document.getElementById("view");
    const rows = view ? view.querySelectorAll("tr").length : -1;
    console.log(
      `${label.padEnd(20)} problems+${problems.length - before} rows=${rows} text=${JSON.stringify(
        (view?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 70),
      )}`,
    );
  }

  // ---- clicking around like a user would
  // An empty run list must still say something (an empty <select> reads as a
  // dead panel, and that is exactly what the user reported as "下拉是空的").
  const emptyRunSnap = snapshotPayload(
    scanRun({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "noruns-")) }, { now: NOW }),
    base,
    { activeView: "crashes", liveness: null },
  );
  fire(emptyRunSnap);
  await sleep(20);
  const selOpts = [...win.document.querySelectorAll("#run option")].map((o: any) => o.textContent);
  if (!selOpts.some((t) => t.includes("无可选 run"))) {
    problems.push("空 run 列表没有占位项：" + JSON.stringify(selOpts));
  }
  fire(payloads.length ? payloads[0][1] : emptyRunSnap);
  await sleep(20);
  console.log("run 下拉:", JSON.stringify(selOpts));
  const chip = String(win.document.getElementById("dirchip")?.textContent || "");
  console.log("目录胶囊:", JSON.stringify(chip));
  // 胶囊存在的意义就是"看一眼到底在读哪个目录"，所以必须是完整路径。
  if (!chip.includes(base.dir)) problems.push("目录胶囊没显示完整生效目录：" + chip);
  // 目录为空时必须标红并给出下一步（这是"没有 run"的头号原因）。
  fire({ ...emptyRunSnap, dir: "" });
  await sleep(20);
  const chip2 = win.document.getElementById("dirchip");
  if (!String(chip2?.textContent).includes("空")) problems.push("空目录没有醒目标注");
  if (!String(chip2?.className).includes("lv-ERROR")) problems.push("空目录没有标红");
  fire(snapshotPayload(RES, base, { activeView: "crashes", liveness: null }));
  await sleep(20);

  // Probes must be alive: `head` proves inline scripts run, `main` proves the
  // panel script reached its last line, and 收N proves host→page messages land.
  const probeText = String(win.document.getElementById("probe")?.textContent || "");
  const recvText = String(win.document.getElementById("recv")?.textContent || "");
  if (!probeText.includes("main")) problems.push("探针没到 main：" + probeText);
  if (!/收 [1-9]/.test(recvText)) problems.push("收包计数没更新：" + recvText);
  const probes = posted.filter((m) => m.type === "probe").map((m) => m.where);
  if (!probes.includes("head")) problems.push("head 探针没上报（内联脚本被拦？）");

  if (!probes.includes("main")) problems.push("main 探针没上报（面板脚本没跑完？）");
  console.log("探针:", JSON.stringify(probes), probeText, "/", recvText);

  // A render failure must reach the host instead of dying silently.
  const beforeBoom = problems.length;
  win.eval('window.dispatchEvent(new ErrorEvent("error", { error: new Error("boom") }))');
  await sleep(20);
  const errPosted = posted.filter((m) => m.type === "error");
  const forwarded = errPosted.length > 0 && String(errPosted[0].error).includes("boom");
  expectedProblems += problems.length - beforeBoom; // our own injected error
  console.log("render error forwarded to host:", forwarded);
  if (!forwarded) problems.push("webview 内部异常没有转发给宿主");

  const click = (sel: string, label: string) => {
    const before = problems.length;
    const node = win.document.querySelector(sel) as any;
    if (!node) {
      problems.push(`click ${label}: element ${sel} missing`);
      return;
    }
    try {
      node.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      if (typeof node.onclick === "function") node.onclick({ target: node } as any);
    } catch (e: any) {
      problems.push(`click ${label}: ${e?.stack}`);
    }
    console.log(`click ${label.padEnd(16)} problems+${problems.length - before}`);
  };
  const tabs = [...win.document.querySelectorAll(".tab")];
  console.log("tabs now:", tabs.length, tabs.map((t: any) => t.textContent).join(" | "));
  for (let i = 0; i < tabs.length; i += 1) {
    click(`.tabs .tab:nth-child(${i + 1})`, `tab#${i + 1}`);
    await sleep(15);
  }
  click("#refresh", "refresh");
  click("#settings", "settings");
  click("#dir", "dir");
  click("#dirSetting", "dirSetting");

  // 回归护栏：上一版的“设置”按钮带 `logAnalysis` 过滤词，把 `autosurg.logDir`
  // 本身从设置页里筛掉了 —— 用户因此在设置里“看不到这个选项”。
  const wantActions = ["openSettings", "openLogDirSetting", "revealLogDir"];
  const gotActions = posted.filter((m) => m.type === "action").map((m) => m.name);
  for (const a of wantActions) {
    if (!gotActions.includes(a)) problems.push("按钮没有发出 action: " + a);
  }
  const hostSrc = fs.readFileSync(path.join(ROOT, "src", "logAnalysis.ts"), "utf8");
  // Prove the guard is not vacuous: the bad form must be detected.
  const badForm = `await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:autosurg.autosurg-debug logAnalysis");`;
  if (!badForm.includes(`"@ext:autosurg.autosurg-debug logAnalysis"`)) {
    problems.push("设置过滤词护栏本身失效（匹配串写错了）");
  }
  if (hostSrc.includes(`"@ext:autosurg.autosurg-debug logAnalysis"`)) {
    problems.push("设置按钮又带上了 logAnalysis 过滤词（会隐藏 autosurg.logDir）");
  }
  // Guard must be non-vacuous: buttons in the webview must map to a case the
  // host actually handles, otherwise a click is a silent no-op (`void` swallows
  // the promise). Verified by extracting both sides from source.
  // Buttons are declared in the document now, so read them from the rendered
  // html rather than the host module.
  const advertised = [...html.matchAll(/type: "action", name: "([A-Za-z]+)"/g)].map((m) => m[1]);
  const start = hostSrc.indexOf("private async onAction(");
  const end = hostSrc.indexOf("  dispose()", start);
  const handled = [...hostSrc.slice(start, end).matchAll(/^\s+case "([A-Za-z]+)":/gm)].map((m) => m[1]);
  if (advertised.length < 4 || handled.length < 6) {
    problems.push(`动作提取可疑(advertised=${advertised.length} handled=${handled.length})，护栏可能失效`);
  }
  for (const a of advertised) {
    if (!handled.includes(a)) problems.push(`按钮 ${a} 在宿主侧没有对应处理分支`);
  }
  // 顺序守卫：`refresh()` 里重读设置必须早于任何“没目录就返回”的分支。上一版
  // 把空目录检查排在前面，结果 activate 时目录为空就每一轮都提前 return，
  // 之后无论把 logDir 改成什么都读不到 —— 这条就是防止它回来。
  const REREAD = "this.applySettings(this.readSettings())";
  if (!REREAD.includes("applySettings")) problems.push("重读守卫写错了（空洞）");
  const refreshSrc = hostSrc.slice(hostSrc.indexOf("private async refresh("));
  const body = refreshSrc.slice(0, refreshSrc.indexOf("\n  }\n"));
  const rereadAt = body.indexOf(REREAD);
  if (rereadAt < 0) {
    problems.push("refresh 里没有重读设置");
  } else {
    const before = body.slice(0, rereadAt);
    const dirCheckAt = before.indexOf("this.settings.dir");
    if (dirCheckAt >= 0) problems.push("空目录检查排在了重读设置之前：改 logDir 会再次变成不可达");
    // 注释里出现的 "returned" 不算：先剥掉注释再数。
    const code = before
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"))
      .join("\n");
    const returns = code.split("return").length - 1;
    if (returns > 2) problems.push(`重读之前有 ${returns} 个 return（只允许 scanning/panel 两个守卫）`);
    if ("".split("return").length - 1 !== 0 || "a return b".split("return").length - 1 !== 1) {
      problems.push("return 计数写法失效（空洞守卫）");
    }
  }
  if (!hostSrc.includes("blockedPayload(")) {
    problems.push("空目录不再发 blocked 帧：面板会退回“看起来像死了”的状态");
  }

  // blocked 帧：没有目录时页面也必须给出原因 + 候选 + 醒目状态。
  fire({ type: "blocked", dir: "", via: "none", hints: ["候选：/ws/system/log（工作区默认）", "面板读 <目录>/events"] } as any);
  await sleep(20);
  const bChip = win.document.getElementById("dirchip");
  if (!String(bChip?.textContent).includes("空")) problems.push("blocked 帧没有把目录胶囊标成空/异常");
  if (!String(bChip?.className).includes("lv-ERROR")) problems.push("blocked 帧没有标红目录胶囊");
  const bNotices = String(win.document.getElementById("notices")?.textContent || "");
  if (!bNotices.includes("候选：/ws/system/log")) problems.push("blocked 帧的候选提示没画出来");
  if (!String(win.document.querySelectorAll("#run option").length).match(/^[1-9]/)) problems.push("blocked 时 run 下拉连占位项都没有");

  // （重读守卫已合并进上面的顺序守卫）
  if (hostSrc.includes('affectsConfiguration("autosurg.log")')) {
    problems.push("又用 autosurg.log 当事件过滤（logDir 未必算它的前缀）");
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const numProps = Object.entries(
    pkg.contributes.configuration.properties as Record<string, any>,
  ).filter(([, p]) => p.type === "number" && p.default !== undefined);
  if (numProps.length < 3) problems.push("数值型设置项少于 3 个？守卫覆盖面缩小了");
  for (const [key, p] of numProps) {
    if (p.minimum !== undefined && p.minimum > p.default) {
      problems.push(`${key}: minimum(${p.minimum}) > default(${p.default})，默认值会被静默抬高`);
    }
    if (p.maximum !== undefined && p.maximum < p.default) {
      problems.push(`${key}: maximum(${p.maximum}) < default(${p.default})，默认值非法`);
    }
  }

  // The log-dir entry must be a dialog, not a settings-page shortcut.
  const i = hostSrc.indexOf('case "openLogDirSetting":');
  if (i < 0 || !hostSrc.slice(i, i + 400).includes("this.logDirDialog()")) {
    problems.push("⚙ 日志目录… 没有走目录选择对话框");
  }
  console.log("messages after clicks:", JSON.stringify(posted));
  // Host protocol must begin with the handshake; otherwise the first snapshot
  // is posted into a page that cannot hear it.
  if (String(booted?.version) !== "9.9.9-smoke") problems.push("boot 没带出版本号");
  // Data must reach the screen even if the host never posts a single message.
  {
    const embeddedPosted: string[] = [];
    const vc2 = new VirtualConsole();
    vc2.on("jsdomError", (e: any) =>
      problems.push(`内嵌首屏页面的脚本没跑起来: ${e.detail?.message || e.message}`),
    );
    const dom2 = new JSDOM(html, {
      runScripts: "dangerously",
      url: "vscode-webview://embedded/index.html",
      virtualConsole: vc2,
      beforeParse(w: any) {
        // A working postMessage that nobody ever uses: the point of this page is
        // that the host sends nothing at all. Once-per-window semantics enforced
        // here too.
        let acquired = 0;
        w.acquireVsCodeApi = () => {
          acquired += 1;
          if (acquired > 1) {
            throw new Error("acquireVsCodeApi() API should only be called once per window");
          }
          return {
            postMessage: (m: any) => embeddedPosted.push(m.type || "?"),
            getState: () => undefined,
            setState: () => undefined,
          };
        };
      },
    });
    const w2: any = dom2.window;
    await sleep(60);
    const v2 = String(w2.document.getElementById("view")?.innerHTML || "");
    const tabs2 = w2.document.querySelectorAll(".tab").length;
    const opts2 = w2.document.querySelectorAll("#run option").length;
    const recv2 = String(w2.document.getElementById("recv")?.textContent || "");
    const fbHidden2 = String(w2.document.getElementById("fallback")?.style?.display || "");
    console.log(
      "内嵌首屏:",
      JSON.stringify({ tabs: tabs2, runOptions: opts2, viewChars: v2.length, recv: recv2 || "（未动）", fallback: fbHidden2 || "可见" }),
    );
    if (v2.length < 200 || !v2.includes("<table")) {
      problems.push(`只靠内嵌首帧没渲染出视图（viewChars=${v2.length}）`);
    }
    if (tabs2 < 5) problems.push("内嵌首帧后标签页没画全");
    if (opts2 < 1) problems.push("内嵌首帧后 run 下拉是空的");
    if (/\d/.test(recv2)) problems.push("内嵌首帧被算进了消息计数：" + JSON.stringify(recv2));
    if (!embeddedPosted.includes("boot")) problems.push("内嵌首屏页面没发 boot 握手：" + JSON.stringify(embeddedPosted));
    if (fbHidden2 !== "none") problems.push("有数据后静态兜底没隐藏（会盖住真视图）");
    dom2.window.close();
  }
  // Order invariant (positional asserts were twice wrong here, so assert the
  // relation instead): head probe → panel script's own probe → boot handshake.
  const seq = posted.map((m, i) => [`${m.type}${m.where ? ":" + m.where : ""}`, i] as const);
  const at = (key: string) => seq.findIndex(([k]) => k === key);
  const iHead = at("probe:head");
  const iMain = at("probe:main");
  const iBoot = at("boot");
  // The message listener is now registered before the rest of the page script
  // can throw. Without this, a mid-script failure left the panel permanently
  // deaf: the bar stayed at "目录: –" and Refresh clicks were swallowed.
  const iListen = at("probe:listen");
  if (iListen < 0) {
    problems.push("缺 listen 探针：消息监听没有提前注册（收信又会变成静默失败）");
  } else if (iListen > 2) {
    problems.push(`listen 探针在第 ${iListen + 1} 帧，不在首三帧：监听注册仍然偏晚`);
  }
  if (iListen >= 0 && iListen > iMain) problems.push("listen 晚于 main 探针：监听注册被排到了脚本末尾");
  if (iHead < 0) problems.push("缺 head 探针");
  else if (iHead !== 0) problems.push("head 探针不是第一帧：它是页面里最早的脚本，应当最先上报");
  if (iMain < iHead) problems.push("main 探针早于 head 探针（不可能，说明探针写错了）");
  if (iBoot < iMain) problems.push("boot 早于 main 探针（面板脚本顺序被改坏）");
  console.log("\n== problems total:", problems.length - expectedProblems, `(另 ${expectedProblems} 条为故意注入)`);
  for (const p of problems) console.log("---\n" + p.slice(0, 700));
  const real = problems.length - expectedProblems;
  console.log(real === 0 ? "webview smoke OK" : `webview smoke FAILED (${real})`);
  process.exitCode = real === 0 ? 0 : 1;
})();
