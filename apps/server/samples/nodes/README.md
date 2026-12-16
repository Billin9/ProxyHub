# 节点格式脱敏样例（PH06）

本目录是三种客户端节点格式的脱敏样例，均由 `apps/server/src/nodes/` 的转换函数生成，并由 `apps/server/test/nodes.test.ts` 比对，确保样例与实现同步。全部域名使用 `.invalid` 保留域，密码与 UUID 均为虚构占位值，不对应任何真实服务或凭据。

## 文件

| 文件 | 客户端 / 内容 |
| --- | --- |
| `input-proxies.json` | 输入：6 个脱敏候选节点（4 个 Shadowsocks、1 个 VMess、1 个不兼容 Hysteria2） |
| `clash-provider.yaml` | Clash Provider 全量输出（5 个可排名节点，`proxies:` 列表 YAML） |
| `qx-server-remote.snippet` | QX Server Remote 全量输出（5 行 `shadowsocks=` / `vmess=` 节点） |
| `shadowrocket-single-node.txt` | 小火箭单节点分享链接（`东京 01` 的 `ss://` 链接，解码后的明文） |
| `shadowrocket-single-node-subscription.txt` | 小火箭单节点订阅内容（对上方链接 Base64 编码，作为单节点订阅链接返回体） |
| `shadowrocket-qr-payload.txt` | 二维码导入数据（与单节点分享链接相同；扫码保存当前节点配置） |
| `shadowrocket-availability.json` | 每个输入节点的小火箭可用性及禁用原因（同时列出排名资格） |

## 样例要点

- 两个「同名东京」节点仅服务器/端口/凭据不同：`nodeKey` 不同，Clash 与 QX 输出分别补稳定短后缀 `(4e83e6)`、`(3aac8c)`，两种客户端名称一致且可稳定区分。
- 「狮城 插件 01」使用 `v2ray-plugin`（WebSocket + TLS）：Clash Provider 与 QX Server Remote 都能表达（QX 映射为 `obfs=wss`），因此可参与排名；小火箭单节点链接首版不支持 Shadowsocks 插件参数，`shadowrocket-availability.json` 给出 `parameter_unsupported` 禁用原因，不影响两种全量订阅。
- 「不兼容 Hysteria2 01」：Clash Provider 可透传，但 QX Server Remote 不支持，因此排名资格为 `ineligible`（`protocol_incompatible`），不出现在两份全量输出中；小火箭同时禁用并给出 `protocol_unsupported` 原因。
- 「大阪 VMess 01」：`cipher: auto` 在 QX 中映射为 `method=chacha20-ietf-poly1305`，`tls: true` 映射为 `obfs=over-tls` 与 `tls-verification=true`。

## 重新生成与校验

样例由 `node --test apps/server/test/nodes.test.ts` 自动比对；修改转换逻辑后请同步更新上述文件（测试失败会指出差异），并运行：

```sh
pnpm check
```
