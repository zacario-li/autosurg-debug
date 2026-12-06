import { randomBytes } from "node:crypto";

/** Frames the host embeds into the HTML so the very first paint needs no
 *  postMessage at all. */
export interface BootFrames {
  frames: unknown[];
  lines: string[];
}

/**
 * The whole panel document, in its own vscode-free module on purpose: the smoke
 * test renders THIS function, so the string a test asserts on is the string the
 * webview loads. `logAnalysis.ts` only supplies `version` + `boot`.
 *
 * Structure of the document (four script blocks, and the render gate counts
 * exactly four — do not add a fifth without updating the gate):
 *   1. head probe      — acquires `acquireVsCodeApi()` ONCE and installs the
 *                        error recorder, so a later failure is still reportable;
 *   2. data slots      — `__AUTOSURG_BOOT__` / `__AUTOSURG_VER__`, the only
 *                        places where data touches the document;
 *   3. the panel       — every renderer, Chart-like SVG built in-browser;
 *   4. post-mortem     — reports why block 3 never booted.
 *
 * The panel script is deliberately **data-free**: not one placeholder inside it
 * (see the render gate's byte-identity check). All colour comes from
 * `--vscode-*` variables with literal fallbacks, so the same document also
 * renders sensibly in a browser via `npm run test:preview`.
 */
