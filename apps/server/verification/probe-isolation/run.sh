#!/usr/bin/env bash
# PH11 探测隔离实测脚本（隔离 Docker 网络 + 双受控出口 + 目标 stub）。
# 用法：bash apps/server/verification/probe-isolation/run.sh [--output-dir DIR]
# 说明：只创建/清理 ph11-* 容器与 ph11lab 网络；不访问真实外网或真实 Gemini。
set -euo pipefail

VERIFY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$VERIFY_DIR/../../../.." && pwd)"

OUT_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    *)
      echo "未知参数：$1" >&2
      exit 2
      ;;
  esac
done
if [ -z "$OUT_DIR" ]; then
  OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ph11-out.XXXXXX")"
fi
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
LOG_DIR=""
KEEP="${KEEP:-0}"

NETWORK="ph11lab"
APP_IP="172.31.240.30"
TARGET_IP="172.31.240.10"
EXIT_A_IP="172.31.240.21"
EXIT_B_IP="172.31.240.22"
EXIT_A_IP6="fd00:240::21"
EXIT_B_IP6="fd00:240::22"
APP_IP6="fd00:240::30"

cleanup_resources() {
  docker rm -f ph11-app ph11-target ph11-exit-a ph11-exit-b >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}

teardown() {
  if [ "${KEEP:-0}" != "1" ]; then
    cleanup_resources
    if [ -n "${LOG_DIR:-}" ]; then
      rm -rf "$LOG_DIR" >/dev/null 2>&1 || true
    fi
  fi
}
trap 'rc=$?; teardown; exit $rc' EXIT

echo "[1/6] 准备镜像与隔离网络"
docker build -q -f "$VERIFY_DIR/Dockerfile.runner" -t ph11-node-mihomo:local "$VERIFY_DIR" >/dev/null
cleanup_resources
docker network create --driver bridge --ipv6 --subnet 172.31.240.0/24 --subnet fd00:240::/64 "$NETWORK" >/dev/null
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ph11-logs.XXXXXX")"

echo "[2/6] 启动受控目标与两个受控出口（A 延迟 80ms / B 延迟 220ms）"
docker run -d --name ph11-target --network "$NETWORK" --ip "$TARGET_IP" \
  -e LISTEN_PORT=8080 -e RESTRICTED_IPS="$EXIT_B_IP" \
  -v "$VERIFY_DIR:/scripts:ro" -v "$LOG_DIR:/logs" \
  python:3.12-alpine python3 /scripts/target_server.py >/dev/null
docker run -d --name ph11-exit-a --network "$NETWORK" --ip "$EXIT_A_IP" --ip6 "$EXIT_A_IP6" \
  -e NODE_ID=a -e BASE_DELAY_MS=80 \
  -v "$VERIFY_DIR:/scripts:ro" -v "$LOG_DIR:/logs" \
  python:3.12-alpine python3 /scripts/upstream_proxy.py >/dev/null
docker run -d --name ph11-exit-b --network "$NETWORK" --ip "$EXIT_B_IP" --ip6 "$EXIT_B_IP6" \
  -e NODE_ID=b -e BASE_DELAY_MS=220 \
  -v "$VERIFY_DIR:/scripts:ro" -v "$LOG_DIR:/logs" \
  python:3.12-alpine python3 /scripts/upstream_proxy.py >/dev/null
for _ in $(seq 1 50); do
  ok=1
  for spec in "ph11-target:8080" "ph11-exit-a:3128" "ph11-exit-b:3128"; do
    name="${spec%%:*}"; port="${spec##*:}"
    docker exec "$name" python3 -c "import socket; s=socket.create_connection(('127.0.0.1',$port),1); s.close()" >/dev/null 2>&1 || ok=0
  done
  [ "$ok" = "1" ] && break
  sleep 0.2
done
if [ "$ok" != "1" ]; then
  echo "受控服务启动失败" >&2
  docker logs ph11-target 2>&1 | tail -20 || true
  docker logs ph11-exit-a 2>&1 | tail -20 || true
  docker logs ph11-exit-b 2>&1 | tail -20 || true
  exit 1
fi

echo "[3/6] 启动 Node + Mihomo 应用容器（不发布任何端口）"
docker run -d --name ph11-app --network "$NETWORK" --ip "$APP_IP" --ip6 "$APP_IP6" \
  -e PH11_APP_IP="$APP_IP" \
  -e PH11_TARGET_HOST="$TARGET_IP" \
  -e PH11_TARGET_PORT=8080 \
  -e PH11_EXIT_A_IPV4="$EXIT_A_IP" \
  -e PH11_EXIT_B_IPV4="$EXIT_B_IP" \
  -e PH11_EXIT_A_IPV6="$EXIT_A_IP6" \
  -e PH11_EXIT_B_IPV6="$EXIT_B_IP6" \
  -e PH11_VERBOSE="${PH11_VERBOSE:-0}" \
  -v "$REPO_ROOT:/repo:ro" \
  -v "$VERIFY_DIR:/scripts:ro" \
  -v "$LOG_DIR:/logs" \
  -v "$OUT_DIR:/out" \
  ph11-node-mihomo:local \
  node /repo/apps/server/verification/probe-isolation/harness.ts >/dev/null

