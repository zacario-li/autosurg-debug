# AutoSurg Debug

[English](README.md) | **简体中文**

AutoSurg Debug 是用于管理和调试 AutoSurg Compute 模块及 Orchestrator 的 VS Code/Cursor 插件。

## 功能

- 从 `system/config/modules.yaml` 读取模块清单
- 在侧边栏显示 Compute、Orchestrator 和基础设施模块；跑在 LB 后的 Compute 会展开成一副本一行（`stereo#0`），带 pid、worker generation 和最后一次崩溃
- 显示模块运行状态和 Compute replica 数量
- 启动、停止和重启模块；还能给 LB 型 Compute 克隆 / 扩缩 / 单独停掉某个副本
- 绿色 **Hot-Attach**：对已运行 Compute、副本或 Orchestrator 热插 debugpy，保留进程状态
- 橙色 **Restart-Attach**：重启 Compute 再附加（会清空 init 状态）
- 一次附加所有已启用的 Compute 模块
- 一键调试完整系统，包括主进程中的 Orchestrator 和所有 Compute
- 一键启动 Orchestrator 调试会话（系统未运行时 launch `main.py`）
- 自动分配空闲的 debugpy 端口，优先用模块在 `launch.json` 里的约定端口
- 检查 YAML 语法、重复键、依赖引用和 path preset，然后让框架自己跑一次 `python -m autosurg.runtime.module_registry` 确认配置能加载
- `AutoSurg: Show Crashes` 直接读运行中系统里的 crash bundle（原因、退出码、OOM、stderr 尾部、最后一个请求），本地没日志目录也能用
- `AutoSurg: Query Module Logs` 走 ControlPlane 按级别和 `request_id` 过滤结构化日志
- 崩溃会主动弹通知，通知里已经带上原因和 stderr 最后一行
- 调试暂停时右键查看 Tensor / Mat 图像，支持切片、伪彩色和像素探针
- 交互式 3D 点云查看器：`.ply` 文件、`(N, 2..7)` 张量与 Open3D / trimesh 点云，并提供强制点云命令
- 实时 tail 系统日志流（`AutoSurg: Show System Log Stream`），支持回填、自动重连和 `rid=` 请求链串联
- 监控总览面板：实时流/模块遥测 + 跨进程任意表达式监控列表（目标进程暂停时自动采集）
- WebGL 3D 点云查看：自动识别 `(N, 3..7)` 张量、Open3D / trimesh 点云和 `.ply` 文件，支持轨道旋转、RGB / 强度 / 高度着色和逐点拾取

调试端口优先通过 ControlPlane `start_debug` 热插到已运行的 worker 或 `main.py` 主进程，不需要在 `modules.yaml` 中配置 `AUTOSURG_DEBUG_PORT`。侧边栏 Compute 行有两个调试按钮：绿色插头为 Hot-Attach，橙色循环箭头为 Restart-Attach。Orchestrator 行同样有绿色 Hot-Attach；所有 Orchestrator 共享 `main.py` 进程，因此只会产生一个主进程调试会话。

Hot-Attach / Restart-Attach 地址 Compute 时一定走 ControlPlane 的 compute 命名空间（`--compute stereo`、`--compute stereo#1`），而不是通用的 module 命名空间。这个区分不是洁癖：`start_debug --module <name>` 会先按 orchestrator 解析，所以与某个 orchestrator `display_name` 同名的 Compute 会被插到 `main.py` 里，工具报“成功”，但你在 worker 里的断点永远不挂。现在树里始终发具体旗标，attach harness 也加了专门用例防止回归。

## 安装

在 VS Code 或 Cursor 中打开命令面板，执行：

`Extensions: Install from VSIX...`

选择生成的 `autosurg-debug-*.vsix` 文件，安装完成后执行：

`Developer: Reload Window`

## 使用前提

- 工作区中包含 `system/config/modules.yaml`，或者已经配置 `autosurg.configPath`
- AutoSurg 使用包含 `start_debug` 热插的新版 ControlPlane
- `autosurg.controlPython` 指向安装了 `pyzmq` 的 Python
- 目标 Compute 环境能够导入 `debugpy`；缺少时 worker 会尝试自动安装
- VS Code/Cursor 已安装 Python 调试扩展

## 调试 Compute

1. 在目标 Compute 代码中设置断点。
2. 在命令行正常启动 AutoSurg：

   ```bash
   cd system
   python3 main.py
   ```

