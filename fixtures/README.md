# ProxyHub 首版测试基础（PH02）

本目录把 `docs/designs/proxyhub-v1/acceptance.md` 的 13 组验收要求转换成可复用的脱敏样例、结果对照表、验收记录模板与逐组验证环境说明，供页面（PH07/PH08）、后端与回归测试（PH05/PH06/PH10 等）使用，不依赖工程启动即可核对数据。

> **凭据声明**：除 QX 模板 `[general]` 中使用标准 204 检测地址 `http://www.gstatic.com/generate_204` 外，所有样例使用虚构域名（`*.invalid` 与 `example.com` 保留域）、文档/基准保留 IP（RFC 5737/3849/2544 及私有实验网段）与虚构密码/令牌/UUID，不对应任何真实订阅、节点、账号或密码。不要向样例中填入真实凭据。

## 目录结构

| 路径 | 内容 | 主要使用方 |
| --- | --- | --- |
| `manifest.json` | 全部 fixture 文件的清单、大小、SHA-256、BOM/换行信息 | 测试基线与缓存键、完整性校验 |
| `datasets/*.json` | 机器可读数据集：节点、模拟探测结果、预期排名、分项计数、上限、场景 profile | 后端/前端/回归测试断言 |
| `sources/subscriptions/*.yaml` | 脱敏 Clash `proxies` 订阅清单（正常、8 候选、200/199 条、草图三来源、多源、发布、协议、长 IPv6） | 来源导入、缓存、排名、网格/发布测试 |
| `sources/responses/*` | 过期 403、空列表、损坏 YAML、不完整清单、损坏 gzip 响应体 | 故障回退与资源退化测试 |
| `templates/clash/*`、`templates/qx/*` | 多源 Clash/QX 模板：单项/多项、保真（BOM+CRLF）、path 三种情形、四类拒绝样例 | 模板解析、替换保真与表单测试 |
| `templates/index.json` | 模板目标列表、拒绝原因、BOM/换行、**URL 精确 byte_span** 与校验和 | 模板后端与字节级回归测试 |
| `pages/*.html` | 自包含 Gemini 页面样例：匿名可编辑、地区变化、功能标记、明确受限、遮挡输入、验证码、登录拦截、空白、静态标题、未渲染、无法判明 | Gemini 判定（浏览器检测）测试 |
| `datasets/gemini-verdict-matrix.json` | 页面→预期判定/原因/交互断言矩阵（含超时路由与真实反例待测说明） | 第 02 组验收与自动化 |
| `mock/scenarios.json` | 模拟服务的来源路由、页面路由与故障注入声明 | 后续测试脚手架实现 mock 依据 |
| `acceptance/cases.json` | **13 组**逐组输入、用例、预期、证据要求、验证环境与待测状态 | 所有验收任务（PH05/06/07/08/10 接续） |
| `acceptance/results-table.md` | **结果对照表**：8→7、草图 246/154/58/4/18/28、页面/模板/缓存/发布等预期速查 | 人工核对与测试数据源 |
| `acceptance/environments.md` | **每组验证环境**：离线样例 / 模拟服务 / 真实线路 / 设备分类、组件、阻断项、mock 实现约定 | 测试环境准备与验收执行 |
| `acceptance/record-template.md` | **验收记录模板**：批次、环境、逐组表格、缺陷与待复测、签核 | 验收留痕 |
| `tools/build_fixtures.py` | 确定性生成受控派生数据、模板索引、manifest 与大规模合成数据 | 维护 fixture（修改后重建） |
| `tools/validate_fixtures.py` | 自动校验数量、预期、字节范围、自包含页面、虚构凭据与生成器 | CI/提交前校验 |
| `pages/README.md`、`mock/README.md` | 页面选择器/事件断言约定；mock 场景使用说明 | 检测与测试脚手架实现 |

## 核心预期速查

