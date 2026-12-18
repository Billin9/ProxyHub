# ProxyHub V1 验收用例 · 结果对照表

> 配套文件：[`cases.json`](./cases.json)（逐组输入/预期/证据/环境）、[`record-template.md`](./record-template.md)（验收记录模板）、[`environments.md`](./environments.md)（验证环境说明）。
> 所有样例均为脱敏虚构数据；**本表是预期结果，不是实测结果**。除明确标注的既有实验参考外，本表所列产品验收项当前状态均为 **待测**。

## 1. 状态与分类约定

- **状态**：`待测` / `通过` / `失败` / `阻断`。既有实验仅作参考，不能把对应组标为通过。
- **证据分类**：`离线样例`（仓库内脱敏文件）、`模拟服务`（本地受控响应/页面/出口）、`真实线路`（真实节点与 Gemini）、`设备`（Clash/QX/Shadowrocket 等真实客户端）。

## 2. 验收 01：偏好与排名结果对照

### 2.1 8 条候选去重为 7 个出口（`datasets/ranking-8c7e.json`）

| 排名/状态 | 节点 ID | 节点名 | 出口 IP | 延迟 (ms) | 页面地区 | 判定/原因 |
| --- | --- | --- | --- | ---: | --- | --- |
| 1 | jp-01 | 东京 01 | 203.0.113.11 | 40 | JP | 可访问，入选 |
| 2 | jp-02 | 东京 02 网页地区不同 | 203.0.113.12 | 55 | KR | 可访问，按出口 GeoIP 归入 JP，入选 |
| 3 | jp-03 | 东京 03 无地区字段 | 203.0.113.13 | 60 | 无 | 可访问，入选（与 jp-04 同延迟，按稳定 ID 在前） |
| 4 | jp-04 | 东京 04 功能标记为假 | 203.0.113.14 | 60 | JP | 可访问，入选（两个内部功能标记为 false） |
| 5 | jp-05 | 东京 05 功能标记缺失 | 203.0.113.15 | 80 | JP | 可访问，入选（两个内部功能标记缺失） |
| 6 | jp-06 | 东京 06 | 203.0.113.16 | 90 | JP | 可访问，入选 |
| 7 | jp-07 | 东京 07 | 203.0.113.17 | 100 | JP | 可访问，入选 |
| 未入选 | jp-08 | 东京 08 共用出口 | 203.0.113.11 | 120 | JP | 出口重复；保留延迟更低的 jp-01 |

**上限对照（同一地区）**

| 上限 | 1 | 自定义 2 | 3 | 5 | 10 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 入选数 | 1 | 2 | 3 | 5 | 7 |

无效输入 `0`、`-1`、`1.5`、空字符串、`9007199254740992`（2^53）、超长数字与取消操作，均**保留原值**且不触发重新检测；固定排名下切换上限不重新检测；已保存的上限 1 与 5 两份配置订阅在首页设为 10 后仍分别返回 1、5 个。

### 2.2 其他 01 样例

| 样例 | 关键输入 | 预期结果 |
| --- | --- | --- |
| 快节点受限 + 慢节点可用（`datasets/zero-pass-restricted-pair.json`） | jp-fast-restricted 30ms 明确受限；jp-slow-accessible 95ms 可访问；共用出口 198.51.100.20 | 快节点按明确受限落选、不参与去重；慢节点保留并作为该出口唯一入选 |
| 地区零通过 | SG 2 条明确受限 + 1 条验证码未知 | SG 零入选；原因保留：Gemini 访问受限 2、暂时无法确认 1 |
| 同延迟与同名（`datasets/tie-same-name.json`） | id-a/id-b 同名“同名东京”、id-c“大阪 并列”，均 75ms | 稳定排序 id-a → id-b → id-c；同名输出名补稳定短后缀且跨轮稳定 |

## 3. 验收 08 草图示例复现（`datasets/sketch-round.json`）

### 3.1 来源与节点分布

