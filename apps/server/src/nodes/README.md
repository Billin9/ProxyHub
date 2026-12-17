# 节点格式、身份与兼容性（PH06）

本目录实现候选节点的规范化、稳定身份、协议/参数兼容性判断，以及三种客户端的转换函数：

| 客户端 | 格式 | 入口 |
| --- | --- | --- |
| Clash Provider | `proxies:` 列表 YAML | `toClashProxy` / `buildClashProvider` / `renderClashProvider` |
| QX Server Remote | `server_remote` 节点订阅文本（仅全量格式） | `toQxServerLine` / `buildQxServerRemote` / `renderQxServerRemote` |
| Shadowrocket | 单节点订阅内容与二维码导入数据 | `buildShadowrocketSingleNodeExport` / `toShadowrocketUri` / `encodeShadowrocketSubscription` |

所有导出经 `apps/server/src/nodes/index.ts` 提供；类型沿用 `@proxyhub/contracts` 的 `NodeKey`、`NodeRef`、`RankingEligibility`、`EgressObservation`、`LatencyObservation`、`NodeAssessment` 与状态原因，不新增平行状态模型。

## 输入边界与三类失败

输入为 **已解析的 Clash 订阅结构**（顶层对象含 `proxies` 列表，或直接传入 `proxies` 列表）：

- YAML 语法错误、截断与下载体积等由来源拉取/解析层作为结构损坏拒收；本模块的 `parseClashSubscription` / `parseProxyList` 校验顶层 `proxies` 列表及每一项节点。
- `parseProxyList` 对任一项结构损坏、缺少必填字段、字段类型错误或端口无效时，**整源拒收**（`{ ok: false, kind: 'structural', issues }`），不返回部分节点。错误信息只包含项下标与字段名，不包含凭据值。
- 端口接受 1–65535 的整数或去掉首尾空白后为纯数字的字符串（如 `"443"`），统一规范化为整数后再校验、计算身份与输出；`"abc"`、`""`、`"0"`、`"65536"`、`"443.0"` 等仍判为 `invalid_port` 或 `missing_required_field` 并整源拒收。订阅拉取解析层（`subscription/parse.ts`）采用同一规则，字符串端口同样规范化为整数。
- 空列表 (`proxies: []`) 在结构上合法并由调用方按「空列表」拉取失败处理；本模块不将其判为结构损坏。

三类结果严格分开：

| 情况 | 判定位置 | 结果 |
| --- | --- | --- |
| 结构损坏 / 必填字段缺失 / 清单截断 | `parseClashSubscription` / `parseProxyList` | 整源拒收，保留旧缓存，不进入逐项处理 |
| 明确不兼容（协议或参数无法由某个客户端无损表达） | 转换器预检，抛出 `NodeCompatibilityError` | `RankingEligibility = { state: 'ineligible', reason: 'protocol_incompatible' }`，不进入探测；出口/地区保持未观测 |
| 转换器异常（预检通过后转换过程抛出其他错误） | `evaluateNodeFormat` / `classifyNodeFormat` 捕获 | `RankingEligibility = { state: 'unconfirmed', reason: 'conversion_error' }`，不得判为 Gemini 访问受限 |

- **只有 Clash Provider 与 QX Server Remote 都能无损表达时，`eligibility` 才为 `eligible`。**
- 小火箭单节点转换不参与排名资格：不兼容时 `shadowrocketExport = { enabled: false, disabledReason }`，不影响 Clash/QX 全量订阅，也不影响排名资格。
- 静态跳过或尚未探测的节点：`observations` / `buildUnprobedNodeAssessment` 返回 `web: null`、`egress: { state: 'not_observed' }`、`latency: { state: 'not_observed' }`，界面显示 `NOT_OBSERVED_LABEL = '未观测'`。

## 节点身份（`NodeKey`）

`computeNodeKey(sourceId, connection)` 生成 64 位小写十六进制 SHA-256 摘要，摘要输入为规范化 JSON：

```
proxyhub:node-key:v1\n
{"params":<递归按键名排序的连接参数>,"port":<整数>,"protocol":<小写>,"server":<小写、去方括号>,"sourceId":"<来源 ID>","version":1}
```