export function renderPanelHtml(version: string, boot?: BootFrames, nonce?: string): string {
  const escHtml = (t: string) =>
    t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const n = nonce ?? randomBytes(12).toString("base64url");
  // JSON that is placed inside a <script> element: `JSON.stringify` alone is
  // not enough, because it leaves `<` alone, so a log line or version string
  // containing `</script>` would close the element mid-statement and the whole
  // page script dies as a SyntaxError the host cannot see. \u2028/\u2029 are
  // legal JSON but historically illegal in JS string literals — escaped too.
  const jsonForScript = (v: unknown) =>
    JSON.stringify(v)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  const bootJson = jsonForScript(boot?.frames ?? []);
  const bootTxt = escHtml(
    (boot?.lines ?? ["首屏尚未生成。若顶栏一直显示「目录: –」，说明宿主还没扫到目录。"]).join("\n"),
  );
  return /* html */ `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>AutoSurg Log Analysis</title>
<style>
  :root {
    color-scheme: light dark;
    --as-fg: var(--vscode-foreground, #cccccc);
    --as-dim: var(--vscode-descriptionForeground, #8b949e);
    --as-bg: var(--vscode-editor-background, #14171c);
    --as-raise: var(--vscode-editorHoverWidget-background, #1b1f26);
    --as-surface: var(--vscode-sideBar-background, #171b21);
    --as-line: var(--vscode-panel-border, rgba(255, 255, 255, 0.11));
    --as-line-soft: rgba(128, 140, 160, 0.16);
    --as-hover: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.055));
    --as-sel: var(--vscode-list-activeSelectionBackground, #0a4a75);
    --as-sel-fg: var(--vscode-list-activeSelectionForeground, #ffffff);
    --as-accent: var(--vscode-focusBorder, #0e639c);
    --as-link: var(--vscode-textLink-foreground, #4daafc);
    --as-badge: var(--vscode-badge-background, #3a3f47);
    --as-badge-fg: var(--vscode-badge-foreground, #e8e8e8);
    --as-err: var(--vscode-editorError-foreground, #f14c4c);
    --as-warn: var(--vscode-editorWarning-foreground, #cca700);
    --as-ok: var(--vscode-editorSuccess-foreground, #4ec9b0);
    --as-info: var(--vscode-textLink-foreground, #4daafc);
    --as-mono: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
    --as-num: 12.5px;
    --as-row: 25px;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: 13px; color: var(--as-fg); background: var(--as-bg);
    -webkit-font-smoothing: antialiased;
  }
  ::-webkit-scrollbar { width: 11px; height: 11px; }
  ::-webkit-scrollbar-thumb {
    background: var(--vscode-scrollbarSlider-background, rgba(121, 121, 121, 0.35));
    border-radius: 6px; border: 3px solid transparent; background-clip: padding-box;
  }
  ::-webkit-scrollbar-thumb:hover { background: var(--vscode-scrollbarSlider-hoverBackground, rgba(121, 121, 121, 0.6)); background-clip: padding-box; }
  ::-webkit-scrollbar-corner { background: transparent; }

  /* ------------------------------------------------------------- top chrome */
  .topzone { position: sticky; top: 0; z-index: 40; background: var(--as-bg);
             box-shadow: 0 1px 0 var(--as-line); }
  .tb { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 12px 5px; }
  .brand { display: flex; align-items: center; gap: 7px; font-weight: 600; letter-spacing: .01em; }
  .brand svg { display: block; }
  .brand .sub { font-weight: 400; color: var(--as-dim); font-size: 11px; }
  .grow { flex: 1 1 auto; }
  .ver { font-family: var(--as-mono); font-size: 10.5px; color: var(--as-dim);
         border: 1px solid var(--as-line); padding: 1px 5px; border-radius: 999px; }
  .strip { display: flex; align-items: center; gap: 8px; padding: 0 12px 6px; font-size: 11.5px;
           color: var(--as-dim); flex-wrap: wrap; }
  .strip .sep { opacity: .45; }

  select, input, button, textarea {
    font-family: inherit; font-size: 12px; color: var(--as-fg);
    background: var(--vscode-input-background, rgba(255, 255, 255, 0.04));
    border: 1px solid var(--vscode-input-border, var(--as-line));
    border-radius: 5px; padding: 3px 7px; outline: none;
  }
  input::placeholder { color: var(--as-dim); opacity: .8; }
  select:hover, input:hover { border-color: var(--vscode-inputOption-hoverBorder, var(--as-line)); }
  select:focus, input:focus, button:focus-visible {
    border-color: var(--as-accent);
    box-shadow: 0 0 0 1px var(--as-accent) inset;
  }
  select { max-width: 44%; cursor: pointer; }
  button {
    cursor: pointer; background: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.06));
    color: var(--vscode-button-secondaryForeground, var(--as-fg));
    border: 1px solid transparent; padding: 3px 9px; border-radius: 5px;
    transition: background 90ms ease, border-color 90ms ease;
  }
  button:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.12)); }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); border-color: transparent; }
  button.primary:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
  button.ghost { background: transparent; border-color: var(--as-line); }
  button.ghost:hover { background: var(--as-hover); }
  button.toggled { background: var(--as-sel); color: var(--as-sel-fg); border-color: transparent; }
  button.icon { padding: 3px 7px; line-height: 1.2; font-size: 12.5px; }
  button:disabled { opacity: .45; cursor: default; }

  /* dots and pills --------------------------------------------------------- */
  .pill { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--as-line);
          border-radius: 999px; padding: 1px 8px; font-size: 11.5px; white-space: nowrap; }
  .pill.muted, .muted { color: var(--as-dim); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--as-dim); flex: 0 0 auto;
         box-shadow: 0 0 0 3px rgba(128, 128, 128, 0.15); }
  .dot-ok { background: var(--as-ok); box-shadow: 0 0 0 3px rgba(78, 201, 176, 0.18); }
  .dot-warn { background: var(--as-warn); box-shadow: 0 0 0 3px rgba(204, 167, 0, 0.2); }
  .dot-err { background: var(--as-err); box-shadow: 0 0 0 3px rgba(241, 76, 76, 0.24); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
  #statusdot { display: inline-flex; align-items: center; gap: 6px; background: transparent;
               border: 1px solid var(--as-line); color: var(--as-dim); }
  #statusdot:hover { background: var(--as-hover); }

  /* KPI cards ------------------------------------------------------------- */
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(146px, 1fr)); gap: 7px;
          padding: 2px 12px 9px; }
  .kpis.hidden { display: none; }
  .kpi { position: relative; text-align: left; padding: 7px 10px 8px 12px; border-radius: 8px;
         border: 1px solid var(--as-line); background: linear-gradient(180deg, rgba(255, 255, 255, 0.045), rgba(255, 255, 255, 0.012));
         overflow: hidden; cursor: pointer; transition: border-color 100ms ease, transform 100ms ease; }
  .kpi:hover { border-color: var(--as-accent); }
  .kpi::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 2px; background: var(--as-line); }
  .kpi.bad::before { background: var(--as-err); }
  .kpi.warn::before { background: var(--as-warn); }
  .kpi.good::before { background: var(--as-ok); }
  .kpi.on { border-color: var(--as-accent); }
  .k-label { font-size: 10.5px; letter-spacing: .07em; text-transform: uppercase; color: var(--as-dim); }
  .k-val { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.25; }
  .k-val.small { font-size: 13.5px; font-weight: 500; }
  .k-sub { font-size: 10.5px; color: var(--as-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kpi.bad .k-val { color: var(--as-err); }
  .kpi.warn .k-val { color: var(--as-warn); }

  /* tabs ------------------------------------------------------------------ */
  .tabs { display: flex; align-items: flex-end; gap: 2px; padding: 0 10px; border-top: 1px solid var(--as-line-soft);
          background: linear-gradient(180deg, rgba(255, 255, 255, 0.02), transparent); overflow-x: auto; }
  .tab { display: flex; align-items: center; gap: 6px; padding: 6px 11px 5px; font-size: 12.5px;
         color: var(--as-dim); cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap;
         border-radius: 6px 6px 0 0; }
  .tab:hover { color: var(--as-fg); background: var(--as-hover); }
  .tab.on { color: var(--as-fg); font-weight: 600; border-bottom-color: var(--as-accent); }
  .tab .cnt { font-size: 10.5px; font-variant-numeric: tabular-nums; padding: 0 5px; border-radius: 999px;
              background: var(--as-badge); color: var(--as-badge-fg); opacity: .9; }
  .tab.on .cnt { background: var(--as-accent); color: #fff; }

  /* toasts --------------------------------------------------------------- */
  #notices { padding: 0 12px; }
  .notice { display: flex; gap: 8px; align-items: flex-start; margin: 8px 0 0; padding: 7px 8px 7px 10px;
            border: 1px solid var(--as-line); border-left: 3px solid var(--as-info); border-radius: 7px;
            background: var(--as-raise); font-size: 12.5px; line-height: 1.5; }
  .notice.warn { border-left-color: var(--as-warn); }
  .notice.error { border-left-color: var(--as-err); }
  .notice .ico { flex: 0 0 auto; width: 15px; height: 15px; border-radius: 50%; display: flex;
                 align-items: center; justify-content: center; font-size: 10px; font-weight: 700;
                 background: rgba(128, 128, 128, 0.22); color: var(--as-fg); margin-top: 1px; }
  .notice.warn .ico { background: rgba(204, 167, 0, 0.22); color: var(--as-warn); }
  .notice.error .ico { background: rgba(241, 76, 76, 0.22); color: var(--as-err); }
  .notice .txt { flex: 1 1 auto; min-width: 0; word-break: break-word; white-space: pre-wrap; }
  .notice .x { flex: 0 0 auto; border: none; background: transparent; color: var(--as-dim); padding: 0 3px; font-size: 14px; line-height: 1; }
  .notice .x:hover { color: var(--as-fg); background: transparent; }

  /* main ----------------------------------------------------------------- */
  #view { padding: 10px 12px 64px; }
  .fallback { margin: 4px 0 0; padding: 12px 14px; border: 1px dashed var(--as-line); border-radius: 8px;
              white-space: pre-wrap; font-family: var(--as-mono); font-size: 11.5px; color: var(--as-dim);
              background: rgba(255, 255, 255, 0.02); }
  .card { border: 1px solid var(--as-line); border-radius: 9px; background: rgba(255, 255, 255, 0.022);
          margin: 0 0 10px; overflow: hidden; }
  .card-head { display: flex; align-items: center; gap: 9px; padding: 8px 11px;
               border-bottom: 1px solid var(--as-line-soft); background: rgba(255, 255, 255, 0.02); flex-wrap: wrap; }
  .card-title { font-size: 12.5px; font-weight: 600; }
  .card-sub { font-size: 11.5px; color: var(--as-dim); }
  .card-body { padding: 9px 11px 11px; }
  .card-body.tight { padding: 0; }
  h2 { font-size: 12px; font-weight: 600; margin: 14px 0 5px; color: var(--as-fg); }
  .empty { padding: 26px 14px; text-align: center; color: var(--as-dim); border: 1px dashed var(--as-line);
           border-radius: 9px; font-size: 12.5px; line-height: 1.7; }
  .empty b { color: var(--as-fg); font-weight: 600; }
  .mono { font-family: var(--as-mono); font-variant-numeric: tabular-nums; }
  .num { font-variant-numeric: tabular-nums; }
  .kv { display: flex; gap: 6px; font-size: 12px; }
  .kv .k { color: var(--as-dim); }
  .chipbtn { border: 1px solid var(--as-line); background: transparent; border-radius: 999px; padding: 1px 8px;
             font-size: 11px; color: var(--as-dim); }
  .chipbtn:hover { background: var(--as-hover); color: var(--as-fg); }
  .chipbtn.on { background: var(--as-sel); color: var(--as-sel-fg); border-color: transparent; }
  .formrow { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .formrow .lbl { font-size: 11.5px; color: var(--as-dim); }

  /* generic table -------------------------------------------------------- */
  /* The scroll box must be sized against the REAL sticky chrome (toolbar +
   * status strip + metric cards + tabs), not a guessed constant: the metric
   * cards wrap to two rows as soon as the panel is narrow, the chrome then
   * passes 300px, and 'calc(100vh - 300px)' left the table a few lines tall —
   * which looks exactly like "the tab hides most of the content". --as-chrome
   * is measured by measureChrome(); the floor keeps a short window usable, and
   * 'grow' un-caps the box while a cluster row is expanded so its detail is not
   * trapped in a nested scrollbar. */
  .tblwrap { overflow: auto; max-height: max(360px, calc(100vh - var(--as-chrome, 300px) - 18px)); }
  .tblwrap.grow { max-height: none; }
  table.tbl { width: 100%; border-collapse: separate; border-spacing: 0; }
  table.tbl th { position: sticky; top: 0; z-index: 5; text-align: left; font-size: 10.5px; font-weight: 600;
                 letter-spacing: .06em; text-transform: uppercase; color: var(--as-dim); padding: 5px 8px;
                 background: var(--as-surface); border-bottom: 1px solid var(--as-line); white-space: nowrap; }
  table.tbl th.sortable { cursor: pointer; }
  table.tbl th.sortable:hover { color: var(--as-fg); }
  table.tbl th.sorted { color: var(--as-fg); }
  table.tbl th.sorted::after { content: " \\25BC"; font-size: 8px; }
  table.tbl th.sorted.asc::after { content: " \\25B2"; }
  table.tbl tr.cl { cursor: pointer; }
  table.tbl tr.cl td { border-top: 1px solid var(--as-line-soft); }
  table.tbl tr.cl td.lvbar { width: 58px; }
  table.tbl tr.cl td.cnt2 { text-align: right; font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
  table.tbl tr.cl td.cnt2 .of { display: block; font-size: 10px; font-weight: 400; color: var(--as-dim); }
  table.tbl tr.cl td.spark { width: 132px; }
  table.tbl tr.cl td .tpl { font-family: var(--as-mono); font-size: 11.5px; line-height: 1.45; word-break: break-word; }
  table.tbl tr.cl td .where { font-size: 10.5px; color: var(--as-dim); margin-top: 2px; }
  table.tbl tr.cl.open { background: rgba(255, 255, 255, 0.035); }
  table.tbl td { padding: 3px 8px; font-size: 12px; line-height: 1.45; border-bottom: 1px solid var(--as-line-soft);
                 vertical-align: top; white-space: nowrap; }
  table.tbl tbody tr { height: var(--as-row); }
  /* An expanded detail row is content, not a row: it must never inherit the
   * compact row height the collapsed rows are measured in. */
  table.tbl tbody tr.detail { height: auto; }
  table.tbl tbody tr.row:hover { background: var(--as-hover); }
  table.tbl tbody tr.detail > td { background: rgba(255, 255, 255, 0.03); white-space: normal; padding: 8px 12px; }
  tr.lv-ERROR td:first-child, tr.lv-CRITICAL td:first-child { box-shadow: inset 2px 0 0 var(--as-err); }
  tr.lv-WARNING td:first-child { box-shadow: inset 2px 0 0 var(--as-warn); }
  td.wrap, .wrap { white-space: normal !important; word-break: break-word; }
  .clamp2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; display: block; }
  .lvchip { display: inline-block; min-width: 46px; text-align: center; font-size: 10px; font-weight: 700;
            letter-spacing: .04em; border-radius: 3px; padding: 0 4px; border: 1px solid currentColor; opacity: .95; }
  .lv-ERROR, .lv-CRITICAL { color: var(--as-err); }
  .lv-CRITICAL { font-weight: 700; }
  .lv-WARNING { color: var(--as-warn); }
  .lv-INFO, .lv-DEBUG, .lv-NOTICE { color: var(--as-dim); }
  .ok { color: var(--as-ok); }
  .badge { display: inline-block; font-size: 10.5px; padding: 0 6px; border-radius: 999px;
           background: var(--as-badge); color: var(--as-badge-fg); }
  .badge.err { background: rgba(241, 76, 76, 0.18); color: var(--as-err); }
  .badge.warn { background: rgba(204, 167, 0, 0.18); color: var(--as-warn); }
  .badge.ok { background: rgba(78, 201, 176, 0.16); color: var(--as-ok); }
  pre { background: rgba(0, 0, 0, 0.22); border: 1px solid var(--as-line-soft); border-radius: 6px;
        padding: 7px 9px; overflow: auto; max-height: 34vh; font-family: var(--as-mono); font-size: 11.5px;
        line-height: 1.5; white-space: pre-wrap; margin: 4px 0 0; }
  details { border: 1px solid var(--as-line-soft); border-radius: 7px; margin: 6px 0 0; overflow: hidden; }
  details > summary { cursor: pointer; padding: 5px 9px; font-size: 12px; color: var(--as-dim);
                      list-style: none; display: flex; align-items: center; gap: 6px; background: rgba(255, 255, 255, 0.02); }
  details > summary::-webkit-details-marker { display: none; }
  details > summary::before { content: "\\25B8"; font-size: 9px; transition: transform 120ms ease; }
  details[open] > summary::before { transform: rotate(90deg); }
  details[open] > summary { border-bottom: 1px solid var(--as-line-soft); }
  details .dbody { padding: 8px 10px; }

  /* clustered errors ----------------------------------------------------- *
   * These rows are TABLE rows ('tr.cl' inside table.tbl). An earlier iteration
   * laid them out with CSS grid, and its leftover 'display: grid' rule kept
   * matching the same class name: a <tr> taken out of table layout wrapped its
   * five cells into implicit grid rows inside the 25px row height, so the 错误聚类
   * tab rendered as clipped slivers. Column ownership belongs to table.tbl —
   * do not reintroduce display/float/position on .cl. */
  .cl { cursor: pointer; transition: background 80ms ease; }
  .cl:hover { background: var(--as-hover); }
  .cl.open { background: rgba(255, 255, 255, 0.035); border-bottom-color: transparent; }
  .cl .tpl { font-family: var(--as-mono); font-size: 11.5px; line-height: 1.45; word-break: break-word;
             display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .cl .where { font-size: 10.5px; color: var(--as-dim); margin-top: 2px; }
  .cl .cnt { font-size: 15px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }
  .cl .cnt .of { display: block; font-size: 10px; font-weight: 400; color: var(--as-dim); }
  .cl .spark { height: 26px; }
  .cldetail { padding: 4px 12px 12px; border-bottom: 1px solid var(--as-line-soft); background: rgba(0, 0, 0, 0.14); }
  .lv-ERROR .tpl, .lv-CRITICAL .tpl { }
  .rowactions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .stackbar { display: flex; height: 8px; border-radius: 4px; overflow: hidden; background: rgba(128, 128, 128, 0.15); }
  .stackbar > i { display: block; height: 100%; }
  .legend { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--as-dim); margin-top: 6px; }
  .legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 4px; }

  /* latency -------------------------------------------------------------- */
  .lt { display: grid; grid-template-columns: 210px minmax(120px, 1fr) 168px 96px 84px 84px 84px 200px; gap: 10px;
        align-items: center; padding: 6px 11px; border-bottom: 1px solid var(--as-line-soft); }
  .lt:hover { background: var(--as-hover); }
  .lt.over { box-shadow: inset 2px 0 0 var(--as-err); }
  .lthead { display: grid; grid-template-columns: 210px minmax(120px, 1fr) 168px 96px 84px 84px 84px 200px; gap: 10px;
            padding: 5px 11px; font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase; color: var(--as-dim);
            background: rgba(255, 255, 255, 0.02); position: sticky; top: 0; z-index: 4; }
  .lthead span.sortable { cursor: pointer; }
  .lthead span.sortable:hover { color: var(--as-fg); }
  .lthead span.sorted { color: var(--as-fg); }
  .lt .who .m { font-size: 12.5px; }
  .lt .who .a { font-size: 10.5px; color: var(--as-dim); font-family: var(--as-mono); }
  .stat { font-variant-numeric: tabular-nums; font-size: 12.5px; }
  .stat .u { color: var(--as-dim); font-size: 10px; }
  .stage { display: grid; grid-template-columns: minmax(120px, 260px) minmax(120px, 1fr) 150px; gap: 10px;
           align-items: center; padding: 3px 0; font-size: 11.5px; }
  .stage .track { height: 8px; border-radius: 4px; background: rgba(128, 128, 128, 0.14); overflow: hidden; }
  .stage .track > i { display: block; height: 100%; background: var(--as-accent); border-radius: 4px; }
  .stage.dom .track > i { background: var(--as-warn); }

  /* trace waterfall ------------------------------------------------------ */
  .grp { border: 1px solid var(--as-line-soft); border-radius: 8px; margin: 0 0 8px; overflow: hidden; }
  .grp-head { display: flex; align-items: center; gap: 9px; padding: 6px 10px; background: rgba(255, 255, 255, 0.03);
              border-bottom: 1px solid var(--as-line-soft); flex-wrap: wrap; }
  .grp-head .rid { font-family: var(--as-mono); font-size: 12px; color: var(--as-link); }
  .wf { padding: 4px 0 8px; }
  .wf .ruler { display: flex; align-items: center; height: 15px; font-size: 10px; color: var(--as-dim); }
  .wf .ruler .pad { flex: 0 0 236px; }
  .wf .ruler .lane { position: relative; flex: 1 1 auto; height: 100%; }
  .wf .ruler .lane span { position: absolute; top: 0; transform: translateX(-50%); white-space: nowrap; }
  .wf .row { display: flex; align-items: center; height: 20px; }
  .wf .row .lab { flex: 0 0 236px; display: flex; gap: 6px; align-items: baseline; overflow: hidden;
                  font-size: 11px; white-space: nowrap; }
  .wf .row .lab .ts { color: var(--as-dim); font-family: var(--as-mono); font-size: 10.5px; }
  .wf .row .lab .nm { overflow: hidden; text-overflow: ellipsis; }
  .wf .row .lane { position: relative; flex: 1 1 auto; height: 14px; border-left: 1px solid var(--as-line-soft); }
  .wf .row .bar { position: absolute; top: 2px; height: 10px; border-radius: 3px; min-width: 2px;
                  background: var(--as-accent); cursor: pointer; }
  .wf .row .bar.tick { height: 10px; width: 2px !important; border-radius: 1px; opacity: .8; }
  .wf .row .bar:hover { filter: brightness(1.35); }
  .wf .grid-line { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--as-line-soft); pointer-events: none; }
  .src-compute { background: var(--vscode-charts-blue, #4daafc); }
  .src-orch { background: var(--vscode-charts-purple, #b180d7); }
  .src-frame { background: var(--vscode-charts-green, #4ec9b0); }
  .src-other { background: var(--vscode-charts-orange, #cca700); }
  .bar.lv-ERROR, .bar.lv-CRITICAL { background: var(--as-err); }
  .bar.lv-WARNING { background: var(--as-warn); }

  /* crashes -------------------------------------------------------------- */
  .crash { display: grid; grid-template-columns: minmax(240px, 34%) minmax(0, 1fr); gap: 10px; align-items: start; }
  @media (max-width: 900px) { .crash { grid-template-columns: 1fr; } }
  .clist { display: flex; flex-direction: column; gap: 6px; overflow: auto; padding-right: 2px;
           max-height: max(360px, calc(100vh - var(--as-chrome, 300px) - 18px)); }
  .citem { border: 1px solid var(--as-line); border-left: 3px solid var(--as-err); border-radius: 8px;
           padding: 7px 9px; cursor: pointer; background: rgba(255, 255, 255, 0.02); }
  .citem:hover { background: var(--as-hover); }
  .citem.on { border-color: var(--as-accent); background: rgba(14, 99, 156, 0.16); }
  .citem .t1 { display: flex; align-items: center; gap: 7px; font-size: 12.5px; }
  .citem .t1 .who { font-weight: 600; }
  .citem .t2 { font-size: 11px; color: var(--as-dim); margin-top: 3px; display: -webkit-box; -webkit-line-clamp: 2;
               -webkit-box-orient: vertical; overflow: hidden; }
  .cdetail { border: 1px solid var(--as-line); border-radius: 9px; padding: 10px 12px; background: rgba(255, 255, 255, 0.022); }
  .verdict { font-size: 13px; font-weight: 600; color: var(--as-err); line-height: 1.5; }
  .metafacts { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0 0; }
  .metafacts .f { border: 1px solid var(--as-line); border-radius: 6px; padding: 2px 7px; font-size: 11px; }
  .metafacts .f b { font-variant-numeric: tabular-nums; }

  /* drawer --------------------------------------------------------------- */
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: 344px; max-width: 92vw; z-index: 60;
            background: var(--as-surface); border-left: 1px solid var(--as-line);
            box-shadow: -16px 0 34px rgba(0, 0, 0, 0.38); transform: translateX(100%);
            transition: transform 160ms ease; padding: 10px 12px 30px; overflow: auto; }
  .drawer.open { transform: translateX(0); }
  .dr-head { display: flex; align-items: center; gap: 8px; font-weight: 600; padding-bottom: 8px;
             border-bottom: 1px solid var(--as-line); }
  .dr-title { font-size: 10.5px; letter-spacing: .07em; text-transform: uppercase; color: var(--as-dim); margin: 13px 0 5px; }
  .dr-row { display: flex; gap: 7px; font-size: 11.5px; line-height: 1.6; align-items: baseline; }
  .dr-row .k { flex: 0 0 84px; color: var(--as-dim); }
  .dr-row .v { flex: 1 1 auto; min-width: 0; word-break: break-all; font-family: var(--as-mono); }
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.28); z-index: 55; display: none; }
  .scrim.on { display: block; }

  /* tooltip -------------------------------------------------------------- */
  #tip { position: fixed; z-index: 90; pointer-events: none; opacity: 0; transition: opacity 90ms ease;
         max-width: 460px; padding: 6px 9px; border: 1px solid var(--as-line); border-radius: 7px;
         background: var(--as-raise); box-shadow: 0 8px 22px rgba(0, 0, 0, 0.42); font-size: 11.5px; line-height: 1.55; }
  #tip.on { opacity: 1; }
  #tip .t-k { color: var(--as-dim); }
  #tip .t-h { font-weight: 600; margin-bottom: 2px; }

  svg.chart { display: block; width: 100%; height: auto; overflow: visible; }
  svg.chart .grid { stroke: var(--as-line-soft); stroke-width: 1; }
  svg.chart .axis { fill: var(--as-dim); font-size: 9px; }
  svg.chart .ref { stroke: var(--as-err); stroke-width: 1; stroke-dasharray: 3 2; }
  svg.chart .ref50 { stroke: var(--as-ok); stroke-width: 1; stroke-dasharray: 2 2; }
  svg.chart .hit:hover { fill: rgba(255, 255, 255, 0.14); }
  .hint { font-size: 11px; color: var(--as-dim); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
</head>
<body>
<aside id="drawer" class="drawer">
  <div class="dr-head">
    <span id="drdot" class="dot"></span><span>面板状态 / 诊断</span><span class="grow"></span>
    <button class="ghost" id="drclose" title="关闭 (Esc)">Esc 关闭</button>
  </div>
  <div class="dr-title">数据流</div>
  <div id="drstream"></div>
  <div class="dr-title">渲染诊断（内置探针）</div>
  <div class="formrow">
    <span id="probe" class="pill" title="页面脚本探针：head=内联脚本可执行；+main=面板脚本活着">页面探针: –</span>
    <span id="recv" class="pill" title="收到宿主的真实消息数（内嵌首屏不计入）">收 –</span>
  </div>
  <div id="drerrs"></div>
  <div class="dr-title">本轮上下文</div>
  <div id="drfacts"></div>
  <div class="dr-title">自检</div>
  <div class="hint">面板白屏 / 按钮无反应时：命令面板执行 <span class="mono">AutoSurg: 日志分析自检</span>，
    它会导出目录、候选、作用域与握手状态；下方计数就是判断依据（探针到 main 且收包在涨 = 页面是活的）。</div>
</aside>
<div id="scrim" class="scrim"></div>
<div class="topzone">
  <div class="tb">
    <span class="brand">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 20h18"></path><path d="M5 20V9"></path><path d="M10 20V4"></path><path d="M15 20v-7"></path><path d="M20 20v-4"></path>
      </svg>
      日志分析<span class="sub">AutoSurg</span>
    </span>
    <select id="run" title="run（main 进程 pid）"></select>
    <span id="coverage" class="pill muted mono">…</span>
    <span class="grow"></span>
    <span id="live" class="pill muted">活性未知</span>
    <span id="thr" class="pill muted" title="p95 告警阈值">阈值 –</span>
    <button class="ghost icon" id="freeze" title="冻结画面：保留当前读数，忽略后续自动刷新">❄ 冻结</button>
    <button class="primary icon" id="refresh" title="立即重扫">⟳ 刷新</button>
    <button class="ghost icon" id="dirSetting" title="选择日志目录并写入 autosurg.logDir">日志目录…</button>
    <button class="ghost icon" id="dir" title="在文件管理器中打开当前日志目录">打开目录</button>
    <button class="ghost icon" id="settings" title="打开 AutoSurg 全部设置">设置</button>
    <button id="statusdot" title="面板状态 / 诊断"><span class="dot" id="tbdot"></span>状态</button>
    <span id="ver" class="ver" title="扩展版本：确认装的是哪一版">@VERTXT@</span>
  </div>
  <div class="strip">
    <span id="dirchip" class="pill muted" title="面板实际读取的目录（autosurg.logDir 优先，其次由 modules.yaml 推导）">目录: –</span>
    <span class="sep">·</span>
    <span id="hb" class="mono">等待宿主推送…</span>
    <span class="sep">·</span>
    <span id="kpitoggle" class="chipbtn" title="折叠/展开指标卡">收起指标</span>
    <span class="grow"></span>
    <span id="frozenote" class="badge warn" style="display:none">已冻结</span>
  </div>
  <div class="kpis" id="kpis"></div>
  <div class="tabs" id="tabs"></div>
</div>
<div id="notices"></div>
<div id="fallback" class="fallback">@BOOTTXT@</div>
<main id="view"></main>
<div id="tip"></div>
<script nonce="${nonce}">
(function () {
  try {
    document.getElementById("probe").textContent = "页面探针: head";
    // VS Code allows acquireVsCodeApi() ONCE per window: a second call throws,
    // and that single throw is what used to kill this whole panel — the head
    // probe arrived, the main script died on its first line, and every later
    // render/handshake fix was invisible. Acquire once here, share it.
    window.__VS = (function () {
      try { return acquireVsCodeApi(); } catch (e) { return null; }
    })();
    var vs = window.__VS;
    try {
      if (vs) vs.postMessage({ type: "probe", where: "head" });
    } catch (e) {}
    // Everything below belongs to the head script alone, so it still works when
    // a later script block dies on its first statement. This is the only way to
    // learn what the page actually saw (real error text, real script tags, real
    // CSP) instead of guessing from a placeholder bar.
    window.__ERRS = [];
    function rec(kind, ev) {
      try {
        // ErrorEvent.message is empty for some real uncaught errors, and a
        // rejection carries only the reason field — so fall back to the thrown object's
        // stack, then to String(). A report of "window.error: @?:?:?" is useless.
        var msg = String((ev && ev.message) || "");
        var thrown = (ev && (ev.error || ev.reason)) || null;
        var detail = msg || (thrown && thrown.stack ? String(thrown.stack) : String(thrown || ""));
        var where = String((ev && ev.filename) || "?");
        var text = kind + ": " + detail.slice(0, 400) +
          " @" + where.slice(-30) + ":" + ((ev && ev.lineno) || "?") + ":" + ((ev && ev.colno) || "?");
        window.__ERRS.push(text);
        if (vs) vs.postMessage({ type: "error", error: text });
      } catch (e2) {}
    }
    window.addEventListener("error", function (ev) { rec("window.error", ev); }, true);
    window.addEventListener("unhandledrejection", function (ev) { rec("reject", ev); });
  } catch (e) {}
})();
</script>
<script nonce="${nonce}">window.__AUTOSURG_BOOT__ = @BOOT@;window.__AUTOSURG_VER__ = @VERJSON@;</script>
<script nonce="${nonce}">
(function () {
  // Shared handle from the head script (see the once-per-window rule above).
  const vscode = window.__VS || { postMessage: function () {} };
  // Without this the panel is a black box: a failing render looks identical to
  // "the buttons do nothing". Errors go to the host AND into the status drawer,
  // which opens itself, so a broken render can never look like an idle panel.
  const complain = (where, e) => {
    const text = (e && (e.stack || e.message)) || String(e);
    state.errs.push(where + ": " + String(text).slice(0, 300));
    if (state.errs.length > 12) state.errs.shift();
    paintDot();
    renderDrawer();
    if (!state.errDrawerOpened) {
      state.errDrawerOpened = true;
      setDrawer(true);
    }
    try { vscode.postMessage({ type: "error", error: where + ": " + text }); } catch (_) {}
  };
  window.addEventListener("error", (ev) => complain("window", ev.error || ev.message));
  window.addEventListener("unhandledrejection", (ev) => complain("promise", ev.reason));

  const TABS = [
    ["crashes", "崩溃归因"],
    ["errors", "错误聚类"],
    ["latency", "耗时分布"],
    ["trace", "Request 瀑布"],
    ["table", "原始事件"],
  ];
  const VIA = {
    setting: "手动设置",
    "modules.yaml": "modules.yaml 推导",
    workspace: "工作区默认",
    search: "工作区搜索",
    none: "无",
  };
  const LEVEL_COLOR = {
    CRITICAL: "var(--as-err)",
    ERROR: "var(--as-err)",
    WARNING: "var(--as-warn)",
    INFO: "var(--vscode-charts-blue, #4daafc)",
    DEBUG: "var(--as-dim)",
  };
  // Set before anything can fail: the post-mortem block distinguishes "script
  // blocked/unsupported" from "script ran but threw later" by looking at this.
  window.__MAIN_OK = 1;

  const state = {
    view: "crashes",
    snapshot: null,
    blocked: null,
    crashes: null,
    errors: null,
    latency: null,
    trace: null,
    table: null,
    expand: null,
    filter: null,
    frozen: false,
    frozenDropped: 0,
    held: {},
    openClusters: {},
    errLevel: "",
    errSort: "count",
    latSort: "p95",
    sort: { key: "ts", dir: -1 },
    shown: 0,
    clusterShown: 40,
    toasts: [],
    toastSeq: 0,
    drawerOpen: false,
    errDrawerOpened: false,
    errs: [],
    frameKinds: [],
    lastFrameAt: 0,
    vitalsLevel: "",
  };

  const el = (id) => document.getElementById(id);
  const viewEl = () => el("view");
  const notices = el("notices");
  const tip = el("tip");

  /* ------------------------------------------------------------- dom helper */
  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function add(parent, node) {
    if (node) parent.appendChild(node);
    return node;
  }
  function clear(node) {
    if (node) node.textContent = "";
    return node;
  }
  function btn(text, handler, opts) {
    const o = opts || {};
    const b = document.createElement("button");
    b.textContent = text;
    b.className = o.cls || "ghost";
    if (o.title) b.title = o.title;
    if (o.id) b.id = o.id;
    b.onclick = (ev) => {
      if (o.keepOpen !== true && ev && ev.stopPropagation) ev.stopPropagation();
      handler(ev);
    };
    return b;
  }
  function chip(text, cls, title) {
    const c = h("span", "pill" + (cls ? " " + cls : ""), text);
    if (title) c.title = title;
    return c;
  }
  function badge(text, cls) {
    return h("span", "badge" + (cls ? " " + cls : ""), text);
  }
  function card(title, sub) {
    const c = h("div", "card");
    const head = add(c, h("div", "card-head"));
    add(head, h("span", "card-title", title));
    if (sub) add(head, h("span", "card-sub", sub));
    return c;
  }
  function cardBody(c, tight) {
    const b = h("div", "card-body" + (tight ? " tight" : ""));
    add(c, b);
    return b;
  }
  function fact(k, v) {
    const r = h("div", "dr-row");
    add(r, h("span", "k", k));
    add(r, h("span", "v", v));
    return r;
  }
  function emptyBox(lines) {
    const e = h("div", "empty");
    (lines || []).forEach((line, i) => {
      const p = h("div", i === 0 ? "" : "hint", line);
      add(e, p);
    });
    return e;
  }
  function h2(text) {
    return h("h2", "", text);
  }
  function detailsBox(title, buildBody, open) {
    const d = document.createElement("details");
    const s = document.createElement("summary");
    s.textContent = title;
    add(d, s);
    if (open) d.open = true;
    const body = add(d, h("div", "dbody"));
    if (buildBody) buildBody(body);
    return d;
  }

  /* --------------------------------------------------------- format helper */
  function fmtNum(n) {
    if (n === null || n === undefined || !isFinite(n)) return "–";
    const v = Math.round(n);
    const s = String(Math.abs(v));
    let out = "";
    for (let i = 0; i < s.length; i += 1) {
      if (i > 0 && (s.length - i) % 3 === 0) out += " ";
      out += s[i];
    }
    return (v < 0 ? "-" : "") + out;
  }
  function fmtMs(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return "–";
    if (v >= 10000) return (v / 1000).toFixed(1) + " s";
    return v.toFixed(digits === undefined ? (v < 10 ? 2 : 1) : digits) + " ms";
  }
  function clockOf(ts) {
    const s = String(ts || "");
    return s.length >= 23 ? s.slice(11, 23) : s;
  }
  function age(iso) {
    const ms = Date.parse(iso);
    if (!ms) return "";
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 60 ? s + "s前" : s < 3600 ? Math.round(s / 60) + "m前" : Math.round(s / 3600) + "h前";
  }
  function agoShort(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? s + "s" : s < 3600 ? Math.round(s / 60) + "m" : Math.round(s / 3600) + "h";
  }
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    const cand = [1, 2, 5, 10];
    for (const c of cand) if (pow * c >= raw) return pow * c;
    return pow * 10;
  }
  function levelColor(level) {
    return LEVEL_COLOR[String(level)] || "var(--as-dim)";
  }
  function pct(part, whole) {
    if (!whole) return "";
    const p = (part / whole) * 100;
    return (p >= 10 ? Math.round(p) : p.toFixed(1)) + "%";
  }
  function splitCsv(v) {
    return String(v || "").split(/[ ,]+/).map((x) => x.trim()).filter(Boolean);
  }
  function debounce(fn, ms) {
    let t;
    return () => {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }
  function scrollToTop() {
    try {
      if (typeof window.scrollTo === "function") window.scrollTo(0, 0);
    } catch (e) {}
  }
  function niceKey(row, key) {
    if (key === "ts") return String(row.ts || "");
    if (key === "level") return "DEBUG|INFO|NOTICE|WARNING|ERROR|CRITICAL".split("|").indexOf(String(row.level)) + 1;
    if (key === "dur") return Number(row.durationMs) || 0;
    if (key === "module") return String(row.module || "");
    if (key === "rid") return String(row.requestId || "");
    if (key === "event") return String(row.event || "") + String(row.action || "");
    return 0;
  }

  /* ------------------------------------------------------ tooltip + drawer */
  function showTip(lines, x, y) {
    clear(tip);
    (lines || []).forEach((line, i) => {
      if (line === null || line === undefined) return;
      const text = String(line);
      const colon = text.indexOf(":");
      if (i > 0 && colon > 0 && colon < 14 && text.slice(0, 2) !== "//") {
        const row = h("div");
        add(row, h("span", "t-k", text.slice(0, colon + 1)));
        add(row, h("span", "", text.slice(colon + 1)));
        add(tip, row);
      } else {
        add(tip, h("div", i === 0 ? "t-h" : "", text));
      }
    });
    tip.classList.add("on");
    // The pointer hotspot is the tip of the arrow; the cursor body extends
    // down and to the right. Keep the box outside that body, and keep the
    // same gap when the box flips to the other side of the pointer.
    const gapX = 22;
    const gapY = 26;
    const w = tip.offsetWidth || 260;
    const height = tip.offsetHeight || 70;
    let left = x + gapX;
    let top = y + gapY;
    if (left + w > window.innerWidth - 8) left = Math.max(8, x - w - gapX);
    if (top + height > window.innerHeight - 8) top = Math.max(8, y - height - gapY);
    tip.style.left = left + "px";
    tip.style.top = top + "px";
  }
  function hideTip() {
    tip.classList.remove("on");
  }
  // Browser title tips sit under the pointer. Use the offset tip instead.
  document.addEventListener("mouseover", (ev) => {
    const el = ev.target && ev.target.closest && ev.target.closest("[title]");
    if (!el || !el.getAttribute("title")) return;
    el.dataset.tip = el.getAttribute("title");
    el.removeAttribute("title");
    showTip([el.dataset.tip], ev.clientX, ev.clientY);
  });
  document.addEventListener("mousemove", (ev) => {
    const el = ev.target && ev.target.closest && ev.target.closest("[data-tip]");
    if (!el || !el.dataset.tip) return;
    showTip([el.dataset.tip], ev.clientX, ev.clientY);
  });
  document.addEventListener("mouseout", (ev) => {
    const el = ev.target && ev.target.closest && ev.target.closest("[data-tip]");
    if (!el || (ev.relatedTarget && el.contains(ev.relatedTarget))) return;
    if (el.dataset.tip) el.setAttribute("title", el.dataset.tip);
    delete el.dataset.tip;
    hideTip();
  });
  function tipOn(node, lines) {
    node.addEventListener("mousemove", (ev) => {
      try {
        showTip(typeof lines === "function" ? lines() : lines, ev.clientX, ev.clientY);
      } catch (e) {}
    });
    node.addEventListener("mouseleave", () => {
      try {
        hideTip();
      } catch (e) {}
    });
    return node;
  }
  function setDrawer(open) {
    state.drawerOpen = !!open;
    el("drawer").classList.toggle("open", state.drawerOpen);
    el("scrim").classList.toggle("on", state.drawerOpen);
    renderDrawer();
  }
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.drawerOpen) setDrawer(false);
  });

  /* ------------------------------------------------------------- vitals dot */
  function paintDot() {
    const classes = ["dot"];
    let text = "等待宿主推送…";
    if (state.errs.length) {
      classes.push("dot-err");
      text = "页面异常 " + state.errs.length + " 次";
    } else if (!state.lastFrameAt) {
      classes.push("dot-warn");
    } else {
      const s = (Date.now() - state.lastFrameAt) / 1000;
      const refresh = state.snapshot ? state.snapshot.refreshMs : 5000;
      if (s <= Math.max(12, refresh / 1000) * 2.2) classes.push("dot-ok");
      else if (s <= 30) classes.push("dot-warn");
      else classes.push("dot-err");
      text = "最后帧 " + agoShort(Date.now() - state.lastFrameAt) + "前";
      if (classes.indexOf("dot-err") >= 0) text += "（宿主已停推：面板被隐藏时会停扫，切回本面板即恢复）";
    }
    el("tbdot").className = classes.join(" ");
    el("drdot").className = classes.join(" ");
    el("hb").textContent = text;
    el("statusdot").title = "面板状态 / 诊断" + String.fromCharCode(10) + text;
    renderStream();
  }
  setInterval(() => {
    try {
      paintDot();
    } catch (e) {}
  }, 2000);

  function renderStream() {
    const box = clear(el("drstream"));
    if (!box) return;
    add(box, fact("最后帧", state.lastFrameAt ? new Date(state.lastFrameAt).toLocaleTimeString() + "（" + agoShort(Date.now() - state.lastFrameAt) + "前）" : "尚无（内嵌首屏之后没收到消息）"));
    add(box, fact("收包计数", String(recvCount) + " 帧（不含内嵌首屏）"));
    add(box, fact("最近帧型", state.frameKinds.length ? state.frameKinds.slice(-8).join(" ") : "无"));
    add(box, fact("画面冻结", state.frozen ? "是：已忽略 " + state.frozenDropped + " 帧自动刷新" : "否"));
    add(box, fact("刷新周期", (state.snapshot ? state.snapshot.refreshMs : 0) + " ms"));
  }
  function renderErrs() {
    const box = clear(el("drerrs"));
    if (!box) return;
    if (!state.errs.length) return;
    add(box, h("div", "dr-title", "页面异常（最近 " + state.errs.length + " 条）"));
    state.errs.slice(-6).forEach((line) => add(box, h("pre", "", line)));
  }
  function renderFacts() {
    const box = clear(el("drfacts"));
    if (!box) return;
    const s = state.snapshot;
    add(box, fact("版本", String(window.__AUTOSURG_VER__ || "?")));
    add(box, fact("目录", s ? s.dir || "（空）" : "–"));
    add(box, fact("来源", s ? VIA[s.dirVia] || s.dirVia : "–"));
    add(box, fact("run", s ? String(s.runKey || "-") + " / 候选 " + (s.runs || []).length : "–"));
    if (s && s.coverage) {
      add(box, fact("已读", s.coverage.covered + " 行（保留 " + s.coverage.scanned + "）"));
      add(box, fact("估算总量", s.coverage.totalEstimate + " 行" + (s.coverage.estimated ? "（估算）" : "")));
      if (s.coverage.parseErrors) add(box, fact("解析失败", s.coverage.parseErrors + " 行"));
      if (s.coverage.rotated) add(box, fact("轮转", "检测到文件被截断/轮转"));
    }
    if (state.blocked) add(box, fact("blocked", (state.blocked.hints || []).join(" ; ")));
  }
  function renderDrawer() {
    renderStream();
    renderErrs();
    renderFacts();
    const p = el("probe");
    const r = el("recv");
    if (p && !String(p.textContent).indexOf("head")) p.textContent = "页面探针: head+main";
    if (r) r.textContent = "收 " + recvCount;
  }

  /* --------------------------------------------------------------- notices */
  function note(text, level, parent) {
    if (!text) return null;
    if (parent && parent !== notices) {
      const n = h("div", "notice" + (level && level !== "info" ? " " + level : ""));
      add(n, h("span", "ico", level === "error" ? "!" : level === "warn" ? "!" : "i"));
      add(n, h("div", "txt", text));
      add(parent, n);
      return n;
    }
    state.toasts.push({ id: "t" + (state.toastSeq += 1), text: String(text), level: level || "info" });
    if (state.toasts.length > 4) state.toasts.shift();
    renderToasts();
    return null;
  }
  function drawNotices(list) {
    const keep = {};
    state.toasts.forEach((t) => {
      if (t.keep) keep[t.text] = t;
    });
    state.toasts = (list || []).slice(-4).map((n) => {
      const prior = keep[n.text];
      return prior || { id: "t" + (state.toastSeq += 1), text: n.text, level: n.level || "info" };
    });
    state.toasts.forEach((t) => {
      if (keep[t.text]) t.keep = true;
    });
    renderToasts();
  }
  function renderToasts() {
    clear(notices);
    state.toasts.forEach((t) => {
      const n = h("div", "notice" + (t.level !== "info" ? " " + t.level : ""));
      const dot = h("span", "ico", t.level === "error" ? "!" : t.level === "warn" ? "!" : "i");
      add(n, dot);
      add(n, h("div", "txt", t.text));
      add(
        n,
        btn("×", () => {
          state.toasts = state.toasts.filter((x) => x.id !== t.id);
          renderToasts();
        }, { title: "关闭这条提示", keepOpen: true }),
      );
      n.querySelector(".x") && n.lastChild.classList.add("x");
      add(notices, n);
    });
  }

  /* --------------------------------------------------------- header chrome */
  function renderKpis() {
    const box = clear(el("kpis"));
    const s = state.snapshot;
    if (!s) return;
    const counts = s.counts || {};
    const cov = s.coverage || {};
    let peak = null;
    let peakOver = false;
    if (state.latency && state.latency.stats && state.latency.stats.length) {
      state.latency.stats.forEach((st) => {
        const v = Number(st.p95) || 0;
        if (!peak || v > peak.p95) peak = st;
        if (st.over) peakOver = true;
      });
    }
    const live = s.liveness;

    const kpi = (label, value, sub, cls, viewName) => {
      const c = h("div", "kpi" + (cls ? " " + cls : "") + (viewName === state.view ? " on" : ""));
      add(c, h("div", "k-label", label));
      const v = h("div", "k-val" + (String(value).length > 12 ? " small" : ""), value);
      add(c, v);
      if (sub) add(c, h("div", "k-sub", sub));
      if (viewName) c.onclick = () => go(viewName);
      if (viewName) c.title = "切到「" + viewName + "」视图";
      return c;
    };

    add(box, kpi("崩溃", counts.crashCount === undefined ? "–" : String(counts.crashCount),
      live && live.crashCount !== undefined ? "WebUI crash_count " + live.crashCount : "点击看归因",
      counts.crashCount ? "bad" : "good", "crashes"));
    add(box, kpi("错误组", counts.errors === undefined ? "–" : String(counts.errors),
      cov.covered ? "窗口已读 " + fmtNum(cov.covered) + " 行" : "点击看聚类与时间带",
      counts.errors ? "warn" : "", "errors"));
    add(box, kpi("p95 峰值", peak ? fmtMs(peak.p95, 1) : "–",
      peak ? (peak.module || "?") + "/" + (peak.action || "?") + (peakOver ? " · 超阈值" : " · 未超阈值")
        : "阈值 " + (s.thresholds && s.thresholds.default ? s.thresholds.default + "ms" : "关闭") + "（切到耗时分布取峰值）",
      peakOver ? "bad" : peak ? "" : "", "latency"));
    add(box, kpi("窗口事件", fmtNum(cov.scanned),
      "已读 " + fmtNum(cov.covered) + " / 估算 " + fmtNum(cov.totalEstimate) + (cov.estimated ? "（估算）" : ""),
      cov.parseErrors ? "warn" : "", "table"));
    add(box, kpi("活性", live ? (live.reachable ? "在线" : "离线") : "未知",
      live ? (live.reachable ? "crash_count " + (live.crashCount === undefined ? "-" : live.crashCount) : "只读文件分析，不依赖 WebUI") : "未探测",
      live && live.reachable ? "good" : "", null));
    const run = (s.runs || []).filter((r) => r.selected)[0] || {};
    add(box, kpi("当前 run", s.runKey ? "pid " + s.runKey : "–",
      (run.live ? "进程在跑" : "历史 run") + " · " + (run.files === undefined ? "–" : run.files) + " 文件" + (run.unattributed ? " · " + run.unattributed + " 未归属" : ""),
      run.live ? "good" : "", null));
  }

  function renderTabs() {
    const box = clear(el("tabs"));
    const c = state.snapshot ? state.snapshot.counts : null;
    TABS.forEach((pair) => {
      const name = pair[0];
      const label = pair[1];
      const t = h("div", "tab" + (state.view === name ? " on" : ""));
      add(t, h("span", "", label));
      let count;
      if (c) {
        if (name === "crashes") count = c.crashCount;
        if (name === "errors") count = c.errors;
        if (name === "latency") count = c.latencyRows;
        if (name === "table") count = c.matchedRows;
        if (name === "trace") count = c.traceRows;
      }
      if (count !== undefined && count !== null) add(t, h("span", "cnt", String(count)));
      t.onclick = () => go(name);
      add(box, t);
    });
  }

  function go(name) {
    vscode.postMessage({ type: "view", view: name });
  }

  function renderHeader() {
    // The single most useful diagnostic: which directory is this panel really
    // reading? An empty value used to be invisible, and an empty run dropdown
    // then read as "the panel is broken".
    const chipEl = el("dirchip");
    const chipDir = state.snapshot ? state.snapshot.dir : "";
    if (chipDir) {
      chipEl.className = state.blocked ? "pill lv-ERROR" : "pill muted";
      chipEl.textContent = "目录: " + chipDir + " · " + (VIA[state.snapshot.dirVia] || state.snapshot.dirVia);
      chipEl.title =
        chipDir +
        " \u00b7 来源: " +
        (VIA[state.snapshot.dirVia] || state.snapshot.dirVia) +
        (state.blocked ? state.blocked.hints.map((hh) => hh).join(" \u00b7 ") : "");
    } else {
      chipEl.className = "pill lv-ERROR";
      chipEl.textContent = "目录: （空！点「日志目录…」选一个）";
      chipEl.title = "autosurg.logDir 为空且无法从 modules.yaml 推导 —— run 下拉为空就是这个原因";
    }

    const runSel = el("run");
    const runs = state.snapshot ? state.snapshot.runs : [];
    if (runSel.dataset.sig !== runs.map((r) => r.key).join(",")) {
      runSel.dataset.sig = runs.map((r) => r.key).join(",");
      runSel.textContent = "";
      if (!runs.length) {
        // An empty select is indistinguishable from a broken panel.
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "无可选 run（见下方说明）";
        o.disabled = true;
        o.selected = true;
        runSel.appendChild(o);
        runSel.dataset.sig = "";
      }
      runs.forEach((r) => {
        const o = document.createElement("option");
        o.value = String(r.key);
        o.textContent = "run pid " + r.key + (r.live ? " · 在跑" : "") + " · " + r.files + " 文件"
          + (r.unattributed ? " · " + r.unattributed + " 未归属" : "");
        if (r.selected) o.selected = true;
        runSel.appendChild(o);
      });
    }

    const cov = state.snapshot ? state.snapshot.coverage : null;
    const covEl = el("coverage");
    covEl.textContent = cov
      ? "已读 " + fmtNum(cov.covered) + " 行 · 保留 " + fmtNum(cov.scanned) + " · 估算 " + fmtNum(cov.totalEstimate)
        + (cov.estimated ? "（估算）" : "") + (cov.rotated ? " · 轮转" : "")
        + (cov.parseErrors ? " · " + cov.parseErrors + " 行解析失败" : "")
      : "–";

    const live = state.snapshot ? state.snapshot.liveness : null;
    const liveEl = el("live");
    liveEl.textContent = live ? (live.reachable ? "系统在线" + (live.crashCount !== undefined ? " · crash " + live.crashCount : "") : "系统未在线（只读文件）") : "活性未知";
    liveEl.className = "pill " + (live && live.reachable ? "ok" : "muted");

    const thr = state.snapshot ? state.snapshot.thresholds : null;
    const thrEl = el("thr");
    if (thr) {
      const overrides = Object.keys(thr.overrides || {}).length;
      thrEl.textContent = thr.default > 0 ? "p95 阈值 " + thr.default + "ms" + (overrides ? " · 覆盖 " + overrides : "") : "p95 告警关闭";
      thrEl.title = "默认阈值 " + thr.default + "ms；覆盖：" + String.fromCharCode(10) + JSON.stringify(thr.overrides || {});
    }
    if (cov) {
      el("dir").title = "在文件管理器中打开：" + (state.snapshot.dir || "(未配置)");
    }
    el("frozenote").style.display = state.frozen ? "" : "none";
    el("frozenote").textContent = state.frozen ? "已冻结（忽略 " + state.frozenDropped + " 帧）" : "";
    renderKpis();
    renderTabs();
    renderFacts();
    paintDot();
  }

  /* ------------------------------------------------------------- svg maker */
  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs) {
    const n = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, String(attrs[k]));
    }
    return n;
  }
  /**
   * Bucket bars, drawn in a 0..W x 0..H viewBox with the width expressed in
   * percent: no measurement API involved, and the percent space still maps the
   * hover rect to a bucket index exactly. hover[i] supplies tooltip lines.
   */
  function svgBars(opts) {
    const W = opts.w || 200;
    const H = opts.h || 40;
    const values = opts.values || [];
    const max = Math.max(1, Math.max.apply(null, values.length ? values : [0]));
    const svg = svgEl("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none" });
    svg.style.height = (opts.h || 40) + "px";
    const bw = W / Math.max(1, values.length);
    values.forEach((v, i) => {
      const hh = Math.max(v > 0 ? 2 : 0, Math.round((v / max) * (H - 6)));
      if (hh > 0) {
        add(svg, svgEl("rect", {
          x: (i * bw + 0.4).toFixed(2), y: H - hh, width: Math.max(0.6, bw - 0.8).toFixed(2), height: hh,
          rx: 0.6, fill: opts.fill || "var(--as-accent)", opacity: opts.opacity || 0.78,
        }));
      }
      const hit = svgEl("rect", { class: "hit", x: (i * bw).toFixed(2), y: 0, width: bw.toFixed(2), height: H, fill: "transparent" });
      const lines = opts.hover ? opts.hover(i, v) : null;
      if (lines) tipOn(hit, lines);
      add(svg, hit);
    });
    (opts.refs || []).forEach((r) => {
      if (r.at === null || r.at === undefined || !isFinite(r.at)) return;
      const x = Math.max(0, Math.min(W - 0.5, r.at * W));
      add(svg, svgEl("line", { class: r.class || "ref", x1: x.toFixed(2), y1: 0, x2: x.toFixed(2), y2: H }));
      const lab = svgEl("text", { class: "axis", x: Math.min(W - 1, x + 1.5).toFixed(2), y: 7 });
      lab.textContent = r.label || "";
      add(svg, lab);
    });
    return svg;
  }

  /* --------------------------------------------------------- crashes view */
  function renderCrashes() {
    const view = clear(viewEl());
    const p = state.crashes;
    if (!p) return void note("等待扫描…", "info", view);
    const wrap = add(view, card("崩溃归因", p.kindNote || ""));
    const body = cardBody(wrap);
    if (p.emptyNote) return void add(body, note(p.emptyNote, "info", body));
    const grid = add(body, h("div", "crash"));

    const list = add(grid, h("div", "clist"));
    p.items.forEach((it) => {
      const item = h("div", "citem" + (it.crashId === p.activeId ? " on" : ""));
      const t1 = add(item, h("div", "t1"));
      add(t1, badge(it.signalName || it.exitKind || it.kindRaw || "?", /OOM|CRITICAL/i.test(String(it.exitKind) + String(it.reason)) ? "err" : "warn"));
      add(t1, h("span", "who", it.module || it.workerKey || "?"));
      add(t1, h("span", "grow", ""));
      add(t1, h("span", "muted mono", clockOf(it.ts) + (age(it.ts) ? " \u00b7 " + age(it.ts) : "")));
      add(item, h("div", "t2", it.verdict));
      const facts = add(item, h("div", "metafacts"));
      add(facts, h("span", "f", "gen " + it.generation + "/" + it.attempt));
      add(facts, h("span", "f", "exit " + (it.exitCode === null ? "-" : it.exitCode)));
      add(facts, h("span", "f", "OOM " + (it.oomAtStart !== null ? it.oomAtStart + "\u2192" + it.oomNow : it.oom || "无")));
      add(facts, h("span", "f", "上下文 " + it.contextCount + " 条"));
      if (it.autoRestart) add(facts, badge("自动重启", "ok"));
      item.onclick = () => vscode.postMessage({ type: "crash", id: it.crashId });
      add(list, item);
    });

    const det = add(grid, h("div", "cdetail"));
    const d = p.detail;
    if (!d) return void add(det, emptyBox(["选择左侧一个崩溃包看归因细节。"]));
    add(det, h("div", "verdict", d.verdict));
    if (d.hint) add(det, note(d.hint, "info", det));
    if (d.action) add(det, note("建议：" + d.action, "warn", det));
    if (d.mismatch) {
      add(det, note("TensorRT 版本不一致：runtime " + d.mismatch.runtime + " vs builder " + d.mismatch.builder, "warn", det));
    }
    if (d.ambiguousEngine) add(det, note("日志里出现多个 .engine 候选，无法确定加载的是哪一个。", "warn", det));

    const facts = add(det, h("div", "metafacts"));
    add(facts, h("span", "f", "pid " + d.pid));
    add(facts, h("span", "f", "gen " + d.generation + " attempt " + d.attempt));
    add(facts, h("span", "f", "module kind " + (d.moduleKind || "-")));
    add(facts, h("span", "f", "reason " + (d.reason || "-")));
    add(facts, h("span", "f", "signal " + (d.signalName || "-")));
    add(facts, h("span", "f", "exit " + (d.exitCode === null ? "-" : d.exitCode)));
    if (d.dropStats) add(facts, h("span", "f", d.dropStats));

    const acts = add(det, h("div", "rowactions"));
    add(acts, btn("查看上下文事件", () => {
      vscode.postMessage({ type: "filter", filter: { contextCrashId: d.crashId } });
      vscode.postMessage({ type: "view", view: "table" });
    }, { cls: "primary", title: "跳到原始事件并按崩溃前 30s / 后 5s 过滤" }));
    add(acts, btn("导出 Markdown", () => vscode.postMessage({ type: "action", name: "exportCrashMd", payload: { crashId: d.crashId } })));
    add(acts, btn("导出 zip 包", () => vscode.postMessage({ type: "action", name: "exportCrashZip" })));
    add(acts, btn("复制判定", () => vscode.postMessage({ type: "action", name: "copyText", payload: { text: d.verdict + String.fromCharCode(10) + d.hint + (d.action ? String.fromCharCode(10) + "建议: " + d.action : "") } })));

    if (d.refs.length) {
      add(det, h2("源码位置"));
      const box = add(det, h("div", "rowactions"));
      d.refs.forEach((ref) => {
        add(box, btn((ref.file || "?") + (ref.line ? ":" + ref.line : "") + (ref.func ? " in " + ref.func : ""),
          () => vscode.postMessage({ type: "action", name: "openSource", payload: { file: ref.file, line: ref.line } }),
          { title: "在编辑器中打开并定位到该行" }));
      });
    }
    if (d.causes.length) {
      add(det, h2("可疑原因行"));
      d.causes.forEach((x) => add(det, note(x.why + " :: " + x.line, "info", det)));
    }
    if (d.engineCandidates.length) {
      add(det, detailsBox("engine 候选（" + d.engineCandidates.length + "）", (box) => {
        add(box, h("pre", "", d.engineCandidates.join(String.fromCharCode(10))));
      }));
    }
    if (d.evidence.length) {
      add(det, h2("证据"));
      add(det, h("pre", "", d.evidence.join(String.fromCharCode(10))));
    }
    add(det, detailsBox("last_request", (box) => {
      add(box, h("pre", "", d.lastRequest || d.lastRequestText || "(空)"));
    }, true));
    add(det, detailsBox("stderr_tail（" + d.stderrTail.length + " 行）", (box) => {
      add(box, h("pre", "", d.stderrTail.join(String.fromCharCode(10)) || "(空)"));
    }, d.stderrTail.length > 0 && d.stderrTail.length <= 40));
    add(det, detailsBox("stdout_tail（" + d.stdoutTail.length + " 行）", (box) => {
      add(box, h("pre", "", d.stdoutTail.join(String.fromCharCode(10)) || "(空)"));
    }));
    if (d.stderrPath || d.stdoutPath) {
      add(det, h("div", "hint", "原始输出：" + (d.stderrPath || "-") + " / " + (d.stdoutPath || "-")));
    }
  }

  /* ----------------------------------------------------------- errors view */
  function clusterBursts(c) {
    return (c.bursts || []).map((b) => ({
      first: Date.parse(b.firstTs),
      last: Date.parse(b.lastTs),
      count: b.count,
      firstTs: b.firstTs,
      lastTs: b.lastTs,
    })).filter((b) => isFinite(b.first));
  }
  function renderErrors() {
    const view = clear(viewEl());
    const p = state.errors;
    if (!p) return void note("等待扫描…", "info", view);
    const clusters = (p.clusters || []).slice();
    const total = clusters.reduce((n, c) => n + c.count, 0);

    const byLevel = {};
    clusters.forEach((c) => {
      byLevel[c.level] = (byLevel[c.level] || 0) + c.count;
    });

    // Global time band: merge every burst into ~90 bins so bursts in time are
    // visible next to the per-cluster trend.
    const bursts = [];
    clusters.forEach((c) => clusterBursts(c).forEach((b) => bursts.push(b)));
    let bandMin = Infinity;
    let bandMax = -Infinity;
    bursts.forEach((b) => {
      bandMin = Math.min(bandMin, b.first);
      bandMax = Math.max(bandMax, b.last);
    });
    const overview = add(view, card("错误时间带", "分母始终是已读 " + fmtNum(p.scanned) + " 行" + (p.estimated ? "（估算窗口）" : "") + "，不随筛选变化"));
    const obody = cardBody(overview);
    if (p.forwardedNote) add(obody, note(p.forwardedNote, "info", obody));
    if (p.foldNote) add(obody, note(p.foldNote, "info", obody));
    if (!clusters.length) {
      add(obody, emptyBox(["这个窗口里没有 ERROR / CRITICAL / WARNING 级别的记录。", "读取范围见顶栏「已读 … 行」；换个 run 或加大 autosurg.logAnalysis.windowMb 再看。"]));
      return;
    }

    if (bursts.length && bandMax > bandMin) {
      const BINS = 88;
      const bins = new Array(BINS).fill(0);
      bursts.forEach((b) => {
        const idx = Math.min(BINS - 1, Math.floor(((b.first - bandMin) / (bandMax - bandMin)) * BINS));
        bins[idx] += b.count;
      });
      const chart = svgBars({
        w: 1000,
        h: 46,
        values: bins,
        fill: "var(--as-err)",
        opacity: 0.7,
        hover: (i, v) => {
          const t0 = bandMin + ((bandMax - bandMin) * i) / BINS;
          const t1 = bandMin + ((bandMax - bandMin) * (i + 1)) / BINS;
          return [new Date(t0).toLocaleTimeString() + " 起",
            "条数: " + v + "（占该窗口 " + (p.scanned ? pct(v, p.scanned) : "-") + "）",
            "区间: " + new Date(t0).toLocaleTimeString() + " → " + new Date(t1).toLocaleTimeString()];
        },
      });
      add(obody, chart);
      const legend = add(obody, h("div", "legend"));
      add(legend, h("span", "", new Date(bandMin).toLocaleTimeString() + " → " + new Date(bandMax).toLocaleTimeString()));
      Object.keys(byLevel).sort().forEach((lv) => {
        add(legend, tipOn(h("span", "", ""), () => [lv, "行数: " + byLevel[lv], "占比: " + pct(byLevel[lv], total)]))
          .appendChild(h("span", "", String(LEVEL_COLOR[lv] ? "" : "")));
        legend.lastChild.remove();
        const s = h("span", "", "");
        add(s, h("i", "", ""));
        s.lastChild.style.background = LEVEL_COLOR[lv] || "var(--as-dim)";
        add(s, document.createTextNode(lv + " × " + byLevel[lv]));
        add(legend, s);
      });
      add(obody, h("div", "hint", p.burstsNote || ""));
    } else {
      add(obody, h("div", "hint", p.burstsNote || "没有可绘制的时间带（burst 缺少时间戳）。"));
    }

    // Client-side level filter + sort: pure presentation, the host filter stays
    // untouched so the numbers above keep describing the same window.
    let shown = clusters;
    if (state.errLevel) shown = shown.filter((c) => state.errLevel.split(",").indexOf(c.level) >= 0);
    const by = state.errSort;
    shown.sort((a, b) => {
      if (by === "last") return String(b.lastTs).localeCompare(String(a.lastTs));
      if (by === "level") return String(b.level).localeCompare(String(a.level)) || b.count - a.count;
      return b.count - a.count;
    });

    const listCard = add(view, card("错误簇", shown.length + " / " + clusters.length + " 组 · 共 " + fmtNum(total) + " 行"));
    const head = add(listCard, h("div", "card-head"));
    add(head, h("span", "grow", ""));
    [["", "全部"], ["ERROR,CRITICAL", "仅 ERROR+"], ["WARNING", "仅 WARNING"]].forEach((pair) => {
      add(head, btn(pair[1], () => {
        state.errLevel = pair[0];
        renderErrors();
      }, { cls: "chipbtn" + (state.errLevel === pair[0] ? " on" : "") }));
    });

    const body = cardBody(listCard, true);
    const wrap = add(body, h("div", "tblwrap"));
    // While a cluster is open its detail lives inside this same scroll box; the
    // cap that is right for a list of rows is wrong for the thing the user just
    // clicked to see, so let the box grow and hand scrolling back to the page.
    if (Object.keys(state.openClusters || {}).length) wrap.classList.add("grow");
    const tbl = add(wrap, document.createElement("table"));
    tbl.className = "tbl";
    const thead = add(tbl, document.createElement("thead"));
    const headRow = add(thead, document.createElement("tr"));
    [["level", "级别"], ["count", "次数"], ["last", "最近"]].forEach((pair) => {
      const th = document.createElement("th");
      th.className = "sortable" + (state.errSort === pair[0] ? " sorted" : "");
      th.textContent = pair[1];
      th.onclick = () => {
        state.errSort = pair[0];
        renderErrors();
      };
      add(headRow, th);
    });
    add(headRow, h("th", "", "模板 / 出处（点击行展开）"));
    add(headRow, h("th", "", "时间带"));

    const visible = shown.slice(0, state.clusterShown);
    const tbody = add(tbl, document.createElement("tbody"));
    visible.forEach((c) => {
      const row = add(tbody, document.createElement("tr"));
      row.className = "cl row lv-" + c.level + (state.openClusters[c.signature] ? " open" : "");
      const cellLv = add(row, document.createElement("td"));
      cellLv.className = "lvbar";
      const lvl = add(cellLv, h("span", "lvchip", c.level + (c.burst ? " \u26a1" : "")));
      tipOn(lvl, [c.level + (c.burst ? "（突发）" : ""), "module: " + c.module, "转发 " + c.forwardedCopies + " / 原生 " + c.nativeCopies]);
      const cnt = add(row, document.createElement("td"));
      cnt.className = "cnt2";
      cnt.textContent = fmtNum(c.count);
      cnt.appendChild(h("span", "of", p.scanned ? pct(c.count, p.scanned) + " / 已读" : "次"));
      const whenCell = add(row, document.createElement("td"));
      whenCell.className = "mono";
      whenCell.textContent = clockOf(c.lastTs);
      const right = add(row, document.createElement("td"));
      add(right, h("div", "tpl", c.template));
      add(right, h("div", "where", c.logger + ":" + c.function + ":" + (c.line === null ? "?" : c.line) +
        " · " + clockOf(c.firstTs) + " → " + clockOf(c.lastTs) + "（" + (c.bursts || []).length + " 段）"));
      const spark = add(row, document.createElement("td"));
      spark.className = "spark";
      const cb = clusterBursts(c);
      if (cb.length && bandMax > bandMin) {
        const bars = cb.map((b) => ({
          x: (b.first - bandMin) / (bandMax - bandMin),
          w: Math.max(0.006, (b.last - b.first) / (bandMax - bandMin)),
          count: b.count,
          firstTs: b.firstTs,
          lastTs: b.lastTs,
        }));
        const svg = svgEl("svg", { class: "chart", viewBox: "0 0 100 26", preserveAspectRatio: "none" });
        svg.style.height = "26px";
        bars.forEach((b) => {
          const rect = svgEl("rect", {
            x: (b.x * 100).toFixed(2), y: 4, width: (b.w * 100).toFixed(2), height: 20,
            fill: LEVEL_COLOR[c.level] || "var(--as-err)", opacity: 0.8, rx: 0.5,
          });
          tipOn(rect, [c.level + " × " + fmtNum(b.count), "起: " + b.firstTs, "止: " + b.lastTs]);
          add(svg, rect);
        });
        add(spark, svg);
      } else {
        add(spark, h("span", "hint", "无时间带"));
      }

      const sig = c.signature;
      row.onclick = () => {
        if (state.openClusters[sig]) delete state.openClusters[sig];
        else {
          state.openClusters[sig] = { loading: false };
          vscode.postMessage({ type: "cluster", signature: sig });
        }
        renderErrors();
      };
      if (state.openClusters[sig]) {
        const dtr = add(tbody, document.createElement("tr"));
        dtr.className = "detail";
        const dtc = add(dtr, document.createElement("td"));
        dtc.colSpan = 5;
        const box = add(dtc, h("div", "cldetail"));
        add(box, h("div", "hint", "展开全量：共 " + (state.expand && state.expand.signature === sig ? state.expand.total + " 行（显示最后 " + state.expand.rows.length + " 行）" : "正在向宿主索取…")));
        add(box, h2("代表样本"));
        (c.sample || []).forEach((s) => {
          add(box, note(s.level + " " + clockOf(s.ts) + " " + s.message, s.level === "WARNING" ? "warn" : "info", box));
        });
        add(box, h2("签名"));
        add(box, h("pre", "", sig));
        const acts = add(box, h("div", "rowactions"));
        add(acts, btn("展开全量行", () => {
          vscode.postMessage({ type: "cluster", signature: sig });
        }, { cls: "primary" }));
        add(acts, btn("在原始事件中过滤", () => {
          const literal = String(c.template || "").split(/[#]|<rid>/)[0].trim();
          vscode.postMessage({
            type: "filter",
            filter: {
              levels: [c.level],
              modules: [c.module],
              text: literal.length >= 8 ? literal.slice(0, 60) : "",
              regex: false,
            },
          });
          vscode.postMessage({ type: "view", view: "table" });
        }, { title: "带上级别与 module 跳到原始事件页" }));
        add(acts, btn("复制模板", () => vscode.postMessage({ type: "action", name: "copyText", payload: { text: c.template } })));
        add(acts, btn("复制签名", () => vscode.postMessage({ type: "action", name: "copyText", payload: { text: sig } })));
      }
    });
    if (shown.length > visible.length) {
      const bar = add(body, h("div", "rowactions"));
      add(bar, btn("显示更多（客户端，再 " + Math.min(40, shown.length - visible.length) + " 组）", () => {
        state.clusterShown += 40;
        renderErrors();
      }));
      add(bar, h("span", "hint", "共 " + shown.length + " 组；列表截断只影响显示，统计分母不变。"));
    }
    if (p.truncated) add(body, h("div", "hint", "宿主只送出了按 count × 级别权重排序的前 40 组。"));
  }

  /* ---------------------------------------------------------- latency view */
  function renderLatency() {
    const view = clear(viewEl());
    const p = state.latency;
    if (!p) return void note("等待扫描…", "info", view);
    const stats = (p.stats || []).slice();
    const card1 = add(view, card("耗时分布", p.sourceNote || ""));
    const body1 = cardBody(card1, true);
    const headInfo = add(card1, h("div", "card-head"));
    add(headInfo, h("span", "grow", ""));
    if (!stats.length) {
      add(body1, emptyBox(["窗口内没有耗时样本（compute.request.end / orch.compute.rpc）。", p.gapNote || ""]));
      return;
    }
    const overCount = stats.filter((s) => s.over).length;
    add(headInfo, badge("超阈值 " + overCount + " 项", overCount ? "err" : "ok"));
    add(headInfo, h("span", "hint", p.gapNote || ""));

    const key = state.latSort;
    stats.sort((a, b) => {
      if (key === "count") return (b.count || 0) - (a.count || 0);
      if (key === "max") return (b.max || 0) - (a.max || 0);
      if (key === "module") return String(a.module).localeCompare(String(b.module)) || (b.p95 || 0) - (a.p95 || 0);
      return (b.p95 || 0) - (a.p95 || 0);
    });

    const head = add(body1, h("div", "lthead"));
    add(head, h("span", "", "来源 / module"));
    add(head, h("span", "", "action"));
    [["p95", "p50 / p90 / p95"], ["max", "max"], ["count", "n / 失败"], ["", "阈值"]].forEach((pair) => {
      const s = h("span", (pair[0] ? "sortable" : "") + (key === pair[0] ? " sorted" : ""), pair[1]);
      if (pair[0]) {
        s.onclick = () => {
          state.latSort = pair[0];
          renderLatency();
        };
      }
      add(head, s);
    });
    add(head, h("span", "", "分布 / 阈值线"));
    add(head, h("span", "", "说明"));

    stats.forEach((s) => {
      const row = add(body1, h("div", "lt" + (s.over ? " over" : "")));
      const who = add(row, h("div", "who"));
      add(who, tipOn(h("span", "m", s.module || "?"), () => ["source: " + s.source, "module: " + s.module, "阈值: " + (s.threshold > 0 ? s.threshold + "ms" : "关闭")]));
      add(who, h("div", "a", "src " + s.source));
      add(row, h("div", "mono", s.action || "-"));
      const st = add(row, h("div", "stat"));
      add(st, h("span", "ok", fmtMs(s.p50)));
      add(st, document.createTextNode(" / "));
      add(st, h("span", "", fmtMs(s.p90)));
      add(st, document.createTextNode(" / "));
      add(st, tipOn(h("span", s.over ? "lv-ERROR" : "ok", fmtMs(s.p95)), () => ["p95", "样本: " + s.count, "阈值: " + (s.threshold > 0 ? s.threshold + "ms" : "关闭"), s.note || ""]));
      add(row, tipOn(h("div", "stat", fmtMs(s.max)), () => ["max: " + fmtMs(s.max)]));
      add(row, h("div", "stat", (s.failed ? h("span", "lv-WARNING", String(s.failed)) : "0") && ""));
      row.lastElementChild && add(row.lastElementChild, h("span", s.failed ? "lv-WARNING" : "muted", String(s.failed)));
      add(row.lastElementChild, h("span", "u", " / " + s.count));
      add(row, h("div", "stat", s.threshold > 0 ? fmtMs(s.threshold, 0) : "关闭"));

      const hist = add(row, h("div", ""));
      const buckets = s.buckets || [];
      const bucketMs = s.max > 0 ? s.max / Math.max(1, buckets.length) : 1;
      const refs = [];
      if (s.max > 0) {
        refs.push({ at: s.p50 / s.max, class: "ref50", label: "p50" });
        refs.push({ at: s.p95 / s.max, class: "ref", label: "p95" });
        if (s.threshold > 0) refs.push({ at: s.threshold / s.max, class: "ref", label: "thr" });
      }
      add(hist, svgBars({
        w: 200,
        h: 38,
        values: buckets,
        fill: s.over ? "var(--as-err)" : "var(--as-accent)",
        refs: refs,
        hover: (i, v) => ["≈" + Math.round(i * bucketMs) + "-" + Math.round((i + 1) * bucketMs) + " ms",
          "样本: " + v + (s.count ? "（" + pct(v, s.count) + "）" : "")],
      }));
      const noteBox = add(row, h("div", "muted mono"));
      noteBox.style.fontSize = "11px";
      add(noteBox, h("div", "", (s.note || "") + (s.over ? " · 超过生效阈值" : "")));
      if (s.over && s.threshold > 0) add(noteBox, badge("+" + Math.round(((s.p95 || 0) / s.threshold - 1) * 100) + "%", "err"));
    });

    if (p.stages && p.stages.length) {
      const c2 = add(view, card("阶段耗时（*_timing.log）", p.stagesNote || ""));
      const b2 = cardBody(c2);
      add(b2, note(p.stagesNote, "warn", b2));
      p.stages.forEach((s) => {
        add(b2, h2(s.kind + "（样本 " + s.samples + "）"));
        const maxP95 = Math.max(1, Math.max.apply(null, s.stages.map((st) => st.p95 || 0)));
        s.stages.forEach((st) => {
          const line = add(b2, h("div", "stage" + (st.key === s.dominant ? " dom" : "")));
          add(tipOn(line, () => [st.key, "p50: " + fmtMs(st.p50), "p95: " + fmtMs(st.p95), "max: " + fmtMs(st.max), "n: " + st.n, st.key === s.dominant ? "本 kind 的主导子阶段" : ""]), "");
          line.textContent = "";
          add(line, h("span", "mono", st.key + (st.key === s.dominant ? " ← 主导" : "")));
          const track = add(line, h("div", "track"));
          add(track, h("i", "", "")).style.width = Math.max(2, ((st.p95 || 0) / maxP95) * 100) + "%";
          add(line, h("span", "mono hint", "p50 " + fmtMs(st.p50) + " · p95 " + fmtMs(st.p95) + " · max " + fmtMs(st.max) + " · n=" + st.n));
        });
      });
    }
  }

  /* ------------------------------------------------------------- trace view */
  function renderTrace() {
    const view = clear(viewEl());
    const p = state.trace;
    if (!p) return void note("等待扫描…", "info", view);

    const c1 = add(view, card("Request 瀑布", p.mode === "recent" ? "最近请求摘要（按 request_id 分组）" : p.mode === "rid" ? "按 request_id" : "按帧号"));
    const body = cardBody(c1);
    const form = add(body, h("div", "formrow"));
    const rid = document.createElement("input");
    rid.placeholder = "request_id，如 000123-ab12";
    rid.size = 22;
    rid.value = (p.query && p.query.rid) || "";
    const frame = document.createElement("input");
    frame.placeholder = "frame_number";
    frame.style.width = "110px";
    frame.value = p.query && p.query.frameNumber !== undefined ? String(p.query.frameNumber) : "";
    const ask = () => vscode.postMessage({ type: "trace", rid: rid.value, frameNumber: frame.value });
    rid.onkeydown = (ev) => {
      if (ev.key === "Enter") ask();
    };
    frame.onkeydown = (ev) => {
      if (ev.key === "Enter") ask();
    };
    add(form, rid);
    add(form, frame);
    add(form, btn("查询", ask, { cls: "primary" }));
    add(form, btn("最近请求", () => vscode.postMessage({ type: "trace", rid: "", frameNumber: "" })));
    add(form, h("span", "hint", "模式：" + (p.mode === "recent" ? "最近请求摘要" : p.mode === "rid" ? "按 rid" : "按帧号") +
      " · 共 " + p.rows.length + " 行" + (p.truncatedRows ? "（截断 " + p.truncatedRows + "）" : "")));
    (p.notes || []).forEach((n) => add(body, note(n.text, n.level, body)));

    if (!p.rows.length) {
      add(body, emptyBox(["没有可显示的瀑布行。", "rid 为 “-” 的事件不参与瀑布；换 rid 或先回「最近请求」。"]));
      return;
    }

    const groups = [];
    const orphans = [];
    const index = {};
    p.rows.forEach((row) => {
      const id = row.requestId && row.requestId !== "-" ? row.requestId : null;
      if (!id) {
        orphans.push(row);
        return;
      }
      if (!index[id]) {
        index[id] = { rid: id, rows: [] };
        groups.push(index[id]);
      }
      index[id].rows.push(row);
    });
    if (!groups.length && orphans.length) {
      groups.push({ rid: "（无 request_id 的事件）", rows: orphans, orphan: true });
      orphans.length = 0;
    }

    groups.slice(0, 40).forEach((g) => {
      const rows = g.rows.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      const times = rows.map((r) => Date.parse(r.ts)).filter((t) => isFinite(t));
      const durs = rows.map((r) => (r.tickOnly ? 0 : Number(r.durMs) || 0));
      const t0 = times.length ? Math.min.apply(null, times) : 0;
      const tEnd = times.length ? Math.max.apply(null, times.map((t, i) => t + (durs[i] || 0))) : 0;
      const span = Math.max(1, tEnd - t0);
      const hasError = rows.some((r) => r.level === "ERROR" || r.level === "CRITICAL");
      const badStatus = rows.filter((r) => r.status && /err|fail|timeout/i.test(String(r.status))).length;
      const mods = {};
      rows.forEach((r) => {
        mods[r.module || "?"] = (mods[r.module || "?"] || 0) + 1;
      });
      const maxDur = Math.max.apply(null, [1].concat(durs));

      const gEl = add(body, h("div", "grp"));
      const head = add(gEl, h("div", "grp-head"));
      add(head, h("span", "rid", g.rid));
      add(head, badge(rows.length + " 事件", hasError ? "err" : ""));
      add(head, badge(fmtMs(tEnd - t0, 0) + " span", ""));
      add(head, badge("max " + fmtMs(maxDur, 1), ""));
      if (badStatus) add(head, badge("异常状态 " + badStatus, "warn"));
      Object.keys(mods).sort((a, b) => mods[b] - mods[a]).slice(0, 4).forEach((m) => {
        add(head, h("span", "chipbtn", m + " ×" + mods[m]));
      });
      add(head, h("span", "grow", ""));
      if (!g.orphan) {
        add(head, btn("在原始事件中查看", () => {
          vscode.postMessage({ type: "filter", filter: { text: g.rid, regex: false } });
          vscode.postMessage({ type: "view", view: "table" });
        }, { title: "跳到原始事件页并按该 request_id 过滤" }));
      }

      const wf = add(gEl, h("div", "wf"));
      const ruler = add(wf, h("div", "ruler"));
      add(ruler, h("span", "pad", "时间 / 出处"));
      const rl = add(ruler, h("div", "lane"));
      const step = niceStep(span / 6);
      const laneCol = [];
      for (let value = 0; value <= span; value += step) {
        const pos = ((value / span) * 100).toFixed(2) + "%";
        add(rl, h("span", "", fmtMs(value, 0))).style.left = value === 0 ? "0" : pos;
        laneCol.push(value);
      }
      rows.forEach((row) => {
        const rEl = add(wf, h("div", "row"));
        const lab = add(rEl, h("div", "lab"));
        add(lab, h("span", "ts", clockOf(row.ts)));
        add(tipOn(h("span", "nm", (row.module || "?") + (row.action ? " / " + row.action : row.event || "")), () => [
          (row.module || "?") + " · " + (row.action || row.event || "-"),
          "ts: " + row.ts,
          "source: " + row.source,
          row.tickOnly ? "dur: 无（刻度）" : "dur: " + fmtMs(row.durMs),
          "rid: " + (row.requestId || "-"),
          row.status ? "status: " + row.status : null,
          row.message ? "msg: " + String(row.message).slice(0, 300) : null,
        ]), "");
        const lane = add(rEl, h("div", "lane" + (row.level === "ERROR" || row.level === "CRITICAL" ? " lv-ERROR" : "")));
        laneCol.forEach((value) => {
          if (!value) return;
          add(lane, h("span", "grid-line", "")).style.left = ((value / span) * 100).toFixed(2) + "%";
        });
        const t = Date.parse(row.ts);
        const left = isFinite(t) ? ((t - t0) / span) * 100 : 0;
        const width = row.tickOnly ? 0.15 : Math.max(0.15, ((Number(row.durMs) || 0) / span) * 100);
        const bar = add(lane, h("span", "bar src-" + row.source + (row.tickOnly ? " tick" : "") + " lv-" + row.level, ""));
        bar.style.left = Math.min(99.8, left).toFixed(2) + "%";
        bar.style.width = Math.min(100 - left, width).toFixed(2) + "%";
      });
    });
    if (groups.length > 40) add(body, h("div", "hint", "本次只显示前 40 组（共 " + groups.length + " 组）：用上面的 rid 精确查询看全。"));
    if (orphans.length) {
      const c2 = add(view, card("未关联 request 的事件", orphans.length + " 行（不参与瀑布）"));
      const b2 = cardBody(c2, true);
      orphans.slice(0, 200).forEach((row) => {
        const r = add(b2, h("div", "lt"));
        add(r, h("div", "who", "")).firstChild = null;
        r.textContent = "";
        add(r, h("div", "mono hint", clockOf(row.ts)));
        add(r, h("div", "", (row.module || "?") + (row.action ? " / " + row.action : "")));
        add(r, h("div", "stat", row.tickOnly ? "–" : fmtMs(row.durMs)));
        add(r, h("div", "stat lv-" + row.level, row.level));
        add(r, h("div", "stat", row.source));
        const msgBox = add(r, h("div", "wrap muted"));
        msgBox.textContent = String(row.message || "").slice(0, 400);
        add(r, h("div", ""));
        add(r, h("div", ""));
      });
    }
  }

  /* ------------------------------------------------------------- table view */
  function renderTable() {
    const view = clear(viewEl());
    const p = state.table;
    const f = state.filter || (p && p.filter) || {};

    const card1 = add(view, card("原始事件", p ? "过滤后 " + fmtNum(p.matched) + " / 已读 " + fmtNum(p.coverage.covered) + " 行" + (p.coverage.estimated ? "（估算）" : "") : ""));
    const body = cardBody(card1);
    const row1 = add(body, h("div", "formrow"));
    const text = document.createElement("input");
    text.placeholder = "文本 / 正则（跨 message·module·logger·rid）";
    text.size = 38;
    text.value = f.text || "";
    const rx = btn("正则", () => {
      rx.classList.toggle("toggled");
      send();
    }, { cls: "chipbtn" + (f.regex ? " on" : ""), title: "把上面的输入当正则处理" });
    const levels = document.createElement("input");
    levels.placeholder = "级别 ERROR,WARNING";
    levels.size = 16;
    levels.value = (f.levels || []).join(",");
    const modules = document.createElement("input");
    modules.placeholder = "module 过滤";
    modules.size = 14;
    modules.value = (f.modules || []).join(",");
    const current = () => ({
      text: text.value,
      regex: rx.classList.contains("toggled") || rx.classList.contains("on"),
      levels: splitCsv(levels.value),
      modules: splitCsv(modules.value),
      contextCrashId: f.contextCrashId,
    });
    const send = () => vscode.postMessage({ type: "filter", filter: current() });
    text.oninput = debounce(send, 250);
    levels.oninput = debounce(send, 300);
    modules.oninput = debounce(send, 300);
    add(row1, text);
    add(row1, rx);
    add(row1, h("span", "lbl", "级别"));
    add(row1, levels);
    add(row1, h("span", "lbl", "module"));
    add(row1, modules);
    add(row1, btn("清除过滤", () => {
      vscode.postMessage({ type: "filter", filter: { text: text.value, regex: current().regex, levels: splitCsv(levels.value), modules: splitCsv(modules.value) } });
    }, { title: "清除上下文过滤，保留其它条件" }));
    add(row1, h("span", "grow", ""));
    add(row1, btn("导出 CSV", () => vscode.postMessage({ type: "action", name: "exportCsv" }), { cls: "primary", title: "导出过滤后的全部行（含完整 message）" }));
    if (p && p.contextOf) {
      add(body, note("上下文模式：pid " + p.contextOf.pid + " · gen " + p.contextOf.generation + " · 崩溃时刻前 30s 后 5s（crashContext 口径）。", "info", body));
    }
    if (p && p.filterError) add(body, note(p.filterError, "warn", body));
    if (!p) return void note("等待扫描…", "info", body);

    if (!p.rows.length) {
      add(body, emptyBox(["当前条件下没有事件。", "分母仍是已读 " + fmtNum(p.coverage.covered) + " 行；放宽过滤或加大 autosurg.logAnalysis.windowMb。"]));
      return;
    }

    const rows = p.rows.map((r, i) => {
      r.__i = i;
      return r;
    });
    const sk = state.sort;
    rows.sort((a, b) => {
      const av = niceKey(a, sk.key);
      const bv = niceKey(b, sk.key);
      if (av === bv) return 0;
      const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
      return cmp * (sk.dir < 0 ? -1 : 1);
    });

    const wrap = add(body, h("div", "tblwrap"));
    const tbl = add(wrap, document.createElement("table"));
    tbl.className = "tbl";
    const thead = tbl.createTHead().insertRow();
    const COLS = [
      ["ts", "time"],
      ["level", "lv"],
      ["module", "module / 出处"],
      ["event", "event / action"],
      ["rid", "rid"],
      ["dur", "dur"],
      ["", "message"],
      ["", "file"],
    ];
    COLS.forEach((colSpec) => {
      const th = document.createElement("th");
      th.textContent = colSpec[1];
      if (colSpec[0]) {
        th.className = "sortable" + (sk.key === colSpec[0] ? " sorted" + (sk.dir > 0 ? " asc" : "") : "");
        th.title = "按该列排序（只对已加载的行生效）";
        th.onclick = () => {
          if (sk.key === colSpec[0]) sk.dir = -sk.dir;
          else {
            sk.key = colSpec[0];
            sk.dir = -1;
          }
          state.shown = 0;
          renderTable();
        };
      }
      add(thead, th);
    });
    const tbody = tbl.createTBody();

    state.shown = Math.max(state.shown, 200);
    let rendered = 0;
    const renderSlice = () => {
      const stop = Math.min(rows.length, state.shown);
      for (; rendered < stop; rendered += 1) {
        const row = rows[rendered];
        const r = tbody.insertRow();
        r.className = "row lv-" + row.level;
        const c0 = r.insertCell();
        c0.className = "mono";
        c0.textContent = clockOf(row.ts);
        const c1c = r.insertCell();
        add(c1c, h("span", "lvchip lv-" + row.level, row.level));
        const c2 = r.insertCell();
        c2.className = "wrap";
        add(c2, h("div", "", row.module || "?"));
        add(c2, h("div", "where muted", row.logger + ":" + row.function + ":" + row.line));
        const c3 = r.insertCell();
        c3.className = "wrap";
        add(c3, h("div", "", row.event || "-"));
        if (row.action) add(c3, h("div", "where muted", row.action));
        const c4 = r.insertCell();
        c4.className = "mono";
        c4.textContent = row.noRequestId ? "–" : row.requestId || "–";
        const c5 = r.insertCell();
        c5.className = "stat";
        c5.textContent = row.durationMs === null || row.durationMs === undefined ? "–" : fmtMs(row.durationMs, 1);
        const c6 = r.insertCell();
        c6.className = "wrap";
        add(c6, h("div", "clamp2", String(row.message || "") + (row.truncated ? " \u2026" : "")));
        const c7 = r.insertCell();
        add(c7, h("span", "ellipsis", row.file || "-")).title = row.file || "";
        r.onclick = () => {
          const next = r.nextElementSibling;
          if (next && next.className === "detail") {
            next.remove();
            return;
          }
          const d = tbody.insertRow();
          d.className = "detail";
          const cell = d.insertCell();
          cell.colSpan = COLS.length;
          add(cell, h("pre", "", String(row.message || "").slice(0, 8000) || "(空)"));
          const acts = add(cell, h("div", "rowactions"));
          add(acts, btn("在编辑器打开完整 JSON", () => vscode.postMessage({ type: "action", name: "openEvent", payload: { index: row.__i } }), { cls: "primary" }));
          add(acts, btn("复制 message", () => vscode.postMessage({ type: "action", name: "copyText", payload: { text: String(row.message || "") } })));
          add(acts, btn("按此 rid 过滤", () => {
            if (!row.requestId || row.noRequestId) return;
            vscode.postMessage({ type: "filter", filter: { text: row.requestId, regex: false } });
          }));
          add(cell, h("div", "hint", "ts " + row.ts + " · pid " + row.pid + (row.generation === null ? "" : " · gen " + row.generation) +
            (row.status ? " · status " + row.status : "") + " · " + (row.file || "")));
        };
      }
    };
    renderSlice();
    const foot = add(body, h("div", "formrow"));
    add(foot, h("span", "hint", "已渲染 " + rendered + " / " + rows.length + " 行" +
      (sk.key ? "（按 " + sk.key + " 排序，仅已加载行）" : "") + "。筛选不改变分母。"));
    if (rendered < rows.length) {
      add(foot, btn("渲染更多", () => {
        state.shown += 500;
        renderSlice();
        renderTableFoot(foot, rendered, rows.length);
      }));
    }
    if (p.hasMore) {
      add(foot, btn("加载更多（向宿主索取，+" + Math.min(1000, p.matched - p.rows.length) + "）", () => vscode.postMessage({ type: "tableMore" })));
    }
    wrap.addEventListener("scroll", () => {
      if (rendered >= rows.length) return;
      if (wrap.scrollTop + wrap.clientHeight > wrap.scrollHeight - 500) {
        state.shown += 500;
        renderSlice();
        renderTableFoot(foot, Math.min(state.shown, rows.length), rows.length);
      }
    });
  }
  function renderTableFoot(foot, shownCount, total) {
    const first = foot.firstElementChild;
    if (first) first.textContent = "已渲染 " + shownCount + " / " + total + " 行。筛选不改变分母。";
  }

  /* ------------------------------------------------------------ dispatch */
  const RENDERERS = {
    crashes: renderCrashes,
    errors: renderErrors,
    latency: renderLatency,
    trace: renderTrace,
    table: renderTable,
  };

  /**
   * Publish the sticky header's real height as --as-chrome so table scroll
   * boxes can subtract what is actually taken instead of a constant that stops
   * being true the moment the metric cards wrap or the user collapses them.
   */
  function measureChrome() {
    try {
      const tz = document.querySelector(".topzone");
      if (!tz) return;
      const px = Math.max(0, Math.round(tz.getBoundingClientRect().height));
      if (px > 0) document.documentElement.style.setProperty("--as-chrome", px + "px");
    } catch (e) {}
  }

  function render() {
    // The fallback lives OUTSIDE #view on purpose: render() clears #view by
    // emptying it, and a fallback trapped inside would be destroyed instead of
    // hidden — leaving the test-read style.display permanently empty.
    const fb = el("fallback");
    if (fb && (state.snapshot || state.blocked)) fb.style.display = "none";
    renderHeader();
    (RENDERERS[state.view] || renderCrashes)();
    measureChrome();
  }

  let recvCount = 0;
  const DATA_FRAME = { snapshot: 1, blocked: 1 };
  function applyMessage(msg, embedded) {
    // Pill updates only for genuine host messages: the embedded first-paint
    // frames are applied through the same code path but must never be counted
    // as received, because the '收 N' pill is the evidence that the channel works.
    const real = !embedded && !!(msg && msg.type);
    if (real) {
      recvCount += 1;
      state.lastFrameAt = Date.now();
      state.frameKinds.push(String(msg.type));
      if (state.frameKinds.length > 40) state.frameKinds.shift();
      el("probe").textContent = "页面探针: head+main";
      el("recv").textContent = "收 " + recvCount;
    }
    if (!msg || !msg.type) return;
    const isView = String(msg.type).indexOf("view:") === 0;
    if (msg.type === "snapshot" || isView || msg.type === "blocked") {
      if (state.frozen) {
        // Freeze means "keep this screen": auto frames are parked, not applied.
        // A frame that announces a *different* view is a deliberate user click,
        // so it thaws the picture and replays what the freeze had held back.
        if (msg.type === "snapshot" && msg.activeView && msg.activeView !== state.view) {
          state.frozen = false;
          state.frozenDropped = 0;
          const held = state.held["view:" + msg.activeView];
          state.held = {};
          if (held) applyMessage(held, true);
        } else {
          state.frozenDropped += 1;
          if (isView) state.held[msg.type] = msg;
          else if (msg.type === "snapshot") state.held.snapshot = msg;
          else state.held.blocked = msg;
          renderHeader();
          return;
        }
      } else if (msg.type === "snapshot") {
        state.held = {};
      }
    }
    if (msg.type === "snapshot") {
      state.snapshot = msg;
      state.blocked = null;
      state.view = msg.activeView;
      drawNotices(msg.notices);
      render();
    } else if (msg.type === "view:crashes") {
      state.crashes = msg;
      render();
    } else if (msg.type === "view:errors") {
      state.errors = msg;
      state.expand = null;
      render();
    } else if (msg.type === "view:latency") {
      state.latency = msg;
      render();
    } else if (msg.type === "view:trace") {
      state.trace = msg;
      render();
    } else if (msg.type === "view:table") {
      state.table = msg;
      state.filter = msg.filter;
      state.shown = 0;
      render();
    } else if (msg.type === "view:clusterExpand") {
      state.expand = msg;
      if (state.view === "errors") render();
      else note(msg.signature + "：共 " + msg.total + " 行，显示最后 " + msg.rows.length + " 行", "info", notices);
    } else if (msg.type === "blocked") {
      // Nothing to scan, but the page must still say why, where it looked, and
      // what to fill in — and the bar must stop looking frozen. Data from an
      // earlier round is dropped on purpose: a round that cannot resolve a
      // directory must not leave live-looking numbers on screen.
      state.blocked = msg;
      state.snapshot = null;
      drawNotices((msg.hints || []).map((t) => ({ text: t, level: "warn" })));
      render();
    } else if (msg.type === "notice") {
      note(msg.text, msg.level, notices);
    }
  }
  // Register message handling FIRST, before any other page code can
  // throw: with the listener attached late, a mid-script failure left the panel
  // permanently deaf (bar stuck at "目录: –", Refresh clicks swallowed).
  window.addEventListener("message", (event) => {
    const msg = (event && event.data) || {};
    try {
      applyMessage(msg, false);
    } catch (e) {
      complain("apply " + (msg.type || "?"), e);
    }
  });

  try {
    vscode.postMessage({ type: "probe", where: "listen" });
  } catch (e) {}
  // First-paint data travels inside the HTML, so opening the panel never
  // depends on winning the postMessage race. The 'recv' pill still counts real
  // messages only — that counter is the evidence that the channel works.
  try {
    (window.__AUTOSURG_BOOT__ || []).forEach((f) => applyMessage(f, true));
  } catch (e) {
    complain("boot-frames", e);
  }
  render();

  /* ------------------------------------------------------------ wiring */
  el("run").onchange = (e) => vscode.postMessage({ type: "run", key: Number(e.target.value) });
  el("refresh").onclick = () => vscode.postMessage({ type: "refresh" });
  el("settings").onclick = () => vscode.postMessage({ type: "action", name: "openSettings" });
  el("dirSetting").onclick = () => vscode.postMessage({ type: "action", name: "openLogDirSetting" });
  el("dir").onclick = () => vscode.postMessage({ type: "action", name: "revealLogDir" });
  el("freeze").onclick = () => {
    state.frozen = !state.frozen;
    if (!state.frozen) {
      const held = state.held["view:" + state.view] || state.held.snapshot;
      state.frozenDropped = 0;
      state.held = {};
      if (held) applyMessage(held, true);
      vscode.postMessage({ type: "refresh" });
    }
    el("freeze").classList.toggle("toggled", state.frozen);
    el("freeze").textContent = state.frozen ? "\u2745 已冻结" : "\u2744 冻结";
    renderHeader();
  };
  el("statusdot").onclick = () => setDrawer(!state.drawerOpen);
  el("drclose").onclick = () => setDrawer(false);
  el("scrim").onclick = () => setDrawer(false);
  el("kpitoggle").onclick = () => {
    const box = el("kpis");
    const hiddenNow = box.classList.toggle("hidden");
    el("kpitoggle").textContent = hiddenNow ? "展开指标" : "收起指标";
  };

  // Announce readiness: the host queues messages until this arrives, because
  // postMessage before the page registers its listener is silently dropped.
  render();
  // The chrome height changes with window width (metric cards wrap), with the
  // 收起指标 toggle, and with font zoom — all of which move the space left for
  // the tables, so observe it instead of measuring once at startup.
  measureChrome();
  try {
    const tz = document.querySelector(".topzone");
    if (tz && typeof ResizeObserver === "function") new ResizeObserver(measureChrome).observe(tz);
    window.addEventListener("resize", measureChrome);
  } catch (e) {}
  try {
    el("probe").textContent = "页面探针: head+main";
    vscode.postMessage({ type: "probe", where: "main" });
  } catch (e) {}
  paintDot();
  // NOTE: no data is interpolated into the page script. A raw value here (the
  // version used to be) makes the *syntax* of the whole panel script depend on
  // data: one quote/backtick/backslash and VS Code writes a SyntaxError page
  // while the host keeps reporting frames as sent. Version now arrives through
  // the JSON slot next to the embedded first paint.
  vscode.postMessage({ type: "boot", version: String(window.__AUTOSURG_VER__ || "?") });
})();
</script>
<script nonce="${nonce}">
(function () {
  // Runs after the panel script. If that script never got as far as setting
  // __MAIN_OK, report what the page really contains — the difference between
  // "blocked by CSP", "unsupported syntax" and "threw at line 1" is invisible
  // from the extension host otherwise.
  try {
    if (window.__MAIN_OK) return;
    var vs = window.__VS || null;
    var tags = [];
    try {
      var list = document.getElementsByTagName("script");
      for (var i = 0; i < list.length; i++) {
        tags.push((list[i].hasAttribute("nonce") ? "N" : "-") + (list[i].src ? "src" : String((list[i].textContent || "").length).slice(0, 6)));
      }
    } catch (e) {}
    var csp = "";
    try {
      var m = document.querySelector("meta[http-equiv]");
      if (m) csp = String(m.getAttribute("content"));
    } catch (e) {}
    if (vs) {
      vs.postMessage({
        type: "main-died",
        errors: (window.__ERRS || []).slice(0, 3).join(" | "),
        scripts: tags.join(","),
        csp: csp,
        bootType: typeof window.__AUTOSURG_BOOT__,
        frames: (window.__AUTOSURG_BOOT__ || []).length,
      });
    }
  } catch (e) {}
})();
</script>
</body>
</html>`
    // Function replacers on purpose: a string replacement would interpret $&,
    // $`, $' and $1 inside log text as references to this very document.
    // Two distinct placeholders on purpose: one is HTML text, the other a JS
    // value. One shared placeholder forced a single escaping onto both, which is
    // how raw text ended up inside a string literal in the page script.
    .replace(/@VERTXT@/g, () => escHtml(version))
    .replace(/@VERJSON@/g, () => jsonForScript(version))
    .replace(/@BOOT@/g, () => bootJson)
    .replace(/@BOOTTXT@/g, () => bootTxt);
}
