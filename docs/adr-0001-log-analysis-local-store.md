# ADR-0001：日志分析以本地文件扫描为真源，run 边界取 `main-{pid}`，不在系统侧加聚合端点

- 状态：已接受
- 日期：2026-09-05
- 相关：`docs/log-analysis-design.md`、系统侧 `system/infra/observability_store.py`、`system/infra/logging_config.py`、`system/dbg_tools/control_client.py`

## 背景

系统侧 `ebb27e6` 之后，可观测性数据的**主现场在磁盘**：

```python
# system/infra/logging_config.py
POST_STARTUP_CONSOLE_LEVEL = os.environ.get("AUTOSURG_CONSOLE_LEVEL", "CRITICAL")
FILE_LOG_LEVEL = os.environ.get("AUTOSURG_FILE_LOG_LEVEL", "DEBUG")
```

控制台被压到 `CRITICAL` 是为了保护 TUI 的 ANSI 光标几何（`logging_config.py` 注释明确写了这点）。后果很直接：**终端和 WebUI 实时流里看到的东西，比磁盘少一到两个数量级**。插件现有的 `autosurg.openLogs`（`src/logStream.ts`）恰恰只接了这条路。

同时，系统侧已经建好一条查询链路，看起来正是"插件该用的接口"：

```python
# system/runtime/control_plane.py  → action: logs / crash_history / crash_get / compute_logs
# system/webui/server.py           → GET /api/logs/tail、/api/crashes[/{id}]、/api/modules/{name}/logs
```

但它有三个硬上限，都写在同一处：

```python
# system/infra/observability_store.py
QUERY_MAX_DEFAULT   = int(os.environ.get("AUTOSURG_LOG_QUERY_MAX", "2000"))
QUERY_HARD_MAX      = int(os.environ.get("AUTOSURG_LOG_QUERY_HARD_MAX", "5000"))
QUERY_SCAN_MAX_BYTES = int(os.environ.get("AUTOSURG_LOG_SCAN_MAX_BYTES", str(8 * 1024 * 1024)))
```

单个 `events/*.jsonl` 的体积上限是 100MB × keep 5，worker 原始日志 50MB × keep 3，`all_log.log` rotate 上限 1000MB。也就是说：**5000 条 / 8MB 的查询窗口，不足以支撑"跨整轮运行算 p95"这类基本分析**。

面板要做的四件事里，有三件根本不在任何 API 上：`breadcrumbs/{worker}.json`（每 worker 最后状态）、`*_timing.log`（阶段耗时）、以及轮转文件 `*.jsonl.1/.2` 的历史。

还需要注意退出归因的语义已经被刻意做窄：

```python
# system/infra/exit_classifier.py: classify_oom()
if classified.get("signal") != 9 and classified.get("signal_name") != "SIGKILL":
    return "none"
if oom_kill_at_start is None or oom_kill_now is None:
    return "unknown"
```

SIGKILL 只有在 cgroup `oom_kill` 计数确实增加时才判 OOM，否则宁可 `unknown`。插件若自己推断"看起来像 OOM"，会与系统自己的结论冲突。

## 决策

1. **插件读文件系统为真源**，WebUI/ControlPlane API 只用于活性判断（`/api/system`、`/api/modules`）。**不新增任何系统侧 HTTP 端点。**
2. **扫描、解析、聚类、分位数全部在插件侧一层 `logStore` 里完成**，`logStore/*` 不 `import "vscode"`，可纯 node 单测。
3. **run 边界 = `events/main-{pid}-g0.jsonl` 的 pid**，不做时间 gap 猜测；找不到 main 文件时显式降级并提示，不隐式换算法。
4. **默认只读每个文件尾部 `windowMb`（32MB）并显式标注估算**，`all_log.log` 永不进解析管线。
5. **日志目录不可读时不自动降级**：红横幅提示设置 `autosurg.logDir` 或改用 remote-SSH。
6. 面板的崩溃归因文案**必须复用 `classify_exit`/`classify_oom` 的判定结果**，不得自行加强结论。

