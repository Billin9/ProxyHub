#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.10"
# dependencies = ["pyyaml>=6"]
# ///
"""ProxyHub B-02 真实第三方线路与真实 Gemini 有界验证（隔离实例 + 真实节点）。

设计目标：
1. 产品链路：在隔离的临时容器/网络/数据卷中启动真实应用镜像（Node 服务 + Mihomo
   + 无头 Chromium），把本机只读真实 provider 节点 YAML（经临时容器 DNS 验证解析到
   公网）通过本地临时 HTTPS 订阅源直接导入产品，配置
   `PROXYHUB_GEMINI_URL=https://gemini.google.com/`，观察真实端口规范化与同源去重、
   真实探测/排名/发布与 Clash/QX/小火箭/完整配置导出逐字段校验。
2. 旁路组件低频补充观测：在验证容器内调用复用产品构建产物中的探测隔离（Mihomo 独立
   监听器、DNS 守卫、MATCH,REJECT）与 Gemini 浏览器探测组件，对 N1–N6 六个真实 anytls
   节点完成有界串行探测与 10 分钟低频持续探测，提供单节点归属/漂移/耗时细节。该基线
   独立于产品任务/发布链路，不计入产品验收通过。

安全约束：
- 只读使用 provider 文件；节点内容仅经内存/容器内 0600 临时文件传递，不写入仓库、
  宿主机临时文件或记录。记录只包含脱敏编号 N1–N6、出口标签 E1–En/D1、地区码、协议、
  判定、耗时与请求计数；不包含节点名称/服务器/端口/密码/SNI/订阅 URL 或真实出口 IP。
- 不登录 Google/Gemini、不提交任何问题；总真实 Gemini 页面探测次数有界（默认上限 60，
  实际使用见记录 budget 字段）。
- 不修改主人的 Clash 配置/provider 文件、真实订阅、系统代理或既有数据卷；结束时清理
  临时容器、网络、卷、镜像与临时目录。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
from collections import Counter
from pathlib import Path
from typing import Any

import yaml

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[3]
DOCKERFILE = REPO_ROOT / "docker" / "Dockerfile"
E2E_DIR = HERE.parent / "e2e"
SIDECAR_SCRIPT = HERE / "sidecar.mjs"
DIRECT_SCRIPT = HERE / "direct-probe.mjs"
TEMPLATE_PATH = REPO_ROOT / "fixtures" / "templates" / "clash" / "single-provider.yaml"
ADMIN_SCRIPT = REPO_ROOT / "docker" / "admin-password.sh"

HOSTNAMES = ["hub.real.test", "sources.real.test"]
INTERNAL_HTTPS_PORT = 8443
CONTROL_PORT = 18080
SOURCE_NAME = "真实线路节点（脱敏）"
SOURCE_URL = f"https://sources.real.test:{INTERNAL_HTTPS_PORT}/provider.yaml"
GEMINI_URL = "https://gemini.google.com/"
SELECT_REGIONS = ["HK", "JP", "KR", "SG", "US", "GB"]
PRODUCT_TARGET_DOMAINS = [
    "gemini.google.com",
    "www.google.com",
    "api.ipify.org",
    "ipinfo.io",
    "cloudflare.com",
]
BASE_NODE_FIELDS = {"name", "type", "server", "port"}


def _load_e2e() -> Any:
    spec = importlib.util.spec_from_file_location("proxyhub_ph23_e2e", E2E_DIR / "run.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 e2e/run.py 复用测试客户端与记录辅助函数")
    module = importlib.util.module_from_spec(spec)
    sys.modules["proxyhub_ph23_e2e"] = module
    spec.loader.exec_module(module)
    return module


e2e = _load_e2e()


def utc_now() -> str:
    return e2e.utc_now()


def flag_country(name: str) -> str | None:
    match = re.search(r"[\U0001F1E6-\U0001F1FF]{2}", name)
    if not match:
        return None
    return "".join(chr(ord(ch) - 0x1F1E6 + ord("A")) for ch in match.group(0))


def write_certificates(cert_dir: Path, hostnames: list[str]) -> None:
    cert_dir.mkdir(parents=True, exist_ok=True)
    san = ",".join(f"DNS:{name}" for name in hostnames)
    ext_path = cert_dir / "ext.cnf"
    ext_path.write_text(
        "\n".join(
            [
                "basicConstraints=CA:FALSE",
                "keyUsage=digitalSignature,keyEncipherment",
                "extendedKeyUsage=serverAuth",
                "subjectKeyIdentifier=hash",
                "authorityKeyIdentifier=keyid,issuer",
                f"subjectAltName={san}",
                "",
            ]
        ),
        encoding="utf-8",
    )
    e2e.run_cmd(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(cert_dir / "ca.key"),
            "-out",
            str(cert_dir / "ca.crt"),
            "-days",
            "3",
            "-subj",
            "/CN=ProxyHub Real-Line Verification Test CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
            "-addext",
            "subjectKeyIdentifier=hash",
            "-addext",
            "authorityKeyIdentifier=keyid:always",
        ],
        timeout=60,
    )
    e2e.run_cmd(
        [
            "openssl",
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(cert_dir / "server.key"),
            "-out",
            str(cert_dir / "server.csr"),
            "-subj",
            "/CN=hub.real.test",
        ],
        timeout=60,
    )
    e2e.run_cmd(
        [
            "openssl",
            "x509",
            "-req",
            "-in",
            str(cert_dir / "server.csr"),
            "-CA",
            str(cert_dir / "ca.crt"),
            "-CAkey",
            str(cert_dir / "ca.key"),
            "-CAcreateserial",
            "-out",
            str(cert_dir / "server.crt"),
            "-days",
            "3",
            "-extfile",
            str(ext_path),
        ],
        timeout=60,
    )
    os.chmod(cert_dir, 0o755)
    for name in ("ca.crt", "ca.key", "server.crt", "server.key", "server.csr"):
        os.chmod(cert_dir / name, 0o644)


def wait_until(predicate: Any, timeout: float, interval: float = 0.4, label: str = "条件") -> None:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(interval)
    raise TimeoutError(f"等待{label}超时" + (f"：{last_error}" if last_error else ""))


def error_code(response: dict[str, Any]) -> str | None:
    try:
        parsed = json.loads(response["bodyText"])
        value = parsed.get("error", {}).get("code")
        return value if isinstance(value, str) else None
    except Exception:  # noqa: BLE001
        return None


def sanitize_text(value: str) -> str:
    return e2e.redact_path(value)


def sanitize_obj(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: sanitize_obj(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_obj(item) for item in value]
    if isinstance(value, str):
        return sanitize_text(value)
    return value


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def parse_provider(provider_bytes: bytes) -> dict[str, Any]:
    try:
        text = provider_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RuntimeError("provider 文件不是有效 UTF-8") from exc
    document = yaml.safe_load(text)
    if not isinstance(document, dict) or not isinstance(document.get("proxies"), list):
        raise RuntimeError("provider 文件缺少 proxies 列表")
    proxies = document["proxies"]
    if not proxies:
        raise RuntimeError("provider 文件 proxies 列表为空")
    protocol_counts: Counter[str] = Counter()
    port_types: Counter[str] = Counter()
    for item in proxies:
        if not isinstance(item, dict):
            raise RuntimeError("provider 文件包含非对象节点项")
        protocol = str(item.get("type", "")).strip().lower()
        protocol_counts[protocol] += 1
        port_types[type(item.get("port")).__name__] += 1
    selected = []
    for region in SELECT_REGIONS:
        index = next(
            (
                idx
                for idx, item in enumerate(proxies)
                if isinstance(item, dict) and flag_country(str(item.get("name", ""))) == region
            ),
            None,
        )
        if index is None:
            continue
        item = proxies[index]
        selected.append(
            {
                "label": f"N{len(selected) + 1}",
                "region": region,
                "protocol": str(item.get("type", "")).strip().lower(),
                "fieldNames": sorted(str(key) for key in item.keys()),
            }
        )
    sensitive_values: set[str] = set()
    servers: set[str] = set()
    for item in proxies:
        if not isinstance(item, dict):
            continue
        server_raw = item.get("server")
        if isinstance(server_raw, str) and server_raw.strip():
            server_norm = server_raw.strip()
            if server_norm.startswith("[") and server_norm.endswith("]"):
                server_norm = server_norm[1:-1]
            servers.add(server_norm.lower())
        for key in ("name", "server", "password", "sni", "uuid", "private-key", "public-key"):
            value = item.get(key)
            if isinstance(value, str) and len(value) >= 4:
                sensitive_values.add(value)
    return {
        "entryCount": len(proxies),
        "protocolCounts": dict(sorted(protocol_counts.items())),
        "portFieldTypes": dict(sorted(port_types.items())),
        "selected": selected,
        "servers": sorted(servers),
        "sensitiveValues": sorted(sensitive_values),
        "text": text,
    }


def build_diagnostic_copies(provider_bytes: bytes) -> dict[str, Any]:
    """仅在内存分析原始 provider 结构（不改原始文件、不写入仓库）：
    - 统计字符串端口数量与规范化后的整数端口；
    - 按产品同源去重规则统计重复连接身份组（名称不参与身份，保留最后一条）。
    历史字段名 PortOnly/Deduped 保留用于记录结构兼容；当前产品直接接收原始文件，不再上传诊断副本。
    """
    document = yaml.safe_load(provider_bytes.decode("utf-8"))
    proxies = document["proxies"]
    port_changed = 0
    for item in proxies:
        raw_port = item.get("port")
        if isinstance(raw_port, str) and raw_port.strip().isdigit():
            port_changed += 1
    expected = build_expected_provider_nodes(provider_bytes)
    prepared = expected["proxies"]
    groups: dict[tuple[Any, ...], list[int]] = {}
    for index, item in enumerate(prepared):
        groups.setdefault(node_identity_tuple(item), []).append(index)
    duplicate_groups = [group for group in groups.values() if len(group) > 1]
    removed = expected["duplicateEntriesRemoved"]
    return {
        "portOnlyMeta": {
            "applied": port_changed > 0,
            "changedNodeCount": port_changed,
            "entryCount": len(proxies),
            "onlyInMemory": True,
            "change": "仅将 port 字符串转为整数，其余字段键值不变",
            "note": "仅内存分析；当前产品直接接收原始 provider 文件并自行规范化端口",
        },
        "dedupedMeta": {
            "applied": removed > 0 or port_changed > 0,
            "portStringsChanged": port_changed,
            "duplicateConnectionGroupCount": len(duplicate_groups),
            "duplicateEntriesRemoved": removed,
            "entryCount": len(expected["kept"]),
            "onlyInMemory": True,
            "dedupeRule": "按连接参数（name 除外）判定连接身份重复；同源保留最后一条",
            "note": "仅内存分析；当前产品直接接收原始 provider 文件并自行去重",
        },
    }


def scan_value_leaks(text: str, values: set[str]) -> int:
    return sum(1 for value in values if value and value in text)


def percentile_of(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(-(-p * len(ordered) // 100)) - 1))
    return round(ordered[index], 1)


def numeric_stats(values: list[float]) -> dict[str, Any]:
    finite = [float(value) for value in values if isinstance(value, (int, float))]
    if not finite:
        return {"count": 0, "min": None, "p50": None, "p95": None, "max": None}
    return {
        "count": len(finite),
        "min": round(min(finite), 1),
        "p50": percentile_of(finite, 50),
        "p95": percentile_of(finite, 95),
        "max": round(max(finite), 1),
    }


def normalize_server(value: Any) -> str:
    server = str(value or "").strip()
    if server.startswith("[") and server.endswith("]"):
        server = server[1:-1]
    return server.lower()


def normalize_port(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if 1 <= value <= 65535 else None
    if isinstance(value, str) and re.fullmatch(r"\d+", value.strip()):
        parsed = int(value.strip())
        return parsed if 1 <= parsed <= 65535 else None
    return None


def _canonicalize(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _canonicalize(value[key]) for key in sorted(value.keys())}
    if isinstance(value, list):
        return [_canonicalize(item) for item in value]
    return value


def compute_node_key(source_id: str, proxy: dict[str, Any]) -> str:
    """与产品 apps/server/src/nodes/identity.ts 的 computeNodeKey 保持一致的脱敏审计计算。"""
    protocol = str(proxy.get("type", "")).strip().lower()
    server = normalize_server(proxy.get("server"))
    port = normalize_port(proxy.get("port"))
    if port is None:
        raise ValueError("节点端口无效")
    params = {key: value for key, value in proxy.items() if key not in BASE_NODE_FIELDS}
    payload_obj = {
        "version": 1,
        "sourceId": source_id,
        "protocol": protocol,
        "server": server,
        "port": port,
        "params": params,
    }
    payload = json.dumps(
        _canonicalize(payload_obj), ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    return hashlib.sha256(("proxyhub:node-key:v1\n" + payload).encode("utf-8")).hexdigest()


def node_identity_tuple(proxy: dict[str, Any]) -> tuple[Any, ...]:
    items: list[tuple[str, str]] = []
    for key in sorted(proxy.keys()):
        if key == "name":
            continue
        value = proxy[key]
        if key == "type":
            value = str(value).strip().lower()
        elif key == "server":
            value = normalize_server(value)
        items.append((key, json.dumps(value, ensure_ascii=False, sort_keys=True)))
    return tuple(items)


def build_expected_provider_nodes(provider_bytes: bytes) -> dict[str, Any]:
    """在内存中按产品规则得到端口规范化+保留最后一条去重后的节点与身份（仅用于核对）。"""
    document = yaml.safe_load(provider_bytes.decode("utf-8"))
    proxies = document["proxies"]
    prepared: list[dict[str, Any]] = []
    for item in proxies:
        proxy = dict(item)
        port = normalize_port(proxy.get("port"))
        if port is None:
            raise ValueError("provider 节点端口无效")
        proxy["port"] = port
        prepared.append(proxy)
    last_index: dict[tuple[Any, ...], int] = {}
    for index, proxy in enumerate(prepared):
        last_index[node_identity_tuple(proxy)] = index
    kept = [
        proxy
        for index, proxy in enumerate(prepared)
        if last_index[node_identity_tuple(proxy)] == index
    ]
    return {
        "proxies": prepared,
        "kept": kept,
        "duplicateEntriesRemoved": len(prepared) - len(kept),
    }


def encode_js_uri_component(value: str) -> str:
    return urllib.parse.quote(value, safe="-_.!~*'()")


def parse_qx_line(line: str) -> dict[str, Any]:
    parts = line.split(", ")
    first = parts[0] if parts else ""
    name, sep, address = first.partition("=")
    pairs: dict[str, str] = {}
    for part in parts[1:]:
        key, eq, value = part.partition("=")
        if not eq:
            raise ValueError("QX 行参数缺少等号")
        if key in pairs:
            raise ValueError("QX 行参数重复")
        pairs[key] = value
    return {"kind": name if sep else "", "address": address, "pairs": pairs}


def expected_shadowrocket_anytls_uri(proxy: dict[str, Any], display_name: str) -> str:
    password = str(proxy.get("password", ""))
    server = normalize_server(proxy.get("server"))
    port = normalize_port(proxy.get("port"))
    query: list[tuple[str, str]] = []
    sni = proxy.get("sni")
    if isinstance(sni, str) and sni:
        query.append(("sni", sni))
    insecure = "1" if proxy.get("skip-cert-verify") is True else "0"
    query.append(("insecure", insecure))
    query_text = "&".join(
        f"{encode_js_uri_component(key)}={encode_js_uri_component(value)}" for key, value in query
    )
    authority_host = f"[{server}]" if ":" in server else server
    return (
        f"anytls://{encode_js_uri_component(password)}@{authority_host}:{port}/?{query_text}"
        f"#{encode_js_uri_component(display_name)}"
    )


def detect_public_container_dns(
    image: str,
    explicit_dns: str,
    domains: list[str],
    probe_host: str,
    probe_port: int,
) -> dict[str, Any]:
    """在临时容器中验证 DNS：默认解析可能返回 198.18/15；依次尝试可用解析器并确认解析到公网。
    不在记录中写入 DNS 服务器地址、域名或解析结果原始 IP。"""
    candidates: list[tuple[str, str | None]] = []
    seen: set[str] = set()

    def add_candidate(label: str, value: str | None) -> None:
        if value is not None:
            cleaned = value.strip()
            if not re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", cleaned):
                return
            if cleaned.startswith(("127.", "0.")):
                return
            if cleaned in seen:
                return
            seen.add(cleaned)
        candidates.append((label, value))

    if explicit_dns.strip():
        add_candidate("explicit", explicit_dns)
    env_dns = os.environ.get("PROXYHUB_REAL_LINE_DOCKER_DNS", "").strip()
    if env_dns:
        add_candidate("environment", env_dns)
    # 宿主机物理网络默认网关（排除 utun/tun 等隧道接口）；仅作为临时容器 --dns 参数，不改宿主机配置。
    try:
        netstat = e2e.run_cmd(
            ["netstat", "-rn", "-f", "inet"] if platform.system() == "Darwin" else ["netstat", "-rn"],
            check=False,
        ).stdout
        for line in netstat.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            destination, gateway, iface = parts[0], parts[1], parts[-1]
            if destination not in ("default", "0.0.0.0"):
                continue
            if iface.startswith(("utun", "tun", "lo", "bridge")):
                continue
            add_candidate("host_gateway", gateway)
    except Exception:  # noqa: BLE001
        pass
    for name in ("1.1.1.1", "8.8.8.8"):
        add_candidate("public_fallback", name)

    script = r"""