- **8 条候选 → 7 个出口**：`datasets/ranking-8c7e.json`；上限 1、3、5、10、自定义 2 → 1、3、5、7、2；网页地区 KR/无地区/功能标记为假或缺失仍通过并按出口 GeoIP 分组；jp-08 与 jp-01 共用出口取延迟更低的 jp-01；同延迟按稳定 ID 排序。
- **草图示例**：`datasets/sketch-round.json` + `sources/subscriptions/sketch-{main-132,backup-76,travel-38}.yaml`；246 检测、154 可访问、59 受限、33 未知、58 可排名出口；上限 1/5/10 入选 **4/18/28**；上限 5 超出 40；`exit_ip_changed=6`、`delay_failed=4`、`duplicate=85`、`exit_geo_unknown=1`，每条候选只计一个原因。
- **第二轮排名互换**：`datasets/sketch-round.round2.json`（各地区前两名延迟互换，用于第 12 组整份下载与内嵌刷新）。
- **200 条缓存**：`datasets/source-200.json` / `source-200-v2.json`：200 条 v1（120 可访问/90 排名/上限 5 入选 20），v2 199 条（移除 2、新增 1）；缓存复测示例 `cache-sg-restricted-01` 可重新入选。
- **模板保真**：`templates/index.json` 登记 16 个模板，记录所有可替换目标的 `byte_span`；`fidelity-bom-crlf` 为 UTF-8 BOM + CRLF；`path-*` 覆盖显式/重复/省略；`dns-shared-reference.yaml` 验证 DNS 锚点和别名原样保留；四类拒绝样例齐全；QX 同域名/无标签/重复标签按原文件行号 15/16/17/18 单选。
- **Gemini 页面**：14 项矩阵覆盖 5 个可访问（含登录入口、地区 KR、无地区、功能标记假/缺失）、2 个明确受限（含 HTTP 200 遮挡输入）、7 个暂时无法确认（验证码、登录拦截、超时、空白、静态标题、HTTP 200 未渲染、无法判明）。
- **发布/规模**：`publish-consistency.json` 含旧排名、A 全未知/B 通过、全拒/全未知/混合、出口轮换/延迟超时、地区变化、唯一节点受限等 profile；`publish-dedupe-winner-aba.json` 固定 A→B→A 胜者序列；`scale-13.json` + 生成器覆盖 2,000 候选与 10,000 行。

## 使用方式

### 1. 校验当前 fixtures

```sh
uv run fixtures/tools/validate_fixtures.py            # 结构/预期/字节/页面/凭据检查
uv run fixtures/tools/validate_fixtures.py --with-scale  # 额外验证 2,000/10,000 生成器
```

### 2. 重建生成文件

修改模板、页面或其他 fixture 后：

```sh
uv run fixtures/tools/build_fixtures.py
```

该脚本确定性重建：`datasets/*.json`（派生数据集）、`sources/subscriptions/*.yaml`、`templates/index.json`、`templates/*/fidelity-bom-crlf.*`、`mock/scenarios.json` 与 `manifest.json`。手工维护的模板正文、页面 HTML、`sources/responses/*` 不被覆盖（`fidelity-bom-crlf.*` 由脚本生成以保留 BOM/CRLF）。`templates/.gitattributes` 使用 `* -text` 防止 Git 改写换行/BOM。

### 3. 测试消费约定（给后续 PH 任务）

- **延迟预筛**使用 `datasets/latency-prefilter.json` 覆盖 1000/1001 毫秒边界、有效值缺失、超时与首页计数。
- **后端探测/判定**：读取 `datasets/*.json` 中每个节点的 `exit_ip_*`、`exit_geo`、`latency_ms`、`gemini.verdict/page_fixture/page_region/internal_flags/unknown_reason` 作为模拟探测输入；用 `node.expected` 与 `expected_round` 断言。
- **页面/Gemini 检测**：把 `mock/scenarios.json#page_routes` 映射到本地 HTTP 服务；每次用全新未登录 Chromium context；可编辑页用 `[role=textbox][contenteditable=true]` 定位，使用 `window.__proxyhubEvents` 断言聚焦、输入、清空、未发送（详见 `pages/README.md`）。
- **模板处理**：按 `templates/index.json` 的 `mode`（`auto_select`/`multi_select`/`reject_save`）与 `targets[].byte_span` 实现/断言；拒绝样例必须阻止保存且不影响原有订阅；`path-*` 不检测/提示冲突。
- **来源/缓存/发布**：按 `mock/scenarios.json#source_routes` 切换响应体与状态码；用 `expected_round.summary`、`ranking`、`at_limits`、`profiles` 断言；时间字段与令牌状态在 `acceptance/cases.json` 中另列要求。
- **验收执行**：以 `acceptance/cases.json` 为清单，在 `acceptance/record-template.md` 逐组留痕；证据必须按 `acceptance/environments.md` 区分四类环境。

