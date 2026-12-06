import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import { LineCounter, parseDocument } from "yaml";
import { registerTensorView } from "./tensorView";
import { registerPlyView } from "./plyView";
import { LogStreamPanel } from "./logStream";
import { EventTimeline, type SystemEvent } from "./eventTimeline";
import { discoverActions, DummyDebugSessions } from "./dummyDebug";
import { MonitorPanel } from "./monitorPanel";
import { locateActionHandler } from "./actionLocate";
import {
  computePackageFromConfig,
  controlPortFromConfig,
  loadAutosurgConfig,
} from "./configLoad";
import {
  DebugBoard,
  DebugWatches,
  readPause,
} from "./debugBoard";
import { formatAttachSessionName } from "./debugNames";
import {
  collectPythonFiles,
  framesInText,
  resolveFailureFrame,
  textFromTail,
} from "./failureFrame";
import { PYTHON_TYPES } from "./tensorView";
import { createLogAnalysisPanel } from "./logAnalysis";
import {
  hotAttach,
  pollUntilReady,
  type ControlTargetKind,
  type HotAttachOutcome,
} from "./attachCore";
import {
  classifyControlError,
  classifyControlReply,
  formatDiagnosticsBundle,
  formatFailureLine,
  type AttachAttemptRecord,
  type ClassifiedFailure,
  type DiagnosticsHeader,
} from "./attachDiagnostics";

type JsonMap = Record<string, unknown>;

interface ModuleConfig extends JsonMap {
  kind?: string;
  enabled?: boolean;
  python?: string;
  conda_env?: string;
  path_preset?: string;
  depends_on?: string[];
  env?: Record<string, string>;
  client_port?: number;
  /** Compute source override (ADR-0005 workspaces). */
  module_path?: string;
  load_balance?: string;
  replicas?: number;
  max_replicas?: number;
  auto_restart?: boolean;
  stop_timeout?: number;
}

interface AutoSurgConfig {
  modules: Record<string, ModuleConfig>;
  orchestrators: Record<string, JsonMap>;
  pathPresets: Record<string, string[]>;
}

/** One entry of `list`'s `replicas[]` (supervisor `_compute_replica_status_list`). */
interface ReplicaItem {
  name: string;
  index: number;
  alive?: boolean;
  pid?: number | null;
  generation?: number | null;
  last_crash_id?: string | null;
}

interface RuntimeItem {
  name: string;
  kind: string;
  type: string;
  enabled?: boolean;
  running?: boolean;
  restarting?: boolean;
  restartable?: boolean;
  ready?: boolean;
  replica_count?: number;
  /** Orchestrators only: the name shown in the WebUI / service route table. */
  display_name?: string;
  service?: string;
  /** ``tcp://`` / ``ipc://`` front address of a compute or gateway. */
  addr?: string;
  auto_restart?: boolean;
  replicas?: ReplicaItem[];
  max_replicas?: number;
  load_balance?: string;
  scalable?: boolean;
}

interface ControlOptions {
  force?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  debugPort?: number;
  debugHost?: string;
  /** Routes the name through --compute / --orchestrator / --module. */
  targetKind?: ControlTargetKind;
  replica?: string;
  tail?: number;
  level?: string;
  requestId?: string;
  limit?: number;
  crashId?: string;
  /** ``scale`` replica count (webui REST path, kept here for symmetry). */
  replicas?: number;
}

type NodeKind =
  | "category"
  | "module"
  | "compute"
  | "orchestrator"
  /** One LB replica (`stereo#0`); only exists while the service is listed. */
  | "replica";

class AutoSurgNode extends vscode.TreeItem {
  baseDescription = "";
  constructor(
    readonly nodeKind: NodeKind,
    readonly name: string,
    readonly config?: ModuleConfig | JsonMap,
    readonly runtime?: RuntimeItem,
    readonly children: AutoSurgNode[] = [],
    readonly replica?: ReplicaItem,
    /** YAML module a replica belongs to (`stereo#1` -> `stereo`). */
    readonly service?: string,
  ) {
    super(
      name,
      nodeKind === "category" ||
        (nodeKind === "compute" && (runtime?.replicas?.length ?? 0) > 0)
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None,
    );
    // Stable ids keep a pause refresh from collapsing the tree.
    this.id =
      nodeKind === "replica"
        ? `replica:${service ?? ""}:${name}`
        : `${nodeKind}:${name}`;

    if (nodeKind === "category") {
      this.contextValue = "autosurg.category";
      return;
    }

    if (nodeKind === "replica") {
      // A replica row is a debug target. Hot-Attach addresses `stereo#1`;
      // lifecycle and log browsing stay in the system console.
      this.contextValue = "autosurg.replica";
      const alive = replica?.alive === true;
      this.iconPath = new vscode.ThemeIcon(
        alive ? "debug-start" : "circle-outline",
        alive ? new vscode.ThemeColor("testing.iconPassed") : undefined,
      );
      const details = [alive ? `pid ${replica?.pid ?? "?"}` : "stopped"];
      if (replica?.generation !== undefined && replica.generation !== null) {
        details.push(`gen ${replica.generation}`);
      }
      this.baseDescription = details.join(" · ");
      this.description = this.baseDescription;
      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown(`**${name}**\n\n`);
      tooltip.appendMarkdown(`Service: \`${service ?? "-"}\`\n\n`);
      if (replica?.pid) {
        tooltip.appendMarkdown(`PID: \`${replica.pid}\`\n\n`);
      }
      if (replica?.last_crash_id) {
        tooltip.appendMarkdown(
          `Last crash: \`${replica.last_crash_id}\`. **Debug Latest Failure** opens that frame.\n\n`,
        );
      }
      tooltip.appendMarkdown(
        "Hot-Attach goes through the service LB, so it lands on an idle replica. Clone for debug when the breakpoint must hit this process.\n",
      );
      this.tooltip = tooltip;
      return;
    }

    const isRestartable = runtime?.restartable !== false;
    this.contextValue = `autosurg.${nodeKind}.${isRestartable ? "ok" : "locked"}`;
    const isRunning = runtime?.running === true;
    const isRestarting = runtime?.restarting === true;
    this.iconPath = new vscode.ThemeIcon(
      isRestarting ? "sync~spin" : isRunning ? "debug-start" : "circle-outline",
      isRunning ? new vscode.ThemeColor("testing.iconPassed") : undefined,
    );

    const details: string[] = [];
    if (isRestarting) {
      details.push("restarting");
    } else {
      details.push(isRunning ? "running" : "stopped");
    }
    this.baseDescription = details.join(" · ");
    this.description = this.baseDescription;
    this.tooltip = buildTooltip(name, nodeKind, config, runtime);
  }
}

