#!/bin/sh
# ProxyHub 容器入口（PH03）：默认执行自检；传其他命令时透传执行，便于调试。
set -eu

case "${1:-selfcheck}" in
  selfcheck)
    shift || true
    exec python3 /opt/proxyhub/selfcheck.py "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
