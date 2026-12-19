# ProxyHub

ProxyHub 是面向拥有多个代理订阅的个人用户的开源自托管筛选工具。它检测各节点的 Gemini 网页可达性和延迟，将优选节点发布为客户端可订阅的链接。

[English overview](#english)

## 快速开始

### Docker Compose

本仓库仅发布源码，不提供预构建镜像。请克隆仓库并自行构建镜像。

> 默认使用明文 HTTP，管理密码、会话 Cookie 和订阅令牌都会明文传输。示例端口映射 `8080:8080` 会在所有主机接口开放端口，本机试用请改为 `127.0.0.1:8080:8080`。HTTP 仅用于本机或受信任内网。公网或不可信网络请启用内置 HTTPS 或 HTTPS 反向代理，并使用 `https://` 访问基址。详见[部署与恢复指南](delivery/deployment-and-recovery.md)。

```sh
git clone https://github.com/Billin9/ProxyHub.git
cd ProxyHub
```

在 [Compose 示例](docker/compose.example.yml)中，把 `PROXYHUB_PUBLIC_BASE_URL` 改为浏览器和订阅客户端实际访问的地址。本机试用可填 `http://127.0.0.1:8080`。

```sh
docker compose -f docker/compose.example.yml up -d --build
docker compose -f docker/compose.example.yml exec proxyhub node /app/apps/server/dist/admin-cli.js init
```

第二条命令交互设置首次部署所需的管理员密码。打开配置的地址登录，在「订阅源」添加 Clash YAML 订阅。**签发和复制订阅链接必须配置 `PROXYHUB_PUBLIC_BASE_URL`**。缺少此配置时服务仍可启动，签发或复制链接会返回 `503 BASE_URL_REQUIRED`。

### 探测与地区识别

`PROXYHUB_GEOIP_URL_TEMPLATE` 默认不设置。如果出口查询接口只返回 IP，请配置含 `{ip}` 的可信 GeoIP 模板，或将 `PROXYHUB_EGRESS_URL` 改为返回有效地区字段的出口查询接口。无法识别地区的节点会标记为 `region_unknown`，无法入榜。

探测会访问 Gemini、延迟测试、出口查询和已配置的 GeoIP 等目标。使用第三方 GeoIP 服务时，查询可能将节点出口 IP 发送给该服务。配置说明见[部署与恢复指南](delivery/deployment-and-recovery.md)和 [Docker 说明](docker/README.md)。

### 本地开发

在仓库根目录使用 Node.js ≥ 24 和 pnpm 10。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm admin init
PROXYHUB_HOST=127.0.0.1 PROXYHUB_PUBLIC_BASE_URL=http://127.0.0.1:8787 pnpm start
```

首次运行时执行 `pnpm admin init`，然后打开 <http://127.0.0.1:8787/>。在宿主机进行真实探测还需要 Mihomo 和与 Playwright 匹配的无头 Chromium，运行参数见 [Docker 说明](docker/README.md)。

## 核心功能

![ProxyHub 当前桌面首页，显示按地区分组的模拟节点和延迟](docs/screenshots/home-desktop.png)

*当前界面，模拟数据。* [查看手机首页](docs/screenshots/home-mobile.png)

- 安全拉取多份 Clash YAML 订阅，持久保存最近一次成功取得的节点清单，供拉取失败时复测。
- 通过 Mihomo 隔离探测节点，使用无头 Chromium 判断 Gemini 提问界面是否可用。按出口 IP 去重，按地区分组并按延迟排名。
- 原子发布优选结果，按发布规则回退至仍有效的旧结果。
- 签发和撤销订阅链接，提供 Clash Provider、Quantumult X 节点订阅与 Shadowrocket 单节点分发。解析 Clash 或 Quantumult X 模板，替换选定的订阅项以生成完整配置。
- 管理员认证和适配桌面、手机的响应式管理界面。

## 验证范围

维护者在私有部署中实测了 2 个真实订阅源，其中一个返回 HTTP 403 后使用缓存并继续执行后续任务。完成 8 轮真实检测，含定时全量检测。最新一轮有 164 个候选，31 个可访问、0 个受限、6 个未知，耗时约 122 秒。累计真实 Gemini 页面探测记录为 120 次可访问、0 次受限。容器在原生 amd64（x86_64）主机上连续运行超过 23 小时。维护者已在手机上实测 Quantumult X 和 Shadowrocket 的 AnyTLS 配置，目前仍在使用这些配置。

尚未遇到真实 Gemini 受限页、验证码和登录拦截反例。仍待验证的场景包括第三方订阅实际过期、限流等其他异常，数小时级真实高负载，原生 amd64 正式压测，真实断电或磁盘写满，真机使用真实线路时的订阅缓存，以及 VoiceOver 和真机 200% 字体。详见[验收对照表](delivery/acceptance-matrix.md)。

## 文档

- [部署与恢复](delivery/deployment-and-recovery.md) · [脱敏示例](delivery/sanitized-examples.md)
- [V1 设计方案](docs/designs/proxyhub-v1.md) · [设计验收清单](docs/designs/proxyhub-v1/acceptance.md) · [接口与数据约定](packages/contracts/README.md)

## 许可

ProxyHub 源码采用 Apache-2.0，见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。本地构建的镜像包含 GPL-3.0-only 的 Mihomo，以及各自适用第三方许可的 Node.js、Chromium、Playwright、Python 和 flag-icons 等组件。详情见[第三方声明](THIRD_PARTY_NOTICES.md)与[许可证目录](licenses/README.md)。自行构建并对外分发镜像时，分发者须履行 GPL-3.0 及其他适用第三方许可的义务。

## English

ProxyHub is an open-source, self-hosted tool for people with multiple proxy subscriptions. It caches Clash YAML sources, checks Gemini web access and latency using isolated Mihomo probes and headless Chromium, then ranks nodes by region and serves subscription links or template-based configurations.

**Quick start.** Clone the repository and build the image locally with the [Docker Compose steps](#docker-compose) above. Set `PROXYHUB_PUBLIC_BASE_URL` to the URL your browser and subscription clients use, then run the interactive admin setup command. The base URL is required to issue or copy subscription links. For a [local development setup](#本地开发), use Node.js 24 or later and pnpm 10.

HTTP is the default and transmits passwords, session cookies, and subscription tokens in cleartext. Bind to loopback for local testing and enable built-in HTTPS or an HTTPS reverse proxy on public or untrusted networks. If your egress lookup returns only an IP, configure a trusted GeoIP template or use an endpoint that returns a region. A third-party GeoIP service may receive the node's egress IP. See the [deployment guide](delivery/deployment-and-recovery.md).

The maintainer tested AnyTLS configurations for Quantumult X and Shadowrocket on a phone and continues to use them. Subscription cache behavior on a physical device using live proxy connections remains unverified. See the [test coverage](delivery/acceptance-matrix.md).

This repository releases source code only and provides no prebuilt images. ProxyHub source is Apache-2.0. Locally built images include GPL-3.0-only Mihomo and other third-party components. If you redistribute an image, comply with the applicable licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [license files](licenses/README.md).
