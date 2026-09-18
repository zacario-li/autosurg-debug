/**
 * Offline preview + capture harness for the log-analysis webview (a dev tool:
 * not imported by the extension, excluded from the .vsix).
 *
 *   AUTOSURG_LOG_DIR=/path/to/system/log npm run test:preview
 *   JSDOM_MODULES_DIR=/tmp/jsdomtest/node_modules npm run test:preview
 *
 * It renders the **production** document via `renderPanelHtml` (the exact
 * function the panel calls) over a real scan of a log directory, then drives it
 * two ways:
 *
 *   1. writes `/tmp/autosurg-log-preview.html`: open it in a browser. The
 *      embedded first paint is real data, and a stub host injected *here* (never
 *      in the product) answers the page's `view`/`cluster`/`crash`/`trace`
 *      requests from the same baked scan, so every tab is clickable offline.
 *   2. runs the same file in jsdom, clicks each tab, and dumps the resulting DOM
 *      text — so the panel's real output can be read without a VS Code window.
 *
 * Honest limits: `--vscode-*` custom properties do not exist outside VS Code, so
 * a light-theme fallback sheet is attached for the browser file only; the text
 * dump ignores styling entirely. Host-side actions (open file, export, settings)
 * are deliberately stubbed to a no-op, so this proves rendering and navigation,
 * not editor integration.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { renderPanelHtml } from "../src/panelHtml";
import { scanRun } from "../src/logStore/scan";
import {
  crashesPayload,
  clusterExpandPayload,
  DEFAULT_SETTINGS,
  errorsPayload,
  latencyPayload,
  snapshotPayload,
  staticSummaryLines,
  tablePayload,
  tracePayload,
  type LogSettings,
} from "../src/logAnalysisModel";

// Outside the repo on purpose: this file bakes real log content and must never
// be swept into the .vsix by a `files` glob change.
const OUT_HTML =
  process.env.AUTOSURG_PREVIEW_OUT || path.resolve(__dirname, "..", "..", "autosurg-log-preview.html");
const OUT_JSON = OUT_HTML.replace(/\.html$/, ".frames.json");
const problems: string[] = [];

const candidates = [
  process.env.AUTOSURG_LOG_DIR || "",
  path.resolve(__dirname, "..", "..", "srt-h", "system", "log"),
  "/data/data2/lzj/srt-h/system/log",
].filter(Boolean);
const dir = candidates.find((d) => {
  try {
    return fs.existsSync(path.join(d, "events"));
  } catch {
    return false;
  }
});
if (!dir) {
  console.log("预览跳过：找不到日志目录（设 AUTOSURG_LOG_DIR=/path/to/system/log）");
  process.exit(0);
}

const t0 = Date.now();
const res = scanRun({ dir }, { now: Date.now() });
const settings: LogSettings = { ...DEFAULT_SETTINGS, dir };
const scanMs = Date.now() - t0;
const lines = staticSummaryLines(res, settings, { scanMs, blocked: false, candidates: [] });
console.log(`真实扫描：${dir}\n  runs=${res.runs.length} 事件=${res.events.length} 已读=${res.coverage.covered}/${res.coverage.totalEstimate} 用时=${scanMs}ms`);

const VIEWS: Array<[string, (r: typeof res, s: LogSettings) => unknown]> = [
  ["crashes", (r, s) => crashesPayload(r, s)],
  ["errors", (r, s) => errorsPayload(r, s)],
  ["latency", (r, s) => latencyPayload(r, s)],
  ["trace", (r, s) => tracePayload(r, s, {})],
  // Signature is (result, filter, offset, limit). Passing 0 as the 4th argument
  // silently produced an empty event table *while still reporting* 35068 matched
  // rows — the exact self-contradiction this panel must never print. Leave limit
  // alone so the production default page size applies, like the host does.
  ["table", (r, s) => tablePayload(r, s)],
];

/**
 * Frames the stub host answers with, JSON-safe (baked into the browser file).
 * Each entry is a *pair*: the view frame, then a snapshot whose `activeView`
 * names that view — switching tabs is driven by `activeView`, so stripping it
 * "to avoid clobbering" would freeze the panel on whatever the first paint was.
 */
const frameMap: Record<string, unknown[]> = {};
for (const [name, build] of VIEWS) {
  frameMap[name] = [
    build(res, settings),
    snapshotPayload(res, settings, { activeView: name, liveness: null }),
  ];
}

// A couple of drill-down frames, taken from whatever the real data offers.
const clusters = (frameMap.errors as { clusters?: Array<{ signature?: string }> } | undefined)?.clusters ?? [];
if (clusters.length) {
  const sig = String(clusters[0].signature ?? "");
  if (sig) frameMap["cluster:" + sig] = clusterExpandPayload(res, sig);
}
const crashIds = (frameMap.crashes as { crashes?: Array<{ id?: string }> } | undefined)?.crashes ?? [];
if (crashIds.length) {
  const id = String(crashIds[0].id ?? "");
  if (id) frameMap["crash:" + id] = crashesPayload(res, id);
}
fs.writeFileSync(OUT_JSON, JSON.stringify(frameMap, null, 1) + "\n", "utf8");

