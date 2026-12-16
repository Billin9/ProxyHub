#!/bin/sh
# ProxyHub 旧备份恢复宿主机交互入口（PH24）。
# 在宿主机上通过 Docker 进入处于隔离状态的容器，执行恢复状态查询、隔离、
# 可信状态记录导出与交互式恢复；恢复操作说明见 apps/server/src/recovery/README.md。
#
# 用法：
#   docker/recovery.sh status
#   docker/recovery.sh isolate
#   docker/recovery.sh export-trust <宿主机输出文件>
#   docker/recovery.sh recover [--trusted-record <宿主机可信状态记录文件>]
#
# 环境变量：
#   PROXYHUB_CONTAINER  运行中的容器名称（默认 proxyhub）
#   PROXYHUB_APP_DIR    容器内应用目录（默认 /app，需包含 apps/server/dist/recovery-cli.js）
set -eu

container="${PROXYHUB_CONTAINER:-proxyhub}"
app_dir="${PROXYHUB_APP_DIR:-/app}"
cli="${app_dir}/apps/server/dist/recovery-cli.js"

usage() {
  printf '%s\n' \
    "用法：" \
    "  $0 status" \
    "  $0 isolate" \
    "  $0 export-trust <宿主机输出文件>" \
    "  $0 recover [--trusted-record <宿主机可信状态记录文件>]" \
    "" \
    "说明：" \
    "  容器需已运行且数据卷已挂载；挂载旧备份卷前请先停止原服务并从宿主机隔离。" \
    "  recover 为交互式入口：无法核实撤销记录时列明影响范围，确认后重设密码并换发链接。" >&2
}

run_cli() {
  if [ -t 0 ] && [ -t 1 ]; then
    docker exec -it "$container" node "$cli" "$@"
  else
    docker exec -i "$container" node "$cli" "$@"
  fi
}

mode="${1:-}"
[ "$#" -gt 0 ] && shift || true

case "$mode" in
  status|isolate)
    if [ "$#" -gt 0 ]; then
      usage
      exit 2
    fi
    run_cli "$mode"
    ;;
  export-trust)
    if [ "$#" -ne 1 ] || [ -z "${1:-}" ]; then
      usage
      exit 2
    fi
    output="$1"
    tmp="${output}.tmp.$$"
    umask 077
    if ! docker exec "$container" node "$cli" export-trust >"$tmp"; then
      rm -f "$tmp"
      exit 1
    fi
    chmod 600 "$tmp"
    mv "$tmp" "$output"
    chmod 600 "$output"
    printf '可信状态记录已导出到 %s（权限 0600；含敏感信息，请仅保存在宿主机可信位置，不要与备份卷放在一起）。\n' "$output"
    ;;
  recover)
    trusted_host=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --trusted-record)
          if [ "$#" -lt 2 ] || [ -z "${2:-}" ] || [ -n "$trusted_host" ]; then
            usage
            exit 2
          fi
          trusted_host="$2"
          shift 2
          ;;
        --trusted-record=*)
          value="${1#--trusted-record=}"
          if [ -z "$value" ] || [ -n "$trusted_host" ]; then
            usage
            exit 2
          fi
          trusted_host="$value"
          shift
          ;;
        *)
          usage
          exit 2
          ;;
      esac
    done

    if [ -n "$trusted_host" ]; then
      if [ ! -f "$trusted_host" ] || [ ! -r "$trusted_host" ]; then
        printf '无法读取宿主机可信状态记录文件：%s\n' "$trusted_host" >&2
        exit 1
      fi
      remote="/tmp/proxyhub-trusted-$$.json"
      cleanup() {
        docker exec "$container" rm -f "$remote" >/dev/null 2>&1 || true
      }
      trap cleanup EXIT HUP INT TERM
      # 以容器内运行用户写入 0600 临时文件，避免 docker cp 的 root 属主导致非 root 容器用户无法读取。
      if ! docker exec -i "$container" sh -c 'umask 077; cat > "$1"' sh "$remote" <"$trusted_host"; then
        printf '无法把可信状态记录写入容器临时文件：%s\n' "$trusted_host" >&2
        exit 1
      fi
      run_cli recover --trusted-record "$remote"
    else
      run_cli recover
    fi
    ;;
  *)
    usage
    exit 2
    ;;
esac
