/**
 * Render gate: the ONE place that proves the string the webview will execute is
 * syntactically valid, using the same `renderPanelHtml` the panel calls.
 *
 *   npm run test:render
 *
 * Why: the panel's last three "blank page" reports were all a page-script
 * SyntaxError. Those are invisible to model tests, invisible to `tsc` when the
 * damage happens inside the template string, and silent in the webview (VS Code
 * writes the HTML with document.write, so a bad token kills the inline script
 * while the extension host happily logs every frame as sent).
 *
 * The stress payloads below are chosen for the two ways data can break out of
 * its slot: String.replace special patterns ($&, $`, $', $1) and HTML/script
 * structure characters (</script>, <, >, &). The optional real-directory check
 * reads an existing log store read-only and SKIPs loudly when absent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";

import { renderPanelHtml } from "../src/panelHtml";
import {
  crashesPayload,
  errorsPayload,
  latencyPayload,
  snapshotPayload,
  staticSummaryLines,
  tracePayload,
  DEFAULT_SETTINGS,
} from "../src/logAnalysisModel";
import { scanRun } from "../src/logStore/scan";

const problems: string[] = [];
const ROOT = path.resolve(__dirname, "..");

/** Fixture-free payloads: hand-built objects exercise the same code path. */
const NASTY = [
  "$&", "$`", "$'", "$1", "$$", "&amp;", "</script>", "<script>", '"', "\\",
  "  ", "路径\\文件", "а9".repeat(30), "x".repeat(300), "a\r\nb",
];
const frameFor = (text: string) => ({
  type: "view:errors",
  signature: text,
  clusterId: text,
  rows: NASTY.map((n) => ({ ts: n, level: "ERROR", message: text + n, source: n })),
  title: text,
  signatureCount: 1,
  total: 1,
  level: "ERROR",
  firstTs: text,
  lastTs: text,
  hint: text,
});

