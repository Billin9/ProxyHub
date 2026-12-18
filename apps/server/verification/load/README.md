# PH27 压测与资源上限验证

本目录提供 ProxyHub 首版（单容器：Node 应用 + Mihomo + 无头 Chromium）在**隔离单容器 + 受控网络**下的压测脚本与对照记录，用于确定并发、超时、资源限制默认值，并回归慢源、异常压缩、体积/条目超限与整轮中断语义。

> 证据分类：本目录全部运行在隔离 Docker 单容器与本地受控模拟网络（`*.mock.test`，模拟 Shadowsocks 出口、模拟 Gemini 页面、模拟 GeoIP、模拟订阅源）上；2,000 候选、200 候选与 10,000 行渲染数据均为仓库同规则合成数据。**不访问真实第三方订阅、代理节点、真实 Gemini 或真实设备**，不构成真实线路/设备验收证据。

## 文件

| 文件 | 说明 |
| --- | --- |
| `run.py` | 统一入口：可选构建镜像，运行 `matrix`、`faults`、`early` 场景并写脱敏 JSON 记录 |
| `harness.py` | 测试 CA/证书、HTTPS 客户端、受控网络 sidecar、应用容器、规模合成数据与场景文件生成、探针日志解析 |
| `mock-load-network.mjs` | 压测专用受控网络：按场景生成 N 个 Shadowsocks 节点（每节点独立端口/密码，共享目标服务按唯一回环地址区分节点）、源路由故障模式、GeoIP 与反向代理 |
| `scenario_matrix.py` | 镜像启动/浏览器可用性、10,000 行渲染基准、200/2,000 候选 × 浏览器并发 1/2/4 × 订阅数 1/10/100 矩阵、并发读取与撤销延迟 |
| `scenario_faults.py` | 慢源、坏压缩、条目/下载/解压体积超限、损坏 YAML：整源拒收、旧缓存保留、其他来源不受影响、逐轮复测旧缓存、撤销可见 |
| `scenario_timeout.py` | 单页 30 秒超时：慢页面节点 30 秒归为暂时无法确认、整轮正常结束，快速与受限节点按预期判定 |
| `scenario_early.py` | 2,000 候选仅一条早到通过（其余单项超时、整轮正常发布该条）；整轮截止/取消/内核异常中断不部分发布、旧版时间保留、撤下落选项、迟到响应与原卷重启资格 |
| `browser_check.py` | 容器内无头 Chromium 启动与聚焦/输入/清空检查 |
| `render_benchmark.py` | 容器内真实页面渲染 10,000 行合成数据（拦截 API 返回合成快照，记录耗时、DOM、JS 堆与容器内存） |
| `records/linux-arm64.json` | arm64 原生指令集（OrbStack Linux arm64 引擎）原始记录 |
| `records/linux-amd64.json` | amd64 模拟运行（arm64 引擎模拟，非原生硬件）原始记录 |
| `RECORD.md` | 汇总、默认值依据、arm64/amd64 对照与未覆盖项 |

## 运行

依赖：Docker CLI 与引擎、Python >= 3.11、`uv`（脚本仅用 Python 标准库；`openssl` 生成测试证书）。脚本从仓库根目录执行。

```sh
# 构建镜像并运行全部场景（arm64；首次构建约数十秒，矩阵约十几分钟）
uv run apps/server/verification/load/run.py --platform linux/arm64 --output linux-arm64.json

# 复用已构建镜像；只运行某些场景或矩阵子集
uv run apps/server/verification/load/run.py --platform linux/arm64 \
  --no-build --image proxyhub/app:ph27-arm64 \
  --scenarios faults --output faults-test.json

# 只跑指定矩阵用例
uv run apps/server/verification/load/run.py --platform linux/arm64 \
  --no-build --image proxyhub/app:ph27-arm64 --scenarios matrix \
  --matrix-cases c200-b2-s1,c200-b1-s1,c200-b4-s1 --output matrix-subset.json
```

可选矩阵用例：`c200-b2-s1`、`c200-b1-s1`、`c200-b4-s1`、`c200-b2-s10`、`c200-b2-s100`、`c2000-b2-s1`、`c2000-b2-s100`。

`--merge` 可与已有 `--output` 记录合并补跑结果（矩阵按用例 ID 覆盖，其他场景按场景名覆盖）。

