/**
 * Live debug state for the sidebar.
 *
 * Session names carry the module (and replica key), pid, and port so a
 * multi-process attach can be told apart in the call stack list. Pause marks
 * are filled from DAP stop events and shown on the matching tree row.
 */

import * as path from "node:path";
import * as vscode from "vscode";
import {
  debugLabel,
  parseAttachSessionName,
  type LiveDebug,
} from "./debugNames";
import { probeExpression } from "./monitorPanel";
import { PYTHON_TYPES } from "./tensorView";

export type { LiveDebug } from "./debugNames";
export { debugLabel, formatAttachSessionName, parseAttachSessionName } from "./debugNames";

export interface DebugTargetRef {
  nodeKind: string;
  name: string;
}

const DUMMY_NAME = /^AutoSurg: dummy (.+)$/;
const LAUNCH_NAME = /^AutoSurg: (?!dummy )(.+)$/;

const REQUEST_PROBE =
  "__import__('json').dumps({'action': request.get('action'), 'request_id': request.get('request_id')} if isinstance(request, dict) else {})";

interface WatchEntry {
  id: number;
  expression: string;
  sessionId?: string;
  sessionName?: string;
  detail?: string;
  error?: string;
  capturedAt?: number;
}

function isLibraryPath(file: string): boolean {
  const norm = file.replace(/\\/g, "/");
  return /(?:^|\/)(?:site-packages|dist-packages|debugpy|pydevd|_pydevd)(?:\/|$)|\/lib\/python\d|\/Lib\//.test(
    norm,
  );
}

export class DebugBoard implements vscode.Disposable {
  private readonly sessions = new Map<string, LiveDebug>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  dispose(): void {
    this.changed.dispose();
  }

  noteSession(session: vscode.DebugSession): void {
    const described = describeSession(session);
    if (!described) {
      return;
    }
    for (const [id, live] of this.sessions) {
      if (live.module === described.module && id !== session.id) {
        this.sessions.delete(id);
      }
    }
    const previous = this.sessions.get(session.id);
    this.sessions.set(session.id, {
      ...previous,
      ...described,
      sessionId: session.id,
      sessionName: session.name,
    });
    this.changed.fire();
  }

  forgetSession(sessionId: string): void {
    if (this.sessions.delete(sessionId)) {
      this.changed.fire();
    }
  }

  notePause(
    sessionId: string,
    mark: {
      file?: string;
      line?: number;
      frameId?: number;
      action?: string;
      requestId?: string;
    },
  ): void {
    const live = this.sessions.get(sessionId);
    if (!live) {
      return;
    }
    live.pausedFile = mark.file;
    live.pausedLine = mark.line;
    live.frameId = mark.frameId;
    live.action = mark.action || undefined;
    live.requestId = mark.requestId || undefined;
    this.changed.fire();
  }

  clearPause(sessionId: string): void {
    const live = this.sessions.get(sessionId);
    if (!live?.pausedFile && !live?.action) {
      return;
    }
    if (!live) {
      return;
    }
    live.pausedFile = undefined;
    live.pausedLine = undefined;
    live.frameId = undefined;
    live.action = undefined;
    live.requestId = undefined;
    this.changed.fire();
  }

  labelFor(node: DebugTargetRef): string {
    const own = this.match(node);
    if (own) {
      return debugLabel(own);
    }
    if (node.nodeKind === "compute") {
      const child = this.childReplica(node.name);
      return child ? `attached ${child.module}` : "";
    }
    return "";
  }

  isPaused(node: DebugTargetRef): boolean {
    const own = this.match(node);
    return Boolean(own?.pausedFile && own.pausedLine);
  }

  private match(node: DebugTargetRef): LiveDebug | undefined {
    if (node.nodeKind === "orchestrator") {
      return this.main() ?? this.byModule(node.name);
    }
    if (node.nodeKind === "compute" || node.nodeKind === "replica") {
      return this.byModule(node.name);
    }
    return undefined;
  }

  private byModule(name: string): LiveDebug | undefined {
    for (const live of this.sessions.values()) {
      if (live.module === name) {
        return live;
      }
    }
    return undefined;
  }

  private main(): LiveDebug | undefined {
    for (const live of this.sessions.values()) {
      if (live.main) {
        return live;
      }
    }
    return undefined;
  }

  private childReplica(service: string): LiveDebug | undefined {
    const prefix = `${service}#`;
    for (const live of this.sessions.values()) {
      if (live.module.startsWith(prefix)) {
        return live;
      }
    }
    return undefined;
  }
}