function buildTooltip(
  name: string,
  nodeKind: NodeKind,
  config?: ModuleConfig | JsonMap,
  runtime?: RuntimeItem,
): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown(`**${name}**\n\n`);
  tooltip.appendMarkdown(`Type: \`${nodeKind}\`\n\n`);
  if (config && "python" in config && config.python) {
    tooltip.appendMarkdown(`Python: \`${String(config.python)}\`\n\n`);
  }
  if (config && "conda_env" in config && config.conda_env) {
    tooltip.appendMarkdown(`Conda: \`${String(config.conda_env)}\`\n\n`);
  }
  if (config && "path_preset" in config && config.path_preset) {
    tooltip.appendMarkdown(`Path preset: \`${String(config.path_preset)}\`\n\n`);
  }
  const debugPort =
    config && "env" in config
      ? (config as ModuleConfig).env?.AUTOSURG_DEBUG_PORT
      : undefined;
  if (debugPort) {
    tooltip.appendMarkdown(`Debug port: \`${debugPort}\`\n\n`);
  }
  if (runtime) {
    tooltip.appendMarkdown(
      `Runtime: \`${runtime.running ? "running" : "stopped"}\`\n\n`,
    );
  }
  if (runtime?.display_name && runtime.display_name !== name) {
    tooltip.appendMarkdown(`Service: \`${runtime.display_name}\`\n\n`);
  }
  for (const replica of runtime?.replicas ?? []) {
    tooltip.appendMarkdown(
      `- \`${replica.name}\`: ${replica.alive ? `pid ${replica.pid ?? "?"}` : "stopped"}${
        replica.last_crash_id ? ` (last crash \`${replica.last_crash_id}\`)` : ""
      }\n`,
    );
  }
  return tooltip;
}

class AutoSurgTreeProvider implements vscode.TreeDataProvider<AutoSurgNode> {
  private readonly changed = new vscode.EventEmitter<AutoSurgNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private config: AutoSurgConfig = emptyConfig();
  private runtime = new Map<string, RuntimeItem>();

  constructor(
    readonly configPath: string,
    private readonly control: ControlClient,
  ) {}

  async refresh(): Promise<void> {
    this.config = await loadConfig(this.configPath);
    try {
      const response = await this.control.request("list");
      const items = Array.isArray(response.items) ? response.items : [];
      this.runtime = new Map(
        items
          .filter(isRuntimeItem)
          .map((item) => [item.name, item]),
      );
    } catch {
      this.runtime.clear();
    }
    this.changed.fire(undefined);
  }

  /** Last lifecycle event note ("crashed 12s ago"), injected on activate. */
  timeline: { noteFor(name: string): string | undefined } | undefined;
  /** Standalone dummy workers, injected on activate (endpoint badge). */
  dummy: { badgeFor(name: string): string | undefined } | undefined;
  /** Attach / pause marks, injected on activate. */
  debug: DebugBoard | undefined;

  /** Repaint descriptions after a debugger stop, without re-reading modules.yaml. */
  touch(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(element: AutoSurgNode): vscode.TreeItem {
    if (element.nodeKind !== "category") {
      const note =
        element.nodeKind === "compute" || element.nodeKind === "module"
          ? this.timeline?.noteFor(element.name)
          : undefined;
      // A standalone dummy worker is invisible to ControlPlane, so the row is
      // the only place its endpoint is visible.
      const dummy =
        element.nodeKind === "compute" ? this.dummy?.badgeFor(element.name) : undefined;
      const attached = this.debug?.labelFor(element);
      const description = [element.baseDescription, attached, dummy, note]
        .filter(Boolean)
        .join(" · ");
      if (element.description !== description) {
        element.description = description;
      }
      if (this.debug?.isPaused(element)) {
        element.iconPath = new vscode.ThemeIcon("debug-stackframe");
      }
    }
    return element;
  }

  getChildren(element?: AutoSurgNode): AutoSurgNode[] {
    if (element?.nodeKind === "category") {
      return element.children;
    }
    if (element?.nodeKind === "compute") {
      // Replica rows come from the ControlPlane, not the yaml: the desired
      // count and the live count disagree all the time after a crash.
      return (element.runtime?.replicas ?? []).map(
        (replica) =>
          new AutoSurgNode(
            "replica",
            replica.name,
            element.config,
            element.runtime,
            [],
            replica,
            element.name,
          ),
      );
    }
    if (element) {
      return [];
    }

    const computes: AutoSurgNode[] = [];
    for (const [name, config] of Object.entries(this.config.modules)) {
      if ((config.kind ?? "compute") !== "compute") {
        continue;
      }
      computes.push(
        new AutoSurgNode("compute", name, config, this.runtime.get(name)),
      );
    }

    const orchestrators = Object.entries(this.config.orchestrators).map(
      ([name, config]) =>
        new AutoSurgNode(
          "orchestrator",
          name,
          config,
          this.runtime.get(name),
        ),
    );

    return [
      new AutoSurgNode("category", "Compute", undefined, undefined, computes),
      new AutoSurgNode(
        "category",
        "Orchestrators",
        undefined,
        undefined,
        orchestrators,
      ),
    ];
  }

  async pickDebuggable(
    kinds?: NodeKind[],
  ): Promise<AutoSurgNode | undefined> {
    const allowed = kinds ?? ["compute", "orchestrator"];
    const candidates = this.getChildren()
      .flatMap((category) => category.children)
      .filter((node) => allowed.includes(node.nodeKind));
    const selected = await vscode.window.showQuickPick(
      candidates.map((node) => ({
        label: node.name,
        description: node.nodeKind,
        node,
      })),
      { placeHolder: "Select an AutoSurg module to debug" },
    );
    return selected?.node;
  }

  runtimeFor(name: string): RuntimeItem | undefined {
    return this.runtime.get(name);
  }

  computeNodes(): AutoSurgNode[] {
    const computeCategory = this.getChildren().find(
      (node) => node.name === "Compute",
    );
    return (computeCategory?.children ?? []).filter(
      (node) =>
        (node.config as ModuleConfig | undefined)?.enabled !== false ||
        node.runtime?.running === true,
    );
  }
}

class ControlClient {
  readonly systemDir: string;
  private readonly scriptPath: string;

  constructor(
    private readonly configPath: string,
    private readonly port: number,
  ) {
    this.systemDir = path.dirname(path.dirname(configPath));
    this.scriptPath = path.join(
      this.systemDir,
      "dbg_tools",
      "control_client.py",
    );
  }

  request(
    action: string,
    module?: string,
    options?: ControlOptions,
  ): Promise<JsonMap> {
    return new Promise((resolve, reject) => {
      const process = this.spawn(action, module, options);
      let stdout = "";
      let stderr = "";
      process.stdout.on("data", (data) => {
        stdout += String(data);
      });
      process.stderr.on("data", (data) => {
        stderr += String(data);
      });
      process.on("error", reject);
      process.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || stdout.trim() || `Exit code ${code}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as JsonMap);
        } catch {
          reject(new Error(`Invalid ControlPlane response: ${stdout}`));
        }
      });
    });
  }

  spawn(
    action: string,
    module?: string,
    options?: ControlOptions,
  ): childProcess.ChildProcessWithoutNullStreams {
    const settings = vscode.workspace.getConfiguration("autosurg");
    const python = settings.get<string>("controlPython", "python3");
    const host = settings.get<string>("controlHost", "localhost");
    const args = [
      this.scriptPath,
      "--host",
      host,
      "--port",
      String(this.port),
      "--timeout-ms",
      String(options?.timeoutMs ?? 10000),
      action,
      "--json",
    ];
    if (module) {
      // The flag *is* the routing decision: --compute resolves a worker (or a
      // replica key such as stereo#0), --orchestrator an in-process
      // orchestrator, --module a gateway/ingress. Sending a compute name as
      // --module can silently reach main.py instead (name collision with an
      // orchestrator display_name), which the ControlPlane reports as success.
      args.push(
        options?.targetKind === "compute"
          ? "--compute"
          : options?.targetKind === "orchestrator"
            ? "--orchestrator"
            : "--module",
        module,
      );
    }
    if (options?.force) {
      args.push("--force");
    }
    if (options?.debugPort !== undefined) {
      args.push("--debug-port", String(options.debugPort));
    }
    if (options?.debugHost) {
      args.push("--debug-host", options.debugHost);
    }
    if (options?.replica) {
      args.push("--replica", options.replica);
    }
    if (options?.tail !== undefined) {
      args.push("--tail", String(options.tail));
    }
    if (options?.level) {
      args.push("--level", options.level);
    }
    if (options?.requestId) {
      args.push("--request-id", options.requestId);
    }
    if (options?.limit !== undefined) {
      args.push("--limit", String(options.limit));
    }
    if (options?.crashId) {
      args.push("--crash-id", options.crashId);
    }
    for (const [key, value] of Object.entries(options?.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    return childProcess.spawn(python, args, {
      cwd: this.systemDir,
      env: { ...process.env, AUTOSURG_MODULES_CONFIG: this.configPath },
    });
  }
}

class ConfigurationDiagnostics {
  private readonly collection =
    vscode.languages.createDiagnosticCollection("autosurg");

  constructor(
    private readonly configPath: string,
    /** ``system/`` dir: the framework validator runs with this as cwd. */
    private readonly systemDir: string,
  ) {}

  dispose(): void {
    this.collection.dispose();
  }

  async validate(showResult = false): Promise<void> {
    const uri = vscode.Uri.file(this.configPath);
    let text: string;
    try {
      text = await fs.promises.readFile(this.configPath, "utf8");
    } catch (error) {
      this.collection.set(uri, [
        new vscode.Diagnostic(
          new vscode.Range(0, 0, 0, 1),
          `Cannot read modules.yaml: ${String(error)}`,
          vscode.DiagnosticSeverity.Error,
        ),
      ]);
      return;
    }

    const diagnostics: vscode.Diagnostic[] = [];
    const lineCounter = new LineCounter();
    const document = parseDocument(text, {
      lineCounter,
      uniqueKeys: true,
    });

    for (const error of document.errors) {
      const start = lineCounter.linePos(error.pos[0]);
      const end = lineCounter.linePos(error.pos[1] ?? error.pos[0] + 1);
      diagnostics.push(
        new vscode.Diagnostic(
          new vscode.Range(
            start.line - 1,
            start.col - 1,
            end.line - 1,
            end.col - 1,
          ),
          error.message,
          vscode.DiagnosticSeverity.Error,
        ),
      );
    }

    if (document.errors.length === 0) {
      const raw = (document.toJS() ?? {}) as JsonMap;
      addSemanticDiagnostics(raw, diagnostics);
      // The framework's own validator runs last: it owns the schema, so its
      // verdict beats anything this extension could hard-code about field names,
      // and it degrades to an Information note when it cannot run at all.
      diagnostics.push(
        ...dropDuplicates(
          diagnostics,
          await runFrameworkValidator(this.configPath, this.systemDir, text),
        ),
      );
    }

    this.collection.set(uri, diagnostics);
    if (showResult) {
      if (diagnostics.length === 0) {
        void vscode.window.showInformationMessage(
          "AutoSurg configuration is valid.",
        );
      } else {
        void vscode.window.showWarningMessage(
          `AutoSurg found ${diagnostics.length} configuration issue(s).`,
        );
        await vscode.window.showTextDocument(uri);
      }
    }
  }
}

function addSemanticDiagnostics(
  raw: JsonMap,
  diagnostics: vscode.Diagnostic[],
): void {
  const modules = asRecord<ModuleConfig>(raw.modules);
  const presets = asRecord<string[]>(raw.path_presets);
  const range = new vscode.Range(0, 0, 0, 1);

  for (const [name, config] of Object.entries(modules)) {
    const kind = config.kind ?? "compute";
    if (!["ingress", "compute", "gateway"].includes(kind)) {
      diagnostics.push(
        new vscode.Diagnostic(
          range,
          `Module '${name}' has invalid kind '${kind}'.`,
          vscode.DiagnosticSeverity.Error,
        ),
      );
    }
    for (const dependency of config.depends_on ?? []) {
      if (!(dependency in modules)) {
        diagnostics.push(
          new vscode.Diagnostic(
            range,
            `Module '${name}' depends on unknown module '${dependency}'.`,
            vscode.DiagnosticSeverity.Error,
          ),
        );
      }
    }
    if (config.path_preset && !(config.path_preset in presets)) {
      diagnostics.push(
        new vscode.Diagnostic(
          range,
          `Module '${name}' uses unknown path preset '${config.path_preset}'.`,
          vscode.DiagnosticSeverity.Error,
        ),
      );
    }
  }
}

/**
 * Run the framework's config validator
 * (``python -m autosurg.runtime.module_registry --config <path>``).
 *
 * Why not just keep the checks above: the registry validates the field-name
 * allowlists, ``workspace:`` packages, shared_memory shapes, replica and
 * load-balance combinations, orchestrator ``requires`` wiring and external port
 * clashes. Mirroring that in TypeScript means the extension keeps saying
 * "configuration is valid" the week the schema grows a field, which is worse
 * than saying nothing. A missing interpreter or missing dependency is reported
 * as Information - an environment fact, not a config error.
 */
async function runFrameworkValidator(
  configPath: string,
  systemDir: string,
  text: string,
): Promise<vscode.Diagnostic[]> {
  const settings = vscode.workspace.getConfiguration("autosurg");
  if (!settings.get<boolean>("validateWithFramework", true)) {
    return [];
  }
  const python = settings.get<string>("controlPython", "python3");
  return new Promise((resolve) => {
    let child: childProcess.ChildProcessWithoutNullStreams;
    try {
      child = childProcess.spawn(
        python,
        ["-m", "autosurg.runtime.module_registry", "--config", configPath, "-q"],
        {
          cwd: systemDir,
          env: {
            ...process.env,
            AUTOSURG_MODULES_CONFIG: configPath,
            PYTHONPATH: [systemDir, process.env.PYTHONPATH ?? ""]
              .filter(Boolean)
              .join(path.delimiter),
          },
        },
      );
    } catch (error) {
      resolve([validatorNote(`AutoSurg validator could not start: ${String(error)}`)]);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += String(data);
    });
    child.stderr.on("data", (data) => {
      stderr += String(data);
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve([validatorNote("AutoSurg validator timed out; local checks only.")]);
    }, 20000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve([
        validatorNote(
          `AutoSurg validator did not run (${String(error)}); set autosurg.controlPython to the interpreter main.py uses.`,
        ),
      ]);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve([]);
        return;
      }
      if (code === 1) {
        resolve(parseValidatorReport(text, stderr));
        return;
      }
      const detail = (stderr || stdout)
        .trim()
        .split("\n")
        .filter((line) => line.trim())
        .slice(-1)[0];
      resolve([
        validatorNote(
          `AutoSurg validator could not read the config${detail ? `: ${detail}` : ""}. Local checks only.`,
        ),
      ]);
    });
  });
}

