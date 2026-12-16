# Gemini 页面样例说明

本目录是**离线模拟页面**，不是真实 Gemini 页面，全部内容自包含、无外部资源、无网络请求、无表单提交。

## 通用约定

- 每个页面 `<html data-fixture="...">` 与 `<meta name="fixture-page" content="...">` 标明样例类型；页面顶部注释（中文）说明该页预期判定。
- 所有页面都可直接用 `file://` 或本地 HTTP 服务打开；推荐由 `mock/scenarios.json#page_routes` 映射到本地临时端口，主机名使用虚构域。
- 无 `<img>`、无外链 CSS/JS、无 `fetch`/XHR/WebSocket；测试时页面加载产生的跨域请求应为 0。
- 判定矩阵与每个页面的预期判定/原因详见 `../datasets/gemini-verdict-matrix.json`。
- 检测应在**全新未登录浏览器上下文**中执行，不保存 cookies/本地存储，不提交问题。

## 可访问页面（`expected.verdict = accessible`）

| 文件 | 特征 | 预期 |
| --- | --- | --- |
| `accessible.html` | 匿名可编辑提问框 + 正常 `Sign in` 入口；地区 JP；两个内部占位标记为 true | 通过；登录入口不阻断；可按出口 GeoIP 分组 |
| `accessible-region-kr.html` | 提问框可用；页面地区显示/标记为 KR（与出口 JP 不同） | 通过；分组取出口 GeoIP，不取页面地区 |
| `accessible-no-region.html` | 提问框可用；无 Gemini 地区字段 | 通过 |
| `accessible-flags-false.html` | 两个内部功能标记为 false；提问框可用 | 通过；不因标记为假降级或判受限 |
| `accessible-flags-missing.html` | 两个内部功能标记缺失；提问框可用 | 通过；不因标记缺失判受限 |

### 可交互页面断言

可访问页面的输入框结构：

```html
<div id="prompt" class="ql-editor" contenteditable="true" role="textbox"
     aria-label="Enter a prompt for Gemini" data-placeholder="Ask Gemini"></div>
<button type="button" id="send" aria-label="Send message">Send</button>
```

页面脚本在 `window.__proxyhubEvents` 记录：

| 字段 | 含义 | 聚焦/输入/清空后预期（一次正常检测） |
| --- | --- | --- |
| `focused` | 输入框 focus 次数 | ≥ 1 |
| `inputEvents` | input 事件次数 | ≥ 2（键入 + 清空） |
| `cleared` | 从非空变空的次数 | ≥ 1 |
| `enterPressed` | 按回车次数（已 preventDefault，仅计数） | 0（检测不应按回车） |
| `sendClicked` | 点击发送次数（已 preventDefault，仅计数） | 0（检测不应点击发送） |
| `submitted` | 是否提交问题 | false |
| `lastText` | 最近一次输入文本 | 清空后应为空 |

- 页面不会发起任何网络请求，也不提交问题；若测试在交互期间观察到发送类请求或 `enterPressed/sendClicked > 0`，说明测试本身违规或实现有误。
- 清空输入时按平台使用全选快捷键（macOS 为 `Meta+A`，Linux/Windows 为 `Control+A`），或由测试脚本直接全选/清空可编辑区域；随后按退格。注意 `cleared` 只在输入框从非空变为空时递增，`inputEvents` 会按实际键入字符/清空事件累计。
- 页面不定义 `window.__proxyhubEvents` 的受限/验证码页；检测器不应假设所有页面都有该对象。
- 内部功能标记是占位表达（meta `gemini-internal-flag-alpha/beta`、`window.__GEMINI_INTERNAL_FLAGS__`），实际实现不应依赖这些名称。

## 明确受限页面（`expected.verdict = restricted`，本轮明确落选）

| 文件 | 特征 | 预期 |
| --- | --- | --- |
| `restricted.html` | HTTP 200，明确提示 "Gemini isn't available in your country"，无可用提问框 | 访问受限，明确落选 |
| `restricted-occluded-input.html` | HTTP 200，明确受限文案 + DOM 残留被遮罩覆盖、`inert`/`aria-hidden` 的 contenteditable 输入框 | 仍必须判访问受限，不能因存在 contenteditable 误判通过 |

## 暂时无法确认页面（`expected.verdict = unknown`）

| 文件/路由 | 具体原因（`reason_detail`） | 说明 |
| --- | --- | --- |
| `captcha.html` | `captcha` | "Verify you are human" 人机验证挑战 |
| `login-wall.html` | `login_intercept` | "Sign in to continue to Gemini"，无可用提问框；区别于可访问页的正常登录入口 |
| `timeout` 路由（`mock/scenarios.json`） | `timeout` | 延迟 35,000ms 后返回 `accessible.html`，超过 30 秒基线；也可在响应前断开连接 |
| `blank.html` | `blank` | 空白 body |
| `static-title-only.html` | `static_title_only` | 仅标题与静态文案，无输入框 |
| `http200-unrendered.html` | `unrendered_http200` | HTTP 200，原始源码 `<template>` 内含 contenteditable，但渲染后无可见输入框；用于防止静态源码/标题误判 |
| `unknown-page.html` | `page_unrecognized` | 无法判明的无关页面；不得判为明确受限 |

## 判定边界提醒

- 仅当页面**明确阻止使用服务**（受限提示）时才判「访问受限」；验证码、登录拦截、超时、空白、静态标题、未渲染、无关页面一律归「暂时无法确认」并标明具体原因。
- 可访问要求输入框在渲染后**可见、可聚焦、可编辑、可清空且无阻断**，交互后页面仍可用。
- 页面地区字段变化/缺失、两个内部功能标记为假/缺失均不影响判定，分组取出口 GeoIP。
- 真实 Gemini 反例需另行实测并单独记录；本目录模拟样例不能替代真实反例结论。
