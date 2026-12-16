#!/bin/sh
# ProxyHub 单容器入口（PH23）：
# - 默认 app：启动真实应用（管理页面、管理 API、调度、Mihomo 与无头 Chromium 探测、订阅分发）
# - selfcheck：运行 PH03 容器运行环境自检
# - 其他命令：透传执行，便于调试（例如 node /app/apps/server/dist/admin-cli.js init）
set -eu

mode="${1:-app}"
case "$mode" in
  app)
    shift || true
    exec node /app/apps/server/dist/index.js "$@"
    ;;
  selfcheck)
    shift || true
    exec python3 /opt/proxyhub/selfcheck.py "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
