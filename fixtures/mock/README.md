# 模拟服务声明说明

`scenarios.json` 是给后续 PH05/PH06/PH07/PH08/PH10 测试脚手架使用的**声明式路由与故障注入清单**，不是可直接运行的服务实现。它把仓库内的脱敏文件映射到本地 HTTP 路由与故障行为，方便用任意语言实现一个隔离的 mock 服务。

## 内容分区

| 分区 | 用途 |
| --- | --- |
| `base_url_placeholders` | 本地模拟服务建议映射的虚构主机名（`*.invalid`），配合 `--resolve`/hosts/测试代理转到 127.0.0.1 临时端口 |
| `source_routes` | 来源订阅路由：正常、200/199/多源/发布/草图/IPv6/协议样例，空列表、损坏、不完整、过期 403、换链失败 404、异常压缩、慢源、500、超时、超限 |
| `page_routes` | Gemini 页面样例路由（含 `timeout` 延迟 35,000ms） |
| `fault_injection_controls` | 存储写入失败、断电点、写满、虚拟时钟、网络/剪贴板/存储/鉴权故障 |

## 实现约定

1. `body_fixture` 路径相对 `fixtures/` 目录；`status`、`content_type`、`headers`、`delay_ms` 按 JSON 字段返回。
2. `status: null`（如 `timeout-no-response`）表示在响应前超时关闭连接。
3. 页面路由全部返回自包含 HTML，无外部资源；测试期间对 mock 主机的访问记录应能证明没有访问真实外网。
4. `oversize` 需要按实现上限构造；`fixtures/tools/build_fixtures.py --scale-out` 可生成 `scale-2000.yaml`、`scale-2000.dataset.json`、`scale-10000.rows.json`。超限/解压体积阈值由实现基准测试确定，本清单不硬编码阈值。
5. 虚拟时钟场景（第 04/05/10 组）由测试脚手架控制时间，参考 `clock_virtualization.virtual_clock_example`（2026-12-16 02:59:50 → 03:00:10 UTC+8）。
6. 故障注入点（断电容错、写满、丢响应、跨站写入等）在隔离实例/隔离数据卷中执行；具体 hook 名由实现定义，本清单只约定可观察结果。

## 与 fixture 的对应

- 来源故障与缓存：`datasets/source-200.json`、`multi-source-update.json`、`sources/responses/*`
- 发布一致性：`datasets/publish-consistency.json`、`publish-dedupe-winner-aba.json`
- Gemini 判定：`datasets/gemini-verdict-matrix.json`、`pages/*`
- 模板保真：`templates/index.json`
- 规模与性能：`datasets/scale-13.json`
- 验收执行环境：`../acceptance/environments.md`