const dns = require('node:dns').promises;
const net = require('node:net');
function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}
function classify(ip) {
  if (typeof ip !== 'string') return 'invalid';
  if (ip.includes(':')) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('2001:db8')) return 'non_public';
    return 'public';
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 'invalid';
  const [a, b] = parts;
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking';
  if (a === 10 || a === 127 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  return 'public';
}
(async () => {
  const input = JSON.parse(await readStdin());
  const classes = new Set();
  let resolvedDomains = 0;
  let allAddressesPublic = true;
  for (const domain of input.domains) {
    try {
      const records = await dns.lookup(domain, { all: true, verbatim: true });
      if (records.length > 0) resolvedDomains += 1;
      for (const record of records) {
        const cls = classify(record.address);
        classes.add(cls);
        if (cls !== 'public') allAddressesPublic = false;
      }
    } catch (error) {
      classes.add('resolve_error');
      allAddressesPublic = false;
    }
  }
  const tcpOk = await new Promise((resolve) => {
    const socket = net.connect({ host: input.probeHost, port: input.probePort, timeout: 6000 }, () => {
      resolve(true);
      socket.destroy();
    });
    socket.on('timeout', () => { resolve(false); socket.destroy(); });
    socket.on('error', () => resolve(false));
  });
  process.stdout.write(JSON.stringify({
    totalDomains: input.domains.length,
    resolvedDomains,
    allAddressesPublic,
    addressClasses: [...classes].sort(),
    providerPortTcpReachable: tcpOk,
  }));
})();
"""
    observations: list[dict[str, Any]] = []
    attempts_without_dns = False
    for label, dns_value in [("container_default", None), *candidates]:
        if dns_value is None and attempts_without_dns:
            continue
        if dns_value is None:
            attempts_without_dns = True
        command = ["docker", "run", "--rm", "-i", "--network", "bridge"]
        if dns_value is not None:
            command.extend(["--dns", dns_value])
        command.extend(
            [
                "--entrypoint",
                "node",
                image,
                "-e",
                script,
            ]
        )
        payload = json.dumps(
            {"domains": domains, "probeHost": probe_host, "probePort": probe_port}
        )
        proc = subprocess.run(
            command, input=payload, capture_output=True, text=True, timeout=120, check=False
        )
        try:
            parsed = json.loads(proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else "{}")
        except Exception:  # noqa: BLE001
            parsed = {"error": "validation_container_failed"}
        observation = {
            "label": label,
            "ok": proc.returncode == 0,
            "resolvedDomains": parsed.get("resolvedDomains"),
            "totalDomains": parsed.get("totalDomains", len(domains)),
            "allAddressesPublic": bool(parsed.get("allAddressesPublic")) and proc.returncode == 0,
            "addressClasses": parsed.get("addressClasses"),
            "providerPortTcpReachable": bool(parsed.get("providerPortTcpReachable")),
        }
        observations.append(observation)
        if observation["ok"] and observation["allAddressesPublic"] and observation["providerPortTcpReachable"]:
            return {
                "applied": dns_value is not None,
                "selectedSource": label,
                "dnsAddress": dns_value,
                "verifiedInTemporaryContainer": True,
                "totalDomainsChecked": len(domains),
                "resolvedDomains": observation["resolvedDomains"],
                "allAddressesPublic": True,
                "providerPortTcpReachable": True,
                "hostDefaultResolverReturnedNonPublic": any(
                    item["label"] == "container_default"
                    and item.get("resolvedDomains") is not None
                    and not item.get("allAddressesPublic")
                    for item in observations
                ),
                "attemptsSummary": [
                    {key: item.get(key) for key in ("label", "resolvedDomains", "allAddressesPublic", "addressClasses", "providerPortTcpReachable")}
                    for item in observations
                ],
                "note": "仅在临时容器启动参数中使用 --dns 指向可用解析器；未修改宿主机系统 DNS、Clash 配置或路由设置。",
            }
    return {
        "applied": False,
        "selectedSource": None,
        "dnsAddress": None,
        "verifiedInTemporaryContainer": False,
        "totalDomainsChecked": len(domains),
        "resolvedDomains": 0,
        "allAddressesPublic": False,
        "providerPortTcpReachable": False,
        "hostDefaultResolverReturnedNonPublic": True,
        "attemptsSummary": [
            {key: item.get(key) for key in ("label", "resolvedDomains", "allAddressesPublic", "addressClasses", "providerPortTcpReachable")}
            for item in observations
        ],
        "note": "未找到可用的容器 DNS 解析器；保持默认解析并如实记录，未修改宿主机设置。",
    }


class RealLineRunner:
    def __init__(
        self,
        args: argparse.Namespace,
        provider: dict[str, Any],
        provider_bytes: bytes,
        diagnostics: dict[str, Any],
    ) -> None:
        self.args = args
        self.provider = provider
        self.provider_bytes = provider_bytes
        self.diagnostics = diagnostics
        self.port_only_meta = diagnostics["portOnlyMeta"]
        self.final_normalized_meta = diagnostics["dedupedMeta"]
        self.expected_provider = build_expected_provider_nodes(provider_bytes)
        self.final_entry_count = len(self.expected_provider["kept"])
        self.recorder = e2e.CheckRecorder()
        self.root = Path(tempfile.mkdtemp(prefix="proxyhub-real-line-"))
        self.cert_dir = self.root / "certs"
        suffix = f"{os.getpid()}"
        self.prefix = "ph-real-line-"
        self.network = f"ph-real-line-net-{suffix}"
        self.sidecar = f"ph-real-line-sidecar-{suffix}"
        self.app = f"ph-real-line-app-{suffix}"
        self.volume = f"ph-real-line-vol-{suffix}"
        self.image = args.image or f"proxyhub/app:real-line-{suffix}"
        self.started_at = utc_now()
        self.started_monotonic = time.monotonic()
        self.sidecar_ip = ""
        self.host_proxy_port = 0
        self.base_url = ""
        self.admin_password = f"ph-real-line-{uuid.uuid4().hex[:12]}"
        self.client: Any = None
        self.image_built = False
        self.build_info: dict[str, Any] = {}
        self.image_info: dict[str, Any] = {}
        self.cleanup_summary: dict[str, Any] = {}
        self.app_logs_text = ""
        self.sidecar_logs_text = ""
        self.direct_stderr_tail = ""
        self.direct_output: dict[str, Any] | None = None
        self.direct_raw_text = ""
        self.record: dict[str, Any] = {}
        self.error: str | None = None
        self.dns_result: dict[str, Any] = {}
        self.dns_ip: str | None = None
        self.product_pages = 0

    def check(self, check_id: str, name: str, expected: Any, actual: Any) -> None:
        self.recorder.add(check_id, name, actual == expected, expected, actual)

    # ------------------------------------------------------------------ cleanup
    def cleanup(self) -> None:
        for name in (self.app, self.sidecar):
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
        subprocess.run(["docker", "volume", "rm", "-f", self.volume], capture_output=True, check=False)
        subprocess.run(["docker", "network", "rm", self.network], capture_output=True, check=False)
        if self.image_built and not self.args.keep_image:
            subprocess.run(["docker", "image", "rm", "-f", self.image], capture_output=True, check=False)
        shutil.rmtree(self.root, ignore_errors=True)

    def verify_cleanup(self) -> dict[str, Any]:
        def absent_inspect(args: list[str]) -> bool:
            proc = subprocess.run(["docker", *args], capture_output=True, check=False)
            return proc.returncode != 0

        summary = {
            "appContainerRemoved": absent_inspect(["inspect", self.app]),
            "sidecarContainerRemoved": absent_inspect(["inspect", self.sidecar]),
            "volumeRemoved": absent_inspect(["volume", "inspect", self.volume]),
            "networkRemoved": absent_inspect(["network", "inspect", self.network]),
            "tempCertDirRemoved": not self.root.exists(),
            "imageRemoved": (
                absent_inspect(["image", "inspect", self.image])
                if (self.image_built and not self.args.keep_image)
                else None
            ),
            "keepImageRequested": bool(self.args.keep_image),
            "providerTempFilesOnHost": 0,
            "notes": "真实节点内容仅存在于内存与验证容器内 0600 临时文件；容器删除后随之清除，未在宿主机写入节点临时文件",
        }
        summary["allRemoved"] = all(
            value
            for key, value in summary.items()
            if key not in ("imageRemoved", "keepImageRequested", "notes", "providerTempFilesOnHost")
        ) and (summary["imageRemoved"] is not False) and summary["providerTempFilesOnHost"] == 0
        return summary

    # ------------------------------------------------------------------ image
    def build_image(self) -> None:
        if self.args.no_build:
            inspect = subprocess.run(["docker", "image", "inspect", self.image], capture_output=True, text=True, check=False)
            if inspect.returncode != 0:
                raise RuntimeError(f"未找到本地镜像 {self.image}（使用了 --no-build）")
            self.build_info = {"built": False, "buildSeconds": 0.0}
            return
        started = time.monotonic()
        dockerfile_for_build = DOCKERFILE
        offline_used = False
        if self.args.offline_build:
            # 本地基础镜像与 Dockerfile 固定 digest 一致、但镜像仓库暂不可达时，去掉仅用于拉取
            # 远程 frontend 的 `# syntax=` 指令到临时文件，复用本机基础镜像与构建缓存。
            filtered = "".join(
                line
                for line in DOCKERFILE.read_text(encoding="utf-8").splitlines(keepends=True)
                if not line.startswith("# syntax=")
            )
            offline_path = self.root / "Dockerfile.offline"
            offline_path.write_text(filtered, encoding="utf-8")
            dockerfile_for_build = offline_path
            offline_used = True
        print(f"[real-line] 构建临时镜像 {self.image}（{self.args.platform}）…")
        try:
            proc = e2e.run_cmd(
                [
                    "docker",
                    "buildx",
                    "build",
                    "--load",
                    "--platform",
                    self.args.platform,
                    "-f",
                    str(dockerfile_for_build),
                    "-t",
                    self.image,
                    str(REPO_ROOT),
                ],
                timeout=1800,
            )
        finally:
            if offline_used:
                # 临时 Dockerfile 仅包含公开仓库内容，位于临时根目录，结束时整体删除。
                pass
        self.image_built = True
        self.build_info = {
            "built": True,
            "buildSeconds": round(time.monotonic() - started, 1),
            "offlineBuildWithoutSyntaxDirective": offline_used,
            "stdoutTail": proc.stdout[-300:],
        }

    def inspect_image(self) -> None:
        proc = e2e.run_cmd(["docker", "image", "inspect", self.image], timeout=30)
        info = json.loads(proc.stdout)[0]
        config = info.get("Config", {})
        self.image_info = {
            "tag": self.image,
            "id": info.get("Id"),
            "sizeBytes": info.get("Size"),
            "sizeMiB": round((info.get("Size") or 0) / (1024 * 1024), 1),
            "architecture": info.get("Architecture"),
            "os": info.get("Os"),
            "exposedPorts": sorted((config.get("ExposedPorts") or {}).keys()),
            "labels": {
                key: value
                for key, value in (config.get("Labels") or {}).items()
                if key
                in (
                    "org.opencontainers.image.title",
                    "org.opencontainers.image.revision",
                    "proxyhub.mihomo.version",
                    "proxyhub.node.version",
                    "proxyhub.playwright.version",
                )
            },
        }

    # ------------------------------------------------------------------ containers
    def start_sidecar(self) -> None:
        write_certificates(self.cert_dir, HOSTNAMES)
        e2e.run_cmd(["docker", "network", "create", self.network], timeout=30)
        e2e.run_cmd(["docker", "volume", "create", self.volume], timeout=30)
        aliases: list[str] = []
        for hostname in HOSTNAMES:
            aliases.extend(["--network-alias", hostname])
        sidecar_cmd = [
            "docker",
            "run",
            "-d",
            "--name",
            self.sidecar,
            "--platform",
            self.args.platform,
            "--network",
            self.network,
            *aliases,
            "-p",
            f"127.0.0.1::{INTERNAL_HTTPS_PORT}",
            "-v",
            f"{self.cert_dir}:/test-certs:ro",
            "-v",
            f"{HERE}:/test:ro",
            "-e",
            "REAL_LINE_CERT_DIR=/test-certs",
            "-e",
            f"REAL_LINE_HTTPS_PORT={INTERNAL_HTTPS_PORT}",
            "-e",
            f"REAL_LINE_CONTROL_PORT={CONTROL_PORT}",
            "-e",
            "REAL_LINE_APP_HOST=proxyhub-app",
            "-e",
            "REAL_LINE_APP_PORT=8080",
            "-e",
            "REAL_LINE_PROVIDER_PATH=/tmp/provider.yaml",
            "--entrypoint",
            "node",
            self.image,
            "/test/sidecar.mjs",
        ]
        e2e.run_cmd(sidecar_cmd, timeout=60)
        wait_until(
            lambda: e2e.docker_exec(
                [
                    "node",
                    "-e",
                    "fetch('http://127.0.0.1:18080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))",
                ],
                self.sidecar,
                timeout=10,
            )
            is not None,
            20,
            label="真实线路侧车就绪",
        )
        self.sidecar_ip = e2e.docker_exec(
            ["sh", "-c", "hostname -I | awk '{print $1}'"], self.sidecar
        ).strip()
        if not self.sidecar_ip:
            self.sidecar_ip = e2e.run_cmd(
                [
                    "docker",
                    "inspect",
                    "-f",
                    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                    self.sidecar,
                ]
            ).stdout.strip()
        port_out = e2e.run_cmd(
            ["docker", "port", self.sidecar, f"{INTERNAL_HTTPS_PORT}/tcp"]
        ).stdout.strip()
        self.host_proxy_port = int(port_out.rsplit(":", 1)[1])
        self.base_url = f"https://hub.real.test:{self.host_proxy_port}"

        # 将真实 provider 内容经 stdin 写入侧车容器内 0600 临时文件（不落宿主机/仓库）。
        self.sidecar_provider_file = self.upload_sidecar_provider(self.provider_bytes, "raw")

    def upload_sidecar_provider(self, content: bytes, label: str) -> dict[str, Any]:
        upload = subprocess.run(
            [
                "docker",
                "exec",
                "-i",
                self.sidecar,
                "sh",
                "-c",
                "umask 077; cat > /tmp/provider.yaml; chmod 600 /tmp/provider.yaml",
            ],
            input=content,
            capture_output=True,
            timeout=60,
            check=False,
        )
        if upload.returncode != 0:
            raise RuntimeError("写入侧车容器内临时 provider 文件失败")
        stat = e2e.docker_exec(["stat", "-c", "%a %s", "/tmp/provider.yaml"], self.sidecar).split()
        return {
            "label": label,
            "containerPath": "/tmp/provider.yaml",
            "mode": stat[0] if stat else None,
            "sizeBytes": int(stat[1]) if len(stat) > 1 and stat[1].isdigit() else None,
            "sizeMatches": len(stat) > 1 and stat[1].isdigit() and int(stat[1]) == len(content),
            "owner": e2e.docker_exec(["stat", "-c", "%U", "/tmp/provider.yaml"], self.sidecar),
            "deletedWithContainer": True,
        }

    def start_app(self) -> None:
        app_env = [
            "-e",
            f"PROXYHUB_PUBLIC_BASE_URL={self.base_url}",
            "-e",
            "PROXYHUB_ISOLATED_TEST_MODE=1",
            "-e",
            f"PROXYHUB_TEST_ALLOWED_ADDRESSES={self.sidecar_ip}",
            "-e",
            "NODE_EXTRA_CA_CERTS=/test-certs/ca.crt",
            "-e",
            "SSL_CERT_FILE=/test-certs/ca.crt",
            "-e",
            f"PROXYHUB_GEMINI_URL={GEMINI_URL}",
            "-e",
            "PROXYHUB_EGRESS_URL=https://api.ipify.org?format=json",
            "-e",
            "PROXYHUB_LATENCY_URL=https://www.google.com/generate_204",
            "-e",
            "PROXYHUB_GEOIP_URL_TEMPLATE=https://ipinfo.io/{ip}/json",
            "-e",
            "PROXYHUB_PAGE_TIMEOUT_MS=30000",
            "-e",
            "PROXYHUB_ROUND_TIMEOUT_MS=1800000",
            "-e",
            "PROXYHUB_ITEM_TIMEOUT_MS=60000",
        ]
        dns_args: list[str] = []
        if self.dns_ip:
            # 仅临时容器解析器；不修改宿主机系统/Clash/DNS 设置。
            dns_args.extend(["--dns", self.dns_ip])
        # 显式保证应用容器能解析本地测试侧车别名（避免自定义 --dns 影响内嵌 DNS 别名）。
        dns_args.extend(
            [
                "--add-host",
                f"sources.real.test:{self.sidecar_ip}",
                "--add-host",
                f"hub.real.test:{self.sidecar_ip}",
            ]
        )
        app_cmd = [
            "docker",
            "run",
            "-d",
            "--name",
            self.app,
            "--platform",
            self.args.platform,
            "--network",
            self.network,
            "--network-alias",
            "proxyhub-app",
            *dns_args,
            "--mount",
            f"source={self.volume},target=/data",
            "-v",
            f"{self.cert_dir}:/test-certs:ro",
            "-v",
            f"{HERE}:/test:ro",
            *app_env,
            self.image,
        ]
        e2e.run_cmd(app_cmd, timeout=60)
        self.client = e2e.TrustedHttpsClient(
            "hub.real.test", self.host_proxy_port, self.cert_dir / "ca.crt"
        )
        wait_until(
            lambda: self.client.request(
                "GET", "/api/health", expect_json=True, record_operation=False
            )["status"]
            == 200,
            30,
            label="应用健康检查就绪",
        )

    def get_sidecar_stats(self) -> dict[str, Any]:
        output = e2e.docker_exec(
            [
                "node",
                "-e",
                "fetch('http://127.0.0.1:18080/stats').then(r=>r.text()).then(t=>process.stdout.write(t))",
            ],
            self.sidecar,
        )
        return json.loads(output)

    # ------------------------------------------------------------------ product chain
    def init_admin(self) -> None:
        assert self.client is not None
        before = self.client.request("GET", "/api/session", log_step="初始化前会话状态")
        self.recorder.add(
            "admin.uninitialized",
            "空数据卷初始状态为未初始化",
            before["data"].get("state") == "uninitialized",
            {"state": "uninitialized"},
            {"state": before["data"].get("state")},
        )
        env = {**os.environ, "PROXYHUB_CONTAINER": self.app}
        proc = e2e.run_cmd(
            ["sh", str(ADMIN_SCRIPT), "init"],
            input_text=f"{self.admin_password}\n{self.admin_password}\n",
            env=env,
            timeout=60,
            check=False,
        )
        passed = (
            proc.returncode == 0
            and "管理密码已初始化" in proc.stdout
            and self.admin_password not in proc.stdout
            and self.admin_password not in proc.stderr
        )
        self.recorder.add(
            "admin.init",
            "宿主机交互入口初始化管理员密码且输出不含密码",
            passed,
            {"exit": 0, "containsMessage": True, "leaksPassword": False},
            {
                "exit": proc.returncode,
                "containsMessage": "管理密码已初始化" in proc.stdout,
                "leaksPassword": self.admin_password in proc.stdout
                or self.admin_password in proc.stderr,
            },
        )
        if not passed:
            raise AssertionError("初始化管理员失败")
        login = self.client.login(self.admin_password)
        self.recorder.add(
            "auth.login",
            "管理员密码登录成功",
            login["data"].get("state") == "authenticated",
            "authenticated",
            login["data"].get("state"),
        )

    def list_tasks(self) -> list[dict[str, Any]]:
        assert self.client is not None
        response = self.client.request("GET", "/api/tasks", record_operation=False)
        if response["status"] != 200:
            raise RuntimeError(f"读取任务列表失败：HTTP {response['status']}")
        return response["data"]["tasks"]

    def get_sources(self) -> list[dict[str, Any]]:
        assert self.client is not None
        response = self.client.request("GET", "/api/sources", record_operation=False)
        if response["status"] != 200:
            raise RuntimeError(f"读取来源列表失败：HTTP {response['status']}")
        return response["data"]

    def summarize_task(self, view: dict[str, Any]) -> dict[str, Any]:
        task = view["task"]
        return {
            "id": task["id"],
            "trigger": task["trigger"],
            "scope": task["scope"],
            "status": task["status"],
            "endReason": task["endReason"],
            "requestedAt": task["requestedAt"],
            "startedAt": task["startedAt"],
            "finishedAt": task["finishedAt"],
            "sourceSnapshots": [
                {
                    "sourceId": snapshot["sourceId"],
                    "listVersion": snapshot["listVersion"],
                    "enabled": snapshot["enabled"],
                }
                for snapshot in task["sourceSnapshots"]
            ],
            "submittedRequestCount": len(view.get("requests") or []),
        }

    def collect_product_db_stats(self, task_id: str) -> dict[str, Any]:
        """通过临时容器内只读查询输出脱敏聚合统计（不包含节点名称/服务器/凭据/原始出口 IP）。"""
        script = r"""