3. 打开左侧 AutoSurg 视图。
4. 找到目标 Compute，例如 `stereo`。
5. 模块行右侧有两个调试按钮：
   - **绿色插头**：Hot-Attach，插入当前进程，不重启、不丢状态。模块必须已在运行。
   - **橙色循环箭头**：Restart-Attach，带 debug 环境重启后再附加，进程内状态会清空。

也可右键选择 `AutoSurg: Hot-Attach Compute` / `AutoSurg: Restart-Attach Compute`。

### 副本（replica）

Compute 跑在 LB 后面时，它的行会展开成一副本一行，带 pid、generation 和是否崩过。复本行的 Hot-Attach 发的是 `--compute stereo#1`；但 `start_debug` 这个 RPC 是经服务级 LB 投递的，落在哪个副本取决于谁空闲，所以多副本时要么先缩到 1 个副本，要么克隆一个专用副本：

- **克隆副本**：在 LB 背后面多拉一个副本，这是得到一个“只有我的请求会打进去”的进程的最省事做法。
- **调整副本数**：设定期望数量，上限是模块的 `max_replicas`。
- **停掉这个副本**：只动它，不碰兄弟副本。

Restart-Attach 会索要一个可预测的端口：模块自己声明了 `env.AUTOSURG_DEBUG_PORT` 就用它，否则用 `autosurg/infra/debugpy_runtime.py` 里的约定端口（`qwenhl` 5678、`ll` 5679、`tracker` 5680、`ikpt` 5681、`stereo` 5682、`calib` 5683、orchestrator 5684，第 *n* 个副本是基盘 + *n*）。这样手写 `launch.json` 附加和点树里按钮会落在同一个端点上。把 `autosurg.preferConventionalDebugPorts` 设为 `false` 则始终从 `autosurg.debugPortBase` 往上扫。

## 不拉整个系统调单个 Compute

上面的入口全部需要 `main.py`，因为它们插的是 supervisor 已经管着的 worker。只想快速改 `<compute_package>/compute_<module>.py`（不用 Gateway、Orchestrator、Ingress、相机）时，用 Compute 行上的第三个按钮：

`AutoSurg: Dummy-Attach Compute（独立灌帧调试）`

它自己用 debugpy 拉起 `autosurg/workers/run_compute_worker.py`（ADR-0005 之前的 `workers/` 布局仍然兼容，一个 VSIX 两边都能用），并把 standalone 启动**不会**自动做的部分补齐：

- **解释器**：取 `modules.yaml` 里该模块自己的 `python:` / `conda_env:`（`${MAIN_PYTHON}` 或解析不到的 conda 环境会降级为手动选）。
- **`env:` 块**：原样注入（`LL_MODEL_PATH`、`CUDA_VISIBLE_DEVICES` 等）。standalone 不会下发这些，所以手工起的 worker 通常死在 `on_setup` 里。
- **SHM key**：按该模块 `depends_on` 的 ingress 预选，灌的就是它读的。YAML 里 kind 是 `frozen_pool` 的 key 会被标出来：`--dummy-shm` 只能创建 ring buffer，这类 key 需要真实段（走 `autosurg.dummyExtraArgs`）。
- **灌帧来源**（`random:WxH`、硬盘图、视频），按模块记忆，并在启动前先做一次尺寸预检。

预检存在的原因是“进程起来了”不等于“读得到帧”。`--dummy-shm` 现在直接照抄同一份 modules.yaml 里 `shared_memory:` 的 `capacity` / `max_data_size` / `overwrite_mode`，所以帧只要比生产槽位上限大，就要等 import 开销全付完才报 `ValueError: dummy payload ... exceeds max_data_size`。预检用将来跑 worker 的那个解释器，在几百毫秒内把同一个判断做一遍，给出可用的尺寸，并给出这次调试会占用多少 /dev/shm。

默认项是裸 `random`（1920×1080 左右拼接噪声，约 2.9 MB/帧），因为它就是生产实际承载的帧尺寸；`random:960x540`（约 0.7 MB）留给 /dev/shm 很小的容器。按仓库自带配置，每个帧 key 会分配 capacity × max_data_size = 512 MiB（实测：帧 + 腕部 + action 全开共 1225 MB，占本机 137 GB 的 0.89%），所以在笔记本上跑之前值得看一眼预检打印的占用行。stereo / tracker 真正需要的是硬盘图（左右拼接，宽约为高的两倍）。

