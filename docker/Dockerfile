# syntax=docker/dockerfile:1

# ProxyHub 单容器运行环境（PH03）
# 只打包 Mihomo、无头 Chromium（headless shell）、Playwright Python 驱动及必要运行库；
# 应用接入与运行时守护留给 PH23。构建上下文为 docker/ 目录。

ARG MIHOMO_IMAGE=metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

# 仅取官方镜像中的静态 Mihomo 二进制（GPL-3.0），不引入其基础层。
FROM ${MIHOMO_IMAGE} AS mihomo

FROM ${PYTHON_IMAGE}

ARG MIHOMO_VERSION=1.19.34
ARG PLAYWRIGHT_VERSION=1.66.0

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PROXYHUB_MIHOMO_VERSION=${MIHOMO_VERSION} \
    PROXYHUB_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}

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

COPY --from=mihomo /mihomo /usr/local/bin/mihomo

RUN groupadd --system --gid 10001 proxyhub \
    && useradd --system --uid 10001 --gid proxyhub --home-dir /home/proxyhub --create-home --shell /usr/sbin/nologin proxyhub \
    && mkdir -p /opt/proxyhub

WORKDIR /home/proxyhub

COPY entrypoint.sh selfcheck.py test_page.html mihomo-selfcheck.yaml.template /opt/proxyhub/

LABEL org.opencontainers.image.title="ProxyHub container runtime" \
      proxyhub.mihomo.version="${MIHOMO_VERSION}" \
      proxyhub.playwright.version="${PLAYWRIGHT_VERSION}"

# 只声明应用入口；Mihomo 控制接口与探测监听器均绑定容器内回环，不对外发布。
EXPOSE 8080

USER proxyhub

ENTRYPOINT ["/opt/proxyhub/entrypoint.sh"]
CMD ["selfcheck"]