## 假设与文档缺口（实现时须知）

1. **QX 拒绝类别差异**：验收 03 列出“无目标、重复键、共享引用歧义、敏感请求头”。当前 QX 配置格式没有 YAML 锚点与 HTTP 请求头字段，因此 `shared_reference_ambiguity` 与 `sensitive_headers` 只提供 Clash 样例；`no_target` 与 `duplicate_key` 两格式均有。QX 重复标签跨行允许（`multi-remote-same-domain.conf`），仅同一行重复键阻止保存（`reject-duplicate-key.conf`）。
2. **QX 有效远程订阅范围**：样例将 `[server_remote]` 中未注释、含有效 URL 的行视为可选择目标（全部 `enabled=true`）；被注释的备用行与 `[filter_remote]`/`[rewrite_remote]` 不是目标。若实现把 `enabled=false` 行也作为可选目标，需要补充对应测试。
3. **“两个内部功能标记”与页面地区字段**：设计文档未给出具体字段名/真实 Gemini DOM 名称。页面样例用占位 meta（`gemini-region`、`gemini-internal-flag-alpha/beta`）与 `window.__GEMINI_INTERNAL_FLAGS__` 表达“地区变化/移除、标记为假/缺失”；实现不应依赖这些占位名决定判定，重点是不因它们改变结论，分组仍取出口 GeoIP。
4. **草图示例 IP**：草图使用掩码（如 `192.0.••.18`）；样例替换为 RFC 5737 保留地址（`192.0.2.18`、`198.51.100.7`、`203.0.113.9` 等），与草图末段数字对应，保持虚构且可排序/去重。
5. **草图中的出口地区未知项**：第 3 来源 38 条中 1 条第 `unlocated: 1`，因此区域明细 DE 为 37 条已定位 + 1 条出口地区未知（只在汇总/UNKNOWN 类列出）；总候选数仍为 246，地区未知计数为 1。
6. **发布/设备第二轮数据**：文档未规定第二轮具体节点，`sketch-round.round2.json` 约定各地区前两名延迟互换（各 2 条变化），用于验证完整下载与内嵌订阅刷新；不影响总数与上限集合。
7. **第 06 组状态存储格式**：未假定后端数据库/卷内部 schema，样例只提供故障注入点与行为预期；具体状态快照格式由实现与 PH06 测试定义。
8. **第 13 组阈值**：设计方案明确“下载体积、解压后体积、解析深度、条目数和整轮时间上限待基准测试”，因此样例只提供生成器与行为预期（2,000 候选、10,000 行、`--scale-out`、超限/坏压缩），未硬编码具体上限数值。
9. **既有实验**：`multi-sub`、`docker-probe`、`arm-real-nodes` 报告只作为参考背景写在各组的 `existing_experiments_reference_only`；13 组的 `status` 均为 `pending`，未执行项目保持待测，不能用既有实验或草图示例勾选通过。
10. **QX 模板模块骨架**：全部 QX 模板保留标准模块 `[general]`、`[dns]`、`[policy]`、`[server_remote]`、`[filter_remote]`、`[rewrite_remote]`、`[server_local]`、`[filter_local]`、`[rewrite_local]`、`[task_local]`、`[http_backend]`、`[mitm]`；无内容的模块保留合法空段占位（仅中文注释），`[dns]` 使用 `no-ipv6`/`no-system` 与公开通用 DNS `223.5.5.5`/`223.6.6.6`，`[filter_local]` 使用 `final, ProxyHub`。

## 常用命令

```sh
# 查看草图示例预期汇总
jq '.expected_counts' fixtures/datasets/sketch-round.json

# 查看 8→7 排名与上限
jq '{ranking: .expected_round.ranking, limits: (.expected_round.at_limits | map_values(.selected_count))}' fixtures/datasets/ranking-8c7e.json

# 查看模板目标与字节范围
jq '.templates[] | {file, mode, reject_reason, targets: [.targets[] | {target_id, line, byte_span}]}' fixtures/templates/index.json

# 生成 2,000 节点与 10,000 行合成数据
uv run fixtures/tools/build_fixtures.py --scale-out /tmp/proxyhub-ph02-scale
```
