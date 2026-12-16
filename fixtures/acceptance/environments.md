# 13 组验收的验证环境与证据分类

> 配合 [`cases.json`](./cases.json) 与 [`results-table.md`](./results-table.md) 使用。原则：**离线样例、模拟服务、真实线路、设备四类结果分开记录**；既有实验仅作参考，未执行项目保留待测。

## 1. 通用环境基线

所有测试使用隔离实例、脱敏模板、虚构凭据与独立数据卷；不操作主工作区、真实订阅、真实节点或真实管理员密码。

记录模板统一要求：

| 项 | 内容 |
| --- | --- |
| 实例 | 分支/提交 SHA、镜像摘要、部署方式、管理基址（脱敏） |
| 运行时 | 容器运行时与版本、内核、平台/架构、权限/能力 |
| 时间 | 开始/结束时间（UTC+8 与 UTC）、虚拟时钟设置与偏移 |
| 浏览器 | Chromium/Playwright 版本、无头/有头、视口、缩放、独立环境策略 |
| 设备 | 型号、系统版本、客户端名称与版本、安装方式 |
| 输入 | fixture 相对路径与 SHA-256、修改记录（若有） |
| 证据 | 日志、JSON、截图、抓包/网络日志、字节 diff、性能原始数据、存放位置 |

### 4 类证据定义

| 分类 | 含义 | 典型样例 |
| --- | --- | --- |
| 离线样例 | 仓库内静态脱敏文件；无需网络与实例即可核对结构与预期 | `sources/*`、`templates/*`、`pages/*`、`datasets/*` |
| 模拟服务 | 本地受控 HTTP 服务、可控出口、可控 DNS、故障注入或测试时钟 | `mock/scenarios.json` 声明的来源/页面/延迟/故障路由 |
| 真实线路 | 真实第三方代理节点与真实 Gemini 页面；只作边界验证与反例记录 | 真实受限页、验证码、登录拦截、真实出口漂移 |
| 设备 | 真实操作系统与客户端：Clash/ClashX Meta、Quantumult X iOS、Shadowrocket iOS | 配置导入、本机缓存、单节点链接、二维码 |

## 2. 各组验证环境

| 组 | 分类 | 必需组件 | 可复用 fixture | 环境搭建 / 执行要点 | 外部依赖与阻断风险 |
| --- | --- | --- | --- | --- | --- |
| 01 偏好和排名 | 离线样例 + 模拟服务 | 隔离实例、来源路由、浏览器/API 客户端 | `datasets/ranking-8c7e.json`、`zero-pass-restricted-pair.json`、`tie-same-name.json`、`normal-8c7e.yaml` | 以模拟探测结果注入节点判定；记录切换上限前后请求计数 | 无真实线路/设备要求 |
| 02 Gemini 访问判定 | 离线样例 + 模拟服务 + 真实线路 | 本地页面服务（支持 35s 延迟）、无头 Chromium、网络日志 | `pages/*`、`datasets/gemini-verdict-matrix.json`、`mock/scenarios.json#page_routes` | 每次检测全新未登录 context；检查聚焦/输入/清空/未发送；按判定分支截图 | 真实受限/验证码/登录拦截反例需真实线路，当前待测 |
| 03 模板保真 | 离线样例 + 模拟服务 | 隔离实例、网络隔离/外连日志、字节 diff 工具 | `templates/*`、`templates/index.json` | 用 `byte_span` 做精确替换与保留字节校验；预览时监控外连 | QX 以文件验证为主；客户端导入归第 12 组 |
| 04 故障回退 | 离线样例 + 模拟服务 | 隔离实例与持久卷、mock 来源路由、虚拟时钟/重启、存储故障注入 | `source-200*.json`、`responses/*`、`multi-source-update.json` | 按 routes 切换响应；重启与跨 03:00 UTC+8；记录缓存哈希/成功时间/发布时间 | 写满注入需要隔离卷或挂载配额；不得对真实卷操作 |
| 05 发布一致性 | 离线样例 + 模拟服务 | 隔离实例、虚拟时钟、并发/取消/延迟回包注入、mock 探测结果 | `publish-consistency.json`、`publish-dedupe-winner-aba.json`、`publish-*.yaml` | 按 `profiles` 驱动每轮结果；记录范围、时间、单节点令牌短编号状态 | 无外部依赖；调度时序需可重复 |
| 06 重启与旧卷恢复 | 模拟服务 + 真实线路（可选） | 隔离容器与数据卷、宿主 Docker 交互入口、卷快照、断电/写满注入 | 用 `sketch-round` 与模板产生有效地址；`mock/scenarios.json#fault_injection_controls` | 断电模拟在写清单/发布/撤销前后；旧卷恢复必须在宿主机隔离下执行并走确认流程 | 需要容器/宿主权限；**风险高，禁止操作真实数据卷**；旧卷挂载需人工或高权限脚本 |
| 07 多标签独立性 | 离线样例 + 模拟服务 | 隔离实例、两个共享同源存储的浏览器标签页、故障注入 | 模板样例、`sketch-round.json`、`ranking-8c7e.json`、`mock/scenarios.json#network_faults` | 同一 browser profile 开两个标签页；记录 localStorage 与请求操作标识 | 无外部依赖 |
| 08 状态、窄屏与键盘 | 离线样例 + 模拟服务 + 设备（补充） | 隔离实例、Chromium 视口/缩放、键盘与对比度检查工具、真实手机浏览器（可选） | `sketch-round.json`、`ui-states.json`、`long-ipv6.json` | 390×844、320px、200% 缩放、长 IPv6；逐状态截图与焦点/触控/对比度测量 | 屏幕阅读器实测建议人工补充 |
| 09 隔离与探测归属 | 模拟服务 + 真实线路（可选） | 隔离网络、Mihomo 内核（按节点监听器）、2 个可控出口、目标 stub、可控 DNS、Chromium、真值日志 | `probe-attribution.json`、`protocol-compat.json`、`pages/*` | 以 `probe_id` + 对端 IP + 目标日志三维核对；记录内核版本/权限/端口；禁止真实外网 | 需要容器网络与可控出口环境；真实线路仅可选补充 |
| 10 管理和分发权限 | 离线样例 + 模拟服务 | 两个隔离实例（未初始化/已初始化）、HTTPS 反向代理测试基址、虚拟时钟、API/浏览器客户端 | `sketch-round.json`、`ranking-8c7e.json`、模板样例、`mock/scenarios.json#auth_faults` | 覆盖未初始化、限流、30 天边界、跨站写入、令牌隔离、管理链接撤销；记录短编号 | 可信 HTTPS 基址与代理配置需准备；禁用缓存头需实测 |
| 11 登录与模板流程 | 离线样例 + 模拟服务 | 隔离实例、浏览器、模板样例、键盘自动化 | `boundary-inputs.json`、`templates/*` | 覆盖初始未设置密码、显隐、限流、重登与完整模板创建流程 | 需按实现文档确认名称长度上限（草图 maxlength=60） |
| 12 设备可用性与缓存 | 离线样例 + 模拟服务 + 真实线路 + 设备 | 隔离实例（设备可达的 HTTPS 基址）、mock 两轮排名、Clash/ClashX Meta 环境、iPhone + Quantumult X、iPhone + Shadowrocket | `sketch-round.json` 与 `round2.json`、`path-*.yaml`、`fidelity-bom-crlf.*`、`mock/scenarios.json` | 同一时段记录实例与设备；两轮刷新；显式/省略 path 对照；QX 与 Shadowrocket 必须真机 | **QX 与 Shadowrocket 仅 iOS**；无真机则标 `blocked`/待测，不能用文件验证替代；ClashX GUI 操作需人工或 GUI 自动化 |
| 13 资源退化 | 离线样例 + 模拟服务 + 真实线路（可选） | arm64 与 amd64 构建/运行环境、精简单容器、规模生成器、慢源/超限/坏压缩路由、性能监控 | `source-200.json`、`scale-13.json`、`generator --scale-out`、`bad-gzip.bin` | 生成 2,000/10,000 数据；记录硬件/镜像摘要/采样周期；按矩阵测并发与订阅数 | 需要双架构环境与资源限制手段；真实线路仅用于对照，不影响核心断言 |