| 来源 | 名称 | 订阅文件 | 候选数 | 地区 |
| --- | --- | --- | ---: | --- |
| src-sketch-main | 常用线路 | `sources/subscriptions/sketch-main-132.yaml` | 132 | JP 53 + SG 79 |
| src-sketch-backup | 备用线路 | `sources/subscriptions/sketch-backup-76.yaml` | 76 | US 76 |
| src-sketch-travel | 旅行线路 | `sources/subscriptions/sketch-travel-38.yaml` | 38 | DE 37 + 出口地区未知 1 |
| 合计 | — | — | **246** | 4 个国家和地区有排名出口 |

### 3.2 汇总统计（与草图及设计文档一致）

| 统计项 | 预期 |
| --- | ---: |
| 已检测节点 | 246 |
| Gemini 可访问 | 154 |
| Gemini 访问受限（明确落选） | 59 |
| 暂时无法确认 | 33 |
| 可访问中：出口地区未知 | 1 |
| 可访问中：出口 IP 发生变化 | 6 |
| 可访问中：延迟检测失败 | 4 |
| 可访问中：出口重复（去重移除） | 85 |
| 可排名出口 | 58 |
| 有排名出口的地区数 | 4 |

> 154 = 1（地区未知）+ 6（出口变化）+ 4（延迟失败）+ 85（出口重复）+ 58（可排名）。每条候选只计一个最终原因；`exit_ip_changed` 与 `delay_failed` 独立计数；网页地区与出口地区不同不产生原因。

### 3.3 地区分项与上限入选

| 地区 | 候选 | 可访问 | 受限 | 未知 | 出口变化 | 延迟失败 | 重复 | 地区未知 | 排名出口 | 上限 1 | 上限 3 | 上限 5 | 上限 10 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| JP | 53 | 40 | 9 | 4 | 2 | 1 | 12 | 0 | 25 | 1 | 3 | 5 | 10 |
| SG | 79 | 57 | 12 | 10 | 1 | 1 | 30 | 0 | 25 | 1 | 3 | 5 | 10 |
| US | 76 | 39 | 26 | 11 | 2 | 1 | 32 | 0 | 4 | 1 | 3 | 4 | 4 |
| DE（已定位） | 37 | 17 | 12 | 8 | 1 | 1 | 11 | 0 | 4 | 1 | 3 | 4 | 4 |
| 地区未知 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | — | — | — | — |
| **合计** | **246** | **154** | **59** | **33** | **6** | **4** | **85** | **1** | **58** | **4** | **12** | **18** | **28** |

- 上限 5 时超出上限：58 − 18 = **40**。
- 上限 1 时入选 4、超出 54；上限 3 时入选 12、超出 46；上限 10 时入选 28、超出 30。
- 草图示例前 5 / 4 名节点与延迟见 `datasets/sketch-round.json#expected_round.ranking`，例如 JP 前 5 名：东京 01（41ms）、大阪 02（53ms）、东京 03（58ms）、东京 04（64ms）、大阪 05（79ms）。
- 第二轮（`datasets/sketch-round.round2.json`）交换各地区前两名延迟；合计仍为 246/154/58，上限 5 各地区节点集合不变，上限 1 各地区第 1 名互换（如 JP 由东京 01 变为大阪 02）。

## 4. 验收 02：Gemini 页面样例判定矩阵（`datasets/gemini-verdict-matrix.json`）