function validatorNote(message: string): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(0, 0, 0, 1),
    message,
    vscode.DiagnosticSeverity.Information,
  );
  diagnostic.source = "autosurg validator";
  return diagnostic;
}

/**
 * Turn the validator's ``  - <message>`` lines into diagnostics. The report
 * carries no line numbers, so each message is anchored to the yaml line that
 * defines a name it quotes - which is the line the user has to edit anyway.
 */
function parseValidatorReport(
  text: string,
  stderr: string,
): vscode.Diagnostic[] {
  const lines = text.split("\n");
  const diagnostics: vscode.Diagnostic[] = [];
  for (const raw of stderr.split("\n")) {
    const message = raw.trim().replace(/^-\s*/, "");
    if (!message || message.startsWith("CONFIG ")) {
      continue;
    }
    const diagnostic = new vscode.Diagnostic(
      anchorValidatorMessage(lines, message),
      `modules.yaml: ${message}`,
      vscode.DiagnosticSeverity.Error,
    );
    diagnostic.source = "autosurg validator";
    diagnostics.push(diagnostic);
  }
  if (diagnostics.length === 0 && stderr.trim()) {
    diagnostics.push(
      new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1),
        `modules.yaml is invalid: ${stderr
          .trim()
          .split("\n")
          .slice(0, 4)
          .join(" | ")}`,
        vscode.DiagnosticSeverity.Error,
      ),
    );
  }
  return diagnostics;
}

function anchorValidatorMessage(
  lines: string[],
  message: string,
): vscode.Range {
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = [...message.matchAll(/['"]([^'"]+)['"]/g)].map(
    (match) => match[1],
  );
  for (const name of names) {
    const asKey = lines.findIndex((line) =>
      new RegExp(`^\\s*${escape(name)}\\s*:`).test(line),
    );
    if (asKey >= 0) {
      return new vscode.Range(asKey, 0, asKey, lines[asKey].length || 1);
    }
  }
  for (const name of names) {
    const anywhere = lines.findIndex((line) => line.includes(name));
    if (anywhere >= 0) {
      return new vscode.Range(anywhere, 0, anywhere, lines[anywhere].length || 1);
    }
  }
  return new vscode.Range(0, 0, 0, 1);
}

/** The registry repeats the depends_on / kind findings the local pass anchors. */
function dropDuplicates(
  existing: vscode.Diagnostic[],
  incoming: vscode.Diagnostic[],
): vscode.Diagnostic[] {
  const seen = new Set(
    existing.map((diagnostic) => normalizeMessage(diagnostic.message)),
  );
  return incoming.filter(
    (diagnostic) => !seen.has(normalizeMessage(diagnostic.message)),
  );
}

function normalizeMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/^modules\.yaml:\s*/, "")
    .replace(/[^a-z0-9_]+/g, " ")
    .trim();
}

type ComputeDebugMode = "hot" | "restart";

const activeDebugStarts = new Set<string>();
const reservedDebugPorts = new Set<number>();
/** Set once in activate; used by the diagnostics bundle. */
let currentConfigPath: string | undefined;
let extensionVersion = "unknown";
// DebugSession.id -> session.name. Keyed by the platform-assigned session id
// so add/remove stay consistent even if two sessions share a name; session
// names are labels we choose, not platform-contractual identifiers.
const activeDebugSessions = new Map<string, string>();

const ORCHESTRATOR_ATTACH_PREFIX = "AutoSurg: orchestrator (";

function isMainProcessDebugSession(name: string): boolean {
  return (
    name === "AutoSurg: Full System" ||
    name.startsWith(ORCHESTRATOR_ATTACH_PREFIX)
  );
}

function isMainProcessAttached(): boolean {
  return [...activeDebugSessions.values()].some(isMainProcessDebugSession);
}

async function debugNode(
  node: AutoSurgNode | undefined,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
  configPath: string,
  mode: ComputeDebugMode | "orchestrator" = "orchestrator",
): Promise<boolean> {
  const kinds: NodeKind[] =
    mode === "orchestrator"
      ? ["orchestrator"]
      : mode === "hot"
        ? ["compute", "orchestrator"]
        : ["compute"];
  const target = node ?? (await provider.pickDebuggable(kinds));
  if (!target) {
    // The user cancelled the picker; that is not a failure.
    return true;
  }

  if (activeDebugStarts.has(target.name)) {
    void vscode.window.showInformationMessage(
      `${target.name} is already waiting for a debugger.`,
    );
    return true;
  }

  activeDebugStarts.add(target.name);
  try {
    return await debugTarget(target, provider, control, configPath, mode);
  } finally {
    activeDebugStarts.delete(target.name);
  }
}

async function debugTarget(
  target: AutoSurgNode,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
  configPath: string,
  mode: ComputeDebugMode | "orchestrator",
): Promise<boolean> {
  if (target.nodeKind === "orchestrator") {
    if (mode === "restart") {
      void vscode.window.showErrorMessage(
        "Restart-Attach applies to Compute modules only.",
      );
      return false;
    }
    if (mode === "hot") {
      return await hotAttachTarget(target, provider, control);
    }
    if (provider.runtimeFor(target.name)?.running) {
      void vscode.window.showWarningMessage(
        `${target.name} is already running. Use Hot-Attach to debug the live main.py process without restarting.`,
      );
      return true;
    }
    const launched = await vscode.debug.startDebugging(undefined, {
      name: `AutoSurg: ${target.name}`,
      type: "debugpy",
      request: "launch",
      program: path.join(control.systemDir, "main.py"),
      cwd: control.systemDir,
      env: {
        AUTOSURG_MODULES_CONFIG: configPath,
      },
      console: "integratedTerminal",
      justMyCode: false,
    });
    if (!launched) {
      void vscode.window.showErrorMessage(
        `Unable to launch main.py for ${target.name}. Check that the Python debugger extension is installed.`,
      );
    }
    return launched;
  }

  if (target.nodeKind === "replica") {
    if (mode === "restart") {
      void vscode.window.showErrorMessage(
        "Restart-Attach targets a Compute module; use it on the parent row to restart every replica.",
      );
      return false;
    }
    return await hotAttachTarget(target, provider, control);
  }

  if (target.nodeKind !== "compute") {
    return true;
  }

  const alreadyAttached = [...activeDebugSessions.values()].some((name) =>
    name.startsWith(`AutoSurg: ${target.name} (`),
  );
  if (alreadyAttached) {
    void vscode.window.showInformationMessage(
      `${target.name} is already attached to a debugger.`,
    );
    return true;
  }

  if (mode === "hot") {
    return await hotAttachTarget(target, provider, control);
  }
  return await restartAttachCompute(target, provider, control);
}

async function hotAttachTarget(
  target: AutoSurgNode,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
): Promise<boolean> {
  const isOrchestrator = target.nodeKind === "orchestrator";
  // A replica row addresses `stereo#1`; the ControlPlane resolves the service
  // and routes the RPC through the service LB, so "which replica" is best
  // effort unless the service runs a single replica. Saying so beats a silent
  // breakpoint in the sibling process.
  const module =
    target.nodeKind === "replica" ? target.replica?.name ?? target.name : target.name;
  const kind: ControlTargetKind = isOrchestrator ? "orchestrator" : "compute";
  if (isOrchestrator && isMainProcessAttached()) {
    void vscode.window.showInformationMessage(
      "The orchestrator process is already attached. All orchestrators share main.py, so breakpoints in any of them will hit this session.",
    );
    return true;
  }

  const outcome = await hotAttach(
    control,
    { module, isOrchestrator, kind },
    {
      attach: (host, port, _attachedModule, pid) =>
        attachComputeDebugger(
          isOrchestrator ? "orchestrator" : module,
          host,
          port,
          pid,
        ),
      waitUntilReady: async (module, timeoutMs) => {
        const ready = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Waiting for ${module} to finish restarting`,
            cancellable: false,
          },
          () => pollUntilReady(control, module, timeoutMs, undefined, undefined, kind),
        );
        if (!ready) {
          throw new Error(`Timed out waiting for ${module} to become ready`);
        }
      },
    },
  );

  attachJournal.record("hot", outcome);
  if (outcome.kind === "failed") {
    await reportAttachFailure(outcome);
    return false;
  }
  if (outcome.kind === "under-debugger") {
    void vscode.window.showInformationMessage(
      "main.py is already running under a debugger. Breakpoints in orchestrators will hit that session.",
    );
    return true;
  }

  const kept = isOrchestrator
    ? "all orchestrators share this process"
    : "process state kept";
  void vscode.window.showInformationMessage(
    outcome.kind === "already-listening"
      ? `AutoSurg attached to ${module} on ${outcome.host}:${outcome.port} (already listening).`
      : `AutoSurg hot-attached to ${module} on ${outcome.host}:${outcome.port} (${kept}).`,
  );
  setTimeout(() => void provider.refresh(), 1000);
  return true;
}

/**
 * Mirror of `CONVENTIONAL_DEBUG_PORTS` in `autosurg/infra/debugpy_runtime.py`
 * (and `.vscode/launch.json`). Restart-Attach asks the supervisor to bind that
 * exact port, so an attach configured by hand and one started from the tree land
 * on the same endpoint; replica `n` of a service uses base+n, matching the
 * `conventional_debug_port(name, replica_index)` helper on the system side.
 */
const CONVENTIONAL_DEBUG_PORTS: Record<string, number> = {
  qwenhl: 5678,
  ll: 5679,
  tracker: 5680,
  ikpt: 5681,
  stereo: 5682,
  calib: 5683,
  // Every orchestrator shares main.py, so one listener covers them all.
  orchestrator: 5684,
};

/**
 * Debug port to ask the supervisor for: the module's own `env:
 * AUTOSURG_DEBUG_PORT` wins (that is what its launch.json entry expects), then
 * the conventional port, then the configured base. `findAvailablePort` walks
 * forward when the preferred port is busy, so this never fails on a clash - it
 * just reports a different endpoint in the result message.
 */
async function pickDebugPort(
  target: AutoSurgNode,
  replicaIndex = 0,
): Promise<number> {
  const settings = vscode.workspace.getConfiguration("autosurg");
  const declared = Number(
    (target.config as ModuleConfig | undefined)?.env?.AUTOSURG_DEBUG_PORT,
  );
  const conventional = CONVENTIONAL_DEBUG_PORTS[target.name];
  const preferred =
    Number.isInteger(declared) && declared > 0
      ? declared
      : settings.get<boolean>("preferConventionalDebugPorts", true) &&
          conventional !== undefined
        ? conventional + replicaIndex
        : settings.get<number>("debugPortBase", 5678);
  return findAvailablePort(preferred);
}

async function restartAttachCompute(
  target: AutoSurgNode,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
): Promise<boolean> {
  const startedAt = Date.now();
  const liveStatus = await control.request("status", target.name, {
    targetKind: "compute",
  });
  const isRunning =
    liveStatus.alive === true || liveStatus.restarting === true;
  // Port allocation has to live inside the guarded region: it can fail, and a
  // rejection outside the try would leave the command with an unhandled error
  // instead of a journalled, attributed failure.
  let port: number;
  try {
    port = await pickDebugPort(target);
    reservedDebugPorts.add(port);
  } catch (error) {
    const failure = classifyControlError(error);
    attachJournal.push(failureRecord("restart", target.name, failure, startedAt));
    await reportClassifiedFailure(target.name, failure);
    return false;
  }

  try {
    const action = isRunning ? "restart" : "start";
    const result = await control.request(action, target.name, {
      force: true,
      timeoutMs: 70000,
      targetKind: "compute",
      env: {
        AUTOSURG_DEBUG_PORT: String(port),
      },
    });
    if (result.status === "error") {
      const failure = classifyControlReply(result);
      attachJournal.push(
        failureRecord("restart", target.name, failure, startedAt, port),
      );
      await reportClassifiedFailure(target.name, failure);
      return false;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Waiting for ${target.name} to become ready`,
        cancellable: false,
      },
      () => waitForModuleReady(control, target.name, 70_000, "compute"),
    );

    const readyStatus = await control
      .request("status", target.name, {
        targetKind: "compute",
        timeoutMs: 3000,
      })
      .catch(() => ({}));
    await attachComputeDebugger(
      target.name,
      "localhost",
      port,
      pidFromStatus(readyStatus),
    );
    attachJournal.push({
      at: new Date().toISOString(),
      action: "restart",
      module: target.name,
      outcome: "ok",
      endpoint: `localhost:${port}`,
      ms: Date.now() - startedAt,
    });
    void vscode.window.showInformationMessage(
      `AutoSurg restart-attached ${target.name} on localhost:${port} (process was restarted).`,
    );
    setTimeout(() => void provider.refresh(), 1000);
    return true;
  } catch (error) {
    const failure = classifyControlError(error);
    attachJournal.push(
        failureRecord("restart", target.name, failure, startedAt, port),
      );
    await reportClassifiedFailure(target.name, failure);
    return false;
  } finally {
    reservedDebugPorts.delete(port);
  }
}

