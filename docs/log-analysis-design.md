# AutoSurg 日志分析面板（`autosurg.analyzeLogs`）设计

- 状态：定稿待实现
- 日期：2026-09-05
- 相关：系统侧 `srt-h/system/infra/observability_store.py`、`infra/logging_config.py`、`infra/exit_classifier.py`；插件侧 `src/monitorPanel.ts`、`src/logStream.ts`、`src/eventTimeline.ts`、`src/attachDiagnostics.ts`
- 取舍记录：`docs/adr-0001-log-analysis-local-store.md`

## 1. 背景

系统侧 commit `ebb27e6`（"Add compute observability"）在 `AUTOSURG_LOG_DIR`（默认 `system/log/`）下新增四类产物，并提供 ControlPlane / WebUI 查询面。插件侧现有的 `autosurg.openLogs` 只是把 WebUI 的 `/api/logs/stream` WebSocket 贴进伪终端：它能看，但不能分析。

实际数据形状说明了后者的价值远大于前者（取自 `system/log/` 的一次真实运行）：

| 观测 | 数值 | 含义 |
| --- | --- | --- |
| `events/*.jsonl` 总行数 | 3722 | 单轮运行 |
| 其中 `level=ERROR` | 1842 | 但实际只是**几次**网络抖动 |
| `net CRITICAL 175ms (ema=141ms fn=2)` 之类 | 绝大多数 ERROR | 同一 `logger+function` 刷屏 |
| `compute.request.start/end` + `orch.compute.rpc` | 188 对 | 都带 `duration_ms`，共享 `request_id` ⇒ 可做耗时与瀑布 |
| `ingress_*` 事件的 `request_id` | 全为 `"-"` | 帧驱动路径没有 rid |

关键约束：控制台默认级别是 `CRITICAL`（`logging_config.py` 里为了保护 TUI 的 ANSI 几何），`AUTOSURG_FILE_LOG_LEVEL` 默认 `DEBUG`。也就是说**磁盘文件才是权威调试现场，终端/WebUI 只是薄薄一层**。这决定了下面的全部取舍。

## 2. 数据面（系统侧现状，插件只读）

```
AUTOSURG_LOG_DIR/                     # 默认 system/log/
  events/{process}-{pid}-g{gen}.jsonl[.N]     # 100MB × keep 5
  workers/{worker}-{pid}-g{gen}.{stdout,stderr}.log[.N]   # 50MB × keep 3
  breadcrumbs/{worker}.json                    # 每 worker 最后一态，单文件覆盖
  crashes/{crash_id}.json                      # keep 100
  latest_log.log        # 本次运行（mode="w"）
  all_log.log           # 跨运行 append，rotate 默认 1000MB
  {orch,stereo,tracker}_timing.log             # 纯文本阶段耗时
```

事件 schema（`serialize_log_record`）：`ts, level, event, message, logger, function, line, module, replica, pid, worker_generation, request_id, action` + 出现才写的 `duration_ms, code, stream, crash_id, dropped, worker_key, status, frame_number` + 可选 `exception{type,value,stack}`。ts 为 UTC ISO8601。

事件名当前只有四个：`""`（普通日志）、`compute.request.start`、`compute.request.end`、`orch.compute.rpc`。

crash bundle（`SystemSupervisor._record_worker_crash`）：`crash_id, ts, module, worker_key, replica, kind, pid, worker_generation, auto_restart, stderr_tail(200), stdout_tail(80), stderr_path, stdout_path, last_request(breadcrumb), drop_stats, attempt, oom, oom_kill_at_start, oom_kill_now` + `classify_exit()` 展开的 `kind/exit_code/signal/signal_name/reason`。

**已有查询面（本设计不新增任何端点）**：ControlPlane `logs / crash_history / crash_get / compute_logs`；WebUI `/api/logs/tail`（`tail` 默认 200、硬上限 5000、单次扫描 8MB）、`/api/logs/download`、`/api/modules/{name}/logs`、`/api/crashes[/{id}]`、WS `/api/logs/stream`。面板只额外用 `/api/system`、`/api/modules` 做活性判断。

## 3. 五个决定性选择

1. **UI 载体**：编辑器区独立 `WebviewPanel`（与 Monitor 同范式），不塞进 Monitor，不做侧边栏 TreeView。
2. **数据源**：文件系统为主（`fs` 直读 + `fs.watch`/mtime 轮询），WebUI API 只补活体状态。理由：`tail≤5000` + 扫描 8MB + breadcrumbs/timing 无端点 + 系统停止后仍需复盘。
3. **计算归属**：扫描、解析、聚类、分位数**全部在 TS 侧一套 `logStore` 层**，不引入 Python 聚合端点，避免"文件路径算一套、API 算另一套"的双口径。
4. **时间范围**：按「一次运行」切分，**runKey = `events/main-{pid}-g0.jsonl` 的 pid**，默认最新 run。
5. **远端不可读**：不自动降级。日志目录在扩展主机上不可读时直接红横幅提示设置 `autosurg.logDir` 或改用 remote-SSH。

## 4. 模块划分

```
src/logStore/            # 纯逻辑；仅用 node fs/path，可脱离 vscode 单测
  runs.ts        discoverRuns(): 由 main-{pid}-g0.jsonl 得 runKey、ts 区间、活性
  tailReader.ts  TailReader：每文件 offset 增量 + 截断/轮转检测 + windowMb 窗口
  parseEvents.ts JSONL → Ev[]；坏行计数不静默
  parseTiming.ts *_timing.log → StageSample[]
  cluster.ts     signature 归一化 + burst 折叠
  latency.ts     duration_ms 按 module×action → p50/p90/p95/max + 20 桶直方
  trace.ts       rid → 事件序列；frame↔rid join
  crashes.ts     bundle 读取/排序 + diagnose()（从 attachDiagnostics 抽出共享）
src/logAnalysis.ts       # WebviewPanel：布局、SVG 绘制、消息路由、告警
```

约定：`logStore/*` 不得 `import "vscode"`。所有相对路径由外部注入 `LogSource { dir: string; runKey?: number }`。这是 M1 能纯 node 单测的前提。

## 5. run 发现

1. `glob("events/main-*-g0.jsonl*")` → 文件名解析 pid → 按 `mtime` 排序；下拉列表默认最新。
2. 活性双条件：该 main 文件 `mtime` 距今 < 30s **且** `/api/system` 可达 ⇒ 才启动增量 tail；否则一次性读取（覆盖崩溃循环重启、进程已退出的事后复盘）。
3. run 的 `[minTs, maxTs]` 由该 run 全部文件首扫得出并缓存；worker/LB 文件（`stereo#0-*`、`stereo__lb-*`）按 `pid ∈ run` 或 `ts ∈ 区间` 归入。
4. 找不到 `main-*` 文件（main 未装 sink）→ 黄色横幅「无法确定 run 边界，已按 mtime 最近 windowMb 展示」，**不做 gap 猜测**。原因见 ADR。

## 6. 扫描预算

- 每个 jsonl 首帧读末尾 `min(size, windowMb)`，之后仅按 offset 增量读。
- `size < offset` ⇒ 判定截断/轮转 rename ⇒ 复位 offset 重扫窗口一次，并在状态栏提示。
- 分母永远显式：`覆盖 12.4k / ~68k 条（尾部 32MB，估算）`；解析失败行单独计数展示。
- `all_log.log` 不进解析管线，只提供「在文件中搜索」跳原生编辑器（人工 `rg` 兜底）。
- 刷新：面板 visible 时按 `refreshMs` 增量；hidden 停表（同 `monitorPanel`）。webview 消息按视图分片，事件表首发 ≤ 2000 行 + 虚拟滚动 + 「加载更多」。

## 7. 类型定义（`logStore/types.ts`）