## 3. 规模数据生成

```sh
# 生成 2,000 节点 YAML/数据集与 10,000 行渲染数据（输出到任意临时目录）
uv run fixtures/tools/build_fixtures.py --scale-out /tmp/proxyhub-ph02-scale

# 校验已提交 fixtures（含上述生成器）
uv run fixtures/tools/validate_fixtures.py --with-scale

# 重建受控生成文件与 manifest.json（修改模板/页面/文档后执行）
uv run fixtures/tools/build_fixtures.py
```

生成器确定性输出，不访问网络；2,000 条预期为 checked 2000、accessible 1400、restricted 400、unknown 200、ranked 1200，上限 5/10 入选 20/40。

## 4. 环境阻断与待测声明

- 第 02 组：真实 Gemini 的明确受限、验证码、登录拦截反例缺少真实线路时保留待测；既有 4 节点匿名检测数据仅作参考。
- 第 06 组：旧卷恢复、断电/写满与宿主机确认流程需要容器/卷操作权限与人工确认；未执行前保持待测，禁止用主工作区或真实数据卷试验。
- 第 09 组：可控出口、双栈/DNS/策略丢失环境依赖隔离网络与内核；既有 docker-probe 报告仅作参考。
- 第 12 组：Quantumult X 与 Shadowrocket 必须真机 iOS；ClashX Meta GUI 未操作时不能勾选通过；QX 文件验证不能替代客户端实测。
- 第 13 组：arm64 与 amd64 精简单容器、内存限制与并发矩阵需要实际硬件/运行时资源；既有 ARM 报告仅作参考。

## 5. 模拟服务实现约定（给后续测试脚手架）

`mock/scenarios.json` 为声明式清单，后续 PH 测试只需按下列约定把 fixture 挂到本地服务：

1. **来源路由**：`source_routes.<name>` 指定 `status`、`content_type`、`headers`、`delay_ms`、`body_fixture` 或 `body_text`；`body_fixture` 相对 `fixtures/`。
2. **页面路由**：`page_routes.<name>` 返回自包含 HTML；超时路由 `timeout` 延迟 35,000ms 后返回 `pages/accessible.html`，也可在响应前断开连接（测试应记录实际触发超时）。
3. **主机映射**：样例内主机均为 `*.invalid`；本地服务使用 `--resolve`、`/etc/hosts` 或测试代理映射到 127.0.0.1 临时端口，不修改真实 DNS。
4. **故障注入**：`fault_injection_controls` 描述虚拟时钟、存储写入失败、断电点、断网/500、剪贴板拒绝、丢响应、限流与跨站写入等触发方式，具体 hook 由测试脚手架实现。
5. **不得外连**：模板与页面预览/检测过程中应阻断真实外网，任何外部请求都应作为失败证据记录。