// `@BOOTTXT@` is meant to be HTML text, so jsonForScript is embedded via the
// frames + version slots; the static summary is the fallback block.
let html = renderPanelHtml(
  "预览(离线)",
  { frames: [frameMap.crashes, frameMap.__snapshot], lines },
  "preview",
);

/**
 * The stub host. Injected into this generated file only. It shares the page's
 * nonce so the existing CSP keeps authorising it, and it only ever answers with
 * frames taken from the baked scan — no network, no vscode API.
 */
const stubHost = `<script nonce="preview">
(function () {
  var MAP = ${JSON.stringify(frameMap).replace(/</g, "\\u003c")};
  function send(frame) {
    if (!frame) return false;
    window.dispatchEvent(new MessageEvent("message", { data: frame }));
    return true;
  }
  function sendView(key) {
    var pair = MAP[key];
    if (!pair) return false;
    for (var i = 0; i < pair.length; i++) send(pair[i]);
    return true;
  }
  // This block must run BEFORE the panel script: that script captures
  // window.__VS into a const on its first line, so a stub injected afterwards
  // would be ignored and every click would post into the void.
  window.__VS = {
    postMessage: function (m) {
      try {
        var type = m && m.type;
        if (type === "probe" || type === "boot" || type === "error" || type === "main-died") return true;
        if (type === "action") { console.log("宿主动作在预览里不通：", m.name); return true; }
        if (type === "view" || type === "filter" || type === "run" || type === "refresh") {
          return sendView(m.view || "crashes");
        }
        if (type === "cluster") return send(MAP["cluster:" + m.signature] && MAP["cluster:" + m.signature][0]);
        if (type === "crash") return send(MAP["crash:" + m.id] && MAP["crash:" + m.id][0]);
        if (type === "trace") return sendView("trace");
        return sendView("crashes");
      } catch (e) {
        console.log("桩宿主出错：", String(e));
        return true;
      }
    },
    getState: function () { return undefined; },
    setState: function () { return undefined; },
  };
  console.log = (function (orig) {
    return function () {
      try {
        var box = document.createElement("pre");
        box.style.cssText = "position:fixed;right:8px;bottom:8px;max-width:46%;max-height:34vh;overflow:auto;margin:0;padding:6px 8px;background:#1e1e1e;color:#d69;" +
          "border:1px solid #555;font:11px/1.45 monospace;z-index:9999";
        box.textContent = Array.prototype.map.call(arguments, String).join(" ");
        document.body.appendChild(box);
      } catch (e) {}
      return orig.apply(console, arguments);
    };
  })(console.log);
  // #errors / #latency / #trace / #table opens the preview on that tab.
  setTimeout(function () {
    var want = (String(location.hash).replace("#", "") || "").replace(/[^a-z]/g, "");
    if (want) window.__VS.postMessage({ type: "view", view: want });
  }, 300);
})();
</script>
`;
// `--vscode-*` variables only exist because VS Code injects them, so outside
// the editor every one of them collapses and the page renders invisible text.
// This fallback sheet belongs to the generated preview file only.
const vars = `<style>
:root {
  --vscode-font-family: system-ui, sans-serif;
  --vscode-editor-background: #1e1e1e;
  --vscode-editor.foreground: #d4d4d4;
  --vscode-foreground: #d4d4d4;
  --vscode-panel-border: #454545;
  --vscode-input-background: #2d2d2d;
  --vscode-button-background: #0e639c;
  --vscode-list-activeSelectionBackground: #094771;
  --vscode-badge-background: #4d4d4d;
  --vscode-textLink-foreground: #4daafc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-errorForeground: #f48771;
  --vscode-textPreformat-foreground: #d7ba7d;
  --vscode-textBlockQuote-background: #252526;
}
body { background: var(--vscode-editor-background); color: var(--vscode-foreground); }
</style>`;
html = html.replace("</head>", vars + "</head>");
// Insert before the boot/panel scripts, never after them (see note in stubHost).
const bootAnchor = html.indexOf("<script nonce=\"preview\">window.__AUTOSURG_BOOT__");
if (bootAnchor < 0) problems.push("找不到内嵌首帧锚点：桩宿主无法注入（注入点错了就等于没注入）");
else html = html.slice(0, bootAnchor) + stubHost + html.slice(bootAnchor);

if (problems.length) {
  for (const p of problems) console.error("  问题: " + p);
  console.error(`preview FAILED (${problems.length})`);
  process.exitCode = 1;
} else {
  fs.writeFileSync(OUT_HTML, html, "utf8");
  console.log(`已写出可点击预览：${OUT_HTML}（${html.length} 字节）`);
  console.log(`帧数据：${OUT_JSON}`);
}