function failureRecord(
  action: "restart",
  module: string,
  failure: ClassifiedFailure,
  startedAt: number,
  port?: number,
): AttachAttemptRecord {
  return {
    at: new Date().toISOString(),
    action,
    module,
    outcome: "failed",
    cause: failure.cause,
    detail: failure.detail,
    // No port until one was actually allocated - a record must not claim an
    // endpoint this attempt never had.
    endpoint: port === undefined ? undefined : `localhost:${port}`,
    ms: Date.now() - startedAt,
  };
}

/**
 * Folder for attach-attempt logs. Empty (default) keeps them in the
 * extension's global storage; a configured path makes them easy to drop into
 * a shared folder when a colleague reports a problem.
 */
function diagnosticsFolder(context: vscode.ExtensionContext): string {
  const configured = vscode.workspace
    .getConfiguration("autosurg")
    .get<string>("diagnosticsFolder", "")
    .trim();
  if (!configured) {
    return "";
  }
  if (path.isAbsolute(configured)) {
    return configured;
  }
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return root
    ? path.join(root, configured)
    : path.join(context.extensionPath, configured);
}

/**
 * Attach attempts of this window session, newest first, plus one JSONL line
 * per attempt under the extension's global storage folder. Failures must be
 * explicable from the bundle alone so the author is not a human strace.
 */
class AttachJournal {
  private readonly attempts: AttachAttemptRecord[] = [];
  private file: string | undefined;
  private queue: Promise<void> = Promise.resolve();
  private writesSinceTrim = 0;

  setFile(file: string): void {
    this.file = file;
    void fs.promises.mkdir(path.dirname(file), { recursive: true });
  }

  record(
    action: AttachAttemptRecord["action"],
    outcome: HotAttachOutcome,
  ): void {
    this.push({
      at: new Date().toISOString(),
      action,
      module: outcome.module,
      outcome: outcome.kind === "failed" ? "failed" : "ok",
      cause: outcome.failure?.cause,
      detail: outcome.failure?.detail,
      endpoint:
        outcome.port && outcome.port > 0
          ? `${outcome.host ?? "localhost"}:${outcome.port}`
          : undefined,
      workerPid: outcome.workerPid,
      already: outcome.kind === "already-listening" ? true : undefined,
      ms: outcome.ms,
    });
  }

  push(record: AttachAttemptRecord): void {
    this.attempts.unshift(record);
    if (this.attempts.length > 40) {
      this.attempts.length = 40;
    }
    if (!this.file) {
      return;
    }
    const file = this.file;
    const line = `${JSON.stringify(record)}\n`;
    this.writesSinceTrim += 1;
    this.queue = this.queue.then(async () => {
      try {
        await fs.promises.appendFile(file, line, "utf8");
        // Rewriting a 2000-line file on every attempt is pointless churn; the
        // cap only has to hold approximately.
        if (this.writesSinceTrim >= 25) {
          this.writesSinceTrim = 0;
          await trimToLines(file, 2000);
        }
      } catch {
        // Diagnostics must never break a debug session.
      }
    });
  }

  recent(limit = 12): AttachAttemptRecord[] {
    return this.attempts.slice(0, limit);
  }

  logFile(): string | undefined {
    return this.file;
  }
}

const attachJournal = new AttachJournal();

async function trimToLines(file: string, maxLines: number): Promise<void> {
  const text = await fs.promises.readFile(file, "utf8");
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length <= maxLines) {
    return;
  }
  await fs.promises.writeFile(
    file,
    `${lines.slice(-maxLines).join("\n")}\n`,
    "utf8",
  );
}

function diagnosticsHeader(configPath: string): DiagnosticsHeader {
  const settings = vscode.workspace.getConfiguration("autosurg");
  return {
    extensionVersion,
    vscodeVersion: vscode.version,
    platform: process.platform,
    configPath,
    controlHost: settings.get<string>("controlHost", "localhost"),
    controlPort: configPath ? readControlPort(configPath) : 0,
    controlPython: settings.get<string>("controlPython", "python3"),
    debugPortBase: settings.get<number>("debugPortBase", 5678),
    activeSessions: [...activeDebugSessions.values()],
    reservedPorts: [...reservedDebugPorts],
  };
}

async function copyText(text: string): Promise<boolean> {
  try {
    await vscode.env.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Last attach attempts as pasteable text, including the log path. */
async function buildDiagnosticsBundle(configPath: string): Promise<string> {
  let fromFile: string[] = [];
  const file = attachJournal.logFile();
  if (file) {
    try {
      const text = await fs.promises.readFile(file, "utf8");
      fromFile = text
        .split("\n")
        .filter((line) => line.trim())
        .slice(-40)
        .reverse();
    } catch {
      fromFile = [];
    }
  }
  const inMemory = formatDiagnosticsBundle(
    diagnosticsHeader(configPath),
    attachJournal.recent(12),
  );
  if (fromFile.length === 0) {
    return `${inMemory}\nlog: ${file ?? "not available"}`;
  }
  // Earlier window sessions are only in the file, so keep them verbatim.
  return `${inMemory}\nlog: ${file}\nolder attempts (raw JSONL):\n${fromFile.join(
    "\n",
  )}`;
}

/**
 * Attach failures surface as advice plus a copy button. The stack trace is
 * gone on purpose: the journal already keeps the raw reply.
 */
async function reportAttachFailure(outcome: HotAttachOutcome): Promise<void> {
  const failure = outcome.failure;
  if (!failure) {
    return;
  }
  await reportClassifiedFailure(outcome.module, failure);
}

/** One presentation path for every attach failure, hot or restart. */
async function reportClassifiedFailure(
  module: string,
  failure: ClassifiedFailure,
): Promise<void> {
  const picked = await vscode.window.showErrorMessage(
    formatFailureLine(module, failure),
    "Copy Diagnostics",
    "Open Config",
  );
  if (picked === "Copy Diagnostics") {
    const bundle = await buildDiagnosticsBundle(
      currentConfigPath ?? "(no modules.yaml found)",
    );
    if (await copyText(bundle)) {
      void vscode.window.showInformationMessage(
        "Attach diagnostics copied - paste it to whoever is debugging this.",
      );
    } else {
      void vscode.window.showWarningMessage(bundle);
    }
  } else if (picked === "Open Config") {
    await vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "@ext:autosurg.autosurg-debug",
    );
  }
}

async function showAttachDiagnostics(): Promise<void> {
  const bundle = await buildDiagnosticsBundle(
    currentConfigPath ?? "(no modules.yaml found)",
  );
  if (await copyText(bundle)) {
    void vscode.window.showInformationMessage(
      `AutoSurg attach diagnostics copied (${attachJournal.recent(99).length} recent attempt(s)${
        attachJournal.logFile() ? ", plus the on-disk log" : ""
      }).`,
    );
    return;
  }
  const document = await vscode.workspace.openTextDocument({
    language: "log",
    content: bundle,
  });
  await vscode.window.showTextDocument(document, { preview: true });
}

function pidFromStatus(status: JsonMap): number | undefined {
  const direct = Number(status.pid);
  if (Number.isInteger(direct) && direct > 0) {
    return direct;
  }
  const alive = asArray<JsonMap>(status.replicas).filter(
    (replica) => replica.alive === true && Number(replica.pid) > 0,
  );
  return alive.length === 1 ? Number(alive[0].pid) : undefined;
}

async function attachComputeDebugger(
  name: string,
  host: string,
  port: number,
  pid?: number,
): Promise<void> {
  const attached = await vscode.debug.startDebugging(undefined, {
    name: formatAttachSessionName(name, port, pid),
    type: "debugpy",
    request: "attach",
    connect: { host, port },
    justMyCode: false,
  });
  if (!attached) {
    throw new Error(`Unable to attach to ${name} on ${host}:${port}`);
  }
}

async function debugAllComputes(
  provider: AutoSurgTreeProvider,
  control: ControlClient,
  configPath: string,
): Promise<void> {
  if (!(await isControlPlaneOnline(control))) {
    throw new Error("ControlPlane is not running. Start main.py first.");
  }

  await provider.refresh();
  const computes = provider.computeNodes();
  if (computes.length === 0) {
    void vscode.window.showInformationMessage(
      "No enabled Compute modules were found.",
    );
    return;
  }

  const attached: string[] = [];
  const failed: string[] = [];
  for (const compute of computes) {
    const alreadyAttached = [...activeDebugSessions.values()].some((name) =>
      name.startsWith(`AutoSurg: ${compute.name} (`),
    );
    if (alreadyAttached) {
      continue;
    }
    const mode: ComputeDebugMode =
      compute.runtime?.running === true ? "hot" : "restart";
    // Each module reports its own advice, so the summary only tracks names.
    if (await debugNode(compute, provider, control, configPath, mode)) {
      attached.push(compute.name);
    } else {
      failed.push(compute.name);
    }
  }

  if (failed.length > 0) {
    const picked = await vscode.window.showWarningMessage(
      `Attached ${attached.length} Compute module(s); ${failed.length} failed: ${failed.join(", ")}`,
      "Copy Diagnostics",
    );
    if (picked === "Copy Diagnostics") {
      await showAttachDiagnostics();
    }
    return;
  }
  void vscode.window.showInformationMessage(
    `AutoSurg attached ${attached.length} Compute module(s).`,
  );
}

/**
 * Name the AutoSurg instance that already owns the endpoints, from the
 * `instance.json` SystemSupervisor writes into its runtime directory
 * (`/tmp/autosurg/<pid>/`). "main.py is already running" is otherwise a dead
 * end: the user cannot tell a colleague's session from their own orphan, and
 * the orphan is the case where `pkill -f main.py` is the right answer.
 *
 * Empty when main.py runs on another host (the usual setup) - the caller then
 * keeps the generic advice rather than inventing an instance.
 */
function describeRunningInstances(): string[] {
  const base = process.env.AUTOSURG_RUNTIME_DIR
    ? path.dirname(path.resolve(process.env.AUTOSURG_RUNTIME_DIR))
    : "/tmp/autosurg";
  const found: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(base);
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    try {
      process.kill(pid, 0); // signal 0 only checks existence
    } catch {
      continue; // dead pid directory: it holds no ports
    }
    let info: JsonMap = {};
    try {
      info = JSON.parse(
        fs.readFileSync(path.join(base, entry, "instance.json"), "utf8"),
      ) as JsonMap;
    } catch {
      // No bundle from an older system; the pid is still worth reporting.
    }
    found.push(
      `pid ${pid}${info.workspace ? ` in ${String(info.workspace)}` : ""}${
        info.config ? ` (config ${String(info.config)})` : ""
      }`,
    );
  }
  return found;
}