| 样例 ID | 页面/路由 | HTTP | 预期判定 | 原因/备注 |
| --- | --- | ---: | --- | --- |
| accessible | `pages/accessible.html` | 200 | 可访问 | 匿名可编辑提问界面；含正常 Sign in 入口不阻断；聚焦/输入/清空/未发送可断言 |
| accessible-region-kr | `pages/accessible-region-kr.html` | 200 | 可访问 | 页面地区 KR，与出口不同；分组取出口 GeoIP |
| accessible-no-region | `pages/accessible-no-region.html` | 200 | 可访问 | 缺少 Gemini 地区字段 |
| accessible-flags-false | `pages/accessible-flags-false.html` | 200 | 可访问 | 两个内部功能标记为 false |
| accessible-flags-missing | `pages/accessible-flags-missing.html` | 200 | 可访问 | 两个内部功能标记缺失 |
| restricted | `pages/restricted.html` | 200 | 访问受限（明确落选） | 明确地区不支持，阻止进入提问界面 |
| restricted-occluded-input | `pages/restricted-occluded-input.html` | 200 | 访问受限（明确落选） | 残留被遮罩遮挡的输入框仍不得判为通过 |
| captcha | `pages/captcha.html` | 200 | 暂时无法确认 | 具体原因：验证码 |
| login-wall | `pages/login-wall.html` | 200 | 暂时无法确认 | 具体原因：登录拦截（与正常页面登录入口区分） |
| timeout | 路由延迟 35s → `pages/accessible.html` | 200 | 暂时无法确认 | 具体原因：超时（单页 30s 基线） |
| blank | `pages/blank.html` | 200 | 暂时无法确认 | 空白页 |
| static-title-only | `pages/static-title-only.html` | 200 | 暂时无法确认 | 仅静态标题，无法识别提问界面 |
| http200-unrendered | `pages/http200-unrendered.html` | 200 | 暂时无法确认 | 源码 template 含 contenteditable 但未渲染；不能凭 HTTP 200/源码判通过 |
| unknown-page | `pages/unknown-page.html` | 200 | 暂时无法确认 | 无法判明页面 |

> 真实 Gemini 反例（明确受限、验证码、登录拦截）需真实线路实测，当前待测；既有 4 节点 20 次匿名检测仅作参考。

## 5. 验收 03：模板样例对照表（`templates/index.json`）

| 模板文件 | 格式 | 模式 | 目标/拒绝 | 关键预期 |
| --- | --- | --- | --- | --- |
| `clash/single-provider.yaml` | Clash | 单项自动选 | 1 个目标：`main` | 自动选中 `main`，仅替换 main.url |
| `clash/multi-provider.yaml` | Clash | 多项由人单选 | 2 个目标：`daily`、`backup`；`local-file` 不是目标 | 人工单选其中一项；file 集合保持不变 |
| `clash/fidelity-bom-crlf.yaml` | Clash | 多项由人单选 | 2 个目标：`primary`、`backup` | BOM+CRLF+引号/注释/参数/备用源逐字保留；只改选中 URL 字节 |
| `clash/path-explicit.yaml` | Clash | 单项自动选 | `main`；`path: provider/shared-provider.yaml` | path 原样保留，无路径冲突提示 |
| `clash/path-repeated.yaml` | Clash | 多项由人单选 | `first`、`second` 共用同一 path | 重复 path 均原样保留，无路径冲突提示 |
| `clash/path-omitted.yaml` | Clash | 单项自动选 | `main`，无 path | 生成配置不补写 path |
| `clash/reject-no-target.yaml` | Clash | 阻止保存 | 无目标（仅 file 集合） | 提示无目标，原有订阅不变 |
| `clash/reject-duplicate-key.yaml` | Clash | 阻止保存 | 重复 `url` 键 | 识别重复键并阻止保存 |
| `clash/dns-shared-reference.yaml` | Clash | 自动选中 | DNS 锚点与别名、独立的 HTTP 集合 | 仅替换 `main.url`，DNS 逐字保留，重解析通过 |
| `clash/reject-shared-reference.yaml` | Clash | 阻止保存 | 引用 HTTP 集合的 YAML 别名 | 提示共享引用歧义并阻止保存 |
| `clash/reject-sensitive-headers.yaml` | Clash | 阻止保存 | Authorization/Cookie 请求头 | 提示敏感请求头并阻止保存 |
| `qx/single-remote.conf` | QX | 单项自动选 | 第 15 行 | 仅选 `[server_remote]` 有效行；注释与 filter_remote 不是目标 |
| `qx/multi-remote-same-domain.conf` | QX | 多项由人单选 | 第 15/16/17/18 行（同域名；含无标签、重复标签、备用） | 按原文件行号单选；选中行仅改 URL，保留行逐字不变 |
| `qx/fidelity-bom-crlf.conf` | QX | 多项由人单选 | 第 13、15 行 | BOM+CRLF+注释/参数/备用源逐字保留；只改选中 URL |
| `qx/reject-no-target.conf` | QX | 阻止保存 | 无有效 server_remote | 提示无目标并阻止保存 |
| `qx/reject-duplicate-key.conf` | QX | 阻止保存 | 单行重复 `tag` 键 | 识别重复键并阻止保存；不同行重复标签允许 |