function describeSession(
  session: vscode.DebugSession,
): Omit<LiveDebug, "sessionId" | "sessionName"> | undefined {
  const program = String(session.configuration?.program ?? "");
  const launchesMain =
    session.configuration?.request === "launch" &&
    (program.endsWith(`${path.sep}main.py`) || program.endsWith("/main.py"));
  if (
    session.name === "AutoSurg: Full System" ||
    session.name.startsWith("AutoSurg: orchestrator (") ||
    launchesMain
  ) {
    const parsed = parseAttachSessionName(session.name);
    return {
      module: "orchestrator",
      pid: parsed?.pid,
      port: parsed?.port,
      main: true,
    };
  }
  const parsed = parseAttachSessionName(session.name);
  if (parsed) {
    return {
      module: parsed.module,
      pid: parsed.pid,
      port: parsed.port,
      main: parsed.module === "orchestrator",
    };
  }
  const dummy = DUMMY_NAME.exec(session.name);
  if (dummy) {
    return { module: dummy[1], main: false };
  }
  const launch = LAUNCH_NAME.exec(session.name);
  if (launch && !launch[1].includes("(")) {
    return { module: launch[1], main: false };
  }
  return undefined;
}

interface StackFrame {
  id?: number;
  line?: number;
  source?: { path?: string; name?: string };
}

export async function readPause(
  session: vscode.DebugSession,
  threadId: number,
): Promise<{
  file?: string;
  line?: number;
  frameId?: number;
  action?: string;
  requestId?: string;
}> {
  const stack = (await session.customRequest("stackTrace", {
    threadId,
    startFrame: 0,
    levels: 8,
  })) as { stackFrames?: StackFrame[] };
  const frames = stack.stackFrames ?? [];
  const user =
    frames.find((frame) => frame.source?.path && !isLibraryPath(frame.source.path)) ??
    frames[0];
  let action = "";
  let requestId = "";
  for (const frame of frames.slice(0, 6)) {
    if (typeof frame.id !== "number") {
      continue;
    }
    try {
      const response = (await session.customRequest("evaluate", {
        expression: REQUEST_PROBE,
        frameId: frame.id,
        context: "watch",
      })) as { result?: string };
      const parsed = parseJsonResult(String(response.result ?? "")) as {
        action?: unknown;
        request_id?: unknown;
      } | undefined;
      if (parsed && (parsed.action || parsed.request_id)) {
        action = String(parsed.action ?? "");
        requestId = String(parsed.request_id ?? "");
        break;
      }
    } catch {
      // `request` is only in scope inside a handler. Other frames throw.
    }
  }
  return {
    file: user?.source?.path,
    line: typeof user?.line === "number" ? user.line : undefined,
    frameId: typeof user?.id === "number" ? user.id : undefined,
    action,
    requestId,
  };
}

class WatchNode extends vscode.TreeItem {
  constructor(readonly entry: WatchEntry) {
    super(entry.expression, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "autosurg.watch";
    this.id = String(entry.id);
    this.description = entry.error
      ? entry.error
      : entry.detail
        ? entry.detail
        : "captures on pause";
    this.iconPath = new vscode.ThemeIcon(entry.error ? "warning" : "eye");
    const tip = new vscode.MarkdownString();
    tip.appendCodeblock(entry.expression, "python");
    if (entry.sessionName) {
      tip.appendMarkdown(`\n\n${entry.sessionName}`);
    }
    this.tooltip = tip;
  }
}

/**
 * Expressions evaluated when a Python debug session pauses.
 * The monitor dashboard stays available from the command palette; this view
 * is the one the sidebar opens.
 */
export class DebugWatches
  implements vscode.TreeDataProvider<WatchNode>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<WatchNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private entries: WatchEntry[] = [];
  private nextId = 1;

  constructor(private readonly context: vscode.ExtensionContext) {
    const stored = context.workspaceState.get<WatchEntry[]>("autosurg.debugWatches", []);
    this.entries = stored.map((entry) => ({
      id: entry.id,
      expression: entry.expression,
      sessionId: entry.sessionId,
      sessionName: entry.sessionName,
    }));
    this.nextId =
      this.entries.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
  }

  dispose(): void {
    this.changed.dispose();
  }

  getTreeItem(element: WatchNode): vscode.TreeItem {
    return element;
  }

  getChildren(): WatchNode[] {
    return this.entries.map((entry) => new WatchNode(entry));
  }

