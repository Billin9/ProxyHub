#!/bin/sh
# ProxyHub 管理密码宿主机交互入口（PH13）。
# 在宿主机上通过 Docker 进入运行中的容器，执行管理密码初始化或重置：
#   docker/admin-password.sh init   # 首次设置管理密码（已设置时拒绝）
#   docker/admin-password.sh reset  # 忘记密码时重置并清除全部管理会话
# 密码只在容器内终端交互输入，不经过宿主机命令行参数或日志。
#
# 环境变量：
#   PROXYHUB_CONTAINER  运行中的容器名称（默认 proxyhub）
#   PROXYHUB_APP_DIR    容器内应用目录（默认 /app，需包含 apps/server/dist/admin-cli.js）
set -eu

mode="${1:-}"
case "$mode" in
  init|reset) ;;
  *)
    printf '用法：%s <init|reset>\n' "$0" >&2
    exit 2
    ;;
esac

container="${PROXYHUB_CONTAINER:-proxyhub}"
app_dir="${PROXYHUB_APP_DIR:-/app}"
cli="${app_dir}/apps/server/dist/admin-cli.js"

if [ -t 0 ] && [ -t 1 ]; then
  exec docker exec -it "$container" node "$cli" "$mode"
else
  exec docker exec -i "$container" node "$cli" "$mode"
fi
