# syntax=docker/dockerfile:1

# ProxyHub 单容器应用镜像（PH23）
# 同一容器内运行：管理页面与管理 API、订阅分发、任务调度、Mihomo 探测内核与无头 Chromium。
# 构建上下文为仓库根目录：docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/container:local .

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ARG MIHOMO_IMAGE=metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

# 构建应用（契约、后端与前端）；使用锁文件冻结依赖版本。
FROM ${NODE_IMAGE} AS app-build

ARG PNPM_VERSION=10.32.1
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY apps/server ./apps/server
COPY apps/web ./apps/web

ENV CI=true

RUN pnpm install --frozen-lockfile \
    && pnpm build \
    && CI=true pnpm --filter @proxyhub/server deploy --prod --legacy /opt/proxyhub-server

# 仅取官方镜像中的静态 Mihomo 二进制（GPL-3.0），不引入其基础层。
FROM ${MIHOMO_IMAGE} AS mihomo

FROM ${PYTHON_IMAGE}

ARG MIHOMO_VERSION=1.19.34
ARG PLAYWRIGHT_VERSION=1.66.0
ARG NODE_VERSION=24.24.0

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PROXYHUB_MIHOMO_VERSION=${MIHOMO_VERSION} \
    PROXYHUB_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION} \
    PROXYHUB_NODE_VERSION=${NODE_VERSION} \
    PROXYHUB_DATA_DIR=/data \
    PROXYHUB_HOST=0.0.0.0 \
    PROXYHUB_PORT=8080 \
    PROXYHUB_WEB_DIR=/app/apps/web/dist \
    PROXYHUB_MIHOMO_BINARY=/usr/local/bin/mihomo

# 仅安装无头 shell 启动与字体渲染所需的最小运行库，不安装完整桌面/X11 环境。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        libatomic1 \
        libglib2.0-0 \
        libnspr4 \
        libnss3 \
        libatk1.0-0 \
        libatk-bridge2.0-0 \
        libdbus-1-3 \
        libx11-6 \
        libxcomposite1 \
        libxdamage1 \
        libxext6 \
        libxfixes3 \
        libxrandr2 \
        libxcb1 \
        libgbm1 \
        libxkbcommon0 \
        libasound2 \
        libatspi2.0-0 \
        libexpat1 \
        fontconfig \
        fonts-liberation \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# 固定 Playwright 版本，只下载 chromium_headless_shell；删除未使用的 ffmpeg。
RUN umask 022 \
    && pip install --no-cache-dir --disable-pip-version-check "playwright==${PLAYWRIGHT_VERSION}" \
    && playwright install --only-shell chromium \
    && rm -rf /ms-playwright/ffmpeg-* /root/.cache /tmp/* \
    && find /usr/local/lib/python3.12 -type d -name __pycache__ -prune -exec rm -rf {} +

# 从 Node 构建阶段复制 Node.js 运行时与已构建应用（保留 apps/server/dist 与 admin-cli.js 相对路径）。
COPY --from=app-build /usr/local/bin/node /usr/local/bin/node
COPY --from=app-build /app/apps/server/package.json /app/apps/server/package.json
COPY --from=app-build /app/apps/server/dist /app/apps/server/dist
COPY --from=app-build /app/apps/web/dist /app/apps/web/dist
COPY --from=app-build /opt/proxyhub-server/node_modules /app/node_modules
COPY --from=mihomo /mihomo /usr/local/bin/mihomo

RUN groupadd --system --gid 10001 proxyhub \
    && useradd --system --uid 10001 --gid proxyhub --home-dir /home/proxyhub --create-home --shell /usr/sbin/nologin proxyhub \
    && mkdir -p /opt/proxyhub /data \
    && chown -R proxyhub:proxyhub /app /data /opt/proxyhub

WORKDIR /app

COPY --chown=proxyhub:proxyhub docker/entrypoint.sh docker/selfcheck.py docker/test_page.html docker/mihomo-selfcheck.yaml.template /opt/proxyhub/

LABEL org.opencontainers.image.title="ProxyHub V1 single-container application" \
      proxyhub.mihomo.version="${MIHOMO_VERSION}" \
      proxyhub.playwright.version="${PLAYWRIGHT_VERSION}" \
      proxyhub.node.version="${NODE_VERSION}"

VOLUME ["/data"]

# 仅对外暴露应用服务端口；Mihomo 控制接口与探测监听器均绑定容器内回环，不对外发布。
EXPOSE 8080

USER proxyhub

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/opt/proxyhub/entrypoint.sh"]
CMD ["app"]