async function debugFullSystem(
  provider: AutoSurgTreeProvider,
  control: ControlClient,
  configPath: string,
): Promise<void> {
  const mainSession = [...activeDebugSessions.values()].includes(
    "AutoSurg: Full System",
  );
  const controlOnline = await isControlPlaneOnline(control);

  if (controlOnline && !mainSession) {
    const others = describeRunningInstances();
    const reason = `main.py is already running${others.length ? ` (${others.join("; ")})` : ""} outside the debugger.`;
    const picked = await vscode.window.showWarningMessage(
      `${reason} Full System has to launch main.py itself - Hot-Attach debugs the running process instead.`,
      "Hot-Attach All Compute",
      "Copy Instance Info",
    );
    if (picked === "Hot-Attach All Compute") {
      return await debugAllComputes(provider, control, configPath);
    }
    if (picked === "Copy Instance Info") {
      await copyText(
        others.length
          ? `Running AutoSurg instance(s): ${others.join("; ")}`
          : `ControlPlane answers on this host but no runtime directory was readable at ${process.env.AUTOSURG_RUNTIME_DIR ?? "/tmp/autosurg"} (main.py likely runs on another host).`,
      );
      return;
    }
    throw new Error(
      `${reason} Stop it first, or use Hot-Attach. A leftover instance can be started around with AUTOSURG_ALLOW_CONCURRENT_INSTANCE=1.`,
    );
  }

  if (!controlOnline) {
    const started = await vscode.debug.startDebugging(undefined, {
      name: "AutoSurg: Full System",
      type: "debugpy",
      request: "launch",
      program: path.join(control.systemDir, "main.py"),
      cwd: control.systemDir,
      env: {
        AUTOSURG_MODULES_CONFIG: configPath,
        AUTOSURG_DEBUG_WAIT: "0",
      },
      console: "integratedTerminal",
      justMyCode: false,
    });
    if (!started) {
      throw new Error("Unable to launch main.py under the debugger.");
    }
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Waiting for the AutoSurg ControlPlane",
      cancellable: false,
    },
    () => waitForControlPlane(control, 120_000),
  );
  await debugAllComputes(provider, control, configPath);
}

interface FailureHint {
  crashId?: string;
  module?: string;
  replica?: string;
}

interface FailureHit {
  file: string;
  line: number;
  module?: string;
  replica?: string;
  summary: string;
}

function workspaceRoots(systemDir: string): string[] {
  const folders =
    vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
  return [...new Set([systemDir, path.dirname(systemDir), ...folders])];
}

function readComputePackage(configPath: string): string {
  return computePackageFromConfig(configPath);
}

function computeSourceFile(
  systemDir: string,
  module: string,
  config: ModuleConfig | undefined,
  computePackage: string,
): string {
  const declared = String(config?.module_path ?? "").trim();
  if (declared.endsWith(".py") || declared.includes("/") || declared.includes("\\")) {
    return path.isAbsolute(declared) ? declared : path.join(systemDir, declared);
  }
  return path.join(systemDir, computePackage, `compute_${module}.py`);
}

async function revealBreakpoint(file: string, line: number): Promise<void> {
  const uri = vscode.Uri.file(file);
  const editor = await vscode.window.showTextDocument(
    await vscode.workspace.openTextDocument(uri),
    { preview: false },
  );
  const position = new vscode.Position(Math.max(0, line - 1), 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(
    new vscode.Range(position, position),
    vscode.TextEditorRevealType.InCenter,
  );
  vscode.debug.addBreakpoints([
    new vscode.SourceBreakpoint(
      new vscode.Location(uri, position),
      true,
    ),
  ]);
}

function findDebugNode(
  provider: AutoSurgTreeProvider,
  module?: string,
  replica?: string,
): AutoSurgNode | undefined {
  const nodes = provider
    .getChildren()
    .flatMap((category) => category.children);
  if (replica && replica.includes("#")) {
    for (const node of nodes) {
      if (node.nodeKind !== "compute") {
        continue;
      }
      const child = provider.getChildren(node).find((row) => row.name === replica);
      if (child) {
        return child;
      }
    }
  }
  if (!module) {
    return undefined;
  }
  return nodes.find(
    (node) =>
      node.name === module &&
      (node.nodeKind === "compute" || node.nodeKind === "orchestrator"),
  );
}

async function locateFailure(
  control: ControlClient,
  roots: string[],
  hint: FailureHint,
): Promise<FailureHit | undefined> {
  const files = collectPythonFiles(roots);
  const resolveText = (text: string): { file: string; line: number } | undefined =>
    resolveFailureFrame(framesInText(text), roots, fs.existsSync, files);

  let crashId = hint.crashId?.trim() ?? "";
  let hinted: JsonMap | undefined;
  if (!crashId) {
    const history = await control.request("crashes", hint.module, {
      limit: 5,
      timeoutMs: 15000,
    });
    if (history.status === "error") {
      throw new Error(String(history.message ?? "crash history failed"));
    }
    hinted = asArray<JsonMap>(history.crashes)[0];
    crashId = String(hinted?.crash_id ?? "");
  }
  if (crashId) {
    const reply = await control.request("crash-get", undefined, {
      crashId,
      timeoutMs: 15000,
    });
    const crash = (reply.status === "error" ? hinted : reply.crash ?? hinted) as
      | JsonMap
      | undefined;
    const text = [
      textFromTail(crash?.stderr_tail),
      textFromTail(crash?.stdout_tail),
    ]
      .filter(Boolean)
      .join("\n");
    const resolved = resolveText(text);
    if (resolved && crash) {
      return {
        ...resolved,
        module: String(crash.module ?? hint.module ?? "") || undefined,
        replica: String(crash.worker_key ?? hint.replica ?? "") || undefined,
        summary: String(crash.reason ?? "crash"),
      };
    }
  }

  const logs = await control.request("logs", hint.module, {
    level: "ERROR,CRITICAL",
    tail: 40,
    timeoutMs: 20000,
    targetKind: hint.module ? "module" : undefined,
    replica: hint.replica,
  });
  if (logs.status === "error") {
    throw new Error(String(logs.message ?? "log query failed"));
  }
  for (const entry of asArray<JsonMap>(logs.entries)) {
    const exception = (entry.exception ?? {}) as JsonMap;
    const text = [
      textFromTail(exception.stack),
      String(exception.value ?? ""),
      String(entry.message ?? ""),
    ].join("\n");
    const resolved = resolveText(text);
    if (!resolved) {
      continue;
    }
    const replica = String(entry.replica ?? hint.replica ?? "");
    return {
      ...resolved,
      module: String(entry.module ?? hint.module ?? "") || undefined,
      replica: replica.includes("#") ? replica : hint.replica,
      summary: String(entry.message ?? exception.value ?? "error").slice(0, 160),
    };
  }
  return undefined;
}

async function debugFailure(
  control: ControlClient,
  provider: AutoSurgTreeProvider,
  hint: FailureHint,
): Promise<void> {
  const hit = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Reading the latest failure",
      cancellable: false,
    },
    () => locateFailure(control, workspaceRoots(control.systemDir), hint),
  );
  if (!hit) {
    void vscode.window.showWarningMessage(
      "No source frame in the latest crash or error log. The system console has the filtered log and the analysis report.",
    );
    return;
  }
  await revealBreakpoint(hit.file, hit.line);
  await provider.refresh();
  const node = findDebugNode(provider, hit.module, hit.replica);
  const restartTarget =
    node?.nodeKind === "compute"
      ? node
      : node?.nodeKind === "replica"
        ? findDebugNode(provider, node.service)
        : undefined;
  const where = `${vscode.workspace.asRelativePath(hit.file)}:${hit.line}`;
  const buttons: string[] = [];
  if (node) {
    buttons.push("Hot-Attach");
  }
  if (restartTarget) {
    buttons.push("Restart-Attach");
  }
  const detail = `Breakpoint at ${where}${hit.summary ? ` — ${hit.summary}` : ""}.`;
  const picked = buttons.length
    ? await vscode.window.showInformationMessage(detail, ...buttons)
    : undefined;
  if (!buttons.length) {
    void vscode.window.showInformationMessage(
      `${detail} No matching debug target is in the tree.`,
    );
    return;
  }
  if (!picked || !node) {
    return;
  }
  await debugNode(
    picked === "Restart-Attach" && restartTarget ? restartTarget : node,
    provider,
    control,
    provider.configPath,
    picked === "Restart-Attach" ? "restart" : "hot",
  );
}