每个容器/数据卷与受控网络均为临时资源，结束后自动删除；测试专用开关（`PROXYHUB_ISOLATED_TEST_MODE=1`、`PROXYHUB_TEST_ALLOWED_ADDRESSES=<sidecar IP>`、`PROXYHUB_TEST_IGNORE_CERT_ERRORS=1`）只存在于隔离容器，生产部署保持默认值。

## 指标口径

| 指标 | 采集方式 |
| --- | --- |
| 整轮耗时 | 任务 `startedAt`→`finishedAt`（ms），同时记录提交到完成的 `wallMs` |
| 内存峰值 | 应用容器 cgroup v2 `/sys/fs/cgroup/memory.peak`（矩阵与启动为 1 GiB 限制；渲染基准为 2 GiB 限制以测得实际峰值），并记录 `oom_kill` 事件 |
| 排队 | 应用日志脱敏 `[probe]` 汇总：`maxActiveJobsObserved`（轻量并发峰值）、`maxActivePagesObserved`（浏览器并发峰值）、`maxActivePerNodeObserved`（单节点页面峰值）、`maxQueuedWaitersObserved`（浏览器页面排队峰值）、`browserTotalAcquired`、`itemTimeouts`、`pageTimeouts`、`droppedStaleResults` |
| 失败率 | `probeFailureRate=(jobCount-completedJobs)/jobCount`；`itemTimeouts/pageTimeouts` 为单项/页面超时；`verdictRates` 区分受控节点的预期未知/受限判定，不当作探测请求失败 |
| 候选数与重复请求数 | 候选数 = 本轮检测节点数；每个候选的页面文档请求单独计数（排除 favicon 等附加资源）。因并发绑定重载触发页面/出口步骤重试时，`repeatedPageRequests` 与每节点请求分布单独列出 |
| 撤销延迟 | 检测进行中调用 `POST /api/links/:id/revoke` 的 API 耗时，以及随后订阅地址首次返回 `404` 的可见延迟；同时核对 `Cache-Control: no-store` 与链接历史 `revoked` |
| 渲染 | 页面加载到 10,000 行全部进入 DOM 的耗时（`renderMs`）、行元素数、DOM 节点数、`performance.memory` 堆占用、容器 cgroup 内存峰值与截图 |

## 场景与断言

- **matrix**：每个用例使用全新应用容器与数据卷；先用单节点 bootstrap 建立基线，再切换为 200/2,000 规模清单提交全量任务。校验规模夹具预期计数（可访问/受限/未知/重复出口/延迟失败/排名出口/上限 5、10 入选数）、每个候选至少且最多 2 次页面文档请求、检测请求不随订阅数增加、配置专属节点地址读取一致、1 GiB 内存下无 OOM。基线用例在检测进行中并发读取快照/来源/订阅并撤销一条独立快捷地址。
- **faults**：两个来源 A/B 各 3 个节点；对 B 依次注入 `bad-gzip`、`entries-over`（5,001 条）、`bytes-over`（>4 MiB）、`decompressed-over`（解压 >8 MiB）、`corrupt`、`slow`（35 秒延迟，超时 30 秒）。每个模式校验：整源拒收、`failed_using_cache`、`listVersion/nodeCount/lastSuccessAt` 不变、错误消息匹配、旧缓存节点被逐轮复测、其他来源不受影响、整轮正常完成。慢源期间并发读取快照/来源/订阅全部 200 且旧发布状态一致；最后撤销快捷与小火箭链接均立即 404 且历史标记 `revoked`。
- **timeout30**：3 个受控节点（快速通过、页面延迟 35 秒、明确受限），使用 `PROXYHUB_PAGE_TIMEOUT_MS=30000`、`PROXYHUB_ITEM_TIMEOUT_MS=60000` 和 `PROXYHUB_UNKNOWN_RETRIES=0` 隔离单页超时，核对慢节点在 30 秒左右（<35 秒）归为 `unknown/timeout`、整轮正常并只发布快速节点。
- **early**：2,000 候选清单中仅早到节点快速通过，其余节点出口延迟 3 秒，设置 `PROXYHUB_EGRESS_TIMEOUT_MS=1000` 触发一次复测，最终只计 1,999 个出口超时。正常结束轮只发布早到节点并撤下旧版未通过节点及其小火箭链接。另测整轮截止（`timeout`）、取消（`cancelled`）、内核异常（杀死 Mihomo 进程，`engine_exit`）：不发布部分新通过项，保留仍有资格旧版与原发布时间，撤下明确落选旧节点并撤销其链接，等待迟到响应后快照不变；取消场景再以原数据卷重启容器核对旧资格、时间与链接状态。
