/**
 * "日志分析" WebviewPanel (design §7–§13).
 *
 * Responsibilities kept deliberately thin: derive the log dir, run the
 * `logStore` scan on a timer, forward view-model payloads to the webview, and
 * perform the handful of editor actions the panel asks for. All interpretation
 * lives in `logAnalysisModel.ts` so it stays testable without VS Code.
 *
 * Two things are intentional and easy to "fix" wrongly:
 *  - Scans are synchronous filesystem reads on a timer, so they are serialised
 *    with a scanning/scanQueued pair (a 32 MB window must never overlap itself).
 *  - The panel is registered before `activate()`'s early return on a missing
 *    `modules.yaml`: post-mortem analysis of a stopped system is the primary
 *    scenario (ADR-0001), and it must work with no config at all.
 */

import * as fs from "node:fs";
import { renderPanelHtml } from "./panelHtml";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { LogStore, type ScanOptions } from "./logStore/scan";
import type { LogSource, ScanResult } from "./logStore/types";
import {
  burstAlerts,
  clusterExpandPayload,
  crashesPayload,
  DEFAULT_SETTINGS,
  dirMissingNotice,
  errorsPayload,
  latencyPayload,
  newCrashAlerts,
  p95Alerts,
  blockedPayload,
  staticSummaryLines,
  dirFallbackNote,
  logDirCandidates,
  normalizeLogDirInput,
  pickLogDir,
  scanErrorNotice,
  scanSettingsKey,
  type DirCandidate,
  type DirProbe,
  snapshotPayload,
  tableCsv,
  tablePayload,
  tracePayload,
  crashMarkdown,
  type Liveness,
  type LogSettings,
  type TableFilter,
  type TableRow,
  type ViewName,
} from "./logAnalysisModel";

const VIEW_TYPE = "autosurg.logAnalysis";

export interface LogAnalysisDeps {
  /** Empty/undefined means "cannot derive": the panel shows a banner instead. */
  resolveDir: () => string | undefined;
  /** WebUI endpoint, used only for the liveness probe (never for analysis). */
  webui: () => { host: string; port: number };
}