### 必须有人发请求

帧是启动时灌一次然后 Idle 的：compute 循环只在收到 RPC 时执行业务代码，所以附上去的调试器只会等。worker 回应 ping 后，插件会提供

`AutoSurg: 向 Dummy Worker 发送请求`

它可以发 `ping` / `probe` 或任意自定义 JSON。请求端点走独立的 `ipc:///tmp/autosurg/dummy/<module>.rep.sock`，碰不到真实系统的 socket。反过来说它也**不会**被路由：standalone worker 不在任何 ComputeRegistry 里，你不发请求就永远没人发。

断点挂起时 worker 不会回包，所以 `autosurg.dummyRequestTimeoutMs` 默认给得很宽，超时的提示也会区分“没起来”和“被你断点堵住了”。

## 调试全部 Compute

保持命令行中的 `main.py` 正常运行，然后通过命令面板执行：

`AutoSurg: Debug All Compute Modules`

插件会依次热插并附加所有已启用的 Compute。每个 Compute 使用独立调试端口和独立调用栈。未运行的模块仍会按原路径拉起。

## 调试完整系统

完整系统调试同时覆盖 `main.py` 中的所有 Orchestrator 和全部已启用的 Compute。

1. 停止命令行中已经运行的 `main.py`。
2. 点击 AutoSurg 模块视图顶部的 Debug Full System 按钮，或者执行：

   `AutoSurg: Debug Full System`

3. 插件以 Debug 模式启动 `main.py`。
4. ControlPlane 就绪后，插件依次热插并附加每个 Compute（无需为调试再重启一遍）。

断点暂停某个 Compute 时，该模块无法处理 RPC 请求，依赖它的业务调用可能发生超时。调试 GPU 模块时，首次加载模型仍可能需要较长时间。

## 调试 Orchestrator

Orchestrator 与 Supervisor 运行在同一个 `main.py` 进程中。对任意一个 Orchestrator 做 Hot-Attach，都会在该进程内 `debugpy.listen()`（约定端口 5684），然后附加调试器；其余 Orchestrator 的断点也会命中同一会话。

1. 在命令行正常启动 AutoSurg：

   ```bash
   cd system
   python3 main.py
   ```

2. 在目标 Orchestrator 代码中设置断点。
3. 打开左侧 AutoSurg 视图，找到目标 Orchestrator，点击绿色 **Hot-Attach**。

也可右键选择 `AutoSurg: Hot-Attach`。重复点击其它 Orchestrator 不会再开第二条会话。

系统尚未运行时，仍可用原来的 `AutoSurg: Debug Orchestrator` 以 Debug 模式启动 `main.py`。若主进程已经在 F5 / Full System 会话下，插件会复用该会话，不再二次 attach。

断点暂停时会卡住整个主进程（所有 Orchestrator、Gateway、ControlPlane），依赖它们的业务调用可能超时。

## 调试时查看 Tensor / Mat

**示例 —— 在同一个断点处查看当前相机画面与实时点云：**