async function breakOnAction(
  node: AutoSurgNode | undefined,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
): Promise<void> {
  let target = node;
  if (!target || (target.nodeKind !== "compute" && target.nodeKind !== "replica")) {
    target = await provider.pickDebuggable(["compute"]);
  }
  if (!target) {
    return;
  }
  const service = target.nodeKind === "replica" ? target.service ?? target.name : target.name;
  const configPath = provider.configPath;
  const systemDir = path.dirname(path.dirname(configPath));
  const computePackage = readComputePackage(configPath);
  const sourceFile = computeSourceFile(
    systemDir,
    service,
    target.config as ModuleConfig | undefined,
    computePackage,
  );
  let source: string;
  try {
    source = await fs.promises.readFile(sourceFile, "utf8");
  } catch {
    void vscode.window.showErrorMessage(
      `Could not read ${sourceFile} to place a breakpoint.`,
    );
    return;
  }
  const actions = await discoverActions(systemDir, service, computePackage);
  const picked = await vscode.window.showQuickPick(
    [
      ...actions.map((action) => ({ label: action })),
      { label: "$(pencil) Other action…", action: "" },
    ],
    { placeHolder: `Break on which ${service} action?` },
  );
  if (!picked) {
    return;
  }
  let action = picked.label.startsWith("$(pencil)") ? "" : picked.label;
  if (!action) {
    action =
      (
        await vscode.window.showInputBox({
          prompt: `Action name in ${path.basename(sourceFile)}`,
          ignoreFocusOut: true,
        })
      )?.trim() ?? "";
  }
  if (!action) {
    return;
  }
  const located = locateActionHandler(source, action);
  if (!located) {
    void vscode.window.showErrorMessage(
      `No _handle_${action} or action == "${action}" in ${path.basename(sourceFile)}.`,
    );
    return;
  }
  await revealBreakpoint(sourceFile, located.line);
  const attach = await vscode.window.showInformationMessage(
    `Breakpoint on ${service}.${action} (${path.basename(sourceFile)}:${located.line}).`,
    "Hot-Attach",
  );
  if (attach === "Hot-Attach") {
    await debugNode(target, provider, control, configPath, "hot");
  }
}

/**
 * A crash is the one event worth interrupting for. The toast names what died,
 * and the button opens the traceback frame and offers Hot-Attach. The console
 * remains the place to read the log.
 */
async function notifyCrash(
  event: SystemEvent,
  control: ControlClient,
  provider: AutoSurgTreeProvider,
  seen: Set<string>,
): Promise<void> {
  const key = event.crashId || `${event.module}:${Math.round(event.ts)}`;
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  const who =
    event.workerKey && event.workerKey !== event.module
      ? `${event.module} (${event.workerKey})`
      : (event.module ?? "module");
  const why = [
    event.reason ?? "crashed",
    event.exitCode !== undefined && event.exitCode !== null
      ? `exit ${String(event.exitCode)}`
      : "",
    event.signalName ?? "",
    event.oom ? "OOM kill detected" : "",
    event.autoRestart === false ? "auto-restart off" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const detail = event.stderrLastLine ? ` Last stderr: ${event.stderrLastLine}` : "";
  const picked = await vscode.window.showWarningMessage(
    `AutoSurg ${who} crashed - ${why}.${detail}`,
    "Debug This Frame",
    "Copy Summary",
  );
  if (picked === "Debug This Frame") {
    await debugFailure(control, provider, {
      crashId: event.crashId,
      module: event.module,
      replica: event.workerKey,
    }).catch((error) =>
      vscode.window.showErrorMessage(
        `AutoSurg could not open the crash frame: ${String(error)}`,
      ),
    );
  } else if (picked === "Copy Summary") {
    await copyText(
      `${who} crashed: ${why}${detail} crash_id=${event.crashId ?? "-"}`,
    );
  }
}

async function isControlPlaneOnline(control: ControlClient): Promise<boolean> {
  try {
    const response = await control.request("ping", undefined, {
      timeoutMs: 1000,
    });
    return response.status === "ok";
  } catch {
    return false;
  }
}

async function waitForControlPlane(
  control: ControlClient,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isControlPlaneOnline(control)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Timed out waiting for the AutoSurg ControlPlane");
}

/**
 * Which control-client flag a node's name has to go through. Compute services
 * and replica keys are compute targets; orchestrators are in-process; anything
 * else (gateway, ingress, LB) is a yaml module.
 */
function lifecycleTargetKind(node: AutoSurgNode): ControlTargetKind {
  if (node.nodeKind === "orchestrator") {
    return "orchestrator";
  }
  return node.nodeKind === "compute" || node.nodeKind === "replica"
    ? "compute"
    : "module";
}

async function runLifecycle(
  action: "start" | "stop" | "restart",
  node: AutoSurgNode | undefined,
  provider: AutoSurgTreeProvider,
  control: ControlClient,
): Promise<void> {
  if (!node || node.nodeKind === "category") {
    void vscode.window.showInformationMessage(
      "Select a module in the AutoSurg view first.",
    );
    return;
  }
  if (node.runtime?.restartable === false) {
    void vscode.window.showWarningMessage(
      `${node.name}: lifecycle actions are disabled (${node.runtime.kind === "ingress" ? "ingress modules cannot be restarted individually — restart the whole system" : "not restartable via ControlPlane"}).`,
    );
    return;
  }
  try {
    const result = await control.request(action, node.name, {
      force: action === "start",
      targetKind: lifecycleTargetKind(node),
    });
    if (result.status === "error") {
      throw new Error(String(result.message ?? "ControlPlane request failed"));
    }
    void vscode.window.showInformationMessage(
      `${node.name}: ${String(result.status ?? action)}`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(String(error));
  } finally {
    setTimeout(() => void provider.refresh(), 500);
  }
}

async function waitForModuleReady(
  control: ControlClient,
  module: string,
  timeoutMs: number,
  targetKind?: ControlTargetKind,
): Promise<void> {
  // One readiness definition for both attach paths.
  if (
    !(await pollUntilReady(
      control,
      module,
      timeoutMs,
      undefined,
      undefined,
      targetKind,
    ))
  ) {
    throw new Error(`Timed out waiting for ${module} to become ready`);
  }
}

/**
 * Crash and log triage.
 *
 * These go through the ControlPlane instead of the log directory on purpose:
 * the usual debugging setup is an IDE on a laptop and ``main.py`` on the GPU
 * box, where ``system/log/`` is not mounted locally. "Why did stereo die a
 * minute ago?" has to be answerable from the tree without a scp round-trip.
 */
function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function firstLine(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    return "";
  }
  const lines = text.split("\n").filter((line) => line.trim());
  return lines[lines.length - 1]?.trim().slice(0, 200) ?? "";
}

function crashSubtitle(crash: JsonMap): string {
  const bits = [
    String(crash.ts ?? ""),
    `pid ${String(crash.pid ?? "?")}`,
    crash.worker_generation !== undefined
      ? `gen ${String(crash.worker_generation)}`
      : "",
    crash.exit_code !== undefined && crash.exit_code !== null
      ? `exit ${String(crash.exit_code)}`
      : "",
    crash.signal_name ? String(crash.signal_name) : "",
    crash.oom ? "OOM" : "",
  ].filter(Boolean);
  return bits.join(" · ");
}

async function showCrashHistory(
  control: ControlClient,
  node?: AutoSurgNode,
): Promise<void> {
  const service = node?.nodeKind === "replica" ? node.service : node?.name;
  const reply = await control.request("crashes", service, {
    limit: 30,
    timeoutMs: 15000,
  });
  const crashes = asArray<JsonMap>(reply.crashes);
  if (reply.status === "error") {
    throw new Error(String(reply.message ?? "crash history failed"));
  }
  if (crashes.length === 0) {
    void vscode.window.showInformationMessage(
      service
        ? `No crash bundles recorded for ${service}.`
        : "No crash bundles recorded by this system.",
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    crashes.map((crash) => ({
      label: `${String(crash.module ?? "?")}${crash.worker_key ? ` (${String(crash.worker_key)})` : ""} — ${String(crash.reason ?? "crashed")}`,
      description: crashSubtitle(crash),
      detail:
        firstLine(crash.stderr_tail) ||
        (crash.last_request
          ? `last request: ${JSON.stringify(crash.last_request)}`
          : undefined),
      crash,
    })),
    { placeHolder: "Open which crash bundle?" },
  );
  if (!picked) {
    return;
  }
  await openCrashBundle(
    control,
    String(picked.crash.crash_id ?? ""),
    picked.crash,
  );
}

/**
 * Render one crash bundle as a readable document. The bundle is JSON on disk,
 * but the fields that answer "why" (reason, exit, oom, stderr tail, last
 * request) are what a reader wants first, so they are lifted into a header.
 */
async function openCrashBundle(
  control: ControlClient,
  crashId: string,
  summary?: JsonMap,
): Promise<void> {
  if (!crashId) {
    void vscode.window.showWarningMessage("This crash entry has no crash_id.");
    return;
  }
  const reply = await control.request("crash-get", undefined, {
    crashId,
    timeoutMs: 15000,
  });
  if (reply.status === "error") {
    throw new Error(String(reply.message ?? `unknown crash_id: ${crashId}`));
  }
  const crash = (reply.crash ?? summary ?? {}) as JsonMap;
  const head = [
    `# AutoSurg crash ${crashId}`,
    "",
    `- module: \`${String(crash.module ?? "?")}\`${crash.worker_key ? ` (worker_key \`${String(crash.worker_key)}\`)` : ""}`,
    `- reason: ${String(crash.reason ?? "?")}`,
    `- ts: ${String(crash.ts ?? "?")}  pid: ${String(crash.pid ?? "?")}  generation: ${String(crash.worker_generation ?? "?")}`,
    `- exit_code: ${String(crash.exit_code ?? "?")}  signal: ${String(crash.signal ?? "?")} ${crash.signal_name ? `(${String(crash.signal_name)})` : ""}  oom: ${String(crash.oom ?? false)}`,
    `- auto_restart: ${String(crash.auto_restart ?? false)}  attempt: ${String(crash.attempt ?? "?")}`,
    crash.last_request
      ? `- last_request: ${JSON.stringify(crash.last_request)}`
      : "",
    crash.stderr_path ? `- stderr: \`${String(crash.stderr_path)}\`` : "",
    "",
    "## stderr (tail)",
    "",
    "```",
    String(crash.stderr_tail ?? "(empty)").trimEnd(),
    "```",
    "",
    "## raw bundle",
    "",
    JSON.stringify(crash, null, 2),
  ].filter((line) => line !== "");
  const document = await vscode.workspace.openTextDocument({
    language: "markdown",
    content: `${head.join("\n")}\n`,
  });
  await vscode.window.showTextDocument(document, { preview: true });

  const stderrPath = String(crash.stderr_path ?? "");
  if (stderrPath && fs.existsSync(stderrPath)) {
    await vscode.window.showTextDocument(
      vscode.Uri.file(stderrPath),
      { preview: true },
    );
  } else if (stderrPath) {
    // Remote main.py: the bundle reached us over the ControlPlane, but the log
    // file lives on that host. Copying the path is the useful fallback.
    void vscode.window.showInformationMessage(
      `Worker stderr lives on the system host: ${stderrPath}`,
      "Copy Path",
    ).then((picked) => {
      if (picked === "Copy Path") {
        void copyText(stderrPath);
      }
    });
  }
}

/** Ask the running system for structured log entries (no local log dir needed). */
async function showModuleLogs(
  control: ControlClient,
  provider: AutoSurgTreeProvider | undefined,
  node?: AutoSurgNode,
  moduleName?: string,
): Promise<void> {
  let target = node?.nodeKind === "category" ? undefined : node;
  if (!target && !moduleName) {
    if (!provider) {
      return;
    }
    target = await provider.pickDebuggable([
      "compute",
      "orchestrator",
      "module",
    ]);
  }
  if (!target && !moduleName) {
    return;
  }
  const levels = await vscode.window.showQuickPick(
    [
      { label: "Everything", value: "" },
      { label: "ERROR and above", value: "ERROR,CRITICAL" },
      { label: "WARNING and above", value: "WARNING,ERROR,CRITICAL" },
      { label: "DEBUG and above", value: "DEBUG,INFO,WARNING,ERROR,CRITICAL" },
    ],
    { placeHolder: "Which log levels?" },
  );
  if (!levels) {
    return;
  }
  const requestId = await vscode.window.showInputBox({
    prompt: "Optional request_id filter (empty = all requests)",
    ignoreFocusOut: true,
  });
  const module =
    moduleName ??
    (target!.nodeKind === "replica"
      ? target!.service ?? target!.name
      : target!.name);
  const reply = await control.request("logs", module, {
    targetKind: target ? lifecycleTargetKind(target) : "module",
    level: levels.value || undefined,
    requestId: requestId?.trim() || undefined,
    replica:
      target?.nodeKind === "replica" ? target.replica?.name : undefined,
    tail: 500,
    timeoutMs: 20000,
  });
  if (reply.status === "error") {
    throw new Error(String(reply.message ?? "log query failed"));
  }
  const entries = asArray<JsonMap>(reply.entries).reverse();
  const body = entries
    .map(
      (entry) =>
        `${String(entry.ts ?? "")} ${String(entry.level ?? "").padEnd(7)} ${String(entry.module ?? entry.replica ?? "")} ${String(entry.event ?? "")} rid=${String(entry.request_id ?? "-")} ${String(entry.message ?? "")}`.trimEnd(),
    )
    .join("\n");
  const header = `# ${module} — ${entries.length} entry(ies)${reply.truncated ? " (truncated)" : ""}\n# levels=${levels.value || "all"} request_id=${requestId?.trim() || "all"}\n\n`;
  const document = await vscode.workspace.openTextDocument({
    language: "log",
    content: `${header}${body}\n`,
  });
  await vscode.window.showTextDocument(document, { preview: true });
}

/**
 * POST to the system's WebUI (:control_port-8), which exposes the replica
 * actions ``control_client.py`` does not (clone / scale / remove_replica).
 */
function webuiPost(
  host: string,
  port: number,
  apiPath: string,
  body: JsonMap,
): Promise<JsonMap> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request(
      {
        host,
        port,
        path: apiPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
        timeout: 60000,
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(text) as JsonMap);
          } catch {
            reject(
              new Error(
                `WebUI ${apiPath} replied ${String(response.statusCode)}: ${text.slice(0, 200)}`,
              ),
            );
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("WebUI request timed out"));
    });
    request.on("error", reject);
    request.end(payload);
  });
}