function audit(tag: string, html: string): void {
  const counts = {
    doctype: (html.match(/<!doctype/gi) || []).length,
    scripts: (html.match(/<script[^>]*>/g) || []).length,
    scriptClose: (html.match(/<\/script>/g) || []).length,
    htmlClose: (html.match(/<\/html>/g) || []).length,
  };
  if (counts.doctype !== 1) problems.push(`${tag}: doctype ${counts.doctype} 个（文档被自我复制？）`);
  // head / boot+version / 主脚本 / 验尸 —— 四块，且与数据无关
  if (counts.scripts !== 4) problems.push(`${tag}: 脚本块 ${counts.scripts} 个，预期 4（head、boot+ver、主脚本、验尸）`);
  if (counts.scriptClose !== counts.scripts) problems.push(`${tag}: <script>/</script> 不配对`);
  if (counts.htmlClose !== 1) problems.push(`${tag}: </html> ${counts.htmlClose} 个`);
  if (/@(VER|BOOT|BOOTTXT)@/.test(html)) problems.push(`${tag}: 残留 @…@ 占位符（替换链没跑）`);
  if (/\$\{/.test(html)) problems.push(`${tag}: 残留 \${…} 未渲染`);
  const blocks = html.split(/<script[^>]*>/).slice(1).map((c) => c.split("</script>")[0]);
  const slug = tag.replace(/[^A-Za-z0-9._-]/g, "_");
  void slug;
  blocks.forEach((b, i) => {
    try {
      new vm.Script(b, { filename: `${slug}-b${i}.js` });
    } catch (e: any) {
      const at = new RegExp(`${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-b${i}\\.js:(\\d+):(\\d+)`).exec(String(e.stack || ""));
      const where = at ? ` 第 ${at[1]} 行第 ${at[2]} 列：${JSON.stringify(b.split("\n")[Number(at[1]) - 1]?.slice(0, 90))}` : "";
      problems.push(`${tag}: 脚本#${i}（${b.length} 字）语法错误 ${e.message}${where}`);
    }
  });
}

// 1) 中毒数据：每个特殊 token 分别占满两个数据槽
for (const tok of NASTY) {
  const html = renderPanelHtml(
    `1.0.0-${tok}`,
    { frames: [frameFor(tok)], lines: [`目录 /x ${tok} 说明`, tok] },
    "n0nce",
  );
  audit(`tok=${JSON.stringify(tok)}`, html);
  // Version must reach the *text* slot verbatim, and the script-slot copy must
  // never contain a raw tag character that could close the element.
  // Text slot is HTML-escaped by design; JSON slot stays inert. The point is not
  // the exact escaping but that the token arrives without changing structure.
  const escTok = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (!html.includes(`1.0.0-${escTok(tok)}`)) problems.push(`tok=${JSON.stringify(tok)}: 版本槽内容丢失`);
  if (!html.includes("window.__AUTOSURG_BOOT__ = [") || !/window\.__AUTOSURG_VER__ = "/.test(html)) {
    problems.push(`${tag}: 内嵌首帧槽或版本 JSON 槽缺失`);
  }
}

// 2) 数据量与真实构造：payload 生成器全开， Extreme 长文本
for (const long of [1, 200, 5000]) {
  const text = "错误签名".repeat(long);
  const html = renderPanelHtml("1.0.0-big", { frames: [frameFor(text)], lines: [text.slice(0, 300)] }, "n0nce");
  audit(`long=${long}`, html);
}

// 3) 核心不变量：**页面脚本与数据无关**。主脚本块必须在任何数据下逐字节相同 ——
// 只要还有一个占位符被插进脚本体，一条含引号/反引号/反斜杠的数据就能让整块面板
// 脚本变成 SyntaxError，而宿主侧只会显示"帧已发出"。
{
  const mainOf = (v: string, lines: string[]) => {
    const doc = renderPanelHtml(v, { frames: [frameFor(v)], lines }, "n0nce");
    const blocks = doc.split(/<script[^>]*>/).slice(1).map((c) => c.split("</script>")[0]);
    // Identify by content, never by index: the block list has already shifted
    // twice today, and an index-based extractor silently checks the wrong thing.
    // Marker must belong to the main script only: head holds the single
    // acquireVsCodeApi() call, the main script reads the shared handle.
    return blocks.find((b) => b.includes("function applyMessage") && b.length > 5000) ?? "";
  };
  const base = mainOf("1.0.0", ["普通说明"]);
  if (!base.includes("function applyMessage") || base.length < 5000) {
    problems.push(`主脚本提取失败（长度 ${base.length}）：不变量检查会变成空洞`);
  }
  if (base.includes("acquireVsCodeApi")) problems.push("主脚本里出现了 acquireVsCodeApi：应只用 head 传下的共享句柄");
  for (const tok of NASTY) {
    if (mainOf(`1.0.0-${tok}`, [`目录 /x ${tok} 说明`]) !== base) {
      problems.push(`数据 ${JSON.stringify(tok)} 改变了页面主脚本：脚本里不许有数据插值`);
    }
  }
  if (!/window\.__AUTOSURG_VER__\s*=\s*"/.test(renderPanelHtml("1.0.0", { frames: [], lines: ["x"] }, "n0nce"))) {
    problems.push("版本号没有通过 JSON 槽传递：脚本里又出现插值了");
  }
}

// 4) 生产替换必须是函数式（字符串形式会把 $&/$`/$' 展开进文档）
{
  const mod = fs.readFileSync(path.join(ROOT, "src", "panelHtml.ts"), "utf8");
  const bad = /@\w+@\/g,\s*(?:version|bootJson|bootTxt)\)/.exec(mod);
  if (bad) problems.push(`panelHtml.ts 用字符串形式替换 ${bad[0].slice(0, 24)}：数据里的 $& $` + "`" + ` $' 会被展开进文档`);
}

// 5) 真实日志目录（只读；不存在就大声跳过）
const realDir =
  process.env.AUTOSURG_LOG_DIR ||
  [path.resolve(ROOT, "..", "srt-h", "system", "log"), "/data/data2/lzj/srt-h/system/log"].find((d) => fs.existsSync(d)) ||
  "";
if (realDir && fs.existsSync(path.join(realDir, "events"))) {
  const t0 = Date.now();
  const res = scanRun({ dir: realDir }, { now: Date.now() });
  const settings = { ...DEFAULT_SETTINGS, dir: realDir };
  const lines = staticSummaryLines(res, settings, { scanMs: Date.now() - t0, blocked: false, candidates: [] });
  const html = renderPanelHtml(
    "1.0.0-real",
    {
      frames: [
        crashesPayload(res, settings),
        errorsPayload(res, settings),
        latencyPayload(res, settings),
        tracePayload(res, settings, {}),
        snapshotPayload(res, settings, { activeView: "errors", liveness: null }),
      ],
      lines,
    },
    "n0nce",
  );
  audit(`真实目录 ${realDir}`, html);
  console.log(`真实目录：runs=${res.runs.length} 事件=${res.events.length} 文档 ${html.length} 字节 用时 ${Date.now() - t0}ms`);
} else if (os.platform() === "linux") {
  console.log("SKIP 真实日志目录检查（AUTOSURG_LOG_DIR 未设置且未找到 ../srt-h/system/log）");
}