- 包含：来源 ID、协议、服务器、端口与全部连接参数（除 `name` 外，含未知/不支持字段）。
- 不包含：显示名 `name`、清单版本、探测结果。**仅改显示名保持身份；协议、服务器、端口、凭据或其他连接参数变化形成新身份。** AnyTLS 的 `password`、`sni`、`skip-cert-verify`、`udp`、`client-fingerprint` 均参与身份摘要。
- 字段顺序、`server` 大小写、`port` 的字符串形式（如 `"443"`）不影响摘要。
- 同一来源清单中连接身份完全相同的多条节点由来源构建层 `buildRawNodes` 按「保留最后一条」确定性去重（名称不参与身份），详见 `apps/server/src/sources/README.md`。
- 同名节点由 `assignDisplayNames(nodes)` 补稳定短后缀 `名称 (nodeKey 前 6 位)`；若短前缀碰撞则按 2 位递增延长，最多使用完整摘要。结果为输入顺序无关的确定映射。多节点转换（`buildClashProvider` / `buildQxServerRemote`）会自动使用消歧后的名称；单节点转换与小火箭导出可传 `{ displayName }` 覆盖。

## 协议与参数兼容表

机器可读表：`PROTOCOL_COMPATIBILITY` 与 `PARAMETER_COMPATIBILITY`（`protocols.ts`）；下表与其保持一致。

### 协议维度

| 协议 | Clash Provider | QX Server Remote | Shadowrocket 单节点 | 必填参数 | 可选参数 |
| --- | --- | --- | --- | --- | --- |
| `ss` | 支持 | 支持 | 支持（仅基础参数） | `cipher`, `password` | `udp`, `plugin`, `plugin-opts` |
| `vmess` | 支持 | 支持 | 支持 | `uuid` | `alterId`, `cipher`, `tls`, `servername`, `skip-cert-verify`, `network`, `ws-opts`, `udp` |
| `trojan` | 支持 | 支持 | 支持 | `password` | `sni`, `skip-cert-verify`, `network`, `ws-opts`, `udp` |
| `vless` | 支持 | 支持 | 支持 | `uuid` | `flow`, `tls`, `servername`, `skip-cert-verify`, `network`, `ws-opts`, `udp` |
| `hysteria2` | 支持（透传） | **不支持** | 不支持 | `password` | `sni`, `skip-cert-verify`, `udp` |
| `wireguard` | 支持（透传） | **不支持** | 不支持 | `private-key`, `public-key`, `ip` | `ipv6`, `pre-shared-key`, `reserved`, `mtu`, `udp`, `remote-dns-resolve`, `dns` |
| `anytls` | 支持（透传） | 支持 | 支持 | `password` | `sni`, `skip-cert-verify`, `udp`, `client-fingerprint` |
| 其他协议 | 不支持 | 不支持 | 不支持 | 基础字段 | 全部按不兼容处理 |

- 已知协议只接受表中列出的参数；出现其他参数（如 `dialer-proxy`、自定义 `ws-opts` 请求头、AnyTLS 的 `alpn` 等）即明确不兼容。
- `hysteria2` / `wireguard` 由 Clash Provider 透传，但 QX Server Remote 不支持，因此**不参与排名**（验收 09 样例预期 `protocol_incompatible`）。这是首版兼容表范围；如后续版本纳入 QX，只需更新表与转换器。
- `anytls` 已纳入三种客户端兼容表（Clash/Mihomo `type: anytls`；Quantumult X 1.5.6+ `anytls=` 行；Shadowrocket `anytls://` 分享链接），参与排名。
  - Clash Provider 透传 `password`、`sni`、`skip-cert-verify`、`udp`、`client-fingerprint`（与 Mihomo AnyTLS 字段一致）。
  - QX Server Remote 按官方 sample 语法输出 `anytls=host:port, password=..., over-tls=true, [tls-host=...,] tls-verification=true|false, fast-open=false, udp-relay=true|false, tag=名称`；`client-fingerprint` 在 QX 无对应字段，接受并使用 QX 客户端默认 TLS 指纹（不输出、不视为不兼容）。
  - Shadowrocket 输出 `anytls://[auth@]hostname[:port]/?[sni=...&]insecure=1|0#name`（遵循 anytls-go `docs/uri_scheme.md`）：auth 为验证密码并做 percent-encoding（`@ : / # %` 等必须编码），`insecure` 取 `1`/`0` 且总是显式输出，`sni` 仅在节点配置了 sni 时输出（缺省由客户端按 hostname 处理），保留 `/` 后接 `?`，fragment 为 URL 编码的显示名；`udp` 与 `client-fingerprint` 不属于 anytls URI 规范，接受并使用客户端默认行为。
  - 节点身份包含 AnyTLS 的 `password`、`sni`、`skip-cert-verify`、`udp`、`client-fingerprint` 等全部连接参数，改名不变、任一连接参数变化即形成新身份。