/**
 * Replica management for LB-backed computes: clone one extra replica to debug
 * while traffic keeps flowing, scale the service, or stop one replica. Only
 * meaningful while the system runs, hence the webui rather than the yaml.
 */
async function replicaAction(
  action: "clone" | "scale" | "stop",
  node: AutoSurgNode | undefined,
  provider: AutoSurgTreeProvider,
  configPath: string,
): Promise<void> {
  const target =
    node?.nodeKind === "compute"
      ? node
      : node?.nodeKind === "replica"
        ? provider
            .computeNodes()
            .find((candidate) => candidate.name === node.service)
        : undefined;
  if (!target) {
    void vscode.window.showInformationMessage(
      "Pick a Compute module (or one of its replicas) in the AutoSurg view first.",
    );
    return;
  }
  if (action !== "stop" && target.runtime?.scalable === false) {
    void vscode.window.showWarningMessage(
      `${target.name} uses load_balance: none, so it cannot be cloned or scaled — restart it instead.`,
    );
    return;
  }
  const settings = vscode.workspace.getConfiguration("autosurg");
  const host = settings.get<string>("controlHost", "localhost");
  const override = settings.get<number>("webuiPort", 0);
  const port =
    override > 0 ? override : Math.max(1, readControlPort(configPath) - 8);

  let apiPath = `/api/modules/${encodeURIComponent(target.name)}/`;
  const body: JsonMap = {};
  if (action === "scale") {
    const max = target.runtime?.max_replicas ?? 4;
    const answer = await vscode.window.showInputBox({
      prompt: `Replicas to keep running for ${target.name} (max_replicas: ${max})`,
      value: String(target.runtime?.replica_count ?? 1),
      validateInput: (value) =>
        /^\d+$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= max
          ? undefined
          : `Enter a number between 1 and ${max}`,
    });
    if (!answer) {
      return;
    }
    body.replicas = Number(answer);
    apiPath += "scale";
  } else if (action === "stop") {
    const replica = node?.replica?.name ?? "";
    const confirmed = await vscode.window.showWarningMessage(
      `Stop ${replica}? The LB stops routing to it; a crashed replica is not resurrected by itself.`,
      "Stop Replica",
    );
    if (confirmed !== "Stop Replica") {
      return;
    }
    apiPath += `replicas/${encodeURIComponent(replica)}/stop`;
  } else {
    apiPath += "clone";
  }

  const reply = await webuiPost(host, port, apiPath, body);
  if (reply.status === "error") {
    throw new Error(String(reply.message ?? `${action} failed`));
  }
  void vscode.window.showInformationMessage(
    `${target.name}: ${action} ${JSON.stringify(reply).slice(0, 160)}`,
  );
  setTimeout(() => void provider.refresh(), 1200);
}

function findAvailablePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number): void => {
      if (port > 65535) {
        reject(new Error("No debug port is available."));
        return;
      }
      const server = net.createServer();
      server.unref();
      server.once("error", () => tryPort(port + 1));
      server.listen(port, "127.0.0.1", () => {
        server.close(() => {
          if (reservedDebugPorts.has(port)) {
            tryPort(port + 1);
          } else {
            resolve(port);
          }
        });
      });
    };
    tryPort(start);
  });
}

async function loadConfig(configPath: string): Promise<AutoSurgConfig> {
  const loaded = loadAutosurgConfig(configPath);
  return {
    modules: loaded.modules as Record<string, ModuleConfig>,
    orchestrators: loaded.orchestrators,
    pathPresets: loaded.pathPresets,
  };
}

function emptyConfig(): AutoSurgConfig {
  return { modules: {}, orchestrators: {}, pathPresets: {} };
}

function asRecord<T>(value: unknown): Record<string, T> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};
}

function isRuntimeItem(value: unknown): value is RuntimeItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Partial<RuntimeItem>;
  return typeof item.name === "string" && typeof item.kind === "string";
}