```ts
export interface Ev {
  ts: string;
  level: "TRACE" | "DEBUG" | "INFO" | "SUCCESS" | "WARNING" | "ERROR" | "CRITICAL" | string;
  event: string; message: string;
  logger: string; function: string; line: number;
  module: string; replica: string; worker_key?: string;
  pid: number; worker_generation: number | null;
  request_id: string;              // "-" 表示无 rid，不参与瀑布
  action: string;
  duration_ms?: number; status?: string; frame_number?: number;
  dropped?: number; crash_id?: string; stream?: string;
  exception?: { type: string; value: string; stack: string };
  file: string;                    // 来源文件
}

export interface Run {
  key: number;                     // main pid
  files: string[];
  minTs: string; maxTs: string;
  live: boolean;
  scanned: number; covered: number; totalEstimate: number; // 覆盖/估算
}

export interface ErrorCluster {
  signature: string; level: string;
  logger: string; function: string; line: number;
  count: number; firstTs: string; lastTs: string;
  burst: boolean;                  // 是否被折叠
  sample: Ev[];                    // 折叠后保留的代表样本（首/末/中）
}

export interface LatencyStat {
  module: string; action: string;
  count: number; failed: number;
  p50: number; p90: number; p95: number; max: number;
  buckets: number[];               // 20 桶
  series: Array<[ts: number, ms: number]>;
  windowMb: number; estimated: boolean;
}

export interface CrashBundle {
  crash_id: string; ts: string;
  module: string; worker_key: string; kind: string;
  pid: number; worker_generation: number;
  exit_code: number | null; signal: number | null;
  signal_name: string | null; reason: string;
  oom: "oom_kill" | "unknown" | "none" | string;
  oom_kill_at_start: number | null; oom_kill_now: number | null;
  auto_restart: boolean; attempt: number;
  stderr_tail: string[]; stdout_tail: string[];
  stderr_path?: string; stdout_path?: string;
  last_request?: Record<string, unknown>;   // breadcrumb
  drop_stats?: Record<string, unknown>;
}

export interface TraceRow {
  ts: string; durMs: number | null;
  module: string; replica: string; action: string;
  event: string; message: string; level: string;
  requestId: string; status?: string; source: "compute" | "orch" | "frame" | "other";
}

export interface StageSample {
  ts: number; file: string;                  // stereo_timing.log 等
  kind: "PBVS_TOTAL" | "POINTCLOUD" | "TAPIR_FEAT" | "TRACKER_INIT_UPDATE" | "TRACKER_UPDATE" | string;
  stages: Record<string, number>;            // freeze / init / pipeline / post …
}
```

## 8. Webview 消息协议

扩展 → webview：

```ts
{ type: "snapshot", source: { dir, runKey }, runs: Run[], view: ViewState }
{ type: "view:crashes",  items: CrashBundle[], activeId?: string }
{ type: "view:errors",   clusters: ErrorCluster[], scanned: number, estimated: boolean }
{ type: "view:latency",  stats: LatencyStat[], stages: StageSample[], thresholds: Thresholds }
{ type: "view:trace",    rid?: string, frameNumber?: number, rows: TraceRow[] }
{ type: "view:table",    rows: Ev[], offset: number, hasMore: boolean }
{ type: "notice",        level: "warn" | "error", text: string }
```

webview → 扩展：

```ts
{ type: "run", key: number }
{ type: "filter", table?: { text?: string; regex?: boolean; level?: string[]; module?: string[] } }
{ type: "trace", rid?: string, frameNumber?: number }
{ type: "crash", id: string }
{ type: "action", name: "openEvent" | "openSource" | "exportCrashMd" | "exportCrashZip"
            | "exportCsv" | "copyText" | "revealLogDir" | "openSettings",
  payload: Record<string, unknown> }
{ type: "refresh" }
```

CSP 与 `monitorPanel` 一致：`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-…'`；不加载任何外部脚本，图表一律手绘 SVG。

## 9. 四个视图

### 9.1 崩溃归因
- 左列表：`ts · module · kind · exit · signal · reason · oom · gen · attempt`。
- 右详情按 bundle 原样展开 `stderr_tail` / `stdout_tail` / `last_request` / `drop_stats` / `oom_kill_at_start→now`。
- 顶部一句人话判定必须忠实保留 `classify_exit`/`classify_oom` 语义：只有 `SIGKILL` **且** cgroup `oom_kill` 计数增量才写「OOM」；否则写「SIGKILL，但 cgroup oom_kill 未增加 → 不是 OOM」。这一条是系统里最易误判之处，面板不得自行推断。
- 四个联动动作全部实现：
  1. **上下文**：按 `pid + worker_generation` 过滤 jsonl，窗口 `[ts-30s, ts+5s]`，跳到原始事件表并高亮。
  2. **源码跳转**：`logger:function:line` 与 `exception.stack` 每帧可点；源码根 = `dirname(configPath)/../..`。
  3. **playbook**：从 `attachDiagnostics.ts` 抽纯函数 `diagnose(reason, signalName, oom, stderrTail): { hint: string; action?: string }`。首批规则：`killed_by_SIGKILL & oom=oom_kill` → 显存/内存；`nonzero_exit` + stderr 含 `deserialize_cuda_engine`/`create_execution_context` → engine 文件不匹配；`nonzero_exit` + 缺 `Registered endpoint` → 未注册到 LB。
  4. **树/Monitor 联动**：模块树徽标复用 `EventTimeline.noteFor`；`/api/system` 的 `crash_count`/`last_crash_id` 缓存进 `workspaceState`，供系统停止后仍能看到。

### 9.2 错误聚类与降噪
- `signature = level + "|" + logger + "|" + function + "|" + normalize(message)`；`normalize` 把数字、hex、绝对路径、浮点统一替换为 `#`。
- burst 折叠：同 signature 相邻间隔 ≤ `alertBurstWindowMs` 且计数 ≥ 5 ⇒ 折叠成一行 `count / 时间带 / 代表 message`，可展开全量。
- 排序 `count × levelWeight`，ERROR / WARNING 各 Top-20 + 时间分桶 sparkline。
- 验收基准：给定 fixture，那 1842 条 ERROR 必须塌缩到 ≤ 6 组。
- 不做静音规则持久化（会遮蔽真实问题）。

### 9.3 耗时分布与时序
- 数据源 `compute.request.end` + `orch.compute.rpc`（同一 rid 成对）；RPC 侧减 compute 侧 = 传输 + 排队。
- 按 `module × action` 精确分位数（窗口内样本全存，32MB 预算下内存无压力，不做近似）+ 20 桶直方 + 时序趋势。
- `status !== "success"` 单独染色。
- 并发 `fork/join` 类聚合需要扣除发起者自身耗时，沿用系统侧 `group_child_action` 口径，避免 orchestrator 侧把子调用算两遍。
- 叠加 `*_timing.log`：`PBVS_TOTAL … freeze/init/pipeline/post`、`POINTCLOUD`、`TAPIR_FEAT`/`EST`、`TRACKER_INIT_UPDATE`/`TRACKER_UPDATE`，作为阶段堆叠条与 compute 耗时共享时间轴。

### 9.4 Request 瀑布
- 入口：`rid` 输入框，或从原始表点一行。
- 绘制：按 ts 排序的水平条，长度 = `duration_ms`；无 duration 的事件画成 tick；按 `module` 上色。
- 帧驱动关联依赖 §10 的 `frame.request` 事件：`frame_number → 该帧触发的全部 rid → 全部 compute 事件`。
- `request_id === "-"` 的事件不参与瀑布，在原始表里显式标注，不做时间邻近猜测。

## 10. 系统侧唯一改动：`frame.request`

rid 现在只在 RPC 入口产生（`orchestrators/base.py:86`、`compute_loop.py:96`），帧驱动路径（`runtime/ringbuffer_loop.py` 已 bind `frame_number`）没有 rid。方案是**只加日志、不改 rid 生命周期**：