## 理由

- *API 为主会把分析能力钉死在 5000 行 / 8MB 上*。p95 与 burst 检测都需要整轮样本；把它抬到 5000 以上又会把 FastAPI 单请求扫描成本压到主进程上——`query_events` 用 `_iter_lines_reversed` 一次读 `QUERY_SCAN_MAX_BYTES` 进内存，这是给"看最后几条"设计的，不是给聚合设计的。
- *双口径必然漂移*。若分位数走 Python 端点、错误聚类走 TS 扫文件，同一屏会出现两套相似但不可比的数字，且轮转文件参与与否两边不一致。既然已经决定文件为主，就更不该留第二条计算路径。
- *离线复盘是首要场景*。崩溃循环之后系统往往是停的；任何"必须在线"的设计都会让面板在最需要它的时刻失效。
- *pid 作为 run key 有唯一自然锚点*：`install_file_log_sinks()` 每个 main 进程恰好调一次，紧接 `install_process_jsonl_sink("main", generation=0)`，因此每轮运行恰好一个 `main-{pid}-g0.jsonl`；`g{gen}` 递增只发生在同一 main 之下的 worker 重启，天然不该切 run。
- *刻意不自动降级*，是因为文件读与 HTTP 读的**统计含义不同**（覆盖全量 vs 只有尾部样本），静默切换会让用户把抽样当全量。宁可显示错误。
- *不做静音规则持久化*：面板折叠的是**呈现**，不是**证据**。自动 burst 折叠按时间窗口聚合，良性与真实故障同样会被折叠，这正确；把某 signature 永久静音则是替用户判定"这条永远是噪声"，而系统里现在还不能给出这样的保证。
- *不加载图表库*：CSP 只允许 `script-src 'nonce-…'` + 手绘内嵌，与 `tensorView`/`monitorPanel` 保持同一约束面和体积。

## 后果

- 插件 MUST 正确 detect 并 reset 文件截断（rotation rename）。漏了这条会双倍计数并让统计逐步飘掉，`TailReader`（`src/logStore/tailReader.ts`）是 M1 优先单测目标。
- 插件与系统之间新增一份**格式耦合**（JSONL 字段、crash bundle 字段、timing 行格式）。集中到 `src/logStore/types.ts` 与 `parseEvents.ts` 单点维护；解析器永远对缺字段/坏行健忘（计数不抛）。
- 估算型数字会反复被问"为什么和系统里查到的不一样"。因此每个数字都带覆盖分母与 `estimated` 旗标，告警要求连续 3 次超阈才响。
- 本面板只依赖 `/api/system`、`/api/modules` 这两个已存在且稳定的路径，端点面不增反减。

## 备选方案与未能选用的原因

| 方案 | 未选原因 |
| --- | --- |
| 端点为主（新增 `/api/logs/aggregate` 做 group by 分位数） | 受 `QUERY_HARD_MAX`/`QUERY_SCAN_MAX_BYTES` 限制；抬高上限会把扫描开销加到主进程；系统不在时面板归零；与"文件为主"自相矛盾 → 双口径。 |
| 一级选型曾考虑的"降级到现有 API"（远端不可读时展示近似） | 覆盖语义不同，近似值容易被误当全量；现只保留"提示配置"这一条。 |
| 用时间 gap 切 run | 阈值难定：代码加载、TRT engine 反序列化都可能让事件静默几分钟，会造成 1 run 被误切成多个。 |
| 系统侧加帧级合成 rid 贯穿全链路（`frame:000123`） | 要改 rid 创建/形同接入语义（`infra/request_context.py`），影响面超出可观测性。改用"只加日志"的 `frame.request` 映射事件（设计文档 §10）。 |
| 绘入内置噪声字典（如直接静音 `net CRITICAL`） | 噪声集合会变，需改代码才能应对新刷屏。现交给可调阈值 + 自动 burst 折叠。 |
| 输出自包含 HTML 报告 | 需内嵌图表 JS，与 CSP 规则与体积约束相冲。现只做 Markdown / zip / CSV。 |