/* ------------------------------------------------------------------ *
 * Phase 2 — same file, executed in jsdom: click every tab, dump text.
 * No browser and no VS Code needed, so the panel's real output can be read
 * from the harness instead of inferred from the model. *
 * ------------------------------------------------------------------ */
const JSDOM_DIR = String(process.env.JSDOM_MODULES_DIR || "");
if (!JSDOM_DIR || problems.length) {
  if (!JSDOM_DIR) console.log("（未设 JSDOM_MODULES_DIR，跳过 jsdom 点标签页阶段）");
  process.exit(problems.length ? 1 : 0);
}
const jsdom = (0, module.require)(JSDOM_DIR + "/" + "jsdom");
const { JSDOM, VirtualConsole } = jsdom;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const posted: string[] = [];
  const vc = new VirtualConsole();
  const pageErrors: string[] = [];
  vc.on("error", (t: unknown) => pageErrors.push(String(t)));
  vc.on("jsdomError", (e: unknown) => pageErrors.push("jsdomError " + String((e as Error)?.message ?? e)));
  const dom = new JSDOM(fs.readFileSync(OUT_HTML, "utf8"), {
    runScripts: "dangerously",
    virtualConsole: vc,
    url: "http://localhost/preview.html#crashes",
    beforeParse(w: any) {
      // Once-per-window semantics, same as the smoke harness: a second acquire
      // throws in real VS Code and silently kills the panel script.
      let acquired = 0;
      w.console.log = (...args: unknown[]) => console.log("  [页面]", args.map(String).join(" "));
      w.acquireVsCodeApi = () => {
        acquired += 1;
        if (acquired > 1) throw new Error("acquireVsCodeApi() 只能调用一次");
        return {
          postMessage: (m: unknown) => posted.push(String((m as { type?: string })?.type ?? "?")),
          getState: () => undefined,
          setState: () => undefined,
        };
      };
    },
  });
  const win = dom.window as unknown as any;
  await sleep(700);

  const text = (sel: string, sep = " | ") => {
    const el = win.document.querySelector(sel);
    return el ? String(el.textContent).replace(/\s+/g, " ").trim() : "(缺失)";
  };
  const dump = (label: string) => {
    const chips = [...win.document.querySelectorAll(".pill")].map((e: any) => String(e.textContent).replace(/\s+/g, " ").trim());
    const on = [...win.document.querySelectorAll(".tab.on")].map((e: any) => String(e.textContent).trim());
    console.log(`\n===== 标签页「${label}」  (当前高亮: ${on.join(",") || "?"})`);
    if (chips.length) console.log("  顶栏:", chips.join("  ·  "));
    const view = win.document.querySelector("#view");
    const body = String(view?.textContent ?? "").replace(/[ \t]+/g, " ").trim();
    const rows = view ? view.querySelectorAll("tr").length : 0;
    const tables = view ? view.querySelectorAll("table").length : 0;
    console.log(`  视图: ${tables} 张表 / ${rows} 行 / ${body.length} 字`);
    const firstTable = view ? view.querySelector("table") : null;
    const trs = firstTable ? [...firstTable.querySelectorAll("tr")].slice(0, 7) : [];
    for (const tr of trs as any[]) {
      const cells = [...tr.querySelectorAll("th,td")].map((c: any) => String(c.textContent).replace(/\s+/g, " ").trim().slice(0, 26));
      console.log("    |", cells.join(" | ").slice(0, 165));
    }
    const notes = view ? [...view.querySelectorAll(".note")].slice(0, 2) : [];
    for (const nt of notes as any[]) {
      console.log("    ※", String(nt.textContent).replace(/\s+/g, " ").trim().slice(0, 150));
    }
  };

  const tabs = [...win.document.querySelectorAll(".tab")];
  console.log(`\n标签页共 ${tabs.length} 个：`, tabs.map((t: any) => String(t.textContent).trim()).join(" / "));
  dump("初始(内嵌首屏)");
  for (const t of tabs as any[]) {
    const label = String(t.textContent).trim();
    t.dispatchEvent(new win.Event("click", { bubbles: true }));
    await sleep(120);
    dump(label);
  }
  const fb = win.document.getElementById("fallback");
  console.log(`\n静态兜底块 display=${String(fb?.style?.display ?? "(未设置)")}（有数据时必须是 none）`);
  if (!fb || fb.style.display !== "none") problems.push("静态兜底没隐藏：说明页面没拿到快照");
  if (pageErrors.length) problems.push("页面报错: " + pageErrors.slice(0, 3).join(" ;; ").slice(0, 300));
  if (!tabs.length) problems.push("一个标签页都没有");
  console.log("\n页面发过的消息类型:", JSON.stringify([...new Set(posted)]));
  if (problems.length) {
    for (const p of problems) console.error("  问题: " + p);
    console.error(`preview capture FAILED (${problems.length})`);
    process.exitCode = 1;
  } else {
    console.log("preview capture OK");
  }
  dom.window.close();
})();