```python
# 帧驱动发起点（orchestrators/pbvs_orchestrator.py 因帧触发 request_compute 之前）
logger.bind(event="frame.request", frame_number=fn, request_id=rid).debug(
    "frame.request frame={} rid={}", fn, rid
)
```

配套最小改动：`ObservabilityStore.query_events()` 与 `SystemSupervisor.query_logs()` / `ControlPlane` 的 `logs` 动作增加 `frame_number` 透传（约 20 行 + 一处测试）。

被否掉的替代方案见 ADR。

## 11. 告警与导出

- 告警（面板 hidden 时只累积、合并提示一次）：新 crash bundle 出现；某 signature 触发 burst；某 `module+action` 的 p95 连续 3 次刷新超过生效阈值。通知形态 `showWarningMessage` + 「打开面板并定位」。
- 导出：原始表「导出 CSV」/「复制为文本」；crash 导出 Markdown（front-matter 带 `reason/signal/exit/oom`，正文 `stderr_tail` + 前后事件表）与 zip（Markdown + `crash.json` + `last_request` + 该 run `latest_log.log` 切片）。
- 不生产自包含 HTML 报告。

## 12. 配置项

```jsonc
"autosurg.logDir": { "type": "string", "default": "" }   // 空 ⇒ 推导 dirname(configPath)/log
"autosurg.logAnalysis.windowMb":          { "type": "number",  "default": 32,   "minimum": 4, "maximum": 256 }
"autosurg.logAnalysis.refreshMs":         { "type": "number",  "default": 2000, "minimum": 500, "maximum": 60000 }
"autosurg.logAnalysis.alertOnCrash":      { "type": "boolean", "default": true }
"autosurg.logAnalysis.alertP95Ms":        { "type": "number",  "default": 500,  "minimum": 0 }        // 0 = 关闭
"autosurg.logAnalysis.alertP95Overrides": { "type": "object",  "default": {} }  // {"stereo.run_point_cloud":300}
"autosurg.logAnalysis.alertBurstWindowMs":{ "type": "number",  "default": 5000 }
"autosurg.logAnalysis.alertBurstMinCount":{ "type": "number",  "default": 15, "minimum": 2 }
```

p95 生效顺序：`alertP95Overrides["module.action"] → alertP95Ms`。面板标题右侧显示当前生效阈值 + 「打开设置」入口，避免「图上说超标却不知道按什么算」。

## 13. 贡献点

```jsonc
{ "command": "autosurg.analyzeLogs", "title": "%command.analyzeLogs%", "icon": "$(law)" }
// menus["view/title"]: { command: "autosurg.analyzeLogs",
//                        when: "view == autosurg.modules", group: "navigation@0" }
```
```jsonc
// package.nls.json       "command.analyzeLogs": "AutoSurg: Open Log Analysis Panel"
// package.nls.zh-cn.json "command.analyzeLogs": "AutoSurg: 打开日志分析面板"
```
不新增活动栏 view，入口沿用 `autosurg.modules` 的标题栏按钮。版本 `0.2.26 → 0.3.0`。

## 14. 里程碑

**M1 — `logStore` 内核 + 单测（无 UI）**
- `srt-h/system/log/` 真数据裁约 2MB 进 `test/fixtures/log/`；因真实 `crashes/` 为空，按 `_record_worker_crash` 字段表合成三类 fixture：SIGKILL+OOM、SIGSEGV、`nonzero_exit`。
- 新增 `npm run test:logs`（沿用 `test:attach` 的 esbuild → node 范式）。
- 断言：runKey 解析正确；ERROR 聚类塌缩 ≤ 6 组；`run_point_cloud` 的 p50/p95 与手算一致；timing 解析行数匹配；随机破坏 500 行 JSON 后仍产出结果且 `parseErrors > 0`；截断文件后 offset 正确复位。

**M2 — 面板骨架 + 原始事件表 + 崩溃视图**
- 布局 / run 下拉 / 阈值显示 / 原始表 + 全文与正则过滤 / 导出 CSV / crash 列表与详情 + 上下文跳转 + 源码跳转 + playbook + Markdown/zip 导出。
- 内部命令 `logAnalysis.demo`（读 fixture 目录渲染，便于脱机演验，不对外文档化）。

**M3 — 耗时/瀑布 + 系统侧 `frame.request` + 告警 + 联动**
- 两个耗时视图 + timing 叠加 + rid/frame 瀑布；系统侧改动与测试；三类告警；模块树徽标与 Monitor 联动；`package.nls*.json` 双语与 README 章节。

## 15. 风险清单

| 风险 | 处置 |
| --- | --- |
| rotation rename（`path.1`）使 offset 失效或重复计数 | `size < offset` 复位重扫；按文件名 `{proc}-{pid}-g{gen}` 去重 `.N` |
| `crashes/` 常态为空，面板没法验收 | M1 合成 fixture + `logAnalysis.demo` |
| 多机共享同一 log 目录时 pid 不再唯一代表 run | run 列表按 pid 分组即已可见；横幅提示并允许手动改 `autosurg.logDir` |
| webview 渲染大文本（`stderr_tail` 200 行 × N） | 详情默认折叠 + 二段懒加载 + 事件表虚拟滚动 |
| 导出报告泄漏绝对路径 / 机器名 | 导出前可选去敏（替换 home 路径与 hostname） |
| 估算窗口导致「图上 p95 与实际不符」 | 所有数字带 `estimated` 标记与覆盖分母；阈值告警对 `estimated` 数据要求连续 3 次超阈 |
| 与 `openLogs` 终端视图职责重叠困惑 | 面板头部固定一行说明：本面板做分析，`openLogs` 看实时滚动 |

## 15. M2 落地后回填（与本文档有出入之处，以代码为准）

- 文件划分：`src/logAnalysis.ts`（仅 vscode 外壳：面板、计时器、编辑器动作）+ `src/logAnalysisModel.ts`（纯视图模型：提示文案、过滤、导出、告警判定）。这样“必须诚实”的规则能在 `test/logViewHarness.ts` 里断言（`npm run test:views`），不必伪造 `vscode`。`logStore` 依然零 `vscode` 依赖。
- 命令/贡献点/设置：`autosurg.analyzeLogs` + `view/title` 的 `navigation@0`、8 个设置项、nls 双语键均已按 §12/§13 落地，版本 `0.2.26 → 0.3.0`。命令注册点在 `activate()` 的 `modules.yaml` 早退**之前**：配置丢失时系统停摆后的复盘入口不能被抹掉。
- §9.1 第 3 条的「从 `attachDiagnostics.ts` 抽 `diagnose(reason, signalName, oom, stderrTail)`」实际被 M1 的 `crashes.ts:diagnoseCrash(bundle)` 取代：崩溃归因需要 bundle 的 `oom_kill_*`、`last_request`、files 等字段，只接受 `(reason, signalName, oom, stderrTail)` 字符串签名会丢掉其中一半证据。面板只渲染 `verdict/hint/action` 原文，不重新判定。
- burst 折叠阈值只有一个真相：面板构造 `LogStore` 时传 `foldMin = autosurg.logAnalysis.alertBurstMinCount`（默认 15），§9.2 里写的「≥ 5」只是库内安全下限，不再是面板口径；折叠与告警读同一个值，显示与告警不可能互相矛盾。
- p95 阈值按 `"module.action"` 生效，不区分 compute/orch（否则同一动作两侧阈值不同会掩盖真实差异）。面板在同一行显示生效阈值，红色一定可解释：capture 里 `stereo.run_point_cloud` 在同一 300ms 阈值下 orch 侧（p95 311.28）超、compute 侧（254.09）不超，正是「两个口径永不合并」的回归断言。
- `kind` 的模块类别一列**在当前构建恒为空**：`_record_worker_crash()` 只有 `kind`（已被 `classify_exit()` 覆盖），`spec.kind` 从未单独落盘。面板保留该列并在说明里写明这是采集侧的信息丢失，不是渲染失败；`splitKind()` 在 bundle 真的带 `module_kind` 时会恢复它（已断言）。
- 导出：Markdown（front matter 原样保留 `reason/kind/oom/oom_kill_*`）与 CSV（表格显示截到 600 字，导出用完整 message，`"` 按 RFC 双写）已实现。zip 用系统 `zip`，缺失时保留目录并如实说明，不伪造 `.zip`。
- 面板不做的事：不改 `test/fixtures/log`；不把过滤后的行数当总数（分母恒取内核 `ScanCoverage`）；不在缺 `frame.request` 时按时间邻近猜帧号↔rid；`gap.orchUnmatched === orchSpans` 时明确写「传输/排队不可测」。