echo "[4/6] 等待应用写入活动端口，并由同网另一容器测试控制/探测端口不可外达"
LIVE_PORTS="$OUT_DIR/live-ports.json"
ready=0
for _ in $(seq 1 300); do
  if [ -f "$LIVE_PORTS" ] && python3 - "$LIVE_PORTS" <<'PY' >/dev/null 2>&1
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
raise SystemExit(0 if "controllerPort" in data and "listenerPort" in data else 1)
PY
  then
    ready=1
    break
  fi
  if ! docker ps --format '{{.Names}}' | grep -q '^ph11-app$'; then
    break
  fi
  sleep 0.1
done
if [ "$ready" != "1" ]; then
  echo "应用未就绪，容器日志：" >&2
  docker logs ph11-app 2>&1 | tail -60 || true
  exit 1
fi
read -r CONTROLLER_PORT GUARD_DNS_PORT LISTENER_PORT <<EOF
$(python3 - "$LIVE_PORTS" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
print(data["controllerPort"], data["guardDnsPort"], data["listenerPort"])
PY
)
EOF
SIDECAR_SCRIPT='const net=require("net");const [host,...ports]=process.argv.slice(1);(async()=>{const results=[];for(const p of ports){const port=Number(p);const r=await new Promise((resolve)=>{const s=net.connect({host,port});let done=false;const fin=(v)=>{if(done)return;done=true;s.destroy();resolve(v);};s.setTimeout(1200,()=>fin("timeout"));s.once("connect",()=>fin("open"));s.once("error",()=>fin("refused"));});results.push({target:host,port,result:r});}console.log(JSON.stringify(results));})();'
SIDECAR_JSON="$(docker run --rm --network "$NETWORK" node:24-bookworm-slim node -e "$SIDECAR_SCRIPT" "$APP_IP" "$CONTROLLER_PORT" "$GUARD_DNS_PORT" "$LISTENER_PORT")"
PUBLISHED_PORTS="$(docker port ph11-app 2>/dev/null || true)"
python3 - "$OUT_DIR/isolation.json" "$PUBLISHED_PORTS" "$SIDECAR_JSON" <<'PY'
import json, sys
out_path, published, sidecar = sys.argv[1], sys.argv[2], sys.argv[3]
data = {
    "published_ports": [line for line in published.splitlines() if line.strip()],
    "sidecar_probe": json.loads(sidecar),
    "sidecar_image": "node:24-bookworm-slim",
    "sidecar_network": "ph11lab",
}
with open(out_path, "w", encoding="utf-8") as handle:
    json.dump(data, handle, ensure_ascii=False, indent=2)
PY

echo "[5/6] 等待实测完成"
for _ in $(seq 1 1800); do
  running="$(docker inspect -f '{{.State.Running}}' ph11-app 2>/dev/null || echo false)"
  [ "$running" = "false" ] && break
  sleep 0.1
done
EXIT_CODE="$(docker inspect -f '{{.State.ExitCode}}' ph11-app 2>/dev/null || echo 1)"
docker logs ph11-app 2>&1 | tail -120 || true

echo "[6/6] 汇总结果"
if [ ! -f "$OUT_DIR/record.json" ]; then
  echo "未生成记录文件 $OUT_DIR/record.json" >&2
  exit 1
fi
python3 - "$OUT_DIR/record.json" <<'PY'
import json, sys
record = json.load(open(sys.argv[1], encoding="utf-8"))
summary = record.get("summary", {})
print(json.dumps({
    "checks": f"{summary.get('checksPassed', 0)}/{summary.get('checksTotal', 0)}",
    "attributionRecords": summary.get("attributionRecords"),
    "groundTruth": f"{summary.get('groundTruthMatched', 0)}/{summary.get('groundTruthChecks', 0)}",
    "targetLogEntries": summary.get("targetLogEntries"),
    "directLeakEntries": summary.get("directLeakEntries"),
    "allPassed": summary.get("allPassed"),
}, ensure_ascii=False))
PY
echo "记录文件：$OUT_DIR/record.json"
if [ "$KEEP" = "1" ]; then
  echo "日志目录：$LOG_DIR"
  echo "KEEP=1：保留容器 ph11-app/ph11-target/ph11-exit-a/ph11-exit-b 与网络 $NETWORK"
  trap - EXIT
fi
exit "$EXIT_CODE"