![断点处的 tensor 图像与强制点云](https://raw.githubusercontent.com/zacario-li/autosurg-debug/main/docs/view_img_ply.jpg)

1. 附加 compute 进程（单模块调试或整套多开），停在目标行 —— 图中
   `_handle_run_point_cloud` 刚解码出左右视图并算出了 `point_cloud`。
2. 图像：点击变量面板中 `left` / `right` 的眼睛图标（或悬停/直接命令
   "查看 Tensor…"），上方面板渲染 `(H, W, 3) uint8` 画面，支持 RGB/BGR→RGB
   切换、batch/channel 滑杆与缩放 HUD；标题旁的芯片显示
   `1080×1920×3 · uint8`。
3. 点云：对 `point_cloud` 右键 → "以点云查看(强制)"，第二个面板即渲染，
   芯片显示降采样后的 `PCL 2,073,600 pts`；点大小、着色（这里是 viridis
   强度）、up 轴与自由旋转都可以实时调节。
4. 右侧 Stats 卡片实时给出 dtype/shape/min/max/mean/NaN；*快照* +
   Compare 可用于对同一表达式的两帧做差异对比。

在断点暂停后，可以用图形方式查看 `torch.Tensor`、`numpy.ndarray`、PIL Image、OpenCV 图像，以及 C++ `cv::Mat`。

1. 在 Variables 或 Watch 窗口中右键变量，选择 **AutoSurg ▸ 以图像 / Tensor 查看**。
2. 也可以在 Python 代码中选中表达式后按 `Ctrl+Alt+I`（macOS 为 `Cmd+Alt+I`）。
3. 视图支持滚轮缩放、拖拽平移、Fit / 1:1、Batch/Channel 切片、伪彩色和 BGR/RGB 切换。
4. 放大到 400% 以上会显示像素网格；鼠标悬停会显示坐标和原始数值。
5. 默认开启 Auto：单步 F10 / F11 后，已打开的视图会自动刷新。
6. 鼠标悬停在代码中的张量/图像变量上时，会显示迷你缩略图；点击 hover 里的链接可打开完整视图。
7. 多通道张量可点击 `Grid` 平铺通道；点击某个缩略图进入该通道。
8. `Snapshot` 保存当前画面，Diff 可选左右对比或残差热力图，也可与另一个表达式比较。

数据在调试进程内存中编码为 PNG，通过 DAP 传到 Webview，不会写临时文件。

悬停缩略图可用设置 `autosurg.tensorHover` 关闭。

## 查看点云

形状为 `(N, 3)` ～ `(N, 7)`（xyz，可带强度或 RGB）的数组、Open3D / trimesh 点云对象以及 `.ply` 文件，会在同一个查看器中以可交互的 3D 点云渲染：

1. 暂停时右键点云变量选择 **AutoSurg ▸ 以图像 / Tensor 查看**；用 **AutoSurg ▸ 以点云查看 (强制)**（变量 / Watch 右键或选中代码）跳过自动判断强制按点云渲染；或用 `AutoSurg: Open Point Cloud (PLY)...` 打开 `.ply` 文件（资源管理器右键菜单也提供入口）。
2. 拖拽旋转，Shift+拖拽（或中键拖拽）平移，滚轮缩放，`Fit` 重新居中。
3. `Color` 可选 Auto / Gray / Intensity / RGB / Height 着色；`Up` 切换 Z / Y / X 上方向；`Size` 调节点大小。
4. 鼠标悬停在点上可查看序号、坐标和颜色 / 强度值。
5. 自动识别只是启发式。若变量被当成图像/热图打开但你确定它是点云，直接用查看器工具栏的 `View` 下拉（Auto / Image / Point Cloud）强制切换——强制模式还支持自动识别不会碰的 `(3, N)` 转置、`(B, N, C)` 批量和 `(N, 2)` 平面布局。

超过 15 万点会均匀降采样后再传输，侧栏统计始终基于完整点云。PLY 支持 ASCII、binary_little_endian、binary_big_endian 三种格式，可带 `red/green/blue` 与 `intensity` 属性。

## 监控面板

`AutoSurg: Open Monitor Panel`（侧边栏标题栏的仪表盘图标）打开通用监控面板：

- **Streams · live**：每路图像流的 fps（带迷你曲线）、帧号、网络延迟，约 2.5s 轮询系统 WebUI，不需要调试器。
- **Modules**：全部模块 running / restarting / stopped 一眉状态卡片。
- **Watches**：点 **+ Watch expression**，选目标进程（Orchestrator 或任意已附加 Compute），输入任意表达式，如 `tracker.pose`、`last_depths.mean()`。受调试协议限制，表达式只能在进程**暂停时**求值——命中断点/单步/暂停的瞬间全表自动刷新，每行显示值、目标进程和新鲜度；千万级张量自动抽样，坏 `__repr__` 对象不会卡死面板。
- **Recent events**：来自系统事件总线的模块生命周期事件（started / crashed / restarted）。

想要任意变量的**持续活数据**？需要在每个 worker 内加一个只读求值 action（这是调试协议的根本边界，不是实现取舍），可与系统维护者协商加一个 `watch` action。

## 系统日志流

`AutoSurg: Show System Log Stream` 通过系统 WebUI 的 WebSocket 实时 tail 正在运行的系统的日志（端口 = ControlPlane 端口 − 8，默认 **5552**；可用 `autosurg.webuiPort` 覆盖）。先回填最多 200 条缓冲日志，然后实时跟随，并按指数退避自动重连。每行包含时间、级别、来源；存在时附带 `rid=<请求 id>`，可把一次业务请求在 gateway → orchestrator → compute 三段日志串成完整链路。

默认在**终端**（不产生进程的伪终端）中渲染以显示颜色：级别、时间、来源遵循 Loguru 默认配色（`autosurg.logView = terminal`）。VS Code 输出面板从 API 上就无法渲染 ANSI 颜色，若更习惯它的搜索可以设为 `output`（纯文本）或 `both`。来自日志流的转义序列会做净化：颜色码透传，其余（光标/备用屏/OSC 控制序列）一律剥离，恶意日志行无法篡改你的终端。关闭日志终端即断开日志流，再次运行命令即可重连。

## 配置检查

点击 AutoSurg 模块视图顶部的检查按钮，或者执行：

`AutoSurg: Validate Configuration`

检查结果会显示在 Problems 面板里。两个检查器各自发言：插件自己的 YAML 检查（语法、重复键、依赖引用、path preset，能定位到列），以及框架自己的校验器 `python -m autosurg.runtime.module_registry --config <path>`（用 `autosurg.controlPython` 跑）。后者才是让插件跟上当前 schema 的关键：字段名白名单、`workspace:` 包名、`shared_memory:` 类型、副本与 `load_balance` 组合、orchestrator 的 `requires` 接线、端口冲突都是 registry 的规则，在 TypeScript 里抄一份只会让插件在 schema 加字段后的那一周继续说“合法”。那个解释器 import 不了 `autosurg` 时降级成 Information 提示，而不是误报绿灯；可用 `autosurg.validateWithFramework` 关掉。

## 崩溃现场怎么看

`AutoSurg: Show Crashes` 列出运行中 supervisor 记录的 crash bundle，选中后打开成一份可读文档：原因、退出码 / 信号、OOM 标记、auto-restart 状态、崩之前在服哪个请求、stderr 尾部，后面跟原始 bundle。查询走 ControlPlane，所以 `system/log/` 在 GPU 机上、本地没挂载时照样能用。`stderr_path` 本地可读时会直接帮你打开，否则把路径复制出来方便 `scp`。

同样的信息也会主动送上门：`module:crashed` 会发到系统 event bus，插件收到后弹通知，内容含原因、退出码、OOM 和 stderr 最后一行，带 **Open Crash Bundle** / **Show Module Logs** / **Copy Summary** 三个按钮。所以你在改其他文件时 worker 挂了，会当场知道，而不是等下一个请求超时才发现。

`AutoSurg: Query Module Logs` 是不依赖本地日志目录的 grep：按级别和可选 `request_id` 过滤结构化事件日志（在复例行上就只看该副本），结果以文档打开。崩溃后你需要的正是这种“看还活着的进程在崩溃前后做了什么”的能力，而不是一个 terminal 历史缓存。

## 插件设置

- `autosurg.configPath`：`modules.yaml` 路径；相对路径以工作区根目录为基准
- `autosurg.controlHost`：ControlPlane 地址，默认 `localhost`
- `autosurg.controlPython`：运行 ControlPlane 客户端的 Python，默认 `python3`
- `autosurg.diagnosticsFolder`：`attach-attempts.jsonl` 的存放目录；留空表示扩展的全局存储目录
- `autosurg.debugPortBase`：自动寻找调试端口的起始值，默认 `5678`
- `autosurg.preferConventionalDebugPorts`：Restart-Attach 优先索要模块自己的 `AUTOSURG_DEBUG_PORT`，其次用约定的 `launch.json` 端口（第 *n* 副本 = 基盘 + *n*），而不是从 `autosurg.debugPortBase` 拿第一个空闲端口；默认开
- `autosurg.validateWithFramework`：配置校验时跑框架自己的 `module_registry` 校验器，默认开
- `autosurg.webuiPort`：日志流和副本操作用的 WebUI 端口，`0` 表示 ControlPlane 端口减 8（`5552`）
- `autosurg.logDir`：日志分析面板的目录。留空时先跟框架自己的变量走（`AUTOSURG_LOG_DIR`，再是 `<AUTOSURG_WORKSPACE>/log`），最后才按 modules.yaml 同级的 `<system>/log` 推导——启动时已经设了这两个变量的场景就不需要再填这里；面板状态条会写出最终用的哪一个
- `autosurg.dummyNFrames`：每个 dummy 段前面多少槽灌帧，默认 `8`；它不决定段的体积，capacity 与 max_data_size 直接照抄 modules.yaml
- `autosurg.dummyFrameSource`：默认灌帧来源（`random`、`random:WxH[:mono]`，或图片/视频路径）；留空等于裸 `random`，也就是生产尺寸的噪声帧。槽位上限完全由 modules.yaml 决定，不由插件决定
- `autosurg.dummyShmKeys`：不按 `depends_on` 推导，直接指定要灌哪些 key
- `autosurg.dummyEndpointDir`：端点前缀，默认 `ipc:///tmp/autosurg/dummy`，dummy 调试不会碰到真实系统 socket
- `autosurg.dummyExtraArgs`：额外原样追加的命令行参数，例如真实的 `--shm ...:frozen_pool`
- `autosurg.dummyPreflight`：启动前先探测灌帧参数，默认开启
- `autosurg.dummyReadyTimeoutS` / `autosurg.dummyRequestTimeoutMs`：等 worker 就绪的 ping 预算，以及一个请求最多等多种回复
- `autosurg.dummyConsole`：worker 的 stdout 去处，默认 `integratedTerminal`（这样 Ctrl+C 能递到）
- `autosurg.tensorHover`：调试暂停时在代码悬停处显示张量缩略图，默认开启

## 常见问题

### 无法获取模块状态

确认 `main.py` 正在运行，并且 `autosurg.controlPython` 所指向的环境安装了 `pyzmq`。

### 调试时模块一直没有 ready

检查 `system/log/latest_log.log` 中目标 worker 的启动错误。常见原因包括 Python 环境错误、CUDA 库缺失或 debugpy 无法导入。

### 调试后业务请求超时

热插成功后即可发业务请求。若程序停在断点上，该 Compute 的 RPC 会等待并可能触发客户端超时。

### 热挂载失败

Hot-Attach 不会悄悄重启任何东西：注入失败时会停下并告诉你原因。提示语只会给一个具体成因，例如

- `stereo: debugpy is not importable inside the target module [debugpy_import_failed]` → 在该模块使用的解释器里装 `debugpy`；
- `stereo: ControlPlane does not support start_debug at all [action_not_supported]` → 正在运行的 `main.py` 早于热挂载支持；重启系统，或改用 Restart-Attach；
- `stereo: The worker is listening, but VS Code did not start the attach [attach_refused]` → 另一个窗口的旧会话还占着端口；执行 *Developer: Reload Window*；
- `stereo: Could not reach the ControlPlane [control_plane_offline]` → 先启动 `main.py`，或修正 `autosurg.controlHost`。

每个失败提示都带 **复制诊断信息** 按钮（也可用命令 `AutoSurg: Copy Attach Diagnostics`，或模块视图标题上的报告图标）。内容包含插件/VS Code 版本、ControlPlane 地址、当前调试会话、已保留端口，以及最近若干次挂载尝试与原始回复——把它粘给别人，比复述“我点了哪几个按钮”有用得多。每次尝试也会追加写入 `attach-attempts.jsonl`（扩展全局存储目录）；把 `autosurg.diagnosticsFolder` 指向共享目录即可集中收集。

只有你主动选择 **Restart-Attach** 时才会重启模块（进程内状态会清空）。如果你希望它自动重启，那是一个需要明说的选择：自动重启会掩盖“到底是不是 debugpy 注入本身坏了”。

### 热插报成功，但 worker 里的断点就是不挂

先看会话附到的到底是哪个进程：监听在 `main.py` 里就说明名字被当 orchestrator 解析了。树里现在用 `--compute` 地址 Compute，所以只剩两种情况会重现：手工用 `--module` 附加，或者两个窗口同时附。多副本时一个 RPC 只会打到其中一份——先缩到单副本，或者克隆一个只给你自己调。

### Debug Full System 报“已有实例在跑”

能读到运行目录（`/tmp/autosurg/<pid>/instance.json`）时，提示会把那个实例写清楚：pid、工作区、配置路径。这才能区分“同事的会话”和“自己残留的孤儿进程”，**Copy Instance Info** 会把同样的内容复制到剪贴板。确实要开第二个实例时用 `AUTOSURG_ALLOW_CONCURRENT_INSTANCE=1` 绕过守卫。

## 作者

Zacario Li  
<zacario.li@outlook.com>

## 许可证

MIT