- QX 模板补齐标准模块骨架：`[general]`、`[dns]`、`[policy]`、`[server_remote]`、`[filter_remote]`、`[rewrite_remote]`、`[server_local]`、`[filter_local]`、`[rewrite_local]`、`[task_local]`、`[http_backend]`、`[mitm]`；无内容的模块保留合法空段占位，`[dns]` 使用 `no-ipv6`/`no-system`/`server=223.5.5.5`/`server=223.6.6.6`，`[filter_local]` 使用 `final, ProxyHub`。
- 模板订阅/规则 URL 主机均为 `*.invalid`；QX 模板 `server_check_url` 使用标准 204 检测地址 `http://www.gstatic.com/generate_204`，`[policy]` 采用 `static=ProxyHub, proxy` 静态组成员写法（不在 `static` 中使用 `resource-tag-regex`/`server-tag-regex`），`[filter_remote]` 使用 `force-policy=ProxyHub`；预览不得访问外部资源，不显示完整 URL/参数/凭据。
- 精确目标字节范围（含 BOM 偏移）见 `templates/index.json` 的 `byte_span`；校验脚本已验证在该范围内替换后其余字节完全不变。

## 6. 验收 04：缓存与多来源结果对照

### 6.1 200 条缓存清单（`datasets/source-200.json` / `-v2.json`）

| 版本 | 候选 | 可访问 | 受限 | 未知 | 出口变化 | 延迟失败 | 重复 | 地区未知 | 排名出口 | 上限 1 | 上限 5 | 上限 10 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 | 200 | 120 | 50 | 30 | 4 | 2 | 23 | 1 | 90（JP 25 / SG 25 / US 20 / DE 20） | 4 | 20 | 40 |
| v2（换清单后） | 199 | 120 | 50 | 29 | 4 | 2 | 23 | 1 | 90（JP 24 / SG 25 / US 20 / DE 21） | 4 | 20 | 40 |

- v2 移除 `cache-jp-rank-25`（排名项）与 `cache-us-unknown-01`，新增 `cache-de-rank-21`；消失项从缓存与发布结果撤下，相关旧单节点链接失效。
- 过期后缓存复测示例：`cache-sg-restricted-01` 由受限变为可访问（延迟 30ms），预期转为 accessible 121、restricted 49、ranked 91，进入 SG 排名；来源成功时间不变，发布时间更新。
- 首次拉取失败无缓存、换链失败、空列表、不完整、损坏、写入失败均保留旧缓存与旧成功时间；跨 03:00 UTC+8 重启后仍复测全部 200 条。

### 6.2 多来源单源更新（`datasets/multi-source-update.json`）