## 16. M2 GUI 落地后回填（webview 协议，以代码为准）

来自第一次真机（F5）反馈：面板打开后顶部条在、中间空白、按按钮像没反应。这类问题在 headless 下**完全不可能发现**——`test:views` 只喂合成 payload 给纯模型，永远看不见消息时序与渲染异常。为此把内联脚本抽出来在真实 DOM 里执行（`npm run test:webview`，需 jsdom），随后修掉三件真实缺陷：

- **没有 page-loaded 握手**：`show()` 之后立刻 `postMessage`，页面还没注册 `message` 监听器，VS Code 直接丢弃（不报错）。现象就是首帧快照/首条错误提示凭空消失 = "按钮点了没反应"。现在页面主动发 `{type:"boot", version}`；宿主在此之前把消息排队（上限 64，超出丢最旧，如实说明而不是静默），握手后重放再补一次扫描。
- **webview 内部异常曾经无处可去**：`window.onerror` / `unhandledrejection` 现在转成 `{type:"error"}` 回宿主，宿主 `console.error` 打 autosurg.logAnalysis 前缀日志（会进 Output → 开发人员工具与 F5 调试控制台）并弹**去重后**的一次警告，带「打开 Webview 开发者工具」按钮。渲染炸掉不再等同于"面板啥也不干"。
- **顶栏加版本徽标**（`v0.3.1`）：装了旧 vsix 还是新 vsix 一眼可辨，"我明明装了新的了吧"这类歧义直接消灭。
- 目录存在但一个 JSONL 都没读到（`runs.length === 0 && unattributed.length === 0`，典型是把 `autosurg.logDir` 指到 `log` 根目录）时，`coverageNotices` 给 warn 级说明：当前目录 + `<log>/events/*.jsonl` + 需要 `main-{pid}-g0.jsonl`。以前只显示"0 行"，和面板坏了无法区分。已断言真实捕获不会误报。
- 新增回归：`test/webviewSmoke.ts`（`npm run test:webview`）。用内容锚点从 `src/logAnalysis.ts` 抽出真实 HTML+内联脚本，桩掉 `acquireVsCodeApi`，在 jsdom 里跑**宿主真实协议**（点一次 Tab = 先 view payload 后 snapshot，两步都要发），断言 5 个视图都能出内容、非法时间戳/非法正则/非对象 JSON 不炸、注入的渲染异常确实转发。**它不覆盖**：CSS 排版、VS Code 真正的队列行为（队列与 boot 处理在宿主侧，需要 F5）、`save dialog`/`reveal` 等编辑器动作。
- 一次性排查工具 `/tmp/shape_matrix.ts`（未入库）：17 种目录形状（空目录、只有 rotated、只有 worker 文件、crashes bundle 坏 JSON、timing/breadcrumb 坏文件、CRLF+BOM+无结尾换行、单行超大、未来时间戳、0/负数/1e308 字段）跑 `scanRun` + 6 个 payload 全部不抛异常，`parseErrors` 计数而非静默跳过。留此记录说明为什么不再怀疑内核。
- 版本 `0.3.0 → 0.3.1`。

- 「设置」按钮的第二形态问题：`workbench.action.openSettings` 带了自由词 `logAnalysis`，设置页据此过滤，`autosurg.logDir` 本身被筛掉 → 用户报告"设置里没有这个选项"（注册是好的，实测包内 25 项包含它）。
- 第三形态问题：改成 `@ext:autosurg.autosurg-debug` 与精确 id 查询后，用户反馈"点了没反应"。根因不止一个：`onDidReceiveMessage((m) => void this.onMessage(m))` 里 `void` 会吞掉 promise rejection，任何 `await executeCommand/...` 抛错都是**完全静默**；另一个是纯快捷键式的设置页跳转本身不好用（设置页没到前台就等于没反应）。现在：
  - `⚙ 日志目录…` 走真对话框：`showInformationMessage`（显示当前值 + 4 个动作）→ `showOpenDialog` 选文件夹 / `showInputBox` 手输（支持 `~`，不是已存在的目录就拒绝写入并说明）/ 打开设置项 / 清除回自动推导；写入 `Workspace`（有工作区时）否则 `Global`，并在提示里写明写到哪一层，同时检查 `events/` 在不在（不在就说"可能指到上一层"，不假装成功）。
  - `revealLogDir` 目录为空时原本直接 `return`（静默），现在给提示并可顺势打开对话框。
  - 所有按钮可达路径加 `reportHostError`：`console.error` + 去重的一次性错误提示；`refresh()` 增加外层 `catch`（渲染/告警异常以前会被 `void` 吞掉）。
  - `test:webview` 增加**非空洞**护栏：从源码分别抽取「webview 里 post 的 action 名」与「宿主 `onAction` 的 case 名」，任何按钮没有对应分支就失败，并要求两侧提取数量下限（防正则为空集时恒过）；另抽断言「日志目录动作必须调用 `logDirDialog()`」。变异测试验证过：把 `openLogDirSetting` 改个拼写、把旧的带过滤词查询塞回去，harness 立刻红（exit=1）。
- 真实代价记录（`/data/data2/lzj/srt-h/system/log`，166MB）：一轮全量扫描 `scanRun` **1493 ms**（保留 181095 行，估算总量 212854 行，未触窗口上限）。`logStore` 是同步读（当初为了让纯 node 可测），所以开面板那一次会短卡编辑器；`follow` 增量是毫秒级。附带发现自己咬自己的重复扫描：`show()` 已经全量扫了一遍（消息因页面未就绪被丢），`boot` 又扫一遍 → 每次开面板两轮同步读；现在 `boot` 复用 `lastResult`，只补一次。真正的无卡顿需要 `worker_threads`，代价是牺牲同步可测性，未做。
- 版本 `0.3.1 → 0.3.2（设置按钮）→ 0.3.3（boot 复用扫描）→ 0.3.4（日志目录对话框 + 静默失败清理）`。