const { DatabaseSync } = require('node:sqlite');
let db;
try { db = new DatabaseSync('/data/proxyhub.sqlite', { readOnly: true }); }
catch { db = new DatabaseSync('/data/proxyhub.sqlite'); }
const taskId = process.env.TASK_ID;
const task = db.prepare('SELECT id, scope_json, trigger, status, requested_at, started_at, finished_at, end_reason FROM detection_tasks WHERE id = ?').get(taskId);
const probes = db.prepare(`SELECT node_key, web_kind, web_reason, web_observed_at, egress_state, egress_before_ip, egress_after_ip, egress_region_code, latency_state, latency_ms, eligibility_state, eligibility_reason, non_selected_reason, observed_at, created_at FROM probe_records WHERE task_id = ?`).all(taskId) || [];
const verdictCounts = {};
const eligibilityCounts = {};
const nonSelectedCounts = {};
const egressStates = {};
const latencyStates = {};
const exitRegionCounts = {};
const exitNodes = new Map();
const measuredLatencies = [];
let observedEgress = 0;
let sameExitCount = 0;
let driftCount = 0;
let incompleteEgressCount = 0;
for (const probe of probes) {
  const verdictKey = probe.web_kind ? (probe.web_reason ? `${probe.web_kind}:${probe.web_reason}` : probe.web_kind) : 'null';
  verdictCounts[verdictKey] = (verdictCounts[verdictKey] || 0) + 1;
  const eligibilityKey = probe.eligibility_state + (probe.eligibility_reason ? `:${probe.eligibility_reason}` : '');
  eligibilityCounts[eligibilityKey] = (eligibilityCounts[eligibilityKey] || 0) + 1;
  const nonSelectedKey = probe.non_selected_reason || 'null';
  nonSelectedCounts[nonSelectedKey] = (nonSelectedCounts[nonSelectedKey] || 0) + 1;
  egressStates[probe.egress_state] = (egressStates[probe.egress_state] || 0) + 1;
  latencyStates[probe.latency_state] = (latencyStates[probe.latency_state] || 0) + 1;
  if (probe.egress_region_code) {
    exitRegionCounts[probe.egress_region_code] = (exitRegionCounts[probe.egress_region_code] || 0) + 1;
  }
  if (probe.egress_state === 'observed') {
    observedEgress += 1;
    const before = probe.egress_before_ip;
    const after = probe.egress_after_ip;
    if (before && after) {
      if (before === after) sameExitCount += 1; else driftCount += 1;
    } else {
      incompleteEgressCount += 1;
    }
    for (const ip of new Set([before, after].filter(Boolean))) {
      if (!exitNodes.has(ip)) exitNodes.set(ip, new Set());
      exitNodes.get(ip).add(probe.node_key);
    }
  }
  if (probe.latency_state === 'measured' && typeof probe.latency_ms === 'number' && Number.isFinite(probe.latency_ms)) {
    measuredLatencies.push(probe.latency_ms);
  }
}
function stats(values) {
  const finite = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (!finite.length) return { count: 0, min: null, p50: null, p95: null, max: null };
  const pick = (p) => Math.min(finite.length - 1, Math.max(0, Math.ceil((p / 100) * finite.length) - 1));
  const round = (value) => Number(value.toFixed(1));
  return { count: finite.length, min: round(finite[0]), p50: round(finite[pick(50)]), p95: round(finite[pick(95)]), max: round(finite[finite.length - 1]) };
}
let sharedExitCount = 0;
for (const owners of exitNodes.values()) if (owners.size > 1) sharedExitCount += 1;
const batch = db.prepare('SELECT id, task_id, scope_json, decision, generated_at, published_at, stats_json, regions_json, carry_over_json FROM publish_batches WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(taskId);
let publish = null;
if (batch) {
  let regions = [];
  try { regions = JSON.parse(batch.regions_json || '[]'); } catch { regions = []; }
  const regionSummaries = regions.map((region) => {
    const nodes = Array.isArray(region.nodes) ? region.nodes : [];
    const exits = new Set(nodes.map((node) => node.egressIp).filter(Boolean));
    return {
      regionCode: region.regionCode,
      nodeCount: nodes.length,
      latencyMs: stats(nodes.map((node) => node.latencyMs)),
      distinctExitCount: exits.size,
      currentRoundCount: nodes.filter((node) => node.origin === 'current_round').length,
      carriedOverCount: nodes.filter((node) => node.origin === 'carried_over').length,
    };
  });
  let scope = null;
  let statsObj = null;
  let carryOver = null;
  try { scope = JSON.parse(batch.scope_json); } catch { scope = null; }
  try { statsObj = JSON.parse(batch.stats_json); } catch { statsObj = null; }
  try { carryOver = batch.carry_over_json ? JSON.parse(batch.carry_over_json) : null; } catch { carryOver = null; }
  publish = {
    id: batch.id,
    taskId: batch.task_id,
    decision: batch.decision,
    scopeKind: scope && scope.kind ? scope.kind : null,
    scopeSourceCount: scope && Array.isArray(scope.sourceIds) ? scope.sourceIds.length : null,
    generatedAt: batch.generated_at,
    publishedAt: batch.published_at,
    stats: statsObj,
    regions: regionSummaries,
    carryOverCount: carryOver && typeof carryOver.count === 'number' ? carryOver.count : null,
  };
}
const distribution = db.prepare('SELECT generation, active_batch_id, published_at, suspension_json FROM distribution_state WHERE id = 1').get();
const candidateRow = db.prepare('SELECT COUNT(*) AS count FROM task_candidates WHERE task_id = ?').get(taskId);
let taskScope = null;
if (task && task.scope_json) { try { taskScope = JSON.parse(task.scope_json); } catch { taskScope = null; } }
let suspension = null;
try { suspension = distribution && distribution.suspension_json ? JSON.parse(distribution.suspension_json) : null; } catch { suspension = null; }
process.stdout.write(JSON.stringify({
  probeCount: probes.length,
  nodeKeys: probes.map((probe) => probe.node_key),
  verdictCounts,
  eligibilityCounts,
  nonSelectedCounts,
  egressStates,
  latencyStates,
  exitRegionCounts,
  egress: {
    observedCount: observedEgress,
    sameExitCount,
    driftCount,
    incompleteEgressCount,
    uniqueExitCount: exitNodes.size,
    sharedExitCount,
  },
  latency: stats(measuredLatencies),
  taskCandidateCount: candidateRow && typeof candidateRow.count === 'number' ? candidateRow.count : 0,
  task: task ? {
    trigger: task.trigger,
    status: task.status,
    endReason: task.end_reason,
    startedAt: task.started_at,
    finishedAt: task.finished_at,
    scopeKind: taskScope && taskScope.kind ? taskScope.kind : null,
  } : null,
  publish,
  distribution: distribution ? {
    generation: distribution.generation,
    activeBatchMatchesTask: Boolean(batch && distribution.active_batch_id === batch.id),
    publishedAt: distribution.published_at,
    suspended: suspension !== null,
  } : null,
}));
"""
        proc = subprocess.run(
            ["docker", "exec", "-e", f"TASK_ID={task_id}", self.app, "node", "-e", script],
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"读取任务脱敏统计失败：exit={proc.returncode}")
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        if not lines:
            raise RuntimeError("读取任务脱敏统计无输出")
        return json.loads(lines[-1])

    def validate_clash_provider_export(
        self,
        text: str,
        expected_nodes: list[dict[str, Any]],
    ) -> dict[str, Any]:
        expected_by_name = {item["name"]: item for item in expected_nodes}
        names = [item["name"] for item in expected_nodes]
        summary: dict[str, Any] = {
            "nodeCount": 0,
            "expectedNodeCount": len(expected_nodes),
            "allAnyTls": False,
            "portsAreIntegers": False,
            "namesUnique": False,
            "namesMatchPublishedSelection": False,
            "allFieldsMatchProvider": False,
            "mismatchCount": 0,
            "mismatchFields": [],
            "fieldNames": [],
        }
        try:
            document = yaml.safe_load(text) or {}
            proxies = document.get("proxies") if isinstance(document, dict) else None
        except Exception:  # noqa: BLE001
            summary["parseOk"] = False
            return summary
        if not isinstance(proxies, list):
            summary["parseOk"] = False
            return summary
        summary["parseOk"] = True
        summary["nodeCount"] = len(proxies)
        allowed_optional = ("sni", "skip-cert-verify", "udp", "client-fingerprint")
        all_anytls = True
        ports_int = True
        names: list[str] = []
        field_names: set[str] = set()
        optional_presence: Counter[str] = Counter()
        mismatch_count = 0
        mismatch_fields: set[str] = set()
        for proxy in proxies:
            if not isinstance(proxy, dict):
                all_anytls = False
                mismatch_count += 1
                continue
            field_names.update(str(key) for key in proxy.keys())
            name = proxy.get("name")
            if isinstance(name, str):
                names.append(name)
            if proxy.get("type") != "anytls":
                all_anytls = False
            if not isinstance(proxy.get("port"), int):
                ports_int = False
            for field in allowed_optional:
                if field in proxy:
                    optional_presence[field] += 1
            expected = expected_by_name.get(name) if isinstance(name, str) else None
            if expected is None:
                mismatch_count += 1
                mismatch_fields.add("name")
                continue
            expected_proxy = expected["proxy"]
            expected_port = normalize_port(expected_proxy.get("port"))
            expected_optional = {field for field in allowed_optional if field in expected_proxy}
            actual_optional = {field for field in allowed_optional if field in proxy}
            if expected_optional != actual_optional:
                mismatch_count += 1
                mismatch_fields.update(expected_optional ^ actual_optional)
            if proxy.get("type") != "anytls":
                mismatch_fields.add("type")
            if normalize_server(proxy.get("server")) != normalize_server(expected_proxy.get("server")):
                mismatch_fields.add("server")
            if proxy.get("port") != expected_port or not isinstance(proxy.get("port"), int):
                mismatch_fields.add("port")
            if proxy.get("password") != expected_proxy.get("password"):
                mismatch_fields.add("password")
            for field in allowed_optional:
                if field in expected_proxy:
                    if field not in proxy or proxy.get(field) != expected_proxy.get(field):
                        mismatch_fields.add(field)
                elif field in proxy:
                    mismatch_fields.add(field)
            unexpected_keys = set(proxy.keys()) - {"name", "type", "server", "port", "password", *allowed_optional}
            if unexpected_keys:
                mismatch_fields.update(str(key) for key in unexpected_keys)
        if mismatch_fields:
            mismatch_count += 1
        summary.update(
            {
                "allAnyTls": all_anytls and len(proxies) > 0,
                "portsAreIntegers": ports_int,
                "namesUnique": len(names) == len(set(names)),
                "namesMatchPublishedSelection": set(names) == set(expected_by_name.keys())
                and len(names) == len(expected_nodes),
                "allFieldsMatchProvider": mismatch_count == 0 and len(proxies) == len(expected_nodes),
                "mismatchCount": mismatch_count,
                "mismatchFields": sorted(mismatch_fields),
                "fieldNames": sorted(field_names),
                "optionalFieldPresence": dict(sorted(optional_presence.items())),
            }
        )
        return summary

    def validate_qx_export(
        self,
        text: str,
        expected_nodes: list[dict[str, Any]],
    ) -> dict[str, Any]:
        expected_by_tag = {item["name"].replace(",", "，"): item for item in expected_nodes}
        lines = [line for line in text.splitlines() if line.strip()]
        summary: dict[str, Any] = {
            "lineCount": len(lines),
            "expectedNodeCount": len(expected_nodes),
            "allAnyTls": False,
            "pairsFieldCounts": {},
            "tagsUnique": False,
            "tagsMatchPublishedSelection": False,
            "allFieldsMatchProvider": False,
            "mismatchCount": 0,
            "mismatchFields": [],
        }
        all_anytls = True
        tags: list[str] = []
        field_counts: Counter[str] = Counter()
        mismatch_count = 0
        mismatch_fields: set[str] = set()
        for line in lines:
            try:
                parsed = parse_qx_line(line)
            except Exception:  # noqa: BLE001
                all_anytls = False
                mismatch_count += 1
                mismatch_fields.add("line_format")
                continue
            pairs = parsed["pairs"]
            field_counts.update(pairs.keys())
            kind = parsed["kind"]
            tag = pairs.get("tag", "")
            tags.append(tag)
            if kind != "anytls":
                all_anytls = False
            expected = expected_by_tag.get(tag)
            if expected is None:
                mismatch_count += 1
                mismatch_fields.add("tag")
                continue
            proxy = expected["proxy"]
            server = normalize_server(proxy.get("server"))
            authority_host = f"[{server}]" if ":" in server else server
            expected_address = f"{authority_host}:{normalize_port(proxy.get('port'))}"
            if parsed["address"] != expected_address:
                mismatch_fields.add("address")
            allowed_keys = {"password", "over-tls", "tls-host", "tls-verification", "fast-open", "udp-relay", "tag"}
            unexpected = set(pairs.keys()) - allowed_keys
            if unexpected:
                mismatch_fields.update(unexpected)
            if pairs.get("password") != proxy.get("password"):
                mismatch_fields.add("password")
            if pairs.get("over-tls") != "true":
                mismatch_fields.add("over-tls")
            if pairs.get("fast-open") != "false":
                mismatch_fields.add("fast-open")
            expected_verification = "false" if proxy.get("skip-cert-verify") is True else "true"
            if pairs.get("tls-verification") != expected_verification:
                mismatch_fields.add("tls-verification")
            expected_udp = "true" if proxy.get("udp") is True else "false"
            if pairs.get("udp-relay") != expected_udp:
                mismatch_fields.add("udp-relay")
            sni = proxy.get("sni")
            if isinstance(sni, str) and sni:
                if pairs.get("tls-host") != sni:
                    mismatch_fields.add("tls-host")
            elif "tls-host" in pairs:
                mismatch_fields.add("tls-host")
        if mismatch_fields:
            mismatch_count += 1
        summary.update(
            {
                "allAnyTls": all_anytls and len(lines) > 0,
                "pairsFieldCounts": dict(sorted(field_counts.items())),
                "tagsUnique": len(tags) == len(set(tags)),
                "tagsMatchPublishedSelection": set(tags) == set(expected_by_tag.keys())
                and len(tags) == len(expected_nodes),
                "allFieldsMatchProvider": mismatch_count == 0 and len(lines) == len(expected_nodes),
                "mismatchCount": mismatch_count,
                "mismatchFields": sorted(mismatch_fields),
            }
        )
        return summary

    def parse_anytls_uri(self, uri: str) -> dict[str, Any]:
        if not uri.startswith("anytls://"):
            raise ValueError("不是 anytls URI")
        rest = uri[len("anytls://") :]
        fragment = ""
        if "#" in rest:
            rest, fragment = rest.split("#", 1)
        query: dict[str, str] = {}
        if "?" in rest:
            rest, query_text = rest.split("?", 1)
            for part in query_text.split("&"):
                if not part:
                    continue
                key, _sep, value = part.partition("=")
                query[urllib.parse.unquote(key)] = urllib.parse.unquote(value)
        if rest.endswith("/"):
            rest = rest[:-1]
        auth, sep, authority = rest.rpartition("@")
        if not sep:
            raise ValueError("anytls URI 缺少 auth")
        if authority.startswith("["):
            closing = authority.find("]")
            host = authority[1:closing]
            port_text = authority[closing + 2 :] if authority[closing + 1 : closing + 2] == ":" else ""
        elif ":" in authority:
            host, _sep, port_text = authority.rpartition(":")
        else:
            host, port_text = authority, ""
        port = int(port_text) if port_text.isdigit() else None
        return {
            "auth": urllib.parse.unquote(auth),
            "host": host.lower(),
            "port": port,
            "query": query,
            "name": urllib.parse.unquote(fragment),
        }

    def product_flow(self) -> dict[str, Any]:
        assert self.client is not None
        client = self.client
        findings: list[dict[str, Any]] = []
        expected_node_count = self.final_entry_count
        baseline_stats = self.get_sidecar_stats()

        # 1) 原始 provider 文件直传导入：期望产品自行规范化字符串端口并同源去重（保留最后一条）。
        raw_add = client.request(
            "POST",
            "/api/sources",
            body={"name": "真实线路节点（原始文件）", "url": SOURCE_URL},
            log_step="添加真实线路临时订阅源（原始 provider 文件）",
        )
        raw_data = raw_add.get("data") or {}
        raw_source = raw_data.get("source") or {}
        source_id = raw_source.get("id")
        self.recorder.add(
            "product.source_add",
            "通过产品订阅来源路径提交本地 HTTPS 真实 provider 源",
            raw_add["status"] == 200 and bool(source_id),
            {"status": 200, "hasSource": True},
            {"status": raw_add["status"], "hasSource": bool(source_id)},
        )
        if not source_id:
            raise AssertionError(f"添加来源失败：HTTP {raw_add['status']} {raw_add.get('bodyText', '')[:200]}")

        raw_items = self.get_sources()
        raw_item = next((item for item in raw_items if item.get("id") == source_id), {})
        raw_import = {
            "status": raw_add["status"],
            "ok": raw_data.get("ok"),
            "failure": raw_data.get("failure"),
            "sourcePersisted": True,
            "nodeCount": raw_item.get("nodeCount"),
            "listVersion": raw_item.get("listVersion"),
            "syncState": raw_item.get("syncState"),
            "syncMessage": raw_item.get("syncMessage"),
            "errorMessage": raw_item.get("errorMessage"),
            "updateTask": raw_item.get("updateTask"),
            "rawEntryCount": self.provider["entryCount"],
            "expectedNodeCountAfterNormalizationAndDedupe": expected_node_count,
            "portFieldTypes": self.provider["portFieldTypes"],
            "duplicateEntriesRemoved": self.expected_provider["duplicateEntriesRemoved"],
        }
        self.check(
            "product.raw_provider_import_accepted",
            "原始真实 provider 文件（字符串端口+重复连接身份）被产品直接接收并触发检测",
            {"status": 200, "ok": True, "hasSource": True},
            {"status": raw_add["status"], "ok": raw_data.get("ok"), "hasSource": True},
        )

        wait_until(
            lambda: any(
                item.get("id") == source_id
                and item.get("syncState") == "ok"
                and item.get("nodeCount") == expected_node_count
                and (item.get("updateTask") or {}).get("status") == "completed"
                for item in self.get_sources()
            ),
            1800,
            label="真实来源首次拉取与真实节点检测完成",
        )
        sources = self.get_sources()
        source_item = next(item for item in sources if item.get("id") == source_id)
        raw_import["nodeCount"] = source_item.get("nodeCount")
        raw_import["listVersion"] = source_item.get("listVersion")
        raw_import["syncState"] = source_item.get("syncState")
        raw_import["updateTask"] = source_item.get("updateTask")
        self.check(
            "product.source_import",
            "真实 provider 经产品订阅解析、端口规范化并同源去重后写入来源缓存",
            {
                "nodeCount": expected_node_count,
                "listVersion": 1,
                "syncState": "ok",
                "updateTaskStatus": "completed",
                "updateTaskOutcome": "updated",
            },
            {
                "nodeCount": source_item.get("nodeCount"),
                "listVersion": source_item.get("listVersion"),
                "syncState": source_item.get("syncState"),
                "updateTaskStatus": (source_item.get("updateTask") or {}).get("status"),
                "updateTaskOutcome": (source_item.get("updateTask") or {}).get("outcome"),
            },
        )

        tasks = self.list_tasks()
        update_task_id = (source_item.get("updateTask") or {}).get("id")
        task_view = next((item for item in tasks if item["task"]["id"] == update_task_id), tasks[0] if tasks else None)
        if task_view is None:
            raise AssertionError("未找到添加来源触发的检测任务")
        initial_task = self.summarize_task(task_view)
        initial_task["durationMs"] = self._duration_between_ms(
            initial_task.get("startedAt"), initial_task.get("finishedAt")
        )
        self.check(
            "product.detection_task_completed",
            "添加来源触发的真实检测任务正常完成且覆盖单个真实来源",
            {"status": "completed", "endReason": "normal", "trigger": "manual_single", "scopeKind": "sources"},
            {
                "status": initial_task.get("status"),
                "endReason": initial_task.get("endReason"),
                "trigger": initial_task.get("trigger"),
                "scopeKind": (initial_task.get("scope") or {}).get("kind"),
            },
        )

        # 2) 发布结果快照与统计。
        snapshot: dict[str, Any] = {}
        for _ in range(120):
            snap_res = client.request("GET", "/api/home/snapshot", record_operation=False)
            if snap_res["status"] == 200:
                snapshot = snap_res["data"]
                if snapshot.get("state") in ("published", "published_empty") and snapshot.get("publishedAt"):
                    break
            time.sleep(0.5)
        stats = snapshot.get("stats") or {}
        region_summaries: list[dict[str, Any]] = []
        published_nodes: list[dict[str, Any]] = []
        shadowrocket_available_false = 0
        for region in snapshot.get("regions") or []:
            raw_nodes = region.get("nodes") or []
            latencies = [node.get("latencyMs") for node in raw_nodes if isinstance(node.get("latencyMs"), (int, float))]
            exits = {node.get("egressIp") for node in raw_nodes if node.get("egressIp")}
            region_summaries.append(
                {
                    "regionCode": region.get("regionCode"),
                    "nodeCount": len(raw_nodes),
                    "latencyMs": numeric_stats([float(value) for value in latencies]),
                    "distinctExitCount": len(exits),
                    "currentRoundCount": sum(1 for node in raw_nodes if node.get("origin") == "current_round"),
                    "carriedOverCount": sum(1 for node in raw_nodes if node.get("origin") == "carried_over"),
                    "shadowrocketUnavailableCount": sum(1 for node in raw_nodes if node.get("shadowrocketAvailable") is not True),
                }
            )
            for node in raw_nodes:
                if node.get("shadowrocketAvailable") is not True:
                    shadowrocket_available_false += 1
                node_id = str(node.get("id", ""))
                node_source_id, sep, node_key = node_id.partition(":")
                if not sep:
                    node_source_id = str(node.get("sourceId", ""))
                    node_key = ""
                published_nodes.append(
                    {
                        "name": node.get("name"),
                        "sourceId": node_source_id,
                        "nodeKey": node_key,
                        "regionCode": region.get("regionCode"),
                        "latencyMs": node.get("latencyMs"),
                        "origin": node.get("origin"),
                    }
                )
        snapshot_summary = {
            "state": snapshot.get("state"),
            "limit": snapshot.get("limit"),
            "scope": snapshot.get("scope"),
            "publishedAt": snapshot.get("publishedAt"),
            "unpublishedReason": snapshot.get("unpublishedReason"),
            "carryOver": snapshot.get("carryOver"),
            "suspension": snapshot.get("suspension"),
            "stats": stats,
            "regionCount": len(region_summaries),
            "regions": region_summaries,
            "publishedNodeCount": len(published_nodes),
            "shadowrocketUnavailableCount": shadowrocket_available_false,
        }
        verdict_sum = int(stats.get("webAccessibleCount") or 0) + int(stats.get("webRestrictedCount") or 0) + int(stats.get("webUnknownCount") or 0)
        self.check(
            "product.real_probe_coverage",
            "真实 anytls 节点全部进入产品真实探测（protocolIncompatibleCount=0、无转换异常）",
            {"checkedCount": expected_node_count, "protocolIncompatibleCount": 0, "conversionErrorCount": 0, "verdictSum": expected_node_count},
            {
                "checkedCount": stats.get("checkedCount"),
                "protocolIncompatibleCount": stats.get("protocolIncompatibleCount"),
                "conversionErrorCount": stats.get("conversionErrorCount"),
                "verdictSum": verdict_sum,
            },
        )
        ranked_count = int(stats.get("rankedNodeCount") or 0)
        region_node_total = sum(item["nodeCount"] for item in region_summaries)
        state_consistent = (
            (snapshot.get("state") == "published" and ranked_count > 0)
            or (snapshot.get("state") == "published_empty" and ranked_count == 0)
        )
        self.check(
            "product.publish_snapshot",
            "探测完成后形成一致的发布快照（排名节点数与地区分组一致）",
            {"stateConsistent": True, "regionNodeTotal": ranked_count, "publishedAtPresent": True},
            {
                "stateConsistent": state_consistent,
                "regionNodeTotal": region_node_total,
                "publishedAtPresent": bool(snapshot.get("publishedAt")),
            },
        )

        # 3) 解析应用探测日志（脱敏汇总）与数据库脱敏聚合。
        logs_proc = e2e.run_cmd(["docker", "logs", self.app], timeout=30, check=False)
        self.app_logs_text = logs_proc.stdout + logs_proc.stderr
        probe_logs = []
        for line in self.app_logs_text.splitlines():
            if "[probe]" not in line:
                continue

            def num(pattern: str) -> int | None:
                match = re.search(pattern, line)
                return int(match.group(1)) if match else None

            reason_match = re.search(r"原因 ([^；\n]+)", line)
            probe_logs.append(
                {
                    "nodeCount": num(r"节点 (\d+) 个"),
                    "accessible": num(r"可访问 (\d+)"),
                    "restricted": num(r"受限 (\d+)"),
                    "unknown": num(r"无法确认 (\d+)"),
                    "eligible": num(r"合格 (\d+)"),
                    "attributionUnknown": num(r"归属未知 (\d+)"),
                    "candidates": num(r"候选 (\d+)"),
                    "completed": num(r"完成 (\d+)"),
                    "maxActivePages": num(r"页面并发峰值 (\d+)"),
                    "totalPages": num(r"页面总计 (\d+)"),
                    "itemTimeouts": num(r"单项超时 (\d+)"),
                    "pageTimeouts": num(r"页面超时 (\d+)"),
                    "reasons": reason_match.group(1).strip() if reason_match else None,
                }
            )
        last_probe_log = probe_logs[-1] if probe_logs else {}
        self.product_pages = int(last_probe_log.get("totalPages") or 0)
        self.check(
            "product.probe_log",
            "产品真实探测日志覆盖全部真实节点并记录真实 Gemini 页面加载",
            {"nodeCount": expected_node_count, "totalPagesAtLeastOne": True, "totalPagesAtMostNodes": True},
            {
                "nodeCount": last_probe_log.get("nodeCount"),
                "totalPagesAtLeastOne": self.product_pages >= 1,
                "totalPagesAtMostNodes": self.product_pages <= expected_node_count,
            },
        )

        task_id = initial_task["id"]
        db_stats = self.collect_product_db_stats(task_id)
        probe_node_keys = db_stats.pop("nodeKeys", [])
        expected_proxy_by_key = {
            compute_node_key(source_id, proxy): proxy for proxy in self.expected_provider["kept"]
        }
        identity_match = (
            len(probe_node_keys) == len(expected_proxy_by_key)
            and len(set(probe_node_keys)) == len(expected_proxy_by_key)
            and set(probe_node_keys) == set(expected_proxy_by_key.keys())
        )
        self.check(
            "product.identity_normalization",
            "原始 provider 字符串端口规范化与同源保留最后一条去重后的 nodeKey 与产品完全一致",
            {"probeNodeCount": expected_node_count, "uniqueExpectedKeys": expected_node_count, "matches": True},
            {
                "probeNodeCount": len(probe_node_keys),
                "uniqueExpectedKeys": len(expected_proxy_by_key),
                "matches": identity_match,
            },
        )
        db_stats["identityMatchesExpected"] = identity_match

        # 4) 导出样例校验：快捷 Clash/QX、命名配置（专属节点+完整配置）、小火箭单节点。
        def expected_selection(limit: int) -> list[dict[str, Any]]:
            selected: list[dict[str, Any]] = []
            seen_by_region: Counter[str] = Counter()
            for node in published_nodes:
                region = str(node["regionCode"])
                if seen_by_region[region] >= limit:
                    continue
                proxy = expected_proxy_by_key.get(node["nodeKey"])
                if proxy is None:
                    continue
                selected.append({**node, "proxy": proxy})
                seen_by_region[region] += 1
            return selected

        quick_limit = 1
        quick_expected = expected_selection(quick_limit)
        quick_clash = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": quick_limit},
            log_step="签发快捷 Clash 地址（真实线路）",
        )
        quick_clash_summary: dict[str, Any] = {
            "issueStatus": quick_clash["status"],
            "errorCode": error_code(quick_clash),
            "nodeCount": 0,
            "expectedNodeCount": len(quick_expected),
        }
        if quick_clash["status"] == 200:
            path = quick_clash["data"]["url"].split(self.base_url, 1)[1]
            body = client.request("GET", path, expect_json=False, log_step="读取快捷 Clash（真实线路）")
            quick_clash_summary.update(
                {
                    "readStatus": body["status"],
                    "readHeaders": {
                        "cacheControl": body["headers"].get("cache-control"),
                        "pragma": body["headers"].get("pragma"),
                        "nosniff": body["headers"].get("x-content-type-options"),
                    },
                    **self.validate_clash_provider_export(body["bodyText"], quick_expected),
                }
            )
        self.check(
            "product.export_quick_clash",
            "快捷 Clash Provider 导出真实 anytls 节点逐字段与 provider 一致",
            {
                "issueStatus": 200,
                "readStatus": 200,
                "nodeCount": len(quick_expected),
                "allAnyTls": True,
                "portsAreIntegers": True,
                "namesUnique": True,
                "namesMatchPublishedSelection": True,
                "allFieldsMatchProvider": True,
            },
            {
                "issueStatus": quick_clash_summary.get("issueStatus"),
                "readStatus": quick_clash_summary.get("readStatus"),
                "nodeCount": quick_clash_summary.get("nodeCount"),
                "allAnyTls": quick_clash_summary.get("allAnyTls"),
                "portsAreIntegers": quick_clash_summary.get("portsAreIntegers"),
                "namesUnique": quick_clash_summary.get("namesUnique"),
                "namesMatchPublishedSelection": quick_clash_summary.get("namesMatchPublishedSelection"),
                "allFieldsMatchProvider": quick_clash_summary.get("allFieldsMatchProvider"),
            },
        )

        quick_qx = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "qx", "regionLimit": quick_limit},
            log_step="签发快捷 QX 地址（真实线路）",
        )
        quick_qx_summary: dict[str, Any] = {
            "issueStatus": quick_qx["status"],
            "errorCode": error_code(quick_qx),
            "lineCount": 0,
            "expectedNodeCount": len(quick_expected),
        }
        if quick_qx["status"] == 200:
            path = quick_qx["data"]["url"].split(self.base_url, 1)[1]
            body = client.request("GET", path, expect_json=False, log_step="读取快捷 QX（真实线路）")
            quick_qx_summary.update(
                {
                    "readStatus": body["status"],
                    "readHeaders": {
                        "cacheControl": body["headers"].get("cache-control"),
                        "pragma": body["headers"].get("pragma"),
                        "nosniff": body["headers"].get("x-content-type-options"),
                    },
                    **self.validate_qx_export(body["bodyText"], quick_expected),
                }
            )
        self.check(
            "product.export_quick_qx",
            "快捷 QX Server Remote 导出真实 anytls 行逐字段与 provider 一致",
            {
                "issueStatus": 200,
                "readStatus": 200,
                "lineCount": len(quick_expected),
                "allAnyTls": True,
                "tagsUnique": True,
                "tagsMatchPublishedSelection": True,
                "allFieldsMatchProvider": True,
            },
            {
                "issueStatus": quick_qx_summary.get("issueStatus"),
                "readStatus": quick_qx_summary.get("readStatus"),
                "lineCount": quick_qx_summary.get("lineCount"),
                "allAnyTls": quick_qx_summary.get("allAnyTls"),
                "tagsUnique": quick_qx_summary.get("tagsUnique"),
                "tagsMatchPublishedSelection": quick_qx_summary.get("tagsMatchPublishedSelection"),
                "allFieldsMatchProvider": quick_qx_summary.get("allFieldsMatchProvider"),
            },
        )

        template_text = TEMPLATE_PATH.read_text(encoding="utf-8")
        old_url = "https://subs.proxyhub-fixture.invalid/clash/main.yaml?token=fixture-single-token-001"
        config_res = client.request(
            "POST",
            "/api/config-subscriptions",
            body={
                "name": "真实线路配置（脱敏）",
                "client": "clash",
                "template": {
                    "kind": "upload",
                    "filename": "single-provider.yaml",
                    "content": template_text,
                },
                "targetId": "main",
                "regionLimit": quick_limit,
            },
            headers={"Idempotency-Key": str(uuid.uuid4())},
            log_step="创建命名配置订阅（真实线路）",
        )
        config_summary: dict[str, Any] = {
            "createStatus": config_res["status"],
            "errorCode": error_code(config_res),
            "expectedNodeCount": len(quick_expected),
        }
        if config_res["status"] == 200:
            config = config_res["data"]["config"]
            provider_path = config["providerUrl"].split(self.base_url, 1)[1]
            provider_body = client.request("GET", provider_path, expect_json=False, log_step="读取专属节点（真实线路）")
            subscription_path = config["subscriptionUrl"].split(self.base_url, 1)[1]
            subscription_body = client.request("GET", subscription_path, expect_json=False, log_step="读取完整配置（真实线路）")
            config_summary.update(
                {
                    "providerStatus": provider_body["status"],
                    "subscriptionStatus": subscription_body["status"],
                    "subscriptionMatchesTemplateWithProviderUrl": subscription_body["bodyText"]
                    == template_text.replace(old_url, config["providerUrl"]),
                    **{f"provider_{key}": value for key, value in self.validate_clash_provider_export(provider_body["bodyText"], quick_expected).items()},
                }
            )
        self.check(
            "product.export_config_subscription",
            "命名配置专属节点导出真实 anytls 且完整配置仅替换专属节点 URL（字节保真）",
            {
                "createStatus": 200,
                "providerStatus": 200,
                "subscriptionStatus": 200,
                "subscriptionMatchesTemplateWithProviderUrl": True,
                "providerNodeCount": len(quick_expected),
                "provider_allFieldsMatchProvider": True,
            },
            {
                "createStatus": config_summary.get("createStatus"),
                "providerStatus": config_summary.get("providerStatus"),
                "subscriptionStatus": config_summary.get("subscriptionStatus"),
                "subscriptionMatchesTemplateWithProviderUrl": config_summary.get("subscriptionMatchesTemplateWithProviderUrl"),
                "providerNodeCount": config_summary.get("provider_nodeCount"),
                "provider_allFieldsMatchProvider": config_summary.get("provider_allFieldsMatchProvider"),
            },
        )

        shadowrocket_summary: dict[str, Any] = {}
        sample_node = published_nodes[0] if published_nodes else None
        sample_proxy = expected_proxy_by_key.get(sample_node["nodeKey"]) if sample_node else None
        if sample_node is not None and sample_proxy is not None:
            sr_res = client.request(
                "POST",
                "/api/links/shadowrocket",
                body={"sourceId": sample_node["sourceId"], "nodeKey": sample_node["nodeKey"]},
                log_step="签发小火箭单节点链接（真实 anytls 抽样）",
            )
            shadowrocket_summary = {
                "issueStatus": sr_res["status"],
                "errorCode": error_code(sr_res),
                "expectedNodeCount": 1,
            }
            if sr_res["status"] == 200:
                sr_data = sr_res["data"] or {}
                qr_payload = sr_data.get("qrPayload")
                sub_url = sr_data.get("url")
                shadowrocket_summary.update(
                    {
                        "qrAvailable": sr_data.get("qrAvailable") is True,
                        "linkKind": (sr_data.get("link") or {}).get("kind"),
                        "linkClient": (sr_data.get("link") or {}).get("client"),
                        "subscriptionReadStatus": None,
                        "subscriptionDecodesToQrPayload": False,
                        "uriMatchesExpected": False,
                        "structureMatchesProvider": False,
                        "queryFields": [],
                        "uriScheme": None,
                    }
                )
                if isinstance(qr_payload, str) and isinstance(sub_url, str) and sub_url.startswith(self.base_url):
                    try:
                        sub_path = sub_url.split(self.base_url, 1)[1]
                        sub_body = client.request("GET", sub_path, expect_json=False, log_step="读取小火箭单节点订阅（真实 anytls 抽样）")
                        shadowrocket_summary["subscriptionReadStatus"] = sub_body["status"]
                        decoded = base64.b64decode(sub_body["bodyText"], validate=False).decode("utf-8")
                        shadowrocket_summary["subscriptionDecodesToQrPayload"] = decoded == f"{qr_payload}\n"
                    except Exception:  # noqa: BLE001
                        shadowrocket_summary["subscriptionDecodesToQrPayload"] = False
                    expected_uri = expected_shadowrocket_anytls_uri(sample_proxy, str(sample_node["name"]))
                    shadowrocket_summary["uriMatchesExpected"] = qr_payload == expected_uri
                    try:
                        parsed_uri = self.parse_anytls_uri(qr_payload)
                        shadowrocket_summary["uriScheme"] = "anytls"
                        shadowrocket_summary["queryFields"] = sorted(parsed_uri["query"].keys())
                        expected_sni = sample_proxy.get("sni") if isinstance(sample_proxy.get("sni"), str) and sample_proxy.get("sni") else None
                        expected_insecure = "1" if sample_proxy.get("skip-cert-verify") is True else "0"
                        query_ok = (
                            parsed_uri["query"].get("insecure") == expected_insecure
                            and (
                                (expected_sni is None and "sni" not in parsed_uri["query"])
                                or (expected_sni is not None and parsed_uri["query"].get("sni") == expected_sni)
                            )
                            and set(parsed_uri["query"].keys()) == ({"sni", "insecure"} if expected_sni is not None else {"insecure"})
                        )
                        shadowrocket_summary["structureMatchesProvider"] = (
                            parsed_uri["auth"] == sample_proxy.get("password")
                            and parsed_uri["host"] == normalize_server(sample_proxy.get("server"))
                            and parsed_uri["port"] == normalize_port(sample_proxy.get("port"))
                            and parsed_uri["name"] == str(sample_node["name"])
                            and query_ok
                        )
                    except Exception:  # noqa: BLE001
                        shadowrocket_summary["structureMatchesProvider"] = False
        self.check(
            "product.export_shadowrocket",
            "小火箭单节点导出真实 anytls 链接与订阅内容（percent-encoding、sni、insecure、name）",
            {
                "issueStatus": 200,
                "qrAvailable": True,
                "linkKind": "shadowrocket_node",
                "linkClient": "shadowrocket",
                "subscriptionReadStatus": 200,
                "subscriptionDecodesToQrPayload": True,
                "uriMatchesExpected": True,
                "structureMatchesProvider": True,
                "uriScheme": "anytls",
            },
            {
                "issueStatus": shadowrocket_summary.get("issueStatus"),
                "qrAvailable": shadowrocket_summary.get("qrAvailable"),
                "linkKind": shadowrocket_summary.get("linkKind"),
                "linkClient": shadowrocket_summary.get("linkClient"),
                "subscriptionReadStatus": shadowrocket_summary.get("subscriptionReadStatus"),
                "subscriptionDecodesToQrPayload": shadowrocket_summary.get("subscriptionDecodesToQrPayload"),
                "uriMatchesExpected": shadowrocket_summary.get("uriMatchesExpected"),
                "structureMatchesProvider": shadowrocket_summary.get("structureMatchesProvider"),
                "uriScheme": shadowrocket_summary.get("uriScheme"),
            },
        )

        links_list_res = client.request("GET", "/api/links", log_step="读取已发链接列表（摘要）")
        link_kind_counts: Counter[str] = Counter()
        if links_list_res["status"] == 200 and isinstance(links_list_res["data"], list):
            for item in links_list_res["data"]:
                link_kind_counts[f"{item.get('kind')}:{item.get('status')}"] += 1

        sidecar_stats = self.get_sidecar_stats()
        expected_fetches = 1
        expected_bytes_served = len(self.provider_bytes)
        self.check(
            "product.source_fetch_count",
            "本地 HTTPS 来源拉取次数与响应字节数与单次导入路径一致",
            {"providerFetchCount": expected_fetches, "providerBytesServed": expected_bytes_served},
            {
                "providerFetchCount": sidecar_stats.get("providerFetchCount"),
                "providerBytesServed": sidecar_stats.get("providerBytesServed"),
            },
        )

        exports = {
            "quickClash": quick_clash_summary,
            "quickQx": quick_qx_summary,
            "configSubscription": config_summary,
            "shadowrocket": shadowrocket_summary,
            "linkListSummary": dict(sorted(link_kind_counts.items())),
        }
        return {
            "source": {
                "name": source_item.get("name"),
                "domain": source_item.get("domain"),
                "url": source_item.get("url"),
                "nodeCount": source_item.get("nodeCount"),
                "listVersion": source_item.get("listVersion"),
                "syncState": source_item.get("syncState"),
                "lastSuccessAt": source_item.get("lastSuccessAt"),
                "enabled": source_item.get("enabled"),
                "updateTask": {
                    key: (source_item.get("updateTask") or {}).get(key)
                    for key in (
                        "id",
                        "status",
                        "scope",
                        "outcome",
                        "message",
                        "requestedAt",
                        "startedAt",
                        "finishedAt",
                    )
                },
            },
            "sidecarStatsBefore": baseline_stats,
            "sidecarStatsAfter": sidecar_stats,
            "initialTask": initial_task,
            "snapshot": snapshot_summary,
            "probeLogs": probe_logs,
            "databaseSummary": db_stats,
            "exports": exports,
            "rawImport": raw_import,
            "normalizedImport": None,
            "findings": findings,
        }

    def _duration_between_ms(self, started: str | None, finished: str | None) -> float | None:
        if not started or not finished:
            return None
        try:
            from datetime import datetime

            start_dt = datetime.fromisoformat(started.replace("Z", "+00:00"))
            end_dt = datetime.fromisoformat(finished.replace("Z", "+00:00"))
            return round((end_dt - start_dt).total_seconds() * 1000, 1)
        except Exception:  # noqa: BLE001
            return None

    # ------------------------------------------------------------------ direct baseline
    def run_direct_baseline(self) -> dict[str, Any]:
        if self.args.skip_direct:
            print("[real-line] 已跳过旁路组件基线（--skip-direct）")
            return {"skipped": True, "reason": "--skip-direct"}
        assert self.client is not None
        args = [
            f"--out=/data/real-line-direct.json",
            f"--serial-rounds={self.args.serial_rounds}",
            f"--long-run-seconds={self.args.long_run_seconds}",
            f"--long-run-interval={self.args.long_run_interval}",
            f"--max-gemini-pages={self.args.max_gemini_pages}",
        ]
        print(
            f"[real-line] 启动旁路组件基线（串行 {self.args.serial_rounds} 轮 × {len(self.provider['selected'])} 节点；"
            f"低频持续 {self.args.long_run_seconds}s / 间隔 {self.args.long_run_interval}s；页面预算 {self.args.max_gemini_pages}）…"
        )
        timeout = max(600, self.args.long_run_seconds + 120 * max(1, self.args.serial_rounds) * 6 + 300)
        proc = subprocess.run(
            ["docker", "exec", "-i", self.app, "node", "/test/direct-probe.mjs", *args],
            input=self.provider_bytes,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        self.direct_stderr_tail = proc.stderr.decode("utf-8", "replace")[-1200:]
        output_proc = subprocess.run(
            ["docker", "exec", self.app, "cat", "/data/real-line-direct.json"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if output_proc.returncode == 0 and output_proc.stdout.strip():
            try:
                self.direct_output = json.loads(output_proc.stdout)
                self.direct_raw_text = output_proc.stdout
            except json.JSONDecodeError:
                self.direct_output = None
        if self.direct_output is None:
            self.direct_output = {
                "error": {
                    "stage": "harness_output",
                    "name": "MissingOutput",
                    "message": "direct-probe 未生成可解析的脱敏输出",
                },
                "exitCode": proc.returncode,
            }
        output = self.direct_output
        output["harnessExitCode"] = proc.returncode
        if proc.returncode != 0:
            stderr_tail = self.direct_stderr_tail
            for secret in self.provider["sensitiveValues"]:
                stderr_tail = stderr_tail.replace(secret, "[REDACTED]")
            output["stderrTailRedacted"] = stderr_tail[-600:]
        direct_meta = output.get("provider") or {}
        self.check(
            "direct.provider_matches",
            "旁路基线与验证脚本解析的节点数、协议与脱敏选点一致",
            {
                "entryCount": self.provider["entryCount"],
                "protocolCounts": self.provider["protocolCounts"],
                "selected": [
                    {"label": item["label"], "region": item["region"], "protocol": item["protocol"]}
                    for item in self.provider["selected"]
                ],
            },
            {
                "entryCount": direct_meta.get("entryCount"),
                "protocolCounts": direct_meta.get("protocolCounts"),
                "selected": [
                    {"label": item.get("label"), "region": item.get("region"), "protocol": item.get("protocol")}
                    for item in (direct_meta.get("selected") or [])
                ],
            },
        )
        self.check(
            "direct.completed",
            "旁路组件基线执行完成且泄漏审计为 0（无原始出口 IP/节点凭据）",
            {"exitCode": 0, "error": None, "rawExitIpLeaks": 0, "providerSecretLeaks": 0},
            {
                "exitCode": proc.returncode,
                "error": output.get("error"),
                "rawExitIpLeaks": (output.get("leakAudit") or {}).get("rawExitIpLeaks"),
                "providerSecretLeaks": (output.get("leakAudit") or {}).get("providerSecretLeaks"),
            },
        )
        summary = output.get("summary") or {}
        budget = output.get("pageBudget") or {}
        direct_pages = int(budget.get("geminiPageProbesUsed") or 0)
        total_pages = self.product_pages + direct_pages
        expected_budget = {
            "productChainPageProbes": self.product_pages,
            "budgetRespected": True,
            "maxGeminiPages": self.args.max_gemini_pages,
            "totalPagesWithinLimit": True,
        }
        actual_budget = {
            "productChainPageProbes": self.product_pages,
            "budgetRespected": bool(budget.get("budgetRespected")),
            "maxGeminiPages": budget.get("maxGeminiPages"),
            "geminiPageProbesUsed": budget.get("geminiPageProbesUsed"),
            "totalPages": total_pages,
        }
        self.recorder.add(
            "direct.gemini_budget",
            "真实 Gemini 页面探测总次数有界（产品链路 + 旁路基线）",
            bool(budget.get("budgetRespected"))
            and budget.get("maxGeminiPages") == self.args.max_gemini_pages
            and direct_pages <= self.args.max_gemini_pages
            and total_pages <= self.args.max_total_gemini_pages,
            expected_budget,
            actual_budget,
        )
        self.recorder.add(
            "direct.probes_observed",
            "旁路基线完成至少一次真实探测并记录归属/判定/耗时",
            int(summary.get("probeCount") or 0) > 0,
            {"probeCountAtLeast": 1},
            {
                "probeCount": summary.get("probeCount"),
                "attributionCounts": summary.get("attributionCounts"),
                "verdictCounts": summary.get("verdictCounts"),
                "budgetUsed": budget.get("geminiPageProbesUsed"),
            },
        )
        return output

    # ------------------------------------------------------------------ logs & cleanup samples
    def capture_sidecar_logs(self) -> None:
        proc = e2e.run_cmd(["docker", "logs", self.sidecar], timeout=30, check=False)
        self.sidecar_logs_text = proc.stdout + proc.stderr

    def collect_versions(self) -> dict[str, Any]:
        labels = self.image_info.get("labels") or {}
        docker_version = e2e.run_cmd(
            ["docker", "version", "--format", "{{.Server.Version}}"], check=False
        ).stdout.strip()
        node_version = ""
        mihomo_version = ""
        chromium_version = ""
        playwright_version = ""
        if self.app:
            try:
                node_version = e2e.docker_exec(["node", "--version"], self.app, timeout=30)
                mihomo_version = e2e.docker_exec(["mihomo", "-v"], self.app, timeout=30).splitlines()[0]
                chromium_version = e2e.docker_exec(
                    [
                        "sh",
                        "-c",
                        "for f in /ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux-*/chrome-headless-shell; do \"$f\" --version; break; done",
                    ],
                    self.app,
                    timeout=30,
                )
                playwright_version = e2e.docker_exec(
                    [
                        "python3",
                        "-c",
                        "import importlib.metadata; print(importlib.metadata.version('playwright'))",
                    ],
                    self.app,
                    timeout=30,
                )
            except Exception:  # noqa: BLE001
                pass
        return {
            "host": {
                "platform": platform.platform(),
                "machine": platform.machine(),
                "python": platform.python_version(),
                "docker": docker_version,
                "openssl": e2e.run_cmd(["openssl", "version"], check=False).stdout.strip(),
            },
            "image": self.image_info,
            "container": {
                "node": node_version,
                "mihomo": mihomo_version,
                "chromium": chromium_version,
                "playwrightPython": playwright_version,
            },
            "labels": labels,
        }

    def build_record(self) -> dict[str, Any]:
        product_chain = self.record.get("productChain") or {}
        direct_baseline = self.record.get("directComponentBaseline") or {}
        direct_summary = direct_baseline.get("summary") or {}
        direct_pages = int((direct_baseline.get("pageBudget") or {}).get("geminiPageProbesUsed") or 0)
        total_pages = self.product_pages + direct_pages
        dns_summary = {
            key: value for key, value in (self.dns_result or {}).items() if key != "dnsAddress"
        }
        return {
            "schemaVersion": 1,
            "phase": "real-line-b02",
            "generatedAt": utc_now(),
            "startedAt": self.started_at,
            "durationSeconds": round(time.monotonic() - self.started_monotonic, 1),
            "branch": e2e.run_cmd(
                ["git", "rev-parse", "--abbrev-ref", "HEAD"], check=False
            ).stdout.strip(),
            "head": e2e.run_cmd(["git", "rev-parse", "HEAD"], check=False).stdout.strip(),
            "classification": {
                "evidenceCategories": {
                    "productChain": "隔离单容器真实 ProxyHub 代码/镜像 + 真实 Mihomo v1.19.34 + 真实 Chromium；订阅源为本地临时 HTTPS 侧车托管真实 provider YAML（只读读取、容器内 0600 临时文件），经产品订阅来源 API 导入并触发真实单源检测/发布链路",
                    "realThirdPartyLines": f"本机只读真实 provider 文件（{self.provider['entryCount']} 条 {self.provider['protocolCounts']}；端口规范化+同源保留最后一条去重后 {self.final_entry_count} 个连接身份）",
                    "realGeminiUrl": GEMINI_URL,
                    "directComponentBaseline": "补充低频持续观测：复用产品构建产物中的 MihomoProbeIsolator/probeNodeIsolated 与 Gemini 浏览器探测组件，对 N1–N6 六个真实 anytls 节点做串行与 10 分钟低频探测，提供单节点归属/漂移/耗时细节；不是产品任务/发布链路，不计入产品验收通过",
                },
                "noLoginNoPromptSubmit": True,
                "credentialsAndExitIpsRedacted": True,
            },
            "environment": self.record.get("versions") or {},
            "build": self.build_info,
            "provider": {
                "entryCount": self.provider["entryCount"],
                "protocolCounts": self.provider["protocolCounts"],
                "portFieldTypes": self.provider["portFieldTypes"],
                "duplicateEntriesRemoved": self.expected_provider["duplicateEntriesRemoved"],
                "expectedNodeCountAfterNormalizationAndDedupe": self.final_entry_count,
                "selectedForBaseline": self.provider["selected"],
                "readOnlySource": True,
                "locatorsRecorded": False,
                "sensitiveLeakAudit": self.record.get("leakAudit"),
                "sidecarTempCopy": getattr(self, "sidecar_provider_file", {}),
                "inMemoryAnalysis": {
                    "portOnly": self.port_only_meta,
                    "deduped": self.final_normalized_meta,
                    "rawImportUsed": True,
                },
            },
            "dnsResolution": dns_summary,
            "budget": {
                "geminiPageProbeLimitPerTask": self.args.max_gemini_pages,
                "maxTotalGeminiPages": self.args.max_total_gemini_pages,
                "productChainGeminiPageProbes": self.product_pages,
                "directComponentBaselineGeminiPageProbes": direct_pages,
                "totalGeminiPageProbes": total_pages,
                "directComponentBaselineRequestAttempts": direct_summary.get("requestAttempts"),
                "budgetRespected": bool((direct_baseline.get("pageBudget") or {}).get("budgetRespected"))
                and direct_pages <= self.args.max_gemini_pages
                and total_pages <= self.args.max_total_gemini_pages,
                "notes": "真实 Gemini 页面加载总数 = 产品链路真实探测页面数 + 旁路基线顶层页面探测数；均不登录、不提交任何问题。",
            },
            "productChain": {
                "source": product_chain.get("source"),
                "sidecarStats": {
                    "before": product_chain.get("sidecarStatsBefore"),
                    "after": product_chain.get("sidecarStatsAfter"),
                },
                "initialTask": product_chain.get("initialTask"),
                "snapshot": product_chain.get("snapshot"),
                "probeLogs": product_chain.get("probeLogs"),
                "databaseSummary": product_chain.get("databaseSummary"),
                "exports": product_chain.get("exports"),
                "rawImport": product_chain.get("rawImport"),
                "normalizedImport": product_chain.get("normalizedImport"),
                "findings": product_chain.get("findings"),
                "operationLog": self.client.operation_log if self.client else [],
            },
            "directComponentBaseline": direct_baseline,
            "leakAudit": self.record.get("leakAudit"),
            "checks": self.recorder.checks,
            "summary": {
                "passed": sum(1 for item in self.recorder.checks if item["passed"]),
                "total": len(self.recorder.checks),
                "allPassed": self.recorder.all_passed,
                "error": self.error,
            },
            "limitations": [
                "真实第三方线路仅覆盖单个只读真实 provider 文件（39 条 anytls，端口规范化并同源去重后 36 个连接身份）；其他 provider、协议与节点未覆盖；旁路基线仅选 N1–N6 六个节点做串行与低频观测",
                "真实 Gemini 反例（地区受限页/验证码/登录拦截）：若本次未观察到则记为未遇到/未验证，不得将可访问页面视为反例已验证；页面改版/限流可能影响结果",
                "10 分钟低频持续探测由补充组件基线（复用产品探测隔离与 Gemini 探测组件）执行，非产品任务/发布链路；真实长时间高并发/数小时持续负载未验证",
                "真实第三方订阅服务端过期/403/限流行为未验证：本次订阅源为本地临时 HTTPS 侧车托管真实 YAML，仅返回 200",
                "真实宿主机断电/磁盘写满（第 06 组）与真实 amd64 原生硬件（R-01）不在当前 macOS arm64/OrbStack 环境能力内，未验证；未用模拟冒充",
                "QX 与 Shadowrocket 无 client-fingerprint 对应字段，导出时使用客户端默认 TLS 指纹；真实客户端在手机/桌面的最终拨号与真实节点缓存（第 12 组真实线路部分）未在本次验证",
                "宿主机默认 DNS 受本机代理 fake-IP 影响返回 198.18.0.0/15；本次仅在临时容器通过 --dns 使用可用解析器并验证解析到公网，未修改宿主机系统 DNS、Clash 配置或路由设置",
            ],
            "cleanup": self.cleanup_summary,
        }

    def write_record(self, record: dict[str, Any]) -> None:
        output = Path(self.args.output)
        if not output.is_absolute():
            output = HERE / output
        output.parent.mkdir(parents=True, exist_ok=True)
        sanitized = sanitize_obj(record)
        output.write_text(
            json.dumps(sanitized, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(f"[real-line] 已写入脱敏记录：{output}")

    # ------------------------------------------------------------------ execute
    def execute(self) -> int:
        exit_code = 0
        try:
            self.build_image()
            self.inspect_image()
            domains = sorted(set(self.provider.get("servers") or []) | set(PRODUCT_TARGET_DOMAINS))
            first_proxy = self.expected_provider["proxies"][0]
            probe_port = normalize_port(first_proxy.get("port")) or 443
            print("[real-line] 在临时容器中验证 DNS 解析到公网（不改宿主机 DNS/Clash 设置）…")
            self.dns_result = detect_public_container_dns(
                self.image,
                self.args.dns,
                domains,
                normalize_server(first_proxy.get("server")),
                probe_port,
            )
            self.dns_ip = self.dns_result.get("dnsAddress")
            self.recorder.add(
                "dns.public_resolution",
                "临时容器 DNS 将真实节点与真实验证目标解析到公网地址且节点端口 TCP 可达",
                bool(
                    self.dns_result.get("verifiedInTemporaryContainer")
                    and self.dns_result.get("allAddressesPublic")
                    and self.dns_result.get("providerPortTcpReachable")
                ),
                {
                    "verifiedInTemporaryContainer": True,
                    "allAddressesPublic": True,
                    "providerPortTcpReachable": True,
                },
                {
                    "verifiedInTemporaryContainer": self.dns_result.get("verifiedInTemporaryContainer"),
                    "allAddressesPublic": self.dns_result.get("allAddressesPublic"),
                    "providerPortTcpReachable": self.dns_result.get("providerPortTcpReachable"),
                },
            )
            print("[real-line] 启动隔离网络、本地 HTTPS 侧车与应用容器…")
            self.start_sidecar()
            self.start_app()
            self.init_admin()
            product_chain = self.product_flow()
            self.record["productChain"] = product_chain
            direct = self.run_direct_baseline()
            self.record["directComponentBaseline"] = direct
            self.record["versions"] = self.collect_versions()
            self.capture_sidecar_logs()

            # 泄漏审计：真实节点敏感值不得出现在记录、应用日志、侧车日志或旁路输出。
            direct_text = self.direct_raw_text or json.dumps(direct, ensure_ascii=False)
            sensitive = set(self.provider["sensitiveValues"])
            sensitive.add(self.admin_password)
            record_draft = sanitize_obj(self.build_record())
            record_text = json.dumps(record_draft, ensure_ascii=False)
            audit = {
                "checkedSensitiveValues": len(sensitive),
                "leakedInRecord": scan_value_leaks(record_text, sensitive),
                "leakedInAppLogs": scan_value_leaks(self.app_logs_text, sensitive),
                "leakedInSidecarLogs": scan_value_leaks(self.sidecar_logs_text, sensitive),
                "leakedInDirectOutput": scan_value_leaks(direct_text, sensitive),
                "rawExitIpLeaksInDirectOutput": (direct.get("leakAudit") or {}).get(
                    "rawExitIpLeaks"
                )
                if isinstance(direct, dict)
                else None,
                "providerSecretLeaksInDirectOutput": (direct.get("leakAudit") or {}).get(
                    "providerSecretLeaks"
                )
                if isinstance(direct, dict)
                else None,
                "subscriptionTokensRedacted": True,
                "absoluteUserPathsInRecord": len(re.findall(r"/(?:Users|home)/[A-Za-z0-9._-]+", record_text)),
            }
            self.record["leakAudit"] = audit
            self.check(
                "sensitive.no_leaks",
                "真实节点凭据/原始出口 IP/本机路径未进入记录、日志或旁路输出",
                {
                    "leakedInRecord": 0,
                    "leakedInAppLogs": 0,
                    "leakedInSidecarLogs": 0,
                    "leakedInDirectOutput": 0,
                    "absoluteUserPathsInRecord": 0,
                },
                {
                    "leakedInRecord": audit["leakedInRecord"],
                    "leakedInAppLogs": audit["leakedInAppLogs"],
                    "leakedInSidecarLogs": audit["leakedInSidecarLogs"],
                    "leakedInDirectOutput": audit["leakedInDirectOutput"],
                    "absoluteUserPathsInRecord": audit["absoluteUserPathsInRecord"],
                },
            )
        except Exception as exc:  # noqa: BLE001
            exit_code = 1
            message = str(exc)
            for secret in self.provider["sensitiveValues"]:
                message = message.replace(secret, "[REDACTED]")
            self.error = message
            print(f"[real-line] 执行失败：{message}", file=sys.stderr)
        finally:
            self.capture_sidecar_logs()
            self.cleanup()
            self.cleanup_summary = self.verify_cleanup()
            self.recorder.add(
                "cleanup.resources_removed",
                "临时容器、网络、卷、镜像与临时目录已清理",
                bool(self.cleanup_summary.get("allRemoved")),
                True,
                {key: self.cleanup_summary.get(key) for key in ("allRemoved", "appContainerRemoved", "sidecarContainerRemoved", "volumeRemoved", "networkRemoved", "imageRemoved", "tempCertDirRemoved")},
            )
            record = self.build_record()
            try:
                self.write_record(record)
            except Exception as exc:  # noqa: BLE001
                print(f"[real-line] 写记录失败：{exc}", file=sys.stderr)
                exit_code = 1
            if not self.recorder.all_passed or self.error:
                exit_code = 1
            print(
                f"[real-line] 完成：检查 {record['summary']['passed']}/{record['summary']['total']} 通过，"
                f"耗时 {record['durationSeconds']} 秒，出口清理={'是' if self.cleanup_summary.get('allRemoved') else '否'}"
            )
        return exit_code


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub B-02 真实线路与真实 Gemini 有界验证")
    parser.add_argument(
        "--provider-file",
        default=os.environ.get("PROXYHUB_REAL_PROVIDER_FILE", ""),
        help="真实 provider YAML 文件路径（只读；也可通过 PROXYHUB_REAL_PROVIDER_FILE 提供）",
    )
    parser.add_argument("--build", dest="no_build", action="store_false", help="构建临时镜像（默认）")
    parser.add_argument("--no-build", dest="no_build", action="store_true", help="复用已有镜像（--image）")
    parser.set_defaults(no_build=False)
    parser.add_argument("--image", default="", help="镜像标签；默认按进程号生成临时标签")
    parser.add_argument("--platform", default="linux/arm64", help="目标平台（默认 linux/arm64）")
    parser.add_argument("--output", default="record.json", help="脱敏记录输出路径（相对本目录）")
    parser.add_argument("--serial-rounds", type=int, default=2, help="旁路串行基线轮数（默认 2）")
    parser.add_argument("--long-run-seconds", type=int, default=600, help="旁路低频持续运行秒数（默认 600；0 跳过）")
    parser.add_argument("--long-run-interval", type=int, default=60, help="低频持续运行轮转间隔秒数（默认 60）")
    parser.add_argument("--max-gemini-pages", type=int, default=60, help="旁路基线真实 Gemini 页面探测预算上限（默认 60）")
    parser.add_argument(
        "--max-total-gemini-pages",
        type=int,
        default=80,
        help="产品链路与旁路基线合计真实 Gemini 页面加载上限（默认 80）",
    )
    parser.add_argument(
        "--dns",
        default=os.environ.get("PROXYHUB_REAL_LINE_DNS", ""),
        help="临时容器 --dns 解析器地址（默认自动探测宿主机物理网络默认网关，不改宿主机设置）",
    )
    parser.add_argument("--skip-direct", action="store_true", help="只执行产品链路，跳过旁路组件基线")
    parser.add_argument("--keep-image", action="store_true", help="结束后保留本次构建的临时镜像")
    parser.add_argument(
        "--offline-build",
        action="store_true",
        help="构建时去掉 # syntax 指令以复用本机固定 digest 基础镜像（镜像仓库不可达时）",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    if not args.provider_file:
        print("缺少 --provider-file 或 PROXYHUB_REAL_PROVIDER_FILE", file=sys.stderr)
        return 2
    provider_path = Path(args.provider_file)
    if not provider_path.is_file():
        print("真实 provider 文件不存在或不可读", file=sys.stderr)
        return 2
    provider_bytes = provider_path.read_bytes()
    try:
        provider = parse_provider(provider_bytes)
    except Exception as exc:  # noqa: BLE001
        print(f"解析真实 provider 文件失败：{exc}", file=sys.stderr)
        return 2
    if not provider["selected"]:
        print("未能按脱敏地区标签选出节点，停止验证", file=sys.stderr)
        return 2
    diagnostics = build_diagnostic_copies(provider_bytes)
    runner = RealLineRunner(args, provider, provider_bytes, diagnostics)
    return runner.execute()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