| 状态 | A 拉取时间 | B 拉取时间 | C 拉取时间 | JP 排名（v1/v2） | US 排名（v1/v2） | 上限 1 | 上限 5 |
| --- | --- | --- | --- | --- | --- | ---: | ---: |
| 初始 v1 | 12-16 03:00 | 12-16 03:00 | 12-16 03:00 | b-jp-1(40), c-jp-1(70), a-jp-2(90) | b-us-1(120), b-us-2(130), c-us-1(140), a-us-1(160) | 2 | 7 |
| 仅更新 B → v2 | 12-16 03:00（不变） | 12-17 03:00（更新） | 12-16 03:00（不变） | a-jp-1(50), b-jp-2(60), c-jp-1(70), a-jp-2(90) | b-us-1(110), c-us-1(140), a-us-1(160) | 2 | 7 |

- 只有 B 被拉取与复测；A/C 结果不变；B 移除 `b-jp-1` 后其旧单节点链接失效；`b-us-1` 仅延迟变化、连接参数未变，已有单节点地址保持有效。
- 删除最后一条来源后清空发布结果并引导添加订阅源。

## 7. 验收 05：发布一致性场景对照（`datasets/publish-consistency.json`）

旧排名（A+B，2026-12-16T03:00:00+08:00）：JP `a-jp-1`(40)、`b-jp-1`(50)、`a-jp-2`(80)；US `b-us-1`(140)、`a-us-1`(150)；SG `b-sg-1`(120)，共 6 个出口。

| Profile | 输入变化 | 可访问/受限/未知 | 排名出口 | 上限 5 入选 | 分发/回退预期 |
| --- | --- | --- | ---: | ---: | --- |
| baseline_ab | 无 | 6 / 0 / 0 | 6 | 6 | 旧完整排名 |
| a_all_unknown_b_pass | A 全未知、B 通过 | 3 / 0 / 3 | 3 | 3 | 单源更 A：保留 A 旧合格项+旧时间、B 不复测；全量：仅发 B、A 旧单节点链接永久失效、A 缓存保留 |
| all_restricted | A、B 全明确受限 | 0 / 6 / 0 | 0 | 0 | 清空发布结果，保留原始清单 |
| all_unknown | A、B 全未知 | 0 / 0 / 6 | 0 | 0 | 保留旧合格结果与旧时间；无旧结果时说明暂无结果 |
| a_restricted_b_unknown | A 全受限、B 全未知 | 0 / 3 / 3 | 0 | 0 | 撤下明确落选 A；B 旧合格项沿用旧时间；未知不当作落选或通过 |
| a_exit_rotated | a-jp-1 出口 203.0.113.101→199 | 6 / 0 / 0 | 5 | 5 | 网页仍可访问；原因出口 IP 发生变化；不发布新资格，旧合格结果可沿用旧时间 |
| a_delay_timeout | a-jp-1 延迟超时 | 6 / 0 / 0 | 5 | 5 | 网页仍可访问；原因延迟检测失败；不发布新资格 |
| a_page_region_changed / removed / flags_false | 仅页面地区 KR / 移除地区 / 功能标记 false | 6 / 0 / 0 | 6 | 6 | 排名、分组与单节点链接不变 |
| single_node_restricted_profile | 唯一节点 only-1 明确受限 | 0 / 1 / 0 | 0 | 0 | 发布空结果，旧单节点链接失效 |

**去重胜者 A→B→A（`datasets/publish-dedupe-winner-aba.json`）**

| 轮次 | A 延迟 | B 延迟 | 胜者 | 链接预期 |
| --- | ---: | ---: | --- | --- |
| 1 | 20ms | 50ms | wa-1（A） | 签发 A 单节点链接 |
| 2 | 60ms | 30ms | wb-1（B） | A 第 1 轮链接永久失效 |
| 3 | 10ms | 40ms | wa-1（A） | 旧 A 链接仍失效；必须重新生成新 A 链接 |

## 8. 验收 09：协议兼容与探测归属