async function resolveConfigPath(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    return undefined;
  }

  const configured = vscode.workspace
    .getConfiguration("autosurg")
    .get<string>("configPath", "")
    .trim();
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.join(folders[0].uri.fsPath, configured);
  }

  const candidates = [
    path.join(folders[0].uri.fsPath, "config", "modules.yaml"),
    path.join(folders[0].uri.fsPath, "system", "config", "modules.yaml"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const discovered = await vscode.workspace.findFiles(
    "**/system/config/modules.yaml",
    "**/node_modules/**",
    1,
  );
  return discovered[0]?.fsPath;
}

function readControlPort(configPath: string): number {
  return controlPortFromConfig(configPath);
}

function refreshDummyContext(sessions: DummyDebugSessions): void {
  void vscode.commands.executeCommand(
    "setContext",
    "autosurg.dummyRunning",
    sessions.active().length > 0,
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  registerTensorView(context);
  registerPlyView(context);
  // Registered before the `modules.yaml` early return below: reading the logs
  // of a system that is stopped (or whose config is gone) is the primary
  // scenario for the log-analysis panel, and a missing config must not remove
  // the entry point (ADR-0001).
  const logAnalysisPanel = createLogAnalysisPanel(context, {
    resolveDir: () =>
      currentConfigPath
        ? path.resolve(path.dirname(currentConfigPath), "..", "log")
        : undefined,
    webui: () => {
      const settings = vscode.workspace.getConfiguration("autosurg");
      const host = settings.get<string>("controlHost", "localhost");
      const override = settings.get<number>("webuiPort", 0);
      if (override > 0) {
        return { host, port: override };
      }
      return {
        host,
        port: currentConfigPath
          ? Math.max(1, readControlPort(currentConfigPath) - 8)
          : 0,
      };
    },
  });
  context.subscriptions.push(
    logAnalysisPanel,
    vscode.commands.registerCommand("autosurg.analyzeLogs", () =>
      logAnalysisPanel.show(),
    ),
    // Both of these bypass the webview entirely: if the panel's page script is
    // dead, the user can still configure the directory and read host truth.
    vscode.commands.registerCommand("autosurg.logAnalysis.setLogDir", () =>
      logAnalysisPanel.setLogDirFromPalette(),
    ),
    vscode.commands.registerCommand("autosurg.logAnalysis.selfCheck", () =>
      logAnalysisPanel.writeDiagnosticReport(),
    ),
  );
  extensionVersion = String(
    context.extension?.packageJSON?.version ?? "unknown",
  );
  attachJournal.setFile(
    diagnosticsFolder(context)
      ? path.join(diagnosticsFolder(context)!, "attach-attempts.jsonl")
      : vscode.Uri.joinPath(
          context.globalStorageUri,
          "attach-attempts.jsonl",
        ).fsPath,
  );

  const configPath = await resolveConfigPath();
  if (!configPath) {
    void vscode.window.showWarningMessage(
      "AutoSurg could not find system/config/modules.yaml.",
    );
    return;
  }
  currentConfigPath = configPath;

  const control = new ControlClient(configPath, readControlPort(configPath));
  const provider = new AutoSurgTreeProvider(configPath, control);
  const debugBoard = new DebugBoard();
  const debugWatches = new DebugWatches(context);
  provider.debug = debugBoard;
  context.subscriptions.push(
    debugBoard,
    debugWatches,
    debugBoard.onDidChange(() => provider.touch()),
  );
  let monitorSink: MonitorPanel | undefined;
  const timeline = new EventTimeline();
  // One notification per crash id: the relay can deliver the same event twice
  // across a restart, and a doubled alert on the same death is how people start
  // ignoring alerts.
  const alertedCrashes = new Set<string>();
  timeline.onEvent = (event) => {
    provider.refresh();
    monitorSink?.handleEvent(event);
    if (event.event === "module:crashed") {
      void notifyCrash(event, control, provider, alertedCrashes).catch((error) =>
        console.error("AutoSurg crash notification failed", error),
      );
    }
  };
  provider.timeline = timeline;
  timeline.start(
    vscode.workspace
      .getConfiguration("autosurg")
      .get<string>("controlPython", "python3"),
    vscode.Uri.joinPath(
      context.extensionUri,
      "resources",
      "event_relay.py",
    ).fsPath,
  );
  const diagnostics = new ConfigurationDiagnostics(
    configPath,
    path.dirname(path.dirname(configPath)),
  );
  const debugApi = vscode.debug as typeof vscode.debug & {
    activeDebugSessions?: readonly vscode.DebugSession[];
  };
  for (const session of debugApi.activeDebugSessions ?? [
    ...(debugApi.activeDebugSession ? [debugApi.activeDebugSession] : []),
  ]) {
    activeDebugSessions.set(session.id, session.name);
    debugBoard.noteSession(session);
  }
  const webuiOverride = vscode.workspace
    .getConfiguration("autosurg")
    .get<number>("webuiPort", 0);
  const webuiPort =
    webuiOverride > 0
      ? webuiOverride
      : Math.max(1, readControlPort(configPath) - 8);
  const logStreamPanel = new LogStreamPanel(context.extensionUri);
  const monitorPanel = new MonitorPanel(context, () => {
    const settings = vscode.workspace.getConfiguration("autosurg");
    const override = settings.get<number>("webuiPort", 0);
    return {
      host: settings.get<string>("controlHost", "localhost"),
      port:
        override > 0 ? override : Math.max(1, readControlPort(configPath) - 8),
    };
  });
  monitorSink = monitorPanel;

  // Standalone ``--dummy-shm`` debugging. Needs no ControlPlane: the extension
  // launches workers/run_compute_worker.py itself under debugpy.
  const dummySessions = new DummyDebugSessions(context, configPath);
  provider.dummy = dummySessions;
  void vscode.commands.executeCommand("setContext", "autosurg.dummyRunning", false);

  const dummyCommand =
    (label: string, run: (node?: AutoSurgNode) => Promise<unknown>) =>
    async (node?: AutoSurgNode): Promise<void> => {
      try {
        await run(node);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `AutoSurg ${label} failed: ${String(error)}`,
        );
      }
      // The dummy badge on the row is the only visible trace of these sessions.
      await provider.refresh();
      refreshDummyContext(dummySessions);
    };

  context.subscriptions.push(
    diagnostics,
    logStreamPanel,
    monitorPanel,
    timeline,
    dummySessions,
    vscode.debug.onDidStartDebugSession((session) => {
      activeDebugSessions.set(session.id, session.name);
      debugBoard.noteSession(session);
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      activeDebugSessions.delete(session.id);
      debugBoard.forgetSession(session.id);
      refreshDummyContext(dummySessions);
    }),
    ...[...PYTHON_TYPES].map((type) =>
      vscode.debug.registerDebugAdapterTrackerFactory(type, {
        createDebugAdapterTracker(session) {
          return {
            onDidSendMessage(message: {
              type?: string;
              event?: string;
              body?: { threadId?: number };
            }) {
              if (message?.type !== "event") {
                return;
              }
              if (message.event === "continued") {
                debugBoard.clearPause(session.id);
                return;
              }
              if (message.event !== "stopped" || typeof message.body?.threadId !== "number") {
                return;
              }
              debugBoard.noteSession(session);
              const threadId = message.body.threadId;
              void readPause(session, threadId)
                .then(async (mark) => {
                  debugBoard.notePause(session.id, mark);
                  if (typeof mark.frameId === "number") {
                    await debugWatches.capture(session, mark.frameId);
                  }
                })
                .catch((error) =>
                  console.error("AutoSurg pause inspect failed", error),
                );
            },
          };
        },
      }),
    ),
    vscode.window.registerTreeDataProvider("autosurg.modules", provider),
    vscode.window.registerTreeDataProvider("autosurg.watches", debugWatches),
    vscode.commands.registerCommand("autosurg.refresh", () => provider.refresh()),
    vscode.commands.registerCommand("autosurg.attachDiagnostics", () =>
      showAttachDiagnostics(),
    ),
    vscode.commands.registerCommand("autosurg.openLogs", () => {
      const host = vscode.workspace
        .getConfiguration("autosurg")
        .get<string>("controlHost", "localhost");
      logStreamPanel.open({ host, port: webuiPort });
    }),
    vscode.commands.registerCommand("autosurg.monitor", () =>
      monitorPanel.show(),
    ),
    vscode.commands.registerCommand("autosurg.watch", () =>
      void debugWatches.promptAdd(),
    ),
    vscode.commands.registerCommand(
      "autosurg.watch.remove",
      (item?: { entry?: { id: number } }) => void debugWatches.remove(item),
    ),
    // Crash / log triage straight from the running system: these work on a
    // remote main.py where system/log/ is not mounted in the IDE.
    vscode.commands.registerCommand(
      "autosurg.crashes",
      (node?: AutoSurgNode) =>
        showCrashHistory(control, node).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg crash history failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand(
      "autosurg.moduleLogs",
      (node?: AutoSurgNode) =>
        showModuleLogs(control, provider, node).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg log query failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand(
      "autosurg.replica.clone",
      (node?: AutoSurgNode) =>
        replicaAction("clone", node, provider, configPath).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg clone failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand(
      "autosurg.replica.scale",
      (node?: AutoSurgNode) =>
        replicaAction("scale", node, provider, configPath).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg scale failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand(
      "autosurg.replica.stop",
      (node?: AutoSurgNode) =>
        replicaAction("stop", node, provider, configPath).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg stop replica failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand("autosurg.validate", () =>
      diagnostics.validate(true),
    ),
    vscode.commands.registerCommand("autosurg.debug", (node?: AutoSurgNode) =>
      debugNode(node, provider, control, configPath, "orchestrator").catch(
        (error) =>
          vscode.window.showErrorMessage(
            `AutoSurg debug failed: ${String(error)}`,
          ),
      ),
    ),
    vscode.commands.registerCommand("autosurg.debugHot", (node?: AutoSurgNode) =>
      debugNode(node, provider, control, configPath, "hot").catch((error) =>
        vscode.window.showErrorMessage(
          `AutoSurg hot-attach failed: ${String(error)}`,
        ),
      ),
    ),
    vscode.commands.registerCommand(
      "autosurg.debugRestart",
      (node?: AutoSurgNode) =>
        debugNode(node, provider, control, configPath, "restart").catch(
          (error) =>
            vscode.window.showErrorMessage(
              `AutoSurg restart-attach failed: ${String(error)}`,
            ),
        ),
    ),
    vscode.commands.registerCommand("autosurg.debugAllComputes", () =>
      debugAllComputes(provider, control, configPath).catch((error) =>
        vscode.window.showErrorMessage(
          `AutoSurg Debug All Compute failed: ${String(error)}`,
        ),
      ),
    ),
    vscode.commands.registerCommand("autosurg.debugFullSystem", () =>
      debugFullSystem(provider, control, configPath).catch((error) =>
        vscode.window.showErrorMessage(
          `AutoSurg Full System debug failed: ${String(error)}`,
        ),
      ),
    ),
    vscode.commands.registerCommand("autosurg.debugLatestFailure", () =>
      debugFailure(control, provider, {}).catch((error) =>
        vscode.window.showErrorMessage(
          `AutoSurg Debug Latest Failure failed: ${String(error)}`,
        ),
      ),
    ),
    vscode.commands.registerCommand(
      "autosurg.breakOnAction",
      (node?: AutoSurgNode) =>
        breakOnAction(node, provider, control).catch((error) =>
          vscode.window.showErrorMessage(
            `AutoSurg Break on Action failed: ${String(error)}`,
          ),
        ),
    ),
    vscode.commands.registerCommand(
      "autosurg.debugDummy",
      dummyCommand("dummy-attach", (node) => dummySessions.start(node?.name)),
    ),
    vscode.commands.registerCommand(
      "autosurg.dummySend",
      dummyCommand("dummy request", (node) => dummySessions.send(node?.name)),
    ),
    vscode.commands.registerCommand(
      "autosurg.dummyStop",
      dummyCommand("dummy stop", (node) => dummySessions.stop(node?.name)),
    ),
    vscode.commands.registerCommand("autosurg.start", (node?: AutoSurgNode) =>
      runLifecycle("start", node, provider, control),
    ),
    vscode.commands.registerCommand("autosurg.stop", (node?: AutoSurgNode) =>
      runLifecycle("stop", node, provider, control),
    ),
    vscode.commands.registerCommand("autosurg.restart", (node?: AutoSurgNode) =>
      runLifecycle("restart", node, provider, control),
    ),
  );

  // modules.yaml is a pointer. Computes live in application.yaml and ingress
  // in system.yaml, so a change to either fragment has to repaint the tree.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(path.dirname(configPath), "*.yaml"),
  );
  const onConfigChange = () => {
    void diagnostics.validate();
    void provider.refresh();
  };
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(onConfigChange),
    watcher.onDidCreate(onConfigChange),
    watcher.onDidDelete(onConfigChange),
  );

  await diagnostics.validate();
  await provider.refresh();
}

export function deactivate(): void {}