export class LogAnalysisPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private timer: NodeJS.Timeout | undefined;
  private probing: NodeJS.Timeout | undefined;
  private store: LogStore;
  private settings: LogSettings;
  private scanning = false;
  private scanQueued = false;
  private firstScanDone = false;
  private activeView: ViewName = "crashes";
  private runKey: number | undefined;
  private tableFilter: TableFilter = {};
  private tableOffset = 0;
  private traceQuery: { rid?: string; frameNumber?: number } = {};
  private crashActiveId: string | undefined;
  private seenCrashes = new Set<string>();
  private seenBursts = new Set<string>();
  private p95Streaks: Record<string, number> = {};
  private alertsMutedWhileHidden: string[] = [];
  /** Shown in the bar so an old install can be told apart from a new one. */
  private readonly version: string;
  /**
   * A webview has no "page loaded" signal: `postMessage` sent before the page
   * registered its `message` listener is dropped by VS Code without an error.
   * The page therefore announces itself (`type: "boot"`), and anything we
   * wanted to say before that is queued — otherwise the very first snapshot and
   * the first error notice are silently lost, which looks exactly like a panel
   * whose buttons do nothing.
   */
  private pageReady = false;
  private pending: unknown[] = [];
  private reportedErrors = new Set<string>();
  /** What the page announced before any of my own script could run. */
  private probeMarks: string[] = [];
  /** Ring of host->page and page->host message kinds (no payload values). */
  private sentLog: string[] = [];
  private recvLog: string[] = [];
  private lastScanMs = -1;
  private liveness: Liveness | null = null;
  private lastResult: ScanResult | undefined;
  /** Directory auto-discovery memo: cached choice + last candidate list. */
  private discovered:
    | { key: string; choice: (DirCandidate & { probe: DirProbe }) | undefined }
    | undefined;
  private lastCandidates: DirCandidate[] = [];
  /** Watches for a page script that never boots (blocked inline script, etc.). */
  private bootWatch: NodeJS.Timeout | undefined;
  private bootWarned = false;
  /** Post-mortem the page sends when its own script failed to start. */
  private lastMainDied: string = "";
  /** Same text, held until the page has proven it can receive messages. */
  private pendingMainDied: string = "";
  private lastRows: TableRow[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: LogAnalysisDeps,
  ) {
    this.version = String(
      this.context.extension?.packageJSON?.version ?? "unknown",
    );
    this.settings = this.readSettings();
    this.store = new LogStore(this.scanOptions(this.settings));
    this.disposables.push(
      // No `affectsConfiguration` filter: whether `autosurg.log` counts as a
      // section prefix of `autosurg.logDir` is an implementation detail, and a
      // missed event used to leave the panel scanning the activation-time
      // directory (`resolveDir()` was still empty then) forever. Reconciling on
      // each refresh makes the event a mere speed-up.
      vscode.workspace.onDidChangeConfiguration(() => {
        clearTimeout(this.configTimer);
        this.configTimer = setTimeout(() => void this.onSettingsChanged(), 180);
      }),
    );
  }

  private configTimer: NodeJS.Timeout | undefined;

  private readSettings(): LogSettings {
    const config = vscode.workspace.getConfiguration("autosurg");
    // Zero-configuration by intent: `logDir` wins when set, but the workspace
    // layout (`<folder>/system/log`) and the modules.yaml position are probed
    // too. A setting that silently failed to apply used to mean a permanently
    // empty panel with no visible reason.
    const raw = config.get<string>("logDir", "").trim();
    const choice = this.discoverLogDir(raw);
    const normalized = normalizeLogDirInput(raw, {
      workspaceFolders: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
      homedir: os.homedir(),
      cwd: process.cwd(),
    }).dir;
    return {
      dir: choice ? choice.dir : "",
      dirVia: choice?.via || "none",
      dirNote: dirFallbackNote(raw, normalized, choice),
      totalWindowBytes:
        clamp(config.get<number>("logAnalysis.totalWindowMb", DEFAULT_SETTINGS.totalWindowBytes / 1024 / 1024), 1, 256) *
        1024 *
        1024,
      timingWindowBytes:
        clamp(config.get<number>("logAnalysis.timingWindowMb", DEFAULT_SETTINGS.timingWindowBytes / 1024 / 1024), 1, 256) *
        1024 *
        1024,
      windowBytes: clamp(
        config.get<number>("logAnalysis.windowMb", DEFAULT_SETTINGS.windowBytes / 1024 / 1024),
        1,
        256,
      ) * 1024 * 1024,
      refreshMs: clamp(
        config.get<number>("logAnalysis.refreshMs", DEFAULT_SETTINGS.refreshMs),
        500,
        60000,
      ),
      alertOnCrash: config.get<boolean>("logAnalysis.alertOnCrash", true),
      alertP95Ms: Math.max(0, config.get<number>("logAnalysis.alertP95Ms", 500)),
      alertP95Overrides: sanitizeOverrides(
        config.get<Record<string, unknown>>("logAnalysis.alertP95Overrides", {}),
      ),
      alertBurstWindowMs: Math.max(
        0,
        config.get<number>("logAnalysis.alertBurstWindowMs", 5000),
      ),
      alertBurstMinCount: Math.max(
        2,
        Math.round(config.get<number>("logAnalysis.alertBurstMinCount", 15)),
      ),
    };
  }

  private scanOptions(settings: LogSettings): ScanOptions {
    return {
      windowBytes: settings.windowBytes,
      totalWindowBytes: settings.totalWindowBytes,
      timingWindowBytes: settings.timingWindowBytes,
      burstWindowMs: settings.alertBurstWindowMs,
      // The library default (5) is only a floor for library users; the panel
      // folds according to the configured value so alerts and display agree.
      foldMin: settings.alertBurstMinCount,
    };
  }

  private async onSettingsChanged(): Promise<void> {
    const next = this.readSettings();
    const storeChanged =
      next.windowBytes !== this.settings.windowBytes ||
      next.alertBurstWindowMs !== this.settings.alertBurstWindowMs ||
      next.alertBurstMinCount !== this.settings.alertBurstMinCount ||
      next.dir !== this.settings.dir;
    this.settings = next;
    if (storeChanged) {
      this.store = new LogStore(this.scanOptions(next));
      this.firstScanDone = false;
      this.runKey = undefined;
    }
    await this.refresh(true);
  }

  show(): void {
    if (!this.panel) {
      // Scan *before* handing over the HTML. Every earlier diagnostic depended
      // on the page's message listener working; embedding the first result means
      // a lost handshake / blocked script / dead channel can no longer present
      // as "there is no log data".
      const boot = this.collectBootData();
      this.panel = vscode.window.createWebviewPanel(
        VIEW_TYPE,
        "AutoSurg Log Analysis",
        vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true },
      );
      this.panel.webview.html = this.renderHtml(boot);
      this.panel.iconPath = vscode.Uri.joinPath(
        this.context.extensionUri,
        "media",
        "autosurg.svg",
      );
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        clearTimeout(this.bootWatch);
        this.stopTimer();
        this.stopProbe();
      });
      this.panel.onDidChangeViewState(() => {
        if (this.panel?.visible) {
          this.startTimer();
          this.flushMutedAlerts();
          void this.refresh(true);
        } else {
          this.stopTimer();
        }
      });
      this.panel.webview.onDidReceiveMessage((message) =>
        void this.onMessage(message).catch((error) =>
          this.reportHostError("处理面板消息", error),
        ),
      );
      // Crash history survives an editor restart (design §9.1 item 4).
      this.seenCrashes = new Set(
        (this.context.workspaceState.get<string[]>("logAnalysis.seenCrashes", []) ?? []).map(
          String,
        ),
      );
      this.startTimer();
      this.startProbe();
      this.watchBoot();
    }
    this.panel.reveal(undefined, true);
    void this.refresh(true);
  }

  /**
   * The static first paint proves the host scanned; only the page can prove it
   * executed. Without a `boot` handshake (and with the `head` probe missing too)
   * the panel is a picture of data, not a panel — so say so out loud instead of
   * leaving the user to wonder whether the buttons are broken. Fires once per
   * panel; silent whenever the page script is alive.
   */
  private watchBoot(): void {
    clearTimeout(this.bootWatch);
    this.bootWatch = setTimeout(() => {
      if (this.pageReady || !this.panel) {
        return;
      }
      const marks = this.probeMarks.length ? this.probeMarks.join("/") : "无（连 head 探针都没收到）";
      const text = this.probeMarks.length
        ? `日志面板脚本中途出错：探针只到 ${marks}，已发 ${this.sentLog.length} 帧未被确认`
        : `日志面板的内联脚本没有执行（探针：${marks}）。数据已在 HTML 里，但图表和按钮都不会动 —— 通常是脚本被拦或 CSP 不适用于当前环境。`;
      if (this.bootWarned) {
        console.warn(`[autosurg.logAnalysis] ${text}`);
        return;
      }
      this.bootWarned = true;
      void vscode.window
        .showWarningMessage(text, "打开 Webview 开发者工具", "复制诊断信息")
        .then((pick) => {
          if (pick === "打开 Webview 开发者工具") {
            void vscode.commands.executeCommand("developerTools.toggle");
          } else if (pick === "复制诊断信息") {
            const report = [
              `版本 ${this.version}`,
              `探针: ${marks}`,
              `验尸: ${this.lastMainDied || "页面没上报 main-died"}`,
              `面板就绪: ${this.pageReady}，静态兜底仍可见不代表有数据`,
              `已发帧: ${this.sentLog.join(",") || "无"}`,
              `已收帧: ${this.recvLog.join(",") || "无"}`,
              `生效目录: ${this.settings.dir || "（空）"}（来源 ${this.settings.dirVia}）`,
              `扫描: ${this.lastScanMs}ms，runs ${this.lastResult ? this.lastResult.runs.length : 0}`,
            ].join("\n");
            void vscode.env.clipboard.writeText(report).then(() =>
              vscode.window.showInformationMessage("诊断信息已复制到剪贴板"),
            );
          }
        });
    }, 4000);
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => void this.refresh(false), this.settings.refreshMs);
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private startProbe(): void {
    this.stopProbe();
    this.probeNow();
    this.probing = setInterval(() => this.probeNow(), 5000);
  }

  private probeNow(): void {
    void this.probeLiveness().catch((error) => this.reportHostError("活性探测", error));
  }

  private stopProbe(): void {
    if (this.probing) {
      clearInterval(this.probing);
      this.probing = undefined;
    }
  }

  /**
   * Liveness is a *display* concern. The scan happens from the filesystem
   * either way — that is the whole point of ADR-0001 — and only `Run.live`
   *-driven refresh relies on it.
   */
  private async probeLiveness(): Promise<void> {
    const { host, port } = this.deps.webui();
    const body = await fetchJson(host, port, "/api/system");
    if (!body) {
      this.liveness = { reachable: false };
    } else {
      const crashCount = numberOrUndefined(body.crash_count);
      const lastCrashId =
        typeof body.last_crash_id === "string" ? body.last_crash_id : undefined;
      this.liveness = { reachable: true, crashCount, lastCrashId };
      void this.context.workspaceState.update("logAnalysis.crashCount", crashCount);
      void this.context.workspaceState.update("logAnalysis.lastCrashId", lastCrashId);
    }
    if (this.panel?.visible) {
      void this.pushSnapshot().catch((error) => this.reportHostError("刷新快照", error));
    }
  }

  /** Never re-enter: a 32 MB window read must not overlap itself. */
  private async refresh(immediate: boolean): Promise<void> {
    if (this.scanning) {
      this.scanQueued = true;
      return;
    }
    if (!this.panel) {
      return;
    }
    this.scanning = true;
    try {
      // Re-read FIRST — before the directory check. The order was inverted once,
      // and that alone made a later `autosurg.logDir` change unreachable: every
      // refresh returned on the stale empty dir before re-reading anything.
      this.applySettings(this.readSettings());
      if (!this.settings.dir) {
        // Always post a frame. A notice alone left the bar frozen at "目录: –"
        // with an empty run dropdown, indistinguishable from a dead panel.
        this.post(blockedPayload(undefined, this.lastCandidates));
        return;
      }
      const t0 = Date.now();
      const source: LogSource = { dir: this.settings.dir, runKey: this.runKey };
      let result: ScanResult;
      try {
        result = this.firstScanDone ? this.store.follow(source) : this.store.scan(source);
        this.firstScanDone = true;
      } catch (error) {
        this.post({ type: "notice", ...scanErrorNotice(error) });
        return;
      }
      this.lastScanMs = Date.now() - t0;
      this.lastResult = result;
      if (this.runKey === undefined) {
        this.runKey = result.run.key;
      }
      this.pushView(result);
      await this.pushSnapshot(result);
      this.collectAlerts(result);
    } catch (error) {
      // Render/alerting failures used to vanish here (callers `void` us).
      this.reportHostError("刷新", error);
    } finally {
      this.scanning = false;
      if (this.scanQueued) {
        this.scanQueued = false;
        void this.refresh(true);
      }
    }
  }

  /** Payload for the active tab, decoupled from posting so the first paint can embed it. */
  private viewPayload(result: ScanResult): unknown {
    switch (this.activeView) {
      case "crashes":
        return crashesPayload(result, this.crashActiveId);
      case "errors":
        return errorsPayload(result, this.settings);
      case "latency":
        return latencyPayload(result, this.settings);
      case "trace":
        return tracePayload(result, this.traceQuery);
      case "table": {
        const payload = tablePayload(result, this.tableFilter, this.tableOffset);
        this.lastRows = payload.rows;
        return payload;
      }
    }
  }

  private pushView(result: ScanResult): void {
    this.post(this.viewPayload(result));
  }

  private snapshotFor(result: ScanResult): ReturnType<typeof snapshotPayload> {
    const current = result;
    const counts = {
      errors: current.errors.length,
      crashCount: current.crashes.length,
      latencyRows: current.latency.length,
      matchedRows:
        this.activeView === "table"
          ? tablePayload(current, this.tableFilter, 0, 0).matched
          : undefined,
      traceRows:
        this.activeView === "trace"
          ? tracePayload(current, this.traceQuery).rows.length
          : undefined,
    };
    return snapshotPayload(current, this.settings, {
      activeView: this.activeView,
      liveness: this.liveness,
      matchedRows: counts.matchedRows,
      traceRows: counts.traceRows,
    });
  }

  private async pushSnapshot(result?: ScanResult): Promise<void> {
    const current = result ?? this.lastResult;
    if (!current || !this.panel?.visible) {
      return;
    }
    this.post(this.snapshotFor(current));
  }

  private collectAlerts(result: ScanResult): void {
    if (!this.settings.alertOnCrash) {
      return;
    }
    const crash = newCrashAlerts(result, this.seenCrashes);
    if (crash.alerts.length > 0) {
      this.seenCrashes = crash.next;
      void this.context.workspaceState.update(
        "logAnalysis.seenCrashes",
        [...this.seenCrashes].slice(-200),
      );
      for (const alert of crash.alerts) {
        this.notify(`崩溃归因：${alert.text}`, result, alert.crashId);
      }
    }
    const burst = burstAlerts(result, this.settings, this.seenBursts);
    if (burst.alerts.length > 0) {
      this.seenBursts = burst.next;
      for (const alert of burst.alerts) {
        this.notify(alert.text, result);
      }
    }
    const p95 = p95Alerts(result, this.settings, this.p95Streaks);
    this.p95Streaks = p95.next;
    for (const alert of p95.alerts) {
      this.notify(alert.text, result);
    }
  }

  /** Collapsed while hidden so a stall cannot spray 40 notifications. */
  private notify(text: string, result: ScanResult, crashId?: string): void {
    if (this.panel?.visible) {
      void this.showNotification(text, result, crashId);
    } else {
      this.alertsMutedWhileHidden.push(text);
    }
  }

  private flushMutedAlerts(): void {
    if (this.alertsMutedWhileHidden.length === 0 || !this.panel?.visible) {
      return;
    }
    const texts = this.alertsMutedWhileHidden.splice(0);
    const first = texts[0] as string;
    const rest = texts.length - 1;
    void vscode.window
      .showWarningMessage(
        rest > 0 ? `${first}（另有 ${rest} 条面板内提示）` : first,
        "打开日志分析",
      )
      .then((choice) => {
        if (choice) {
          this.show();
        }
      });
  }

  private async showNotification(
    text: string,
    result: ScanResult,
    crashId?: string,
  ): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `AutoSurg 日志：${text}`,
      "打开并定位",
    );
    if (!choice) {
      return;
    }
    this.show();
    if (crashId && result.crashes.some((c) => c.crash_id === crashId)) {
      this.crashActiveId = crashId;
      this.activeView = "crashes";
    }
  }

  private post(message: unknown): void {
    this.sentLog.push(String((message as { type?: unknown })?.type ?? "?"));
    if (this.sentLog.length > 24) {
      this.sentLog.shift();
    }
    if (!this.panel) {
      return;
    }
    if (!this.pageReady) {
      this.pending.push(message);
      if (this.pending.length > 64) {
        this.pending.shift();
      }
      return;
    }
    void this.panel.webview.postMessage(message);
  }

  /**
   * `void promise` throws are invisible: no error, no notification, nothing in
   * Output. Every host-side path that a button can reach goes through this, so
   * "the button does nothing" always has a trace.
   */
  private reportHostError(where: string, error: unknown): void {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(`[autosurg.logAnalysis] ${where}: ${text}`);
    const key = `${where}:${error instanceof Error ? error.message : String(error)}`;
    if (this.reportedErrors.has(key)) {
      return;
    }
    this.reportedErrors.add(key);
    void vscode.window
      .showErrorMessage(`日志分析面板${where}失败：${key.slice(where.length + 1, where.length + 160)}`)
      .then(() => this.reportedErrors.delete(key));
  }

  /**
   * Webview-side failures must reach somewhere a human can read. Without this
   * a broken render is indistinguishable from "the panel does nothing".
   */
  private reportWebviewError(text: string): void {
    console.error(`[autosurg.logAnalysis] ${text}`);
    if (this.reportedErrors.has(text)) {
      return;
    }
    this.reportedErrors.add(text);
    void vscode.window
      .showWarningMessage(
        `日志分析面板内部错误(已写入 Output: 开发者工具)：${text.slice(0, 200)}`,
        "打开 Webview 开发者工具",
      )
      .then((pick) => {
        if (pick) {
          void vscode.commands.executeCommand("developerTools.toggle");
        }
      });
  }

  private async onMessage(message: {
    type?: string;
    /** Present for `type: "error"` (a failure inside the webview script). */
    error?: string;
    /** Present for `type: "boot"` (lets the log prove which build is running). */
    version?: string;
    /** Present for `type: "probe"`. */
    where?: string;
    /** Post-mortem fields for `type: "main-died"`. */
    errors?: string;
    scripts?: string;
    csp?: string;
    bootType?: string;
    frames?: number;
    name?: string;
    key?: number;
    view?: ViewName;
    rid?: string;
    frameNumber?: number | string;
    id?: string;
    signature?: string;
    filter?: TableFilter;
    more?: boolean;
    payload?: Record<string, unknown>;
  }): Promise<void> {
    const result = this.lastResult;
    this.recvLog.push(`${message.type ?? "?"}${message.name ? `:${message.name}` : ""}`);
    if (this.recvLog.length > 24) {
      this.recvLog.shift();
    }
    switch (message.type) {
      case "probe":
        // Fires from three-line inline scripts placed before/after the panel
        // script, so "inline scripts blocked" and "panel script threw" are
        // distinguishable without DevTools.
        this.probeMarks.push(String(message.where ?? "?"));
        return;
      case "boot": {
        // Replay everything queued before the page existed.
        this.pageReady = true;
        clearTimeout(this.bootWatch);
        // Echo the page's own post-mortem once it can actually receive it: a
        // notice posted pre-handshake would be dropped by the pending cap.
        if (this.pendingMainDied) {
          const died = this.pendingMainDied;
          this.pendingMainDied = "";
          this.post({ type: "notice", level: "ERROR", message: died });
        }
        const queued = this.pending;
        this.pending = [];
        for (const message_ of queued) {
          void this.panel?.webview.postMessage(message_);
        }
        if (this.lastResult) {
          // `show()` already scanned (its messages were dropped because the page
          // did not exist yet). Scanning twice per open doubles the synchronous
          // read — on the real 166 MB capture that is a 1.5 s editor freeze each
          // time. Reuse it; the timer keeps the view fresh afterwards.
          this.pushView(this.lastResult);
          void this.pushSnapshot(this.lastResult).catch((error) =>
            this.reportHostError("刷新快照", error),
          );
        } else {
          await this.refresh(true);
        }
        this.flushMutedAlerts();
        return;
      }
      case "error":
        this.reportWebviewError(String(message.error ?? "(空)"));
        return;
      case "main-died": {
        // The page's own account of why its main script never started. Without
        // this the host can only see a missing handshake.
        this.lastMainDied = [
          `页面错误: ${String(message.errors ?? "") || "无（连 window.error 都没触发 → 整块脚本被拦或解析失败）"}`,
          `脚本块: ${String(message.scripts ?? "?")}`,
          `CSP: ${String(message.csp ?? "?")}`,
          `内嵌首屏: ${String(message.bootType ?? "?")}/${String(message.frames ?? "?")} 帧`,
        ].join(" ; ");
        this.pendingMainDied = `页面主脚本没有启动：${String(message.errors ?? "").slice(0, 220)}`;
        console.error(`[autosurg.logAnalysis] 主脚本未启动 → ${this.lastMainDied}`);
        return;
      }
      case "view":
        if (message.view) {
          this.activeView = message.view;
          if (message.view !== "table") {
            this.tableOffset = 0;
          }
          if (result) {
            this.pushView(result);
            await this.pushSnapshot(result);
          }
        }
        return;
      case "run":
        this.runKey =
          typeof message.key === "number" && message.key > 0 ? message.key : undefined;
        this.firstScanDone = false;
        this.crashActiveId = undefined;
        await this.refresh(true);
        return;
      case "refresh":
        await this.refresh(true);
        return;
      case "trace":
        this.traceQuery = {
          rid: message.rid?.trim() || undefined,
          frameNumber: parseFrame(message.frameNumber),
        };
        if (result) {
          this.post(tracePayload(result, this.traceQuery));
        }
        return;
      case "crash":
        this.crashActiveId = message.id;
        if (result) {
          this.post(crashesPayload(result, this.crashActiveId));
        }
        return;
      case "cluster":
        if (result && message.signature) {
          this.post(clusterExpandPayload(result, message.signature));
        }
        return;
      case "filter":
        this.tableFilter = normalizeFilter(message.filter ?? {});
        this.tableOffset = 0;
        if (result) {
          this.pushView(result);
          await this.pushSnapshot(result);
        }
        return;
      case "tableMore":
        this.tableOffset += this.lastRows.length > 0 ? this.lastRows.length : 1000;
        if (result) {
          this.pushView(result);
        }
        return;
      case "action":
        await this.onAction(message.name ?? "", message.payload ?? {});
        return;
      default:
        return;
    }
  }

  /** Settings editor, with the failure made visible instead of silently void. */
  private async openSettingsUi(query: string): Promise<void> {
    try {
      await vscode.commands.executeCommand("workbench.action.openSettings", query);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `无法打开设置页：${String(error)}（可直接在 settings.json 里写 autosurg.logDir）`,
      );
    }
  }

  /**
   * Point the panel at a log directory without ever requiring settings
   * search. Writing the setting also fires `onDidChangeConfiguration`, which
   * rebuilds the store and rescans.
   */
  private async logDirDialog(): Promise<void> {
    const current = this.settings.dir || "（未设置，正在用 modules.yaml 推导）";
    const BROWSE = "选择文件夹…";
    const TYPE = "输入路径…";
    const CLEAR = "改用自动推导";
    const SHOW = "打开设置项";
    const choice = await vscode.window.showInformationMessage(
      `当前日志目录：${current}\n面板读取 <日志目录>/events/*.jsonl 与 <日志目录>/crashes/*.json。`,
      BROWSE,
      TYPE,
      SHOW,
      CLEAR,
    );
    if (!choice) {
      return;
    }
    if (choice === SHOW) {
      await this.openSettingsUi("autosurg.logDir");
      return;
    }
    if (choice === CLEAR) {
      const target = vscode.workspace.workspaceFolders?.length
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
      try {
        await vscode.workspace
          .getConfiguration("autosurg")
          .update("logDir", undefined, target);
        void vscode.window.showInformationMessage(
          "已清除 autosurg.logDir，改回从 modules.yaml 推导 <system>/log。",
        );
      } catch (error) {
        void vscode.window.showErrorMessage(`清除 autosurg.logDir 失败：${String(error)}`);
      }
      return;
    }
    let picked: string | undefined;
    if (choice === BROWSE) {
      const folders = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "用这个目录",
        title: "选择日志目录（含 events/ 的那一层）",
      });
      picked = folders?.[0]?.fsPath;
    } else {
      const typed = await vscode.window.showInputBox({
        prompt: "日志目录的绝对路径（支持 ~ 开头）",
        placeHolder: "/path/to/system/log",
        value: this.settings.dir || "",
        ignoreFocusOut: true,
      });
      if (typed === undefined) {
        return;
      }
      picked = this.expandPath(typed.trim());
      if (picked && !(fs.existsSync(picked) && fs.statSync(picked).isDirectory())) {
        void vscode.window.showErrorMessage(
          `不是一个存在的目录，未写入设置：${picked}`,
        );
        return;
      }
      if (!picked) {
        void vscode.window.showErrorMessage("路径为空，未写入设置。");
        return;
      }
    }
    if (!picked) {
      return;
    }
    const target = vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    const where = target === vscode.ConfigurationTarget.Workspace ? "工作区" : "用户";
    try {
      await vscode.workspace
        .getConfiguration("autosurg")
        .update("logDir", picked, target);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `写入 autosurg.logDir 失败：${String(error)}`,
      );
      return;
    }
    const hasEvents = fs.existsSync(path.join(picked, "events"));
    if (hasEvents) {
      void vscode.window.showInformationMessage(
        `已写入${where}设置 autosurg.logDir = ${picked}（找到 events/，正在重扫）。`,
      );
    } else {
      void vscode.window.showWarningMessage(
        `已写入${where}设置 autosurg.logDir = ${picked}，但该目录下没有 events/：面板会说明读不到文件，请确认是不是指到了上一层。`,
      );
    }
  }

  private expandPath(value: string): string {
    if (value === "~") {
      return os.homedir();
    }
    if (value.startsWith("~/") || value.startsWith("~\\")) {
      return path.join(os.homedir(), value.slice(2));
    }
    return value;
  }

  /** Swap in freshly read settings, rebuilding the store only when needed. */
  /** Does `<dir>/events` exist, and does it hold `main-*.jsonl`? */
  private probeLogDir(dir: string): DirProbe {
    if (!dir) {
      return "missing";
    }
    try {
      const events = path.join(dir, "events");
      if (!fs.statSync(events).isDirectory()) {
        return "missing";
      }
      const hit = fs.readdirSync(events).some((f) => /^main-.*\.jsonl$/i.test(f));
      return hit ? "events" : "bare";
    } catch {
      return "missing";
    }
  }

  /** One level of sub-directories per workspace folder (bounded). */
  private folderChildren(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const folder of vscode.workspace.workspaceFolders || []) {
      const base = folder.uri.fsPath;
      try {
        out[base] = fs
          .readdirSync(base, { withFileTypes: true })
          .filter(
            (d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules",
          )
          .slice(0, 80)
          .map((d) => d.name);
      } catch {
        out[base] = [];
      }
    }
    return out;
  }

  /**
   * Resolve the log directory. Memoized on (raw setting, workspace folders) and
   * re-probed only when the cached choice disappears, so the refresh loop does
   * not re-list the filesystem every few seconds. A candidate that actually has
   * `events/main-*` wins over an unusable `logDir`, but that override is never
   * silent: the bar labels the real source and `dirFallbackNote` explains it.
   */
  private discoverLogDir(
    rawSetting: string,
  ): (DirCandidate & { probe: DirProbe }) | undefined {
    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const raw = (rawSetting || "").trim();
    const key = `${raw}\u0000${folders.join(",")}`;
    const cached = this.discovered;
    if (
      cached &&
      cached.key === key &&
      cached.choice &&
      this.probeLogDir(cached.choice.dir) !== "missing"
    ) {
      return cached.choice;
    }
    const candidates = logDirCandidates({
      raw,
      derived: this.deps.resolveDir(),
      workspaceFolders: folders,
      folderChildren: folders.length ? this.folderChildren() : {},
      homedir: os.homedir(),
      cwd: process.cwd(),
      // The framework logs wherever AUTOSURG_LOG_DIR points (else
      // <AUTOSURG_WORKSPACE>/log). Honouring them here means a launch that
      // already sets them needs no `autosurg.logDir` at all - and when the
      // checkout layout differs from the running system's, the panel follows
      // the system instead of guessing from the workspace.
      envLogDir: (process.env.AUTOSURG_LOG_DIR || "").trim(),
      envWorkspace: (process.env.AUTOSURG_WORKSPACE || "").trim(),
    });
    this.lastCandidates = candidates;
    const choice = pickLogDir(candidates, (dir) => this.probeLogDir(dir));
    this.discovered = { key, choice };
    return choice;
  }

  private applySettings(next: LogSettings): void {
    const previous = this.settings;
    this.settings = next;
    if (next.refreshMs !== previous.refreshMs) {
      this.startTimer();
    }
    if (scanSettingsKey(next) === scanSettingsKey(previous)) {
      return;
    }
    this.store = new LogStore(this.scanOptions(next));
    this.firstScanDone = false;
    if (next.dir !== previous.dir) {
      // A pid from another directory means nothing here.
      this.runKey = undefined;
    }
  }

  private async onAction(
    name: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const result = this.lastResult;
    const dir = this.settings.dir;
    switch (name) {
      case "openSettings":
        await this.openSettingsUi("autosurg.autosurg-debug");
        return;
      case "openLogDirSetting":
        // A settings-page shortcut proved unusable in practice (the settings
        // editor did not come forward, so the click looked dead). Ask for the
        // path instead and write the setting ourselves.
        await this.logDirDialog();
        return;
      case "revealLogDir":
        if (!dir) {
          // Previously this returned silently — indistinguishable from a broken
          // button.
          const pick = await vscode.window.showWarningMessage(
            "还没有可用的日志目录（autosurg.logDir 为空，且无法从 modules.yaml 推导）。",
            "选择日志目录…",
          );
          if (pick) {
            await this.logDirDialog();
          }
          return;
        }
        await vscode.env.openExternal(vscode.Uri.file(dir));
        return;
      case "copyText": {
        const text = typeof payload.text === "string" ? payload.text : "";
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage("AutoSurg 日志：已复制到剪贴板。");
        return;
      }
      case "openEvent": {
        const index = Number(payload.index);
        const row = this.lastRows[Number.isFinite(index) ? index : NaN];
        if (!row) {
          return;
        }
        const doc = await vscode.workspace.openTextDocument({
          language: "jsonc",
          content: JSON.stringify(row, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
      case "openSource": {
        const file = String(payload.file ?? "");
        const line = Number(payload.line);
        if (!file || !fs.existsSync(file)) {
          void vscode.window.showWarningMessage(
            `源码文件不在本机：${file || "(空)"}（崩溃包记录的是采集机路径）`,
          );
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const target = Number.isFinite(line) && line > 0 ? Math.floor(line) - 1 : 0;
        await vscode.window.showTextDocument(doc, {
          selection: new vscode.Range(target, 0, target, 0),
          preview: true,
        });
        return;
      }
      case "exportCrashMd": {
        if (!result) {
          return;
        }
        const crashId = String(payload.crashId ?? this.crashActiveId ?? "");
        const text = crashMarkdown(result, crashId);
        if (!text) {
          void vscode.window.showWarningMessage("崩溃包已不在当前扫描窗口内。");
          return;
        }
        const doc = await vscode.workspace.openTextDocument({
          language: "markdown",
          content: text,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
      case "exportCsv": {
        if (!result) {
          return;
        }
        const csv = tableCsv(result, this.tableFilter);
        const target = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(
            path.join(this.exportDir(), `autosurg-log-${Date.now()}.csv`),
          ),
          filters: { "CSV": ["csv"] },
        });
        if (!target) {
          return;
        }
        fs.writeFileSync(target.fsPath, csv, "utf8");
        const open = await vscode.window.showInformationMessage(
          `已导出 ${String(csv.split("\r\n").length - 1)} 行（过滤后的行；总行数见面板分母）。`,
          "打开",
        );
        if (open) {
          await vscode.env.openExternal(target);
        }
        return;
      }
      case "exportCrashZip": {
        await this.exportCrashBundleZip();
        return;
      }
      default:
        return;
    }
  }

  private exportDir(): string {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return folder ?? this.context.globalStorageUri.fsPath;
  }

  /**
   * Markdown + `crash.json` + `last_request` + the run's log slice. Zip is
   * produced with the system `zip` binary when present; otherwise the same
   * folder is revealed and the notification says so — inventing a `.zip` that is
   * really a folder would be worse than admitting the fallback.
   */
  private async exportCrashBundleZip(): Promise<void> {
    const result = this.lastResult;
    const crashId = this.crashActiveId ?? result?.crashes[0]?.crash_id;
    if (!result || !crashId) {
      void vscode.window.showWarningMessage("当前没有可导出的崩溃包。");
      return;
    }
    const bundle = result.crashes.find((c) => c.crash_id === crashId);
    if (!bundle) {
      return;
    }
    const folder = path.join(this.exportDir(), `autosurg-crash-${crashId}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "report.md"), crashMarkdown(result, crashId), "utf8");
    fs.writeFileSync(
      path.join(folder, "crash.json"),
      JSON.stringify(bundle, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      path.join(folder, "last_request.json"),
      JSON.stringify(bundle.last_request ?? {}, null, 2),
      "utf8",
    );
    // The run's own text log, tail-capped: the point is the context around the
    // crash, not shipping 200 MB of `latest_log.log`.
    const textLog = path.join(this.settings.dir, "latest_log.log");
    let sliced = false;
    if (bundle.stderr_path && fs.existsSync(bundle.stderr_path)) {
      fs.copyFileSync(bundle.stderr_path, path.join(folder, path.basename(bundle.stderr_path)));
      sliced = true;
    } else if (fs.existsSync(textLog)) {
      const stat = fs.statSync(textLog);
      const fd = fs.openSync(textLog, "r");
      const size = Math.min(stat.size, 4 * 1024 * 1024);
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, Math.max(0, stat.size - size));
      fs.closeSync(fd);
      fs.writeFileSync(path.join(folder, "latest_log.tail.log"), buffer, null);
      sliced = true;
    }
    const zipPath = `${folder}.zip`;
    const spawned = await spawnZip(folder, zipPath);
    if (spawned) {
      const choice = await vscode.window.showInformationMessage(
        `崩溃包已导出：${zipPath}`,
        "在文件管理器中显示",
      );
      if (choice) {
        await vscode.env.openExternal(vscode.Uri.file(zipPath));
      }
      return;
    }
    const choice = await vscode.window.showWarningMessage(
          `系统没有 zip 命令，已保留目录：${folder}${sliced ? "" : "（没找到 stderr/latest_log 切片）"}`,
          "在文件管理器中显示",
        );
    if (choice) {
      await vscode.env.openExternal(vscode.Uri.file(folder));
    }
  }

  /** First-paint data: the same frames a booted page would receive, plus text. */
  private collectBootData(): { frames: unknown[]; lines: string[] } {
    const dirs = this.lastCandidates.map((c) => c.dir);
    try {
      this.applySettings(this.readSettings());
      if (!this.settings.dir) {
        return {
          frames: [blockedPayload(undefined, this.lastCandidates)],
          lines: staticSummaryLines(undefined, this.settings, {
            scanMs: -1,
            blocked: true,
            candidates: dirs,
          }),
        };
      }
      const t0 = Date.now();
      const result = this.store.scan({ dir: this.settings.dir, runKey: this.runKey });
      this.firstScanDone = true;
      this.lastScanMs = Date.now() - t0;
      this.lastResult = result;
      if (this.runKey === undefined) {
        this.runKey = result.run.key;
      }
      return {
        frames: [this.viewPayload(result), this.snapshotFor(result)],
        lines: staticSummaryLines(result, this.settings, {
          scanMs: this.lastScanMs,
          blocked: false,
          candidates: dirs,
        }),
      };
    } catch (error) {
      return {
        frames: [{ type: "notice", ...scanErrorNotice(error) }],
        lines: [`首屏扫描失败：${String(error)}`],
      };
    }
  }

  private renderHtml(boot?: { frames: unknown[]; lines: string[] }): string {
    // Rendering lives in ./panelHtml (vscode-free) so the smoke test can render
    // the exact document this panel loads. `version` and `boot` are pure data.
    return renderPanelHtml(this.version, boot);
  }

  /** Palette-visible entry point: renders host truth into an editor doc. */
  async writeDiagnosticReport(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("autosurg");
    const dir = this.settings.dir;
    const eventsDir = dir ? path.join(dir, "events") : "";
    const eventsExists = !!eventsDir && fs.existsSync(eventsDir);
    const count = (d: string): number => {
      try {
        return fs.readdirSync(d).length;
      } catch {
        return -1;
      }
    };
    const cov = this.lastResult?.coverage;
    const lines: string[] = [
      "# AutoSurg 日志分析自检",
      "",
      `- 生成时间：${new Date().toISOString()}`,
      `- 扩展版本：${this.version}`,
      `- VS Code：${vscode.version} · ${process.platform}`,
      `- 面板已打开：${!!this.panel} · 可见：${this.panel?.visible ? "yes" : "no"}`,
      `- 页面握手(boot)：${this.pageReady ? "yes" : "no —— 面板脚本没跑到最后一行"}`,
      `- 探针回报：${this.probeMarks.length ? this.probeMarks.join(", ") : "无 —— 内联脚本根本没执行（CSP/nonce 问题）"}`,
      `  - head 有、main 无 ⇒ 面板脚本在中途抛错；两者都无 ⇒ 内联脚本被拦`,
      `- 宿主→页面已发(最近)：${this.sentLog.join(", ") || "无"}`,
      `- 页面→宿主已收(最近)：${this.recvLog.join(", ") || "无"}`,
      `- cspSource：${this.panel?.webview.cspSource ?? "(面板未创建)"}`,
      `- logDir：${dir || "(空)"}`,
      `  - 存在且是目录：${dir ? `${fs.existsSync(dir) && fs.statSync(dir).isDirectory()}` : "n/a"}`,
      `  - events/ 存在：${eventsExists}${eventsExists ? `（${count(eventsDir)} 个条目）` : ""}`,
      `  - crashes/ 条目：${dir ? count(path.join(dir, "crashes")) : "n/a"}`,
      `  - 推导目录的 events/：${(() => {
        const derived = this.deps.resolveDir();
        return derived ? `${derived}/events → ${fs.existsSync(path.join(derived, "events"))}` : "(推不出)";
      })()}`,
      `  - 设置目录的 events/：${dir ? `${eventsDir} → ${eventsExists}` : "(未设置)"}`,
      `  - resolveDir() 推导：${this.deps.resolveDir() ?? "(推不出)"}`,
      `- webui：${(() => { try { const w = this.deps.webui(); return `${w.host}:${w.port}`; } catch (e) { return `抛出 ${String(e)}`; } })()}（只影响活性徽标）`,
      `- 生效目录键：${scanSettingsKey(this.settings)}`,
      `- 目录来源：${this.settings.dirVia}（候选 ${this.lastCandidates.length} 个：${this.lastCandidates.slice(0, 4).map((c) => c.dir).join(" , ") || "无"}）`,
      `- 目录覆盖说明：${this.settings.dirNote || "（无：设置值就是实际使用的目录）"}`,
      `- 配置监听：onDidChangeConfiguration 已注册（每轮刷新还会重读设置）`,
      `- 工作区文件夹：${
        vscode.workspace.workspaceFolders?.length
          ? vscode.workspace.workspaceFolders.map((f) => f.uri.fsPath).join(", ")
          : "（没有打开文件夹 —— 这种情况下 .vscode/settings.json 不会生效）"
      }`,
      `- autosurg.logDir 各作用域的实际值：${(() => {
        const insp = vscode.workspace.getConfiguration("autosurg").inspect<string>("logDir");
        const parts: string[] = [];
        if (insp?.workspaceFolderValue) parts.push(`workspaceFolder=${insp.workspaceFolderValue}`);
        if (insp?.workspaceValue) parts.push(`workspace=${insp.workspaceValue}`);
        if (insp?.globalValue) parts.push(`user=${insp.globalValue}`);
        if (insp?.defaultValue) parts.push(`default=${JSON.stringify(insp.defaultValue)}`);
        return parts.join(" ; ") || "任何作用域里都没有值";
      })()}`,
      `- 面板生效目录：${dir ? `${dir}（events/ ${eventsExists ? "有" : "没有"}）` : "（空 → 面板什么都不扫，run 下拉必然为空）"}`,
      `- 扫描到的 run：${
        this.lastResult
          ? `${this.lastResult.runs.length} 个 [${this.lastResult.runs.map((r) => r.key).join(", ")}]，选中 ${this.lastResult.run.key || "-"}`
          : "尚无成功扫描"
      }`,
      `- 设置：windowMb=${cfg.get("logAnalysis.windowMb")} refreshMs=${cfg.get("logAnalysis.refreshMs")} alertOnCrash=${cfg.get("logAnalysis.alertOnCrash")}`,
      `- 扫描：firstScanDone=${this.firstScanDone} 进行中=${this.scanning} 排队=${this.scanQueued} 上次耗时=${this.lastScanMs}ms`,
      cov
        ? `- 覆盖：已读 ${cov.scanned} / 实读 ${cov.covered} / 估算 ${cov.totalEstimate} / 解析失败 ${cov.parseErrors}${cov.estimated ? "（估算口径）" : ""}`
        : "- 覆盖：尚无成功扫描",
      `- run：key=${this.runKey ?? "-"} 候选数=${this.lastResult?.runs.length ?? 0} 未锚定=${this.lastResult?.unanchored ? "yes" : "no"}`,
      `- 活性：${this.liveness ? `${this.liveness.reachable ? "可达" : "不可达"} crash_count=${this.liveness.crashCount ?? "-"}` : "未探测"}`,
      `- 当前视图=${this.activeView} 过滤=${JSON.stringify(this.tableFilter)} 偏移=${this.tableOffset}`,
      `- 宿主错误（最近）：${[...this.reportedErrors].slice(-5).join(" | ") || "无"}`,
      "",
      "本文件只含配置与计数，不含任何日志正文。要恢复面板显示：命令面板 → `AutoSurg: 日志分析自检` 旁另有 `AutoSurg: 设置日志目录`（不经面板直接改配置）。",
      "",
    ];
    lines.push("## 工作区里带 events/main-*.jsonl 的目录");
    lines.push("");
    try {
      const found = await Promise.race([
        vscode.workspace.findFiles("**/events/main-*-g0.jsonl", "**/node_modules/**", 12),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 6000)),
      ]);
      if (!found) {
        lines.push("- 搜索超时（工作区太大）。请直接确认包含 `events/` 的那一层目录。");
      } else if (!found.length) {
        lines.push("- 一个 `events/main-{pid}-g0.jsonl` 都没找到：日志不在当前工作区里，或 logDir 指的是别处。");
      } else {
        const dirs = new Set<string>();
        for (const uri of found) {
          dirs.add(path.dirname(path.dirname(uri.fsPath)));
        }
        for (const d of dirs) {
          lines.push(`- ${d}${d === dir ? "  ← 面板正在用这个" : ""}`);
        }
        lines.push("");
        lines.push("`autosurg.logDir` 应填上面其中之一（面板读的是 `<该目录>/events`）。");
      }
    } catch (error) {
      lines.push(`- 搜索失败：${String(error)}`);
    }
    lines.push("");
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: lines.join("\n"),
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** Palette entry that configures the directory without touching the panel. */
  async setLogDirFromPalette(): Promise<void> {
    await this.logDirDialog();
  }

  dispose(): void {
    this.stopTimer();
    this.stopProbe();
    clearTimeout(this.configTimer);
    for (const d of this.disposables) {
      d.dispose();
    }
    this.panel?.dispose();
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function sanitizeOverrides(raw: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    const num = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(num) && num > 0) {
      out[key] = num;
    }
  }
  return out;
}

function parseFrame(value: number | string | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
}

function normalizeFilter(filter: TableFilter): TableFilter {
  return {
    text: typeof filter.text === "string" && filter.text.trim() !== "" ? filter.text : undefined,
    regex: filter.regex === true,
    levels: filter.levels && filter.levels.length > 0 ? filter.levels : undefined,
    modules: filter.modules && filter.modules.length > 0 ? filter.modules : undefined,
    contextCrashId:
      typeof filter.contextCrashId === "string" && filter.contextCrashId !== ""
        ? filter.contextCrashId
        : undefined,
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

type WebviewFetch = (
  url: string,
  init?: unknown,
) => Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>;

/** Same shape as the private helper in `monitorPanel.ts` (kept independent). */
function fetchJson(
  host: string,
  port: number,
  urlPath: string,
): Promise<Record<string, unknown> | undefined> {
  const fetchFn = (
    globalThis as { fetch?: WebviewFetch }
  ).fetch;
  const signalApi = (globalThis as { AbortSignal?: { timeout?: (ms: number) => unknown } }).AbortSignal;
  if (!fetchFn) {
    return Promise.resolve(undefined);
  }
  return fetchFn(`http://${host}:${port}${urlPath}`, {
    signal: signalApi?.timeout ? signalApi.timeout(1500) : undefined,
  })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined);
}

async function spawnZip(folder: string, zipPath: string): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const child = spawn("zip", ["-r", "-q", zipPath, path.basename(folder)], {
        cwd: path.dirname(folder),
      });
      child.on("error", () => done(false));
      child.on("close", (code) => done(code === 0));
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
          done(false);
        }
      }, 15000);
    } catch {
      done(false);
    }
  });
}

export function createLogAnalysisPanel(
  context: vscode.ExtensionContext,
  deps: LogAnalysisDeps,
): LogAnalysisPanel {
  return new LogAnalysisPanel(context, deps);
}
