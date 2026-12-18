# 配置模板解析、脱敏预览与按字节替换（PH08）

本目录实现 Clash / Mihomo 与 Quantumult X（QX）配置模板的只替换一项能力：

1. **解析**：定位可替换的地址项及其在原文件中的精确字节范围；
2. **脱敏预览**：只返回脱敏域名、模板版本与保留来源数量，隐藏完整 URL、参数、令牌和凭据；
3. **按字节替换**：只改写选中 URL 的字节范围，保留 BOM、换行、引号、注释、参数、备用源、策略组、分流、DNS 与 Clash 的 `path`；
4. **重解析校验**：替换后重新解析，核对目标数量、其余目标与其余字节均未改变。

模块只解析文本，不执行模板脚本、不访问模板中的任何外部资源，也不发起网络请求。HTTP 路由与模板版本持久化已由 PH22 在 `src/configs/`（`/api/templates*`、`/api/config-subscriptions*`）接入（模板存储使用 PH04 的 `storage.templates`）。

## 可替换目标

| 格式 | 解析范围 | `targetId` | `label` | `line` | 字节范围 |
| --- | --- | --- | --- | --- | --- |
| Clash | 顶层 `proxy-providers` 中 `type: http`（大小写不敏感）且带合法 `url` 的集合 | 集合名（如 `main`） | 集合名 | 集合定义（集合键）所在物理行 | `url` 标量内容本身：不含引号、注释、逗号；引号样式原样保留 |
| QX | 仅 `[server_remote]` 中未注释、以 `http(s)://` 开头的有效行 | `line:<原文件物理行号>` | `<tag 或 （无标签）> · 第 N 行` | 该行原文件物理行号 | 行首第一个逗号前的 URL 内容本身：不含逗号、参数与空白 |

- **单项自动选，多项单选**：`targets.length === 1` 时 `selectionMode = 'auto_select'`，`autoSelectedTargetId` 为该目标；`previewTemplate` 可省略 `targetId` 自动选中。多个目标时 `selectionMode = 'multi_select'`，`previewTemplate` 必须传入 `targetId`，否则返回 `target_required`。
- **QX 区分方式**：目标身份是原文件物理行号而不是标签或域名；同域名、无标签、重复标签均可按行号区分。注释行、`[filter_remote]`、`[rewrite_remote]` 不是目标，但会原样保留。
- **QX `enabled=false`**：未注释且含有效 URL 的行仍是可选目标（替换只改 URL，`enabled=false` 等参数原样保留）。
- **Clash `path`**：完全原样保留；不添加、删除或重写，不检测路径冲突，也不返回任何路径相关提示。
- **Clash `proxy-providers` 中的非 HTTP 集合**（如 `type: file`）：不是目标，保持原样，并计入保留来源数量。

## 阻止保存的情况

`parseTemplate` / `previewTemplate` / `replaceTemplateTarget` 在以下情况返回 `ok: false`，调用方应阻止保存且不修改已有订阅：

| 错误码 | 含义 |
| --- | --- |
| `no_target` | 没有可替换目标：Clash 无 HTTP 集合 `url`；QX 的 `[server_remote]` 无有效 URL 行 |
| `duplicate_key` | Clash YAML 任意位置存在重复键；或 QX 同一 `server_remote` 行内重复参数键（不同行重复 `tag` 允许） |
| `shared_reference_ambiguity` | Clash 的 `proxy-providers` 或其条目由 YAML 别名定义、条目子树含锚点或别名，或者别名引用集合映射或根映射 |
| `sensitive_headers` | Clash HTTP 集合的 `headers` 含可能转发凭据的请求头（Authorization、Cookie、Token、Secret、Password、Session、API Key 等，或以 `Bearer`/`Basic` 等认证方案开头的值） |

其他解析/操作错误码：`invalid_encoding`（非 UTF-8）、`invalid_template`（YAML/结构无效、缺失或非法 URL 等，`details.reason` 为固定原因码）、`too_large`、`too_many_targets`、`parse_depth_exceeded`、`target_required`、`unknown_target`、`invalid_replacement_url`、`verification_failed`。

DNS 等独立区域中的有效锚点和别名可以保存，生成配置时逐字保留。解析器按文档顺序检查引用位置和定义，未定义的别名返回 `invalid_template`。

所有错误消息为固定中文提示；`details` 只含行号、上限、键名、头部名称等非敏感元数据，不回显完整 URL、路径、查询参数、令牌、凭据或模板原文片段。

## 脱敏预览

`previewTemplate(format, source, options)` 返回：

```ts
interface TemplatePreview {
  format: 'clash' | 'qx';
  version: { sha256: string; templateVersionId: string | null; filename: string | null };
  sizeBytes: number;
  bom: boolean;
  lineEndings: 'lf' | 'crlf' | 'mixed' | 'none';
  selectionMode: 'auto_select' | 'multi_select';
  selectedTargetId: string;
  selectedTarget: { targetId; label; provider; tag; line; maskedDomain };
  targets: Array<{ targetId; label; provider; tag; line; maskedDomain }>;
  sourceCount: number;
  preservedSourceCount: number;
  targetCount: number;
  preservedTargetCount: number;
}
```

- `maskedDomain` 固定为 `<URL 主机名>/***`，不含协议、端口、路径、查询参数、令牌或用户信息。
- 预览不包含完整 URL、QX 参数（`tag` 作为标签按设计显示，其余参数不显示）、Clash 的 `headers`/`health-check` 等内容。
- **保留来源数量定义**：`sourceCount` 为模板中远程来源总数——Clash 为 `proxy-providers` 条目数（含 file 集合）；QX 为 `[server_remote]`、`[filter_remote]`、`[rewrite_remote]` 中的有效 URL 行数。`preservedSourceCount = sourceCount - 1`；`preservedTargetCount = targetCount - 1`。
- **模板版本**：`version.sha256` 始终为原始字节 SHA-256；PH22 保存模板版本后可传入 `templateVersionId`（及 `filename`）回显到预览。
- 仅一个目标时可省略 `targetId` 自动选中；多个目标时必须传入，否则返回 `target_required`。