| 样例 | 协议/故障 | 预期结果 | 出口/地区显示 |
| --- | --- | --- | --- |
| incompat-hysteria2 | hysteria2 不兼容 | 明确落选（`protocol_incompatible`），不进入探测 | 未观测 / 未观测 |
| incompat-wireguard | wireguard 不兼容 | 明确落选（`protocol_incompatible`），不进入探测 | 未观测 / 未观测 |
| converter-error-vmess | VMess 模拟转换异常 | 暂时无法确认（`converter_error`），不得判为明确受限 | 未观测 / 未观测（保留原始项） |
| 全部协议不兼容 | 仅上述不兼容项 | 发布空结果 | 原因可查看 |

探测归属环境（`datasets/probe-attribution.json`）：可控出口 A（172.31.250.21，虚构公网 203.0.113.210，80ms，accessible）与 B（172.31.250.22，虚构公网 203.0.113.211，220ms，restricted）；每条记录必须以 `probe_id` + 出口 IP + 目标日志对端 + 页面判定 + Mihomo 延迟一一核对，归属不明一律归未知。

## 9. 验收 10/12：链接与设备结果要点

| 场景 | 输入 | 预期 |
| --- | --- | --- |
| 第 3 名小火箭链接（上限 5→1） | sketch-round 上限 5 时 JP 第 3 名为 东京 03（203.0.113.9，58ms）；签发其小火箭链接后首页上限改为 1 | 「全部优选订阅→管理链接→小火箭」仍展示该有效记录；复制同地址、取消不变、确认撤销后原地址失效；其他地址与首页上限不变；改回 5 不复活 |
| 两轮排名互换（设备） | sketch-round 第一轮 vs round2；Clash/QX 分别导入上限 1 与 5，首页设 10 | 上限 1 第 1 名由 东京 01/狮城 01/西雅图 01/法兰克福 01 换为 大阪 02/狮城 02/圣何塞 02/柏林 02；上限 5 集合不变；两份配置各自上限不受首页 10 影响 |
| 小火箭隐藏 vs 失去资格 | 仅因上限隐藏的第 3 名 vs 明确受限/去重落选 | 仅隐藏仍有资格、链接有效；实际失去资格链接永久失效；二维码副本无法远程撤回需记录 |
| 空结果/删除配置 | 发布空结果或删除一份 | 服务端返回空/失效（401/404）；设备旧缓存残留如实记录，不作为 ProxyHub 通过条件 |

## 10. 验收 13：规模与性能预期（`datasets/scale-13.json`）

| 规模/场景 | 预期 |
| --- | --- |
| 200 条候选 | 见第 6 节：120 可访问、90 排名、上限 5 入选 20 |
| 2,000 条候选（生成器） | checked 2000、accessible 1400、restricted 400、unknown 200、duplicate 100、delay_failed 100、ranked 1200（每地区 300）；上限 5 入选 20、上限 10 入选 40 |
| 10,000 行渲染 | 合成数据可渲染、不崩溃，记录耗时与内存 |
| 2,000 候选仅 1 条早到通过，整轮正常结束 | 发布该条；其余未测归未知 |
| 同上但整轮截止/取消/内核异常中断 | 不发布早到通过项；保留仍有资格旧版与原发布时间；撤下明确落选项；检查重启与迟到回包 |
| 超限/异常压缩/慢源/并发读取 | 超限整源拒收；异常压缩整源拒收；旧缓存不丢；当前轮有截止；未测归未知；请求不中断；撤销可见 |
| 多架构单容器 | arm64 与 amd64 均可构建启动，内存限制与浏览器可用性达标 |
| 并发与订阅数矩阵 | 轻量 12 / 浏览器 2 为基线，对照浏览器 1/4 与 30s 超时；比较 1/10/100 份订阅耗时/内存/失败率；区分候选数与重复请求数 |

## 11. 13 组验收总览（当前全部待测）