- 0.3.4 装上后仍然"点了没反应"，而**猜**已经用尽（CSP 假设被自家能用的 `monitorPanel.ts` 否掉：它与本面板用同一条 `script-src 'nonce-…'` 策略）。所以 0.3.5 改成"让不可见的东西可见"，而不是再猜一次：
  - 顶栏两颗新胶囊：`页面探针: – / head / head+main`（页面里三段三段式内联脚本写入：最早一段只写 `head`，面板脚本自己写 `+main`）与 `收 N`（收到宿主消息计数）。徽标 `v…` 只能证明**宿主**渲染了新 HTML，不能证明页面脚本活着 —— 以前正因为混为一谈才一直没找到层次。
  - 两条完全绕开 webview 的命令：`AutoSurg: 设置日志目录（不经面板）`（直接走对话框，面板死了也能配）与 `AutoSurg: 日志分析自检`（把宿主事实渲染成 markdown：boot/probe 回报、最近收发帧类型、`cspSource`、logDir 与其 `events/` 存在性、推导目录、扫描耗时与覆盖分母、活性、宿主错误）。自检文档只写配置与计数，不含任何日志正文。
  - 宿主记录 `probeMarks/sentLog/recvLog/lastScanMs`，`{type:"probe"}` 与 `{type:"boot"}` 一样不受 `pageReady` 门控。
  - `test:webview` 增加探针断言，并把"第几帧"的位置断言换成**关系**断言（head 必须第一、head<main<boot）：位置断言在这轮里连续错过两次（先假设 boot 第一，后有 head 探针；再假设 boot 第二，实则 main 探针夹在中间），关系断言才对语义敏感。
  - 顺带发现并纠正了自己的一个假声明：自检初稿引用了 `LogStore.readingSource()`，内核根本没有这个方法（设计 §4.1 的回退只是接口约定，内核未实现）。诊断里现在分别列出「设置目录的 events/」与「推导目录的 events/」两个事实，不宣称不存在的回退。

- “面板里没有任何 log 信息”的实测成因（活动日志目录，`log/events` = 42 个 JSONL / 146 MB，`main-2455177-g0.jsonl` 74 MB，正在写）：
  - 内核没问题：`scanRun` 找得到 `runs=3`、选中 `2455177`、`live=true`、`parseErrors=0`；错误簇/耗时分位都有内容（例：`compute tracker.tracker_update` p95 89.22ms / med 82.22ms / n=1324；`ikpt.estimate_tooltip` p95 38.57ms / n=2410；簇 Top：`15× WARNING No instrument detected in IKPT path`）。
  - 但**首屏默认视图是"崩溃归因"**，而 `log/crashes/` 目录当前为空 ⇒ 首屏只有一句空态说明，看起来就像"面板没日志"。已把空态文案改成给出下一步（点「原始事件」看行、点「错误聚类」看报错、点「耗时分布」看快慢），并已断言。
  - 32 MB/文件的默认窗口在这个目录上**每次 1507 ms 同步读**（16 MB 923 ms、4 MB 442 ms、1 MB 228 ms），配 `refreshMs=2000` 等于把扩展宿主 ~75% 时间吃在同步扫描上，于是"点按钮像没反应"。面板默认改为 **4 MB / 5000 ms**（保留 38884 行，覆盖率口径依旧如实标 `estimated`），设置项文案写明这是实测值而不是拍的。
  - 增量口径实测：同一 `LogStore` 上 `scan=502ms` 之后 `follow=210ms`（只读新字节），所以只有"打开面板/改配置"那一次是贵的那次。
  - `Request 瀑布` 的按帧关联在**当前正在跑的进程**上必然不可用：它是 14:16 启动的，早于 `frame.request` 那次系统侧改动；重启系统后新日志里才会有绑定行。面板对此给"不可用"文字，不按时间猜。

- “run 下拉是空的”这条线索最终定位到的根因（与设置值无关，用户的值我从磁盘上核过是对的：`srt-h/.vscode/settings.json` 里 `autosurg.logDir = /data/data2/lzj/srt-h/system/log`）：
  - 面板在 `activate()` 开头就构造，构造时读一次设置；那时 `currentConfigPath` 还没解析出来，`resolveDir()` 返回空 ⇒ `settings.dir = ""`。而唯一的更新路径是配置变更事件，且过滤条件是 `affectsConfiguration("autosurg.log")` —— `autosurg.logDir` 是否算这个 section 的前缀不是可靠契约。**两条一起**导致：之后无论他把 logDir 改成什么都不生效（除非 Reload Window），面板一直扫空目录 ⇒ `snapshot.runs = []` ⇒ 空下拉，而且 `<select>` 空选项看起来就像面板坏了。
  - 修法：`refresh()` 每轮 `applySettings(this.readSettings())`，用纯函数 `scanSettingsKey()` 比较（dir/windowBytes/burst 口径）决定是否重建 store；换目录时清掉旧 `runKey`（别的目录的 pid 没意义）；`refreshMs` 变化重新起计时器；配置事件去掉过滤条件，只当加速。今后改 logDir 不需要再 Reload。
  - 顺手抓到自伤：窗口设置项 `minimum: 4` 是 MB，而新默认正好 4MB —— 用户想设更小会被静默抬到 4。改成 1。
  - 空 run 时 `<select>` 里放禁用占位项「无可选 run（见下方说明）」，并让 `coverageNotices` 的空目录说明指向 `events/` 与命名模式（上一轮加的）。
  - 回归守卫是结构性的且带非空洞自检：`refresh` 里必须出现重读调用；`affectsConfiguration("autosurg.log")` 不得复现；`windowMb.minimum <= default`。jsdom 里也断言空目录 snapshot 会渲染出占位项（实测 `["无可选 run（见下方说明）"]`）。
  - 先前的排查顺序留个反面记录：我先后用“空崩溃页 + 1.5 秒同步扫描”解释了这个现象，两者都真实但都不是这条线索的根因（因为它们都不会让下拉变空）。真正定位靠的是用户给出的**更窄的症状**加上去源码里核对设置读取时机。

- 0.3.9（0.3.8 之后仍然空下拉）。我停止继续猜第 4 个原因，改成把判据搬到肉眼可见处：
  - 顶栏常驻 `目录: <完整路径>` 胶囊；目录解析为空时**标红**并写「目录: （空！点 ⚙ 日志目录…）」，hover 说明这就是 run 下拉为空的原因。jsdom 断言：有 snapshot 时胶囊含完整生效目录；`dir ""` 时必有「空」字样且 class 含 `lv-ERROR`。
  - `AutoSurg: 日志分析自检` 增加决定性字段：`工作区文件夹`（没有打开文件夹时 `.vscode/settings.json` 根本不生效）、`autosurg.logDir 各作用域的实际值`（workspaceFolder / workspace / user / default 逐层，`inspect()` 读出来的）、`面板生效目录`、`扫描到的 run 列表`，并用 `workspace.findFiles("**/events/main-*-g0.jsonl")`（6 秒超时）列出工作区里真正放日志的目录，标出哪个是面板正在用的。用户级/客户端作用域的设置在本机不可见（VS Code 界面不在这台机器上），所以只能这样让编辑器自己交代。
  - 流程上的错误如实记录：0.3.8 的发版说明写了 `test:webview OK`，实际上那一轮的 `test:webview` 直接崩了（我在同一个函数作用里重复声明 `win` 触发 TDZ），而我把输出 grep 过滤后只剩几条中文行，**没看到它一行断言结论都没打印**就发了包。之后所有套件的运行结果都不要过滤成"看起来对"的行：改看每个 harness 自带的结尾判定行（`webview smoke OK/FAILED (...)`、`N/M 通过`、`20/20 attach ...`）。顺手给那条守卫加了 `default` 缺失即失败的非空洞检查。

- 0.3.10：症状收敛为「顶栏一直是 `目录: –`，点刷新/重开面板都不动」。`目录:` 胶囊是静态 HTML 写的初始值，唯一会改它的代码是 `renderHeader()`（由 `snapshot` 帧触发）。所以这条症状等价于：**页面一帧都没应用过**，而刷新按钮存在但无效说明点击方向也可能是断的。与其继续猜，把两端拆开可判定：
  - 页面脚本现在**先注册 `message` 监听**再做别的事（原来注册在脚本末尾，中途任何一处抛异常都会让面板永久失聪，而 `window.onerror` 上报同样在同一脚本里 → 宿主什么都看不到）。监听注册完立刻上报第 3 个探针 `probe:listen`，形成梯子 `head → listen → main → 收 N`：`head` 无 = 内联脚本被拦；只有 `head` = 面板脚本中途炸；有 `listen` 但 `收 0` = 宿主收不到页面消息（协议/环境），数据方向的锅；有 `收 N` 但 `目录: –` = 宿主根本没发。
  - `render()` 也在监听注册后立刻调一次，页面不再依赖"脚本跑完最后一行"才有初始画面。
  - 回归：`probe:listen` 必须存在、必须在首三帧、必须早于 `probe:main`。非空洞性实测：把探针改名后 `webview smoke FAILED (1)`，报「缺 listen 探针」。
  - 判据之外留给用户的一条独立对照：同一个窗口里「AutoSurg: 打开服务器状态面板」有没有数据。那个面板早就在用同一套 postMessage+nonce CSP，如果它也是空的，问题不在这个面板，而在该环境的 webview 通信/脚本执行。