// 6) 布局不变量：错误聚类表格被压成“条”的回归门。
// 背景：集群行是 table.tbl 里的 <tr class="cl">；旧设计残留的 `.cl { display: grid }`
// 把 <tr> 从表格布局里抽走，5 个 <td> 被排进四列模板的隐式多行，再乘上 25px 行高
// ⇒ 内容被遮得几乎看不到。同时 .tblwrap 以前用 `calc(100vh - 300px)` 猜顶栏高度，
// 指标卡一换行真实高度就超 300px，表格被压成几行。两条都不许倒退。
{
  const html = renderPanelHtml("1.0.0-css", undefined, "n0nce");
  const raw = (html.split(/<style[^>]*>/)[1] || "").split("</style>")[0];
  // Comments must go before parsing. They talk about the bugs they prevent (the
  // words "display: grid" appear in one), so a parser that treats them as rule
  // text flags its own documentation as a violation.
  const style = raw.replace(/\/\*[\s\S]*?\*\//g, "");
  if (!raw) {
    problems.push("css: 抽不到 <style> 块，布局检查会变成空洞");
  } else {
    // matchAll yields [full, selector, body] — reading [0] and [1] as
    // selector/body silently checks the full rule text against nothing.
    const rules = Array.from(style.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({ sel: m[1], body: m[2] }));
    if (rules.length < 60) problems.push(`css: 只解析到 ${rules.length} 条规则，提取方式失效`);
    const badDisplay = rules.filter((r) => {
      // `.cl`, `.cl.open`, `table.tbl tr.cl` are the cluster ROWS (a <tr>).
      // Descendant selectors like `.cl .tpl` target cells and may set display.
      const rowsItself = r.sel
        .split(",")
        .map((s) => s.trim())
        .some((s) => /(^|[^\w-])\.cl(?![\w-])\s*(\.\w+)?$/.test(s) || /tr\.cl(\.\w+)?\s*$/.test(s));
      return rowsItself && /display:\s*(grid|flex|inline-grid|inline-flex|table|flow-root|contents)/.test(r.body);
    });
    for (const r of badDisplay) {
      problems.push(`css: 选择器 ${r.sel.trim().slice(0, 48)} 给集群行设了 display，会把 <tr> 从表格布局里抽走`);
    }
    const scrollCaps: Array<[string, string]> = [[".tblwrap", "表格"], [".clist", "崩溃列表"]];
    for (const [cls, what] of scrollCaps) {
      const rule = rules.find((r) => new RegExp(`(^|[\\s,])\\${cls}(?![\\w-])`).test(r.sel) && /max-height/.test(r.body));
      if (!rule) {
        problems.push(`css: 找不到 ${cls} 的 max-height 规则（${what}的高度从哪里来？）`);
        continue;
      }
      if (!rule.body.includes("var(--as-chrome")) {
        problems.push(`css: ${cls} 又用固定像素猜顶栏高度了（${what}应减去实测的 var(--as-chrome)）`);
      }
      if (!/max-height:\s*max\(/.test(rule.body)) {
        problems.push(`css: ${cls} 没有 max(…,…) 下限，窗口一矮${what}就没了`);
      }
    }
    if (!/\.tblwrap\.grow[^{}]*\{[^}]*max-height:\s*none/.test(style)) {
      problems.push("css: 缺少 .tblwrap.grow，展开的聚类详情会被困在内嵌滚动条里");
    }
    if (!/tr\.detail[^{}]*\{[^}]*height:\s*auto/.test(style)) {
      problems.push("css: 展开详情行没有 height:auto，会继承紧凑行高");
    }
  }
  const script = html.split(/<script[^>]*>/).slice(1).map((c) => c.split("</script>")[0]).join("\n");
  if (!/function measureChrome\(\)/.test(script)) problems.push("页面脚本: measureChrome 没了，--as-chrome 永远是默认值");
  if (!/setProperty\("--as-chrome"/.test(script)) problems.push("页面脚本: measureChrome 不再写 --as-chrome");
  if (!/addEventListener\("resize",\s*measureChrome\)/.test(script)) {
    problems.push("页面脚本: 没有监听 resize，窗口缩放后表格高度会算错");
  }
  if (!/classList\.add\("grow"\)/.test(script)) problems.push("页面脚本: 展开聚类时没有给 .tblwrap 加 grow");
}

if (problems.length) {
  for (const p of problems) console.error("  问题: " + p);
  console.error(`render gate FAILED (${problems.length})`);
  process.exitCode = 1;
} else {
  console.log("render gate OK");
}