| 组 | 标题 | 验证环境分类 | 主要输入 | 核心预期摘要 | 既有参考（仅参考） | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | 偏好和排名 | 离线样例 + 模拟服务 | ranking-8c7e、zero-pass-restricted-pair、tie-same-name | 8→7 出口；上限 1/2/3/5/10→1/2/3/5/7；零通过有原因；无效输入不改原值；不重测 | 草图示例计数 | 待测 |
| 02 | Gemini 访问判定 | 离线样例 + 模拟服务 + 真实线路 | pages/*、gemini-verdict-matrix | 5 可访问、2 受限、7 未知；HTTP 200 遮挡输入仍受限；真实反例另列 | ARM 浏览器补测 20/20（仅参考） | 待测 |
| 03 | 模板保真 | 离线样例 + 模拟服务 | templates/*、templates/index.json | 自动/单选、BOM/CRLF/字节保真、path 原样、四类拒存、预览零外连 | multi-sub 模板验证 | 待测 |
| 04 | 故障回退 | 离线样例 + 模拟服务 | source-200、-v2、responses/*、multi-source-update | 200 条缓存保留与复测、整源拒收、单源更新隔离、删最后来源清空 | multi-sub 客户端缓存观察 | 待测 |
| 05 | 发布一致性 | 离线样例 + 模拟服务 | publish-consistency、publish-dedupe-winner-aba | 范围/时间/回退、A→B→A 旧链接永久失效、地区变化不影响链接、唯一节点受限空结果 | 无 | 待测 |
| 06 | 重启与旧卷恢复 | 模拟服务 + 真实线路 | 状态/卷实验 + 模板与 sketch-round | 断电/写满暂停受影响资源；原卷重启不换发；旧卷恢复不自动恢复、宿主机确认换发 | 无 | 待测 |
| 07 | 多标签独立性 | 离线样例 + 模拟服务 | templates/*、sketch-round、故障注入 | 双标签不互相覆盖、删除不复活、幂等只新增一条、复制失败不换地址 | 无 | 待测 |
| 08 | 状态、窄屏与键盘 | 离线样例 + 模拟服务 + 设备 | sketch-round、ui-states、long-ipv6 | 246/154/58/4/18/28；状态文案与旧结果说明；390/320/200%/长 IPv6/键盘/对比度 | 无 | 待测 |
| 09 | 隔离与探测归属 | 模拟服务 + 真实线路 | probe-attribution、protocol-compat | 可控出口归属一致；DNS/双栈/策略丢失失败关闭；不兼容落选/转换异常未知；未观测 | docker-probe、arm-real-nodes | 待测 |
| 10 | 管理和分发权限 | 离线样例 + 模拟服务 | sketch-round、templates/*、auth 故障注入 | 登录会话/限流/跨站拒绝；令牌隔离；快捷地址 1→5→1 复用；管理链接撤销不复活 | 无 | 待测 |
| 11 | 登录与模板流程 | 离线样例 + 模拟服务 | templates/*、boundary-inputs | 未初始化/显隐/限流/重登；模板流程边界、复制重试、同名独立创建与管理确认/撤销、键盘作用域 | 无 | 待测 |
| 12 | 设备可用性与缓存 | 离线样例 + 模拟服务 + 真实线路 + 设备 | sketch-round + round2、templates/* | 两轮互换刷新、path 显式/省略对照、空结果与删除后服务端拒绝与客户端残留、小火箭实测 | multi-sub（未操作 GUI/QX 真机） | 待测 |
| 13 | 资源退化 | 离线样例 + 模拟服务 + 真实线路 | source-200、scale-13、生成器、bad-gzip | 200/2000 规模、慢源/超限/坏压缩、10k 渲染、早到通过正常/中断差异、多架构与并发矩阵 | ARM 浏览器并发报告 | 待测 |

## 12. 证据最低要求（所有组通用）

每组记录须包含：环境与版本（实例提交/镜像、浏览器、内核、系统、设备、客户端）、时间（UTC+8 与 UTC）、输入 fixture 路径与哈希、步骤、预期、实际结果、证据文件（日志/JSON/截图/抓包/性能原始数据）、证据分类（离线/模拟/真实线路/设备）、未覆盖项与阻断原因。空白或仅写“看起来正常”不视为通过。