  async promptAdd(): Promise<void> {
    const sessions = pythonSessions();
    const active = vscode.debug.activeStackItem;
    let sessionId: string | undefined;
    let sessionName: string | undefined;
    if (active && "session" in active && PYTHON_TYPES.has(active.session.type)) {
      sessionId = active.session.id;
      sessionName = active.session.name;
    } else if (sessions.length === 1) {
      sessionId = sessions[0].id;
      sessionName = sessions[0].name;
    } else if (sessions.length > 1) {
      const picked = await vscode.window.showQuickPick(
        sessions.map((session) => ({
          label: session.name,
          description: session.type,
          session,
        })),
        { placeHolder: "Which debug session should capture this watch?" },
      );
      if (!picked) {
        return;
      }
      sessionId = picked.session.id;
      sessionName = picked.session.name;
    }
    const expression = await vscode.window.showInputBox({
      prompt: "Expression captured whenever its debug session pauses",
      placeHolder: "last_depths.mean()",
      ignoreFocusOut: true,
    });
    const trimmed = expression?.trim() ?? "";
    if (!trimmed) {
      return;
    }
    if (
      this.entries.some(
        (entry) => entry.expression === trimmed && entry.sessionId === sessionId,
      )
    ) {
      void vscode.window.showInformationMessage(`Already watched: ${trimmed}`);
      return;
    }
    this.entries.push({
      id: this.nextId++,
      expression: trimmed,
      sessionId,
      sessionName,
    });
    await this.persist();
    this.changed.fire(undefined);
  }

  async remove(item?: { entry?: { id: number } }): Promise<void> {
    const id = item?.entry?.id;
    if (id === undefined) {
      return;
    }
    this.entries = this.entries.filter((entry) => entry.id !== id);
    await this.persist();
    this.changed.fire(undefined);
  }

  async capture(session: vscode.DebugSession, frameId: number): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries) {
      if (entry.sessionId && entry.sessionId !== session.id) {
        continue;
      }
      tasks.push(this.captureOne(entry, session, frameId));
    }
    await Promise.allSettled(tasks);
    this.changed.fire(undefined);
  }

  private async captureOne(
    entry: WatchEntry,
    session: vscode.DebugSession,
    frameId: number,
  ): Promise<void> {
    try {
      const response = (await session.customRequest("evaluate", {
        expression: probeExpression(entry.expression),
        frameId,
        context: "repl",
      })) as { result?: string; message?: string };
      if (!response?.result) {
        throw new Error(response?.message ?? "empty result");
      }
      const parsed = JSON.parse(response.result) as {
        type?: string;
        shape?: number[];
        dtype?: string;
        min?: number;
        max?: number;
        mean?: number;
        text?: string;
      };
      const bits: string[] = [];
      if (parsed.shape) {
        bits.push(`(${parsed.shape.join(", ")})`);
      }
      if (parsed.dtype) {
        bits.push(parsed.dtype);
      }
      if (parsed.type && !parsed.shape) {
        bits.push(parsed.type);
      }
      if (parsed.min !== undefined && parsed.max !== undefined) {
        bits.push(`${fmt(parsed.min)}…${fmt(parsed.max)}`);
      }
      if (parsed.text) {
        bits.push(parsed.text);
      }
      entry.detail = bits.join(" ") || parsed.type || "—";
      entry.error = undefined;
      entry.capturedAt = Date.now();
      entry.sessionId = session.id;
      entry.sessionName = session.name;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.trim() !== "notStopped" && !/\bnotStopped\b/.test(message)) {
        entry.error = message.slice(0, 80);
      }
    }
  }

  private persist(): Thenable<void> {
    return this.context.workspaceState.update(
      "autosurg.debugWatches",
      this.entries.map((entry) => ({
        id: entry.id,
        expression: entry.expression,
        sessionId: entry.sessionId,
        sessionName: entry.sessionName,
      })),
    );
  }
}

function pythonSessions(): vscode.DebugSession[] {
  const debugApi = vscode.debug as typeof vscode.debug & {
    activeDebugSessions?: readonly vscode.DebugSession[];
  };
  const list =
    debugApi.activeDebugSessions ??
    (debugApi.activeDebugSession ? [debugApi.activeDebugSession] : []);
  return list.filter((session) => PYTHON_TYPES.has(session.type));
}

function parseJsonResult(result: string): unknown {
  const trimmed = result.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // debugpy may wrap a string result in Python quotes.
  }
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    try {
      return JSON.parse(trimmed.slice(1, -1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function fmt(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1000 || abs < 0.01)) {
    return value.toExponential(2);
  }
  return String(Math.round(value * 1000) / 1000);
}