- QX 只提供全量格式（`CLIENT_FORMATS.qx = { fullSubscription: true, singleNodeExport: false }`）；`toQxServerLine` 仅用于构建全量 `server_remote` 内容中的一行，不提供单节点链接或二维码导出。

### 参数映射与约束

| 协议 | 参数 | Clash Provider | QX Server Remote | Shadowrocket |
| --- | --- | --- | --- | --- |
| `ss` | `udp` | `udp` 原样 | `udp-relay=true\|false` | 使用客户端默认 UDP 转发 |
| `ss` | `plugin` + `plugin-opts` | `obfs`（`mode: http\|tls`, `host`）或 `v2ray-plugin`（`mode: websocket`, `tls`, `host`, `path`, `skip-cert-verify`） | `obfs=http\|tls`, `obfs-host`；`v2ray-plugin` → `obfs=ws\|wss`, `obfs-host`, `obfs-uri`, `tls-verification` | **不兼容**：入口禁用并给出原因，仍可进入 Clash/QX 全量订阅 |
| `vmess` | `cipher` | 原值 | `auto` → `chacha20-ietf-poly1305`；`aes-128-gcm` / `chacha20-poly1305` / `chacha20-ietf-poly1305` / `none` 透传 | JSON `scy` 原值 |
| `vmess` | `alterId` | 原值 | `> 0` 时输出 `aead=false` | JSON `aid` 原值 |
| `vmess`/`vless` | `tls` + `servername` | 原样 | `obfs=over-tls` + `obfs-host`（tcp），或 `obfs=wss` + `obfs-host`（ws） | `tls`/`sni`（vmess JSON、vless 查询参数） |
| `vmess`/`vless`/`trojan` | `skip-cert-verify` | 原样 | `tls-verification=true\|false`（Clash 默认校验 → QX 默认不校验，因此总是显式输出） | `allowInsecure=1\|0` / vmess JSON `allowInsecure` |
| `vmess`/`vless`/`trojan` | `network` | `tcp` 或 `ws` | `tcp` → 无 `obfs` 或 `obfs=over-tls`；`ws` → `obfs=ws\|wss`（trojan ws 固定 `wss`） | `type=tcp\|ws` / vmess JSON `net` |
| `vmess`/`vless`/`trojan` | `ws-opts` | `path` 与 `headers.Host` 规范化输出 | `obfs-uri` 与 `obfs-host`；**TLS 下 SNI 与 Host 必须相同**，否则 QX 无法同时表达 → 不兼容 | `path` 与 `host`（可分别表达 SNI 与 Host） |
| `trojan` | `sni` | 原样 | `tls-host`（tcp）或 `obfs-host`（ws） | `sni` |
| `vless` | `flow` | 原样 | `vless-flow` | `flow` 查询参数 |
| `anytls` | `password` | 原样 | `password` | `anytls://` auth（percent-encoding） |
| `anytls` | `sni` | 原样 | `tls-host` | `sni` 查询参数 |
| `anytls` | `skip-cert-verify` | 原样 | `tls-verification=true\|false`（总是显式输出） | `insecure=1\|0` |
| `anytls` | `udp` | 原样 | `udp-relay=true\|false` | 使用客户端默认 UDP 转发 |
| `anytls` | `client-fingerprint` | 原样 | 无对应字段（使用 QX 默认 TLS 指纹，不输出） | 无对应字段（使用客户端默认，不输出） |
| 全部 | `udp` | 原样 | `udp-relay` | 使用客户端默认 |