## 17. 目录解析：从"必须填对设置"改成"零配置也能扫到"（0.3.11）

用户症状最后一次收窄：`设置了 logDir + Reload + 重开面板 → 顶栏仍是初始占位「目录: –」`。这条一句话定性：**页面一帧都没收到**（`目录:` 只有 `renderHeader()` 会改，而它只由 `snapshot` 触发）。回源码看到的真相是两个 bug 叠在一起：

1. `refresh()` 里 `if (!this.settings.dir) { post(notice); return; }` 排在 0.3.8 加的 `applySettings(this.readSettings())` **之前**。于是 activate 时目录为空 ⇒ 每轮刷新都在重读之前 return ⇒ 他后来填的 logDir **永远不可达**，而且**只发 notice、不发 snapshot** ⇒ 顶栏停在占位、run 下拉永远空。我上一轮"每轮重读设置"的修复在这条路径上根本没机会执行：修了，但修不到。
2. `activate()` 阶段 `currentConfigPath` 还没解析完，`resolveDir()` 返回空。

对策（不再依赖"用户把设置填对且被读到"）：
- **顺序**：重读设置必须在任何目录检查之前。回归是结构性断言，实测非空洞：把顺序改回坏的之后 `webview smoke FAILED`，报「空目录检查排在了重读设置之前：改 logDir 会再次变成不可达」。计数前剥注释（注释里的 "returned" 曾被数成一个 `return`，我也差点把守卫做成永远不响的空洞守卫，所以加了 `"".split/".split"` 的自检）。
- **没有目录也必须发帧**：新增 `blocked` 帧（纯函数 `blockedPayload`）带 `dir/via/hints`。页面收到后清掉旧 snapshot（一轮连目录都定不出来，就不该继续显示上一次那些看起来活着数字）、把顶栏胶囊标红、把"面板读 `<目录>/events/main-{pid}-g0.jsonl`"和找过的候选画进 notices、run 下拉留占位项。
- **零配置发现**：`normalizeLogDirInput` + `logDirCandidates` + `pickLogDir`（纯函数，fs 判定由壳层注入 `DirProbe`）。候选顺序 = 设置值 → modules.yaml 推导 → `<工作区>/system/log` → `<工作区>/log` → 各工作区下一层子目录的 `system/log`（一层、80 个上限、去隐藏/`node_modules`）。谁的 `events/` 里真有 `main-*.jsonl` 谁赢；只有 `events/` 空目录时次选；全都不可用则保留第一个候选（让顶栏显示那个坏路径，可诊断）。所以工作区打开 `srt-h` **或它的父目录**（`/data/data2/lzj`）都不用设置任何东西。
- **输入写法容错**：`~`、`${workspaceFolder}`/`${workspaceRoot}`、相对路径按工作区而不是扩展宿主 cwd 解析、去掉引号/尾斜杠、以及最常见的"粘错一层"——填了 `.../log/events` 会被纠回 `.../log`。
- **覆盖绝不静默**：可用候选顶掉手填值时，顶栏显示真实来源（`· 工作区默认`），并往 notices 首位插一条 `dirFallbackNote`（同时点出你填的值、为什么没用、实际用了哪个）。
- 新增套件 `npm run test:dirs`（本次根因区域的常驻门禁）：输入写法/候选顺序/probe 优先级/覆盖说明/blocked，最后一段打真实兄弟目录 `../srt-h/system/log`：`runs=4 [1917987, 2083415, 2455177, 2505575] events=399004`。目录不存在时打印**显式 SKIP**，不许静默变绿。
- 两个工具性事故一并记下：
  - 我把 python 的 ``\u0000` 写进了 TS 源码，结果 `src/logAnalysis.ts` 里落了一个**真 NUL 字节**，`grep` 从此把它当二进制文件（`grep: binary file matches`）。TS 里现在是真的 `\u0000` 转义序列。以后往源码里塞转义一律先在 python 里写 `r"..."`。
  - `webviewSmoke.ts` 两次因为我在同一作用域重复声明/后置声明而 TDZ 崩掉（`win`、`REREAD`），第二次仍然先跑了 grep 过滤才察觉。教训：看 harness 的**结尾判定行**，不要只 grep 中文断言行。

## 18. "还是无效"的真凶不是面板，是刷新把扩展宿主卡死（0.3.12）

用户连续报"还是无效"且不愿提供胶囊读数。这次不再靠界面证据，改测内核在真实目录上的耗时，结论是硬的：

- 目录已长到 `events/` **1.8 GB / 71 文件**，外加根目录 `orch_timing.log 26MB`、`tracker_timing.log 12MB`、`stereo_timing.log 4MB`、`latest_log.log 926MB`。
- `windowBytes` 是**每文件**窗口：71 文件 × 4MB ⇒ 一次刷新理论上读几百 MB；更致命的是 `build()` 里 `parseTimingDir()` 每次都 `readFileSync` 全部 `*_timing.log`（42MB）并整文件正则扫描 —— 逐段计时：**parseTimingDir=2201ms / scan 总耗时 2862ms**。也就是每 5 秒同步卡住扩展宿主 2.2–3.9 秒（follow#2 实测 3958ms）。在这种状态下,任何按钮点击都要排队等同步扫描结束 ⇒ "点了没反应""点了刷新也没用"完全对得上,而且这也解释了为什么之前所有"渲染层修复"都没被看见。

三层修法（都有断言）：
1. **总预算** `totalWindowBytes`（默认 12MB，跨文件分摊，新→旧）。语义写在 `planRead` 注释里并由断言锁死：最新文件一定进（面板不许空）；只要还剩预算就再进一个文件 ⇒ 末尾最多超一个单文件窗口（有界）。`skippedFiles/skippedBytes` 进 coverage，**分母仍按属主全集估算**，所以显示的是"部分采样"而不是"世界变小了"。
2. **timing 缓存 + 尾部窗口** `timingWindowBytes`（默认 2MB/文件）。`parseTimingLines()` 拆出纯解析核心；`LogStore.timingFilesFor()` 按 (size, mtime) 复用上次结果，文件涨了只解析**新追加的行**（截断/换文件重来）。缓存既不能让样本变少也不能丢追加行，断言：无变化两次 scan 样本数相等、追加一行后样本 +1、够窗口时算全量（41 行）。
3. **首屏不再赌 postMessage 时序**：`show()` 先扫再一次 `scan` 一次，把 `viewPayload + snapshotFor` 的帧以 `window.__AUTOSURG_BOOT__` 内嵌进 HTML（`</` 全部转成 `\u003c`，防止提前闭合 script），并额外渲染一段 `<div id="fallback">` 纯文本静态首屏（`staticSummaryLines()`：目录/来源/耗时/pid/计数/覆盖说明/前 3 条错误簇）。页面先应用内嵌帧再做别的：消息通道、握手、CSP 任何一环坏掉,都还能看见"目录是什么、扫出了什么"。`收 N` 胶囊只数真实消息（内嵌帧不计数,初始文案改 `收 –`），静态兜底在有数据后隐藏。

实测（同一台机器 load average ≈ 9.5，1.8GB/71 文件）：
```
0.3.11  scan=2790ms  follow=2313ms  follow#2=3488ms      （每 5s 卡宿主 ~3s）
0.3.12  scan= 736ms  follow= 108ms  follow#2=  83ms
```
回归：`test:logs` 222/222（新增第 11 节总预算、第 12 节 timing 缓存/窗口，预算断言用真实单文件大小算出确定性边界）；`test:views` 191/191；`test:dirs` 30/30；`test:attach` 20/20；`webview smoke OK`（新增：内嵌首屏在无一条 postMessage 的独立页面里必须画出 tabs=5 / run 下拉=2 / 表格，静态兜底隐藏，模板内不得有多余反引号——我先前正是用 markdown 反引号写注释把 webview 模板截断成语法错误，变异测试里加一个反引号即报 `webview smoke FAILED (1)`）。设置项 `totalWindowMb`/`timingWindowMb` 默认值都进 `scanSettingsKey`，改了就重建 store；smoke 里对所有数值设置项统一断言 `minimum <= default <= maximum`（就是这条抓到过 `windowMb.minimum=4 > default=4` 之前的坑）。

- 0.3.13：用户贴出了静态首屏全文（`目录 /data/data2/lzj/srt-h/system/log · 来源 手动设置`、`扫描 935ms`、`4 个 pid [1917987, 2083415, 2455177, 2505575·在跑]`、`读取 33580 行（解析失败 0）/ 估算 272055`、`错误簇 1 / 崩溃包 0 / 耗时项 10`、两条采样说明、以及 1 条 `WARNING||orchestrators.pbvs_orchestrator|_do_detection_refresh_cycle|Periodic detection failed, fallback to existing tracker state ×6`）。
  - 这同时是两件好事的实证：设置终于生效（`来源 手动设置`），内核在他的客户端上真实工作（935ms、run 选择正确、采样说明按设计出现）。
  - 而“静态兜底仍然可见”本身就是下一条证据：页面脚本只要跑起来，应用内嵌帧时就会 `display:none` 掉它。灰框还在 ⇒ 内联脚本没执行/中途炸。于是加了 boot 看门狗：4 秒内没收到 `boot` 且没有 `head` 探针 ⇒ 一次性 warning 说明“数据已在 HTML 里，但图表和按钮不会动”，并给「打开 Webview 开发者工具 / 复制诊断信息」（剪贴板里是版本+探针+已发帧+已收帧+生效目录+扫描耗时，粘一句就够定位）。有 boot 即取消计时，页面活着就完全静默。

## 19. 真凶：`acquireVsCodeApi()` 每个 window 只能调一次（0.3.14）

用户贴出的诊断信息一次定案：
```
版本 0.3.13   探针: head   已收帧: probe   已发帧: view:crashes,snapshot,…   扫描: 95ms，runs 4
```
双向通道是通的（head 探针送到了宿主，宿主也在发），但主脚本连第一行都没执行。用他的真实日志渲染出的 HTML 逐块做 `new vm.Script()` 语法校验：三块内联脚本全部语法 OK。剩下的唯一差别就是**调用次数**：head 探针脚本调了一次 `acquireVsCodeApi()`，主脚本第一行 `const vscode = acquireVsCodeApi();` 是第二次，而 VS Code 每个 window 只允许一次，第二次**抛异常** ⇒ 主脚本当场死掉 ⇒ 没有监听、没有 boot、图表和按钮全废，而静态首屏（写在 HTML 里）照样可见。

这几乎肯定是我自己在加 head 探针那一轮（0.3.2 前后，用来排查“面板没反应”）**引入**的：为了诊断“面板空”而加的探针，成了面板一直空的原因，之后所有渲染层/时序/目录修复都被它挡住看不见。（仓库 git 历史只到 0.2.26，面板代码还没提交，无法 bisect 证实，所以这句保留推断成分。）

修与防：
- head 脚本里**唯一一次** acquire，挂到 `window.__VS`；主脚本用 `window.__VS || {postMessage(){}}`（head 被拦时页面仍要能画内嵌首屏）；`listen`/`main` 探针改用共享句柄。
- **测试替身必须实现平台的明文不变量**。jsdom 里 `acquireVsCodeApi` 原本是 `() => ({...})`，随便调多少次都行 —— 于是本地永远复现不了线上必抛的异常。现在两个页面（普通页/内嵌首屏页）的替身都强制“第二次调用抛错”，跑起来立刻重现用户症状：`首两帧: [probe:head]`、`探针: ["head"]`、`boot 没带出版本号`、`缺 listen 探针`、连锁 25 条失败。修好后：`探针: ["head","listen","main"]`、`收 18`、`内嵌首屏 {tabs:5, runOptions:2, viewChars:1803, fallback:none}`。
- 再加一条剥注释的结构性断言：页面里 `acquireVsCodeApi(` 必须恰好 1 处（变异验证：把兜底改回 `window.__VS || acquireVsCodeApi()` 立即 `webview smoke FAILED (1)`）。
- boot 看门狗保留：4 秒无握手就一次性告警，并附「复制诊断信息」，以后这类“只有客户端知道”的失败不再需要用户手写描述。

方法论上的一条总结：这轮排查里我修对了 4 个真 bug（设置读取顺序、目录零配置/覆盖可见、每刷新 2–3 秒的同步卡死、无消息可依赖的首屏），但它们都发生在**面板脚本永远不会执行**之后，所以用户看到的“还是无效”完全不变。当症状是“整个界面都不动”时，第一件该证伪的是脚本有没有跑起来（探针到哪儿了），而不是先去修数据与渲染。

## 20. `acquireVsCodeApi` 单次化之后症状不变（0.3.15）

0.3.14 装上后读数一模一样：`探针: head`、`已收帧: probe`、下拉空、按钮无反应。说明单次调用不是（唯一）死因，我上一轮的“破案”结论是错的：它修掉了一个真实的隐患（第二次 acquire 确实会抛），但用户的主脚本在那之前就没跑。承认这一点很重要——一次“复现了症状”的测试（jsdom 里强制 once 语义）证明了**这条规则被违反会怎样**，却没证明**它在这里被违反过**。

同时发现一个更基础的方法论漏洞：smoke 从 TS 源码里按锚点**切出** HTML，再把 `${nonce}` 替换成假 nonce，而真正的 renderHtml 还做了别的替换。也就是说被我断言过的页面，和真实页面**不是同一份字符串**（tsc 只挡住了语法层，因为 esbuild 报错才暴露了一次注释里写反引号导致模板截断——那种错误一旦写进运行期是彻底静默的）。

所以 0.3.15 不再猜，改为把死因从客户端带回来：
- head 脚本升级成页面上唯一活着的观察者：`window.__VS` 共享句柄、`window.__ERRS`、`window` 上的 `error`/`unhandledrejection` 捕获并转发（消息为空时回落到 thrown 的 stack——jsdom 里注入 `new ErrorEvent("error")` 不带 message 就把这个缺陷暴露出来了，我按“修强断言而不是放宽断言”处理）。
- 主脚本第一行先设 `window.__MAIN_OK = 1`；紧随其后一块独立 `<script>` 验尸：若 `__MAIN_OK` 不在，就上报 `main-died`，附 `window.__ERRS` 前 3 条、每个 `<script>` 的 nonce 有无与长度、真实 CSP 文本、`__AUTOSURG_BOOT__` 类型/帧数。判据由此分开：`页面错误: 无` ⇒ 整块脚本被拦或解析失败；有 `SyntaxError: ...` ⇒ 模板/语法；有普通异常 ⇒ 某行运行时炸。
- 宿主把这段同时写进 console、`复制诊断信息` 的剪贴板报告，并在页面握手成功后作为 ERROR notice 回显到面板里（握手**之前**不能 post：pending 队列 64 条上限会把最早那条挤掉——这是我读 `post()` 才发现的，所以加了 `pendingMainDied` 暂存，握手后立刻补发）。

下一步等 0.3.15 的 `验尸:` 一行，再决定是换渲染路线（不依赖内联脚本的服务端渲染）还是修具体那一行。

## 21. `SyntaxError` 的结构成因：页面脚本里不许有数据（0.3.16）

0.3.15 的验尸块把死因带回来了：`Uncaught SyntaxError: Invalid or unexpected token`，提示来自 `Failed to execute 'write' on 'Document'`（VS Code 是用 document.write 注入 webview HTML 的）。这条读数一次性排除了此前所有猜测：不是 CSP、不是 nonce、不是时序、不是 acquire 次数 —— 是**页面脚本文本本身有非法 token**，所以第一行都没执行，而宿主侧照旧记录"帧已发出"。

`grep @VER@ src/panelHtml.ts` 给出唯一能把数据写进脚本文本的位置：

```js
vscode.postMessage({ type: "boot", version: "@VER@" });   // 数据被原样插进 JS 字符串字面量
```

也就是**页面脚本的语法正确性取决于数据**：版本串里只要有一个引号/反引号/反斜杠/换行/`</script>`，整块面板脚本就成语法错误，且 Webview 静默。修法不是各处补转义，而是取消这类插值：

- 版本改走 JSON 槽：`window.__AUTOSURG_VER__ = @VERJSON@`（`jsonForScript()`：`JSON.stringify` 之后再把 `<`/`>`/U+2028/U+2029 转成 `\uXXXX`，因为 `JSON.stringify` 不管 `<`，`</script>` 会提前闭合元素）；脚本内只读 `String(window.__AUTOSURG_VER__ || "?")`。
- 同一个 `@VER@` 同时被文本槽和脚本槽使用，是当初被迫“一种转义套两种上下文”的原因。现在拆成 `@VERTXT@`（`escHtml`）与 `@VERJSON@`（`jsonForScript`），各按自己的上下文转义。

新增第四道闸：`npm run test:render`（`test/renderGate.ts`）。它调**生产同一个** `renderPanelHtml`，然后按浏览器语义审计：doctype/`<script>`/`</script>`/`</html>` 计数与配对、占位符残留、未渲染 `${`，并把每块内联脚本喂给 `new vm.Script()` 做真解析。关键断言是**不变量**而非期望值：

- 17 个投毒 token（`$& $` $' $1 $$ &amp; </script> <script> " \   x*300 a\r\nb`…）分别占满版本槽与静态说明槽之后，**主脚本块必须逐字节相同**（`mainOf()` 按内容特征 `function applyMessage` 识别主脚本，不按索引 —— 脚本块顺序今天已经变过两次，索引式提取会静悄悄检查错东西）。
- 结构计数在任何注入后恒定：4 块脚本、1 个 doctype、1 个 `</html>`；残留 `@…@` 或未渲染 `${` 直接失败。
- 反引号教训保留但换个说法：改成上面的不变量 + `vm.Script` 真解析，不再靠“反引号数量”这类和模板注释纠缠的启发式（第一版就是这么误报的）。
- 真实日志目录（只读）子检查：`runs=4`、文档 ~76KB、约 1.3s，`AUTOSURG_LOG_DIR` 可覆盖，目录不存在时大声 SKIP。

它当场抓到三个真问题：`@VER@` 脚本内插值；`JSON.stringify` 不转义 `<`；以及浏览器语义下 `</script>` 能提前闭合脚本元素。

流程上的根因（比代码更重要）：smoke 一直是**从 TS 源码切出模板再手拼**，`${nonce}` 用字符串替换糊过去 —— 断言的字符串和真实加载的字符串不是同一份。修法是模板搬到 `src/panelHtml.ts`（无 vscode 依赖），面板和测试调用同一个函数；smoke 里那条被注释写死的 `if (!html.includes("window.__AUTOSURG_BOOT__ = ["))` 结构检查也升级为对渲染结果的解析。搬模板过程中我自己还写坏过一次（Python 常规字符串里 `"\n"` 被还原成真实换行，把模板 JS 字符串拦腰截断 —— `SyntaxError @156:9`，正是新闸门的捕获形状，也证明它不是摆设）；我上一条报告把这个我当场修掉的故障说成可能已发布的 0.3.15 故障，那是错的：0.3.15 打包时只有单文件模板，验尸块和这次截断都不在里面。

变异验证（三条都不是空护栏）：把 `@VERTXT@` 改回字符串形式 `.replace(/@VER@/g, version)` → `panelHtml.ts 用字符串形式做了数据替换(...)`；在模板里塞回被截断的 `"\n` 字符串 → jsdom 里退化成 `探针: ["head"]`（用户看到的那个死法）；删掉替换链 → `文档里还有 @BOOTTXT@ 占位符` + 五条注入残留。

0.3.16 全套：`tsc --noEmit` 干净、`test:views 191/191`、`test:logs 222/222`、`test:dirs 30/30`、`test:render OK`（= gate 本身 + 真实目录）、`test:attach 20/20`、`webview smoke OK`（`探针: ["head","listen","main"]`、`收 18`、`内嵌首屏 {tabs:5, runOptions:2, viewChars:1803, fallback:none}`）。

## 22. 离线预览/捕获闸（`npm run test:preview`）

“打开让我看看效果”这类需求在没有图形环境、也没有无头浏览器（本机无 chrome/puppeteer/playwright）的机器上 previously 只能靠读代码回答。新增 `test/previewCapture.ts`（dev 工具，`files` 白名单之外，实测不进 vsix）：

- 用**生产同一个** `renderPanelHtml` + 一次真实扫描生成 `/data/data2/lzj/autosurg-log-preview.html`（放在仓库外，因为它烤进了真实日志内容，且不能被 `files` glob 意外打包）。
- 文件里注入一个**只存在于这个生成物中**的桩宿主，回答 `view`/`cluster`/`crash`/`trace`，所以离线也能点标签页；`--vscode-*` 变量在编辑器外会塌成不可见文字，因此额外注入一份兜底 `:root` 变量表（仅预览文件）。
- 同一条命令的第二阶段用 jsdom 跑这份文件、逐个点标签页并 dump DOM 文本，于是面板的真实输出可以在测试里读出来。

它一次性照出三个只有“真的跑一遍”才会暴露的坑：
1. **桩宿主必须注入在主脚本之前**——主脚本第一行 `const vscode = window.__VS` 把句柄捕成常量，注入在后面就等于没注入（现象：点击有 `view` 消息发出、视图永远不变）。
2. **切页靠快照的 `activeView`**——我一开始“怕覆盖快照”把它删了，结果五个标签页永远显示同一页。
3. **`tablePayload(result, filter, offset, limit)` 的实参错位**会把行全切掉却仍然报“过滤后 35068 行 · 当前条件下没有事件”。这类自相矛盾正是这个面板最不该出现的显示。

真实数据下的输出（同一份文档、同一个扫描）：崩溃归因 0 个崩溃包并给出“crashes/ 为空 ≠ 从未崩过”的能力句；错误聚类把 `net CRITICAL` 洪峰折成 26054 条并标注 13027 转发/13027 原生；耗时分布分别给 `stereo.run_point_cloud` n=1034（p50 190.66 / p95 198.29 / max 294）与 `stereo.init`（p50 4.58 但 max 5850.03），并对 `n=5` 显式标注“样本过少”；瀑布页能看到 M3 加的 `frame.request`（`frame.request frame=18600 …`）和 `orch.compute.rpc`（3.31ms / 175.15ms）挂在同一 rid 上。

诚实边界：这不是像素级截图（CSS 变量与字体不是 VS Code 环境）、宿主动作（打开文件、导出、设置）在预览里是 no-op，所以它证明的是渲染与导航，不是编辑器集成。