## 按字节替换与重解析校验

`replaceTemplateTarget(format, source, targetId, newUrl, options?)` 返回：

```ts
interface TemplateReplacementResult {
  bytes: Buffer; // 替换后的完整模板
  report: {
    format; targetId;
    originalByteSpan: { start; length };
    replacementByteLength; originalByteLength; outputByteLength;
    outputSha256;
    verification: {
      reparsed: true;
      otherBytesUnchanged: true;
      selectedTargetUpdated: true;
      otherTargetsPreserved: true;
    };
  };
}
```

替换流程：

1. 重新解析原模板，按 `targetId` 找到唯一目标；未知目标返回 `unknown_target`。
2. 校验 `newUrl`：必须为 `https:` URL、带主机名、不含空白/控制字符、反斜杠或用户信息（`user:pass@`）。
   - Clash 按原引号样式额外限制：单引号内不得含 `'`，双引号内不得含 `"`，裸标量不得含 `# , { } [ ]`；
   - QX 不得含 `,`。
   - 不通过返回 `invalid_replacement_url`，`details.reason` 为固定原因码。
3. 在原文件字节范围 `[start, start + length)` 写入新 URL 的 UTF-8 字节，其余字节原样拼接。
4. 复核前后缀字节未变，并重新解析输出：
   - 再解析必须成功（同样的拒绝规则仍生效）；
   - 目标数量、来源数量、BOM、换行风格、每个目标的 `targetId`/标签/行号/引号样式不变；
   - 选中目标 URL 更新为 `newUrl`、字节范围更新为新长度；其余目标 URL 不变，位于选中目标之后的字节范围按长度差平移；
   - 任一项不一致返回 `verification_failed`，不返回半成品。

## 使用示例（供 PH22 接入，已由 `src/configs/` 使用）

```ts
import {
  parseTemplate,
  previewTemplate,
  replaceTemplateTarget,
} from './templates/index.ts';

const raw = await readUploadedTemplateBytes();

// 1. 解析上传的模板
const parsed = parseTemplate('clash', raw);
if (!parsed.ok) {
  // parsed.error.code 为 no_target/duplicate_key/shared_reference_ambiguity/sensitive_headers 等
  // 阻止保存并提示 parsed.error.message
}
for (const target of parsed.value.targets) {
  // target.targetId / target.label / target.line / target.maskedDomain
}

// 2. 脱敏预览（多项时必须带用户单选的 targetId）
const preview = previewTemplate('clash', raw, {
  targetId: parsed.value.targets.length === 1 ? undefined : 'daily',
  templateVersionId: templateRecord.id,
  filename: templateRecord.filename,
});

// 3. 保存模板版本后（storage.templates.createTemplateVersion），按订阅生成完整配置
const rendered = replaceTemplateTarget('clash', raw, targetId, dedicatedNodeUrl);
if (!rendered.ok) throw new Error(rendered.error.message);
const configBytes = rendered.value.bytes;
```

- 模板版本应通过 `storage.templates.createTemplateVersion({ client, filename, content })` 只追加保存原始字节；读取用 `getTemplateContent`（已核对 SHA-256）。
- 配置订阅的 `replacements` 可保存 `{ targetId }` 或等价 JSON；渲染时按已保存模板字节调用 `replaceTemplateTarget`，传入该配置专属节点订阅地址。
- 本模块不缓存模板解析结果，也不访问 `templateRecord` 之外的输入；预览阶段不发起任何外部请求。

## 限制与选项

`options.limits` 可覆盖默认上限（`DEFAULT_TEMPLATE_LIMITS`）：

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `maxBytes` | 4 MiB | 模板原始字节上限 |
| `maxTargets` | 500 | 可替换目标数量上限 |
| `maxParseDepth` | 32 | Clash YAML 嵌套深度上限（根映射为第 1 层） |

默认值为 PH27 压测复核后的首版配置（依据见 `apps/server/verification/load/RECORD.md`）。`source` 接受 `Uint8Array`/`Buffer` 或字符串（按 UTF-8 编码；字符串内的 BOM 字符会保留为 UTF-8 BOM 字节）。

## 验收覆盖（第 03 组）

`apps/server/test/templates.test.ts` 读取 `fixtures/templates/index.json` 中的模板夹具，覆盖：

- 模板解析结果逐项核对：目标列表、标签、行号、脱敏域名、精确 `byte_span`（含 BOM 偏移）、SHA-256、BOM/换行风格、单项自动选/多项单选；
- 四类阻止保存原因（`no_target`、`duplicate_key`、`shared_reference_ambiguity`、`sensitive_headers`）与错误不泄露模板内容；
- 预览只含脱敏信息、不访问外部资源（替换 `globalThis.fetch` 断言 0 次调用）；
- 全部有效模板、全部目标的逐字节替换对照（前缀/后缀一致、仅 URL 字节变化、BOM/CRLF/引号/注释/参数/备用源保留、重解析核对）；
- 同一模板用不同地址生成两份配置时差异仅限所选 URL 字节范围；
- QX 同域名/无标签/重复标签按行号单选、仅第 17 行 URL 变化；
- Clash `path` 显式/重复/省略原样保留且无路径冲突提示；
- 替换地址上下文校验、边界与拒绝分类。

```sh
pnpm --filter @proxyhub/server run typecheck
node --test apps/server/test/templates.test.ts
```