补充约束：

- `servername` 仅允许在 `tls=true` 时出现，否则明确不兼容。
- QX 行内参数值不能为空、含逗号、含控制字符或首尾带空白，否则明确不兼容；节点显示名中的逗号在 QX `tag` 中替换为全角 `，`（显示名不属于连接身份）。
- 非 `tcp` / `ws` 传输方式（如 `grpc`）、未知 `ws-opts` 字段或非 `Host` 请求头均明确不兼容。
- AnyTLS 的 `sni` 与 `client-fingerprint` 如提供则不能为空字符串，否则明确不兼容（`parameter_value_unsupported`）。

## 三种客户端输出

### Clash Provider

`renderClashProvider(nodes)` 输出 `proxies:` YAML；字符串按 YAML 安全规则决定是否双引号转义（含数字开头、特殊字符、保留词等一律加引号），嵌套映射逐层缩进；空列表输出 `proxies: []`。遇到不兼容节点直接抛出 `NodeCompatibilityError`，不静默丢弃。

### QX Server Remote

`renderQxServerRemote(nodes)` 输出每行一条节点、末尾换行；空列表输出空字符串。每行形如：

```
shadowsocks=host:port, method=..., password=..., fast-open=false, udp-relay=false, tag=名称
vmess=host:port, method=..., password=<uuid>, [aead=false,] [obfs=..., obfs-host=..., obfs-uri=...,] [tls-verification=...,] fast-open=false, udp-relay=..., tag=名称
anytls=host:port, password=..., over-tls=true, [tls-host=...,] tls-verification=true|false, fast-open=false, udp-relay=..., tag=名称
```

IPv6 地址在 authority 中加方括号。QX 不提供单节点格式。

### Shadowrocket 单节点

`buildShadowrocketSingleNodeExport(node, { displayName? })` 返回：

- 启用：`uri`（`ss://` / `vmess://` / `trojan://` / `vless://` / `anytls://` 分享链接）、`qrPayload`（二维码导入数据，与 `uri` 相同）、`subscriptionContent`（单节点订阅内容 = `Base64(uri + "\n")`，用于小火箭单节点订阅链接返回体）。
- 禁用：`{ enabled: false, disabledReason: { code, message, protocol, parameter? } }`。禁用原因区分 `protocol_unsupported` / `parameter_unsupported`（例如 Shadowsocks 插件）/ `parameter_not_representable` / `conversion_failed`。

二维码导入的是当时的节点配置，客户端保存副本后无法远程撤回；单节点订阅内容由服务端按令牌持续提供或撤销，两者由链接层分别管理。

## 使用示例

```ts
import {
  parseClashSubscription,
  evaluateNodeFormat,
  assignDisplayNames,
  renderClashProvider,
  renderQxServerRemote,
  buildShadowrocketSingleNodeExport,
  buildUnprobedNodeAssessment,
} from './nodes/index.ts';

const parsed = parseClashSubscription(sourceId, parsedYamlDocument);
if (!parsed.ok) {
  // 结构损坏：整源拒收
}
const eligible = parsed.nodes.filter(
  (node) => evaluateNodeFormat(node).eligibility.state === 'eligible',
);
const named = assignDisplayNames(eligible);
const clashYaml = renderClashProvider(eligible);
const qxContent = renderQxServerRemote(eligible);
const first = named[0];
const shadowrocket = buildShadowrocketSingleNodeExport(first, { displayName: first.displayName });
const assessment = buildUnprobedNodeAssessment(parsed.nodes[0], listVersion);
```

## 测试

`apps/server/test/nodes.test.ts` 覆盖身份摘要、结构拒收、兼容表一致性、验收 09 样例（含注入转换器异常）、同名消歧、三种客户端转换与转义、AnyTLS 解析/身份/三格式逐字段输出与不兼容参数、小火箭链接/订阅内容/二维码分别验证，以及 `apps/server/samples/nodes/` 脱敏样例与当前输出的一致性。

```sh
pnpm --filter @proxyhub/server run build
node --test apps/server/test/nodes.test.ts
# 或完整回归
pnpm check
```
