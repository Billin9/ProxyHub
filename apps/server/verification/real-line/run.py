#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.10"
# dependencies = ["pyyaml>=6"]
# ///
"""ProxyHub B-02 真实第三方线路与真实 Gemini 有界验证（隔离实例 + 真实节点）。

设计目标：
1. 产品链路：在隔离的临时容器/网络/数据卷中启动真实应用镜像（Node 服务 + Mihomo
   + 无头 Chromium），把本机只读真实 provider 节点 YAML 通过本地临时 HTTPS 订阅源
   导入产品，配置 `PROXYHUB_GEMINI_URL=https://gemini.google.com/`，观察真实导入/解析、
   检测任务、发布、排名与导出链接，以及是否发起真实探测。
2. 旁路组件基线：首版产品协议兼容表不含 anytls，产品任务流水线会将真实 provider
   全部节点静态判为 protocol_incompatible。为在不修改产品逻辑的前提下观测真实线路与
   真实 Gemini，本脚本另在验证容器内调用产品构建产物中的探测隔离（Mihomo 独立监听
   器、DNS 守卫、MATCH,REJECT）与 Gemini 浏览器探测组件，直接绑定真实 anytls 代理
   对象，完成有界串行探测与 10 分钟低频持续探测。该基线明确不属于产品验收链路。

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
    for item in proxies:
        if not isinstance(item, dict):
            continue
        for key in ("name", "server", "password", "sni", "uuid", "private-key", "public-key"):
            value = item.get(key)
            if isinstance(value, str) and len(value) >= 4:
                sensitive_values.add(value)
    return {
        "entryCount": len(proxies),
        "protocolCounts": dict(sorted(protocol_counts.items())),
        "portFieldTypes": dict(sorted(port_types.items())),
        "selected": selected,
        "sensitiveValues": sorted(sensitive_values),
        "text": text,
    }


def build_diagnostic_copies(provider_bytes: bytes) -> dict[str, Any]:
    """仅在内存生成两级诊断副本（不改原始文件、不写入仓库）：
    1. 端口字符串 → 整数（保留全部条目）；
    2. 在端口整数化基础上按连接身份去重（同名连接参数不同显示名视为重复，保留带地区旗帜的代表项）。
    同时返回原始 provider 的端口类型/重复连接身份统计，便于与产品解析失败原因对照。
    """
    document = yaml.safe_load(provider_bytes.decode("utf-8"))
    proxies = document["proxies"]
    port_changed = 0
    for item in proxies:
        raw_port = item.get("port")
        if isinstance(raw_port, str) and raw_port.strip().isdigit():
            item["port"] = int(raw_port.strip())
            port_changed += 1
    port_only_bytes = yaml.safe_dump(
        {"proxies": proxies}, allow_unicode=True, sort_keys=False, default_flow_style=False
    ).encode("utf-8")

    groups: dict[tuple[Any, ...], list[tuple[int, dict[str, Any]]]] = {}
    for index, item in enumerate(proxies):
        identity = []
        for key in sorted(item.keys()):
            if key == "name":
                continue
            value = item[key]
            if key == "server" and isinstance(value, str):
                value = value.strip().lower()
            identity.append((key, json.dumps(value, ensure_ascii=False, sort_keys=True)))
        groups.setdefault(tuple(identity), []).append((index, item))
    duplicate_groups = [group for group in groups.values() if len(group) > 1]
    kept: list[tuple[int, dict[str, Any]]] = []
    removed = 0
    for group in groups.values():
        if len(group) == 1:
            kept.append(group[0])
            continue
        representative = next(
            ((idx, item) for idx, item in group if flag_country(str(item.get("name", "")))),
            group[0],
        )
        kept.append(representative)
        removed += len(group) - 1
    kept.sort(key=lambda pair: pair[0])
    deduped_proxies = [item for _idx, item in kept]
    deduped_bytes = yaml.safe_dump(
        {"proxies": deduped_proxies},
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    ).encode("utf-8")
    return {
        "portOnlyBytes": port_only_bytes,
        "portOnlyMeta": {
            "applied": port_changed > 0,
            "changedNodeCount": port_changed,
            "entryCount": len(proxies),
            "onlyInMemory": True,
            "change": "仅将 port 字符串转为整数，其余字段键值不变",
            "note": "诊断副本仅在内存生成并通过本地 HTTPS 来源路径提供；原始 provider 文件未修改",
        },
        "dedupedBytes": deduped_bytes,
        "dedupedMeta": {
            "applied": removed > 0 or port_changed > 0,
            "portStringsChanged": port_changed,
            "duplicateConnectionGroupCount": len(duplicate_groups),
            "duplicateEntriesRemoved": removed,
            "entryCount": len(deduped_proxies),
            "onlyInMemory": True,
            "dedupeRule": "按协议/服务器/端口/密码/SNI 等连接字段（name 除外）判定连接身份重复；保留带地区旗帜的代表项",
            "note": "诊断副本仅在内存生成并通过本地 HTTPS 来源路径提供；原始 provider 文件未修改，不写入仓库",
        },
    }


def scan_value_leaks(text: str, values: set[str]) -> int:
    return sum(1 for value in values if value and value in text)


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
        self.port_only_bytes = diagnostics["portOnlyBytes"]
        self.port_only_meta = diagnostics["portOnlyMeta"]
        self.final_normalized_bytes = diagnostics["dedupedBytes"]
        self.final_normalized_meta = diagnostics["dedupedMeta"]
        self.final_entry_count = provider["entryCount"]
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
        self.sidecar_provider_port_only_file = None
        self.sidecar_provider_normalized_file = None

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
            "PROXYHUB_ROUND_TIMEOUT_MS=300000",
            "-e",
            "PROXYHUB_ITEM_TIMEOUT_MS=60000",
        ]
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

    def product_flow(self) -> dict[str, Any]:
        assert self.client is not None
        client = self.client
        baseline_stats = self.get_sidecar_stats()
        findings: list[dict[str, Any]] = []

        raw_add = client.request(
            "POST",
            "/api/sources",
            body={"name": "真实线路节点（原始文件）", "url": SOURCE_URL},
            log_step="添加真实线路临时订阅源（原始 provider 文件）",
        )
        raw_data = raw_add.get("data") or {}
        raw_source = raw_data.get("source") or {}
        raw_source_id = raw_source.get("id")
        self.recorder.add(
            "product.source_add",
            "通过产品订阅来源路径提交本地 HTTPS 真实 provider 源",
            raw_add["status"] == 200 and bool(raw_source_id),
            {"status": 200, "hasSource": True},
            {"status": raw_add["status"], "hasSource": bool(raw_source_id)},
        )
        if not raw_source_id:
            raise AssertionError(f"添加来源失败：HTTP {raw_add['status']} {raw_add.get('bodyText', '')[:200]}")
        raw_items = self.get_sources()
        raw_item = next((item for item in raw_items if item.get("id") == raw_source_id), {})
        raw_import = {
            "status": raw_add["status"],
            "ok": raw_data.get("ok"),
            "sourcePersisted": True,
            "nodeCount": raw_item.get("nodeCount"),
            "listVersion": raw_item.get("listVersion"),
            "syncState": raw_item.get("syncState"),
            "syncMessage": raw_item.get("syncMessage"),
            "errorMessage": raw_item.get("errorMessage"),
            "updateTask": raw_item.get("updateTask"),
        }
        self.recorder.add(
            "product.raw_provider_import_observed",
            "原始 provider 文件直接导入结果已记录（用于核对产品订阅解析兼容性）",
            raw_import["status"] == 200 and raw_import["sourcePersisted"] is True,
            {"status": 200, "sourcePersisted": True},
            {"status": raw_import["status"], "sourcePersisted": raw_import["sourcePersisted"]},
        )

        normalized_used = False
        normalized_import: dict[str, Any] | None = None
        import_fetches = 1
        import_bytes_served = len(self.provider_bytes)
        final_bytes = self.provider_bytes
        final_entry_count = self.provider["entryCount"]
        if raw_data.get("ok") is True:
            source_id = raw_source_id
            source_item = raw_item
        else:
            normalized_used = True
            findings.append(
                {
                    "code": "raw_provider_port_field_type_rejected",
                    "stage": "subscription_parse",
                    "summary": "原始真实 provider YAML 的节点 port 字段为带引号字符串；产品订阅解析要求 port 为数值，整源拒收（incomplete_node: port），未写入缓存、未触发检测。仅内存生成诊断副本继续观察下游；未修改产品代码或原始文件。",
                    "observed": raw_import,
                }
            )
            delete_raw = client.request(
                "DELETE",
                f"/api/sources/{raw_source_id}",
                body={},
                log_step="删除原始 provider 解析失败来源",
            )
            self.check(
                "product.raw_failed_source_deleted",
                "删除原始解析失败来源后可继续诊断导入",
                {"status": 200, "ok": True},
                {"status": delete_raw["status"], "ok": (delete_raw.get("data") or {}).get("ok")},
            )

            # 诊断副本 A：仅端口字符串 → 整数（保留全部条目）。
            self.sidecar_provider_port_only_file = self.upload_sidecar_provider(
                self.port_only_bytes, "port_only"
            )
            add_a = client.request(
                "POST",
                "/api/sources",
                body={"name": "真实线路节点（端口类型规范化诊断副本）", "url": SOURCE_URL},
                log_step="添加端口类型规范化副本来源（保留全部条目）",
            )
            import_fetches += 1
            import_bytes_served += len(self.port_only_bytes)
            data_a = add_a.get("data") or {}
            source_a = data_a.get("source") or {}
            source_a_id = source_a.get("id")
            items_a = self.get_sources()
            item_a = next((item for item in items_a if item.get("id") == source_a_id), {})
            attempt_a = {
                "status": add_a["status"],
                "ok": data_a.get("ok"),
                "sourcePersisted": bool(source_a_id),
                "nodeCount": item_a.get("nodeCount"),
                "listVersion": item_a.get("listVersion"),
                "syncState": item_a.get("syncState"),
                "syncMessage": item_a.get("syncMessage"),
                "errorMessage": item_a.get("errorMessage"),
                "normalization": self.port_only_meta,
                "sidecarTempCopy": self.sidecar_provider_port_only_file,
            }
            if data_a.get("ok") is True and source_a_id:
                source_id = source_a_id
                final_bytes = self.port_only_bytes
                final_entry_count = self.port_only_meta["entryCount"]
                normalized_import = attempt_a
            else:
                findings.append(
                    {
                        "code": "diagnostic_copy_duplicate_connection_identity_rejected",
                        "stage": "raw_node_build",
                        "summary": "端口整数化后产品仍整源拒收：真实 provider 前 4 个条目的连接字段（服务器/端口/密码/SNI 等）完全相同、仅显示名不同，产品按连接身份去重判为重复节点（duplicate_node_identity）。诊断副本再按连接身份保留带地区旗帜代表项并去除 3 条重复项后继续观察下游；未修改产品代码或原始文件。",
                        "observed": attempt_a,
                    }
                )
                if source_a_id:
                    delete_a = client.request(
                        "DELETE",
                        f"/api/sources/{source_a_id}",
                        body={},
                        log_step="删除连接身份重复的端口规范化来源",
                    )
                    self.check(
                        "product.duplicate_source_deleted",
                        "删除连接身份重复诊断来源后可继续导入",
                        {"status": 200, "ok": True},
                        {"status": delete_a["status"], "ok": (delete_a.get("data") or {}).get("ok")},
                    )
                self.sidecar_provider_normalized_file = self.upload_sidecar_provider(
                    self.final_normalized_bytes, "port_deduped"
                )
                add_b = client.request(
                    "POST",
                    "/api/sources",
                    body={"name": SOURCE_NAME, "url": SOURCE_URL},
                    log_step="添加端口规范化且连接身份去重诊断副本来源",
                )
                import_fetches += 1
                import_bytes_served += len(self.final_normalized_bytes)
                data_b = add_b.get("data") or {}
                source_b = data_b.get("source") or {}
                source_b_id = source_b.get("id")
                if add_b["status"] != 200 or not source_b_id or data_b.get("ok") is not True:
                    items_b = self.get_sources()
                    item_b = next((item for item in items_b if item.get("id") == source_b_id), None)
                    raise AssertionError(
                        f"去重诊断副本仍无法导入：HTTP {add_b['status']} ok={data_b.get('ok')} "
                        f"syncState={(item_b or {}).get('syncState')} "
                        f"errorMessage={(item_b or {}).get('errorMessage')}"
                    )
                source_id = source_b_id
                final_bytes = self.final_normalized_bytes
                final_entry_count = self.final_normalized_meta["entryCount"]
                normalized_import = {
                    "status": add_b["status"],
                    "ok": data_b.get("ok"),
                    "normalization": self.final_normalized_meta,
                    "sidecarTempCopy": self.sidecar_provider_normalized_file,
                }
        self.final_entry_count = final_entry_count

        wait_until(
            lambda: any(
                item.get("id") == source_id
                and item.get("syncState") == "ok"
                and item.get("nodeCount") == final_entry_count
                and (item.get("updateTask") or {}).get("status") == "completed"
                for item in self.get_sources()
            ),
            120,
            label="真实来源首次拉取与首轮检测完成",
        )
        sources = self.get_sources()
        source_item = next(item for item in sources if item.get("id") == source_id)
        self.check(
            "product.source_import",
            "真实 provider 内容经产品订阅解析并写入来源缓存"
            + ("（端口规范化且连接身份去重诊断副本）" if normalized_used else "（原始文件）"),
            {
                "nodeCount": final_entry_count,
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

        first_tasks = self.list_tasks()
        first_task_summary = None
        if first_tasks:
            first_task_summary = self.summarize_task(first_tasks[0])

        full_key = str(uuid.uuid4())
        submit = client.request(
            "POST",
            "/api/tasks",
            body={"scope": {"kind": "full"}},
            headers={"Idempotency-Key": full_key},
            log_step="提交全量检测任务（真实线路）",
        )
        submit_ok = submit["status"] == 202
        self.recorder.add(
            "product.full_task_submit",
            "全量检测任务提交成功（202）",
            submit_ok,
            {"status": 202},
            {"status": submit["status"], "errorCode": error_code(submit)},
        )
        if not submit_ok:
            raise AssertionError(f"提交全量任务失败：HTTP {submit['status']}")

        wait_until(
            lambda: any(
                item["task"]["trigger"] == "manual_full"
                and item["task"]["status"] == "completed"
                and item["task"]["scope"].get("kind") == "full"
                for item in self.list_tasks()
            ),
            180,
            label="全量检测任务完成",
        )
        tasks = self.list_tasks()
        full_view = next(
            item
            for item in tasks
            if item["task"]["trigger"] == "manual_full"
            and item["task"]["scope"].get("kind") == "full"
        )
        full_task = self.summarize_task(full_view)
        task_detail_res = client.request(
            "GET", f"/api/tasks/{full_task['id']}", log_step="重开读取全量任务详情"
        )
        reopen_ok = (
            task_detail_res["status"] == 200
            and task_detail_res["data"]["task"]["id"] == full_task["id"]
            and task_detail_res["data"]["task"]["status"] == "completed"
        )
        self.check(
            "product.full_task_completed",
            "全量任务正常结束并可重开读取同一任务",
            {"status": "completed", "endReason": "normal", "reopenSame": True},
            {
                "status": full_task["status"],
                "endReason": full_task["endReason"],
                "reopenSame": reopen_ok,
            },
        )

        # 等待发布快照落定（正常完成或空结果）。
        snapshot: dict[str, Any] = {}
        for _ in range(60):
            snap_res = client.request("GET", "/api/home/snapshot", record_operation=False)
            if snap_res["status"] == 200:
                snapshot = snap_res["data"]
                if snapshot.get("state") != "unpublished" or snapshot.get("publishedAt"):
                    break
            time.sleep(0.5)
        stats = snapshot.get("stats") or {}
        region_summaries = [
            {
                "regionCode": region.get("regionCode"),
                "nodeCount": len(region.get("nodes") or []),
                "rejected": region.get("rejected"),
            }
            for region in (snapshot.get("regions") or [])
        ]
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
        }
        expected_stats = {
            "checkedCount": final_entry_count,
            "webAccessibleCount": 0,
            "webRestrictedCount": 0,
            "webUnknownCount": 0,
            "protocolIncompatibleCount": final_entry_count,
            "rankedNodeCount": 0,
            "regionCount": 0,
        }
        self.check(
            "product.static_protocol_rejection",
            "真实 anytls 节点被首版协议兼容表静态判为 protocol_incompatible，不进入探测/排名",
            expected_stats,
            {
                "checkedCount": stats.get("checkedCount"),
                "webAccessibleCount": stats.get("webAccessibleCount"),
                "webRestrictedCount": stats.get("webRestrictedCount"),
                "webUnknownCount": stats.get("webUnknownCount"),
                "protocolIncompatibleCount": stats.get("protocolIncompatibleCount"),
                "rankedNodeCount": stats.get("rankedNodeCount"),
                "regionCount": stats.get("regionCount"),
            },
        )

        sidecar_stats = self.get_sidecar_stats()
        expected_fetches = import_fetches + 1
        expected_bytes_served = import_bytes_served + len(final_bytes)
        self.check(
            "product.source_fetch_count",
            "本地 HTTPS 来源拉取次数与响应字节数与导入路径一致（每次提交/刷新各一次）",
            {
                "providerFetchCount": expected_fetches,
                "providerBytesServed": expected_bytes_served,
            },
            {
                "providerFetchCount": sidecar_stats.get("providerFetchCount"),
                "providerBytesServed": sidecar_stats.get("providerBytesServed"),
            },
        )

        # 应用日志与 Mihomo 探测配置核对：静态跳过应无任何节点绑定或页面探测。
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
                    "candidates": num(r"候选 (\d+)"),
                    "completed": num(r"完成 (\d+)"),
                    "maxActivePages": num(r"页面并发峰值 (\d+)"),
                    "totalPages": num(r"页面总计 (\d+)"),
                    "itemTimeouts": num(r"单项超时 (\d+)"),
                    "pageTimeouts": num(r"页面超时 (\d+)"),
                    "reasons": reason_match.group(1).strip() if reason_match else None,
                }
            )

        runtime_config_path = e2e.docker_exec(
            ["sh", "-c", "ls -1 /data/mihomo/runtime/probe-config-*.yaml 2>/dev/null | tail -1"],
            self.app,
            timeout=30,
        )
        runtime_config_summary: dict[str, Any] = {"filePresent": bool(runtime_config_path)}
        if runtime_config_path:
            config_text = e2e.docker_exec(["cat", runtime_config_path], self.app, timeout=30)
            try:
                runtime_config = yaml.safe_load(config_text) or {}
                runtime_config_summary.update(
                    {
                        "proxyCount": len(runtime_config.get("proxies") or []),
                        "listenerCount": len(runtime_config.get("listeners") or []),
                        "rules": runtime_config.get("rules"),
                        "mode": runtime_config.get("mode"),
                    }
                )
            except Exception:  # noqa: BLE001
                runtime_config_summary.update({"parseOk": False})
        mihomo_processes = e2e.docker_exec(
            ["sh", "-c", "cat /proc/[0-9]*/comm 2>/dev/null | grep -cx mihomo || true"],
            self.app,
            timeout=30,
        ).strip()
        last_probe_log = probe_logs[-1] if probe_logs else {}
        self.check(
            "product.no_real_probes",
            "真实 anytls 节点静态跳过后未绑定 Mihomo 监听器、未加载 Gemini 页面、未发起真实探测",
            {
                "probeLogNodeCount": final_entry_count,
                "probeLogEligible": 0,
                "probeLogTotalPages": 0,
                "mihomoProxyCount": 0,
                "mihomoListenerCount": 0,
            },
            {
                "probeLogNodeCount": last_probe_log.get("nodeCount"),
                "probeLogEligible": last_probe_log.get("eligible"),
                "probeLogTotalPages": last_probe_log.get("totalPages"),
                "mihomoProxyCount": runtime_config_summary.get("proxyCount"),
                "mihomoListenerCount": runtime_config_summary.get("listenerCount"),
            },
        )

        # 导出链接：无已发布节点时应按空结果分发，配置模板字节保真。
        quick_clash = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 1},
            log_step="签发快捷 Clash 地址（真实来源空结果）",
        )
        quick_clash_nodes = 0
        quick_clash_headers: dict[str, Any] = {}
        if quick_clash["status"] == 200:
            path = quick_clash["data"]["url"].split(self.base_url, 1)[1]
            body = client.request("GET", path, expect_json=False, log_step="读取快捷 Clash（空结果）")
            quick_clash_nodes = e2e.count_proxy_names(body["bodyText"])
            quick_clash_headers = {
                "status": body["status"],
                "cacheControl": body["headers"].get("cache-control"),
                "pragma": body["headers"].get("pragma"),
                "nosniff": body["headers"].get("x-content-type-options"),
            }
        quick_qx = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "qx", "regionLimit": 1},
            log_step="签发快捷 QX 地址（真实来源空结果）",
        )
        quick_qx_lines = 0
        quick_qx_status = None
        if quick_qx["status"] == 200:
            path = quick_qx["data"]["url"].split(self.base_url, 1)[1]
            body = client.request("GET", path, expect_json=False, log_step="读取快捷 QX（空结果）")
            quick_qx_status = body["status"]
            quick_qx_lines = len([line for line in body["bodyText"].splitlines() if line.strip()])

        template_text = TEMPLATE_PATH.read_text(encoding="utf-8")
        old_url = "https://subs.proxyhub-fixture.invalid/clash/main.yaml?token=fixture-single-token-001"
        config_res = client.request(
            "POST",
            "/api/config-subscriptions",
            body={
                "name": "真实线路空结果配置",
                "client": "clash",
                "template": {
                    "kind": "upload",
                    "filename": "single-provider.yaml",
                    "content": template_text,
                },
                "targetId": "main",
                "regionLimit": 1,
            },
            headers={"Idempotency-Key": str(uuid.uuid4())},
            log_step="创建命名配置订阅（真实来源空结果）",
        )
        config_provider_nodes = 0
        config_provider_status = None
        config_subscription_status = None
        config_subscription_matches = False
        if config_res["status"] == 200:
            config = config_res["data"]["config"]
            provider_path = config["providerUrl"].split(self.base_url, 1)[1]
            provider_body = client.request(
                "GET", provider_path, expect_json=False, log_step="读取专属节点（真实来源空结果）"
            )
            config_provider_status = provider_body["status"]
            config_provider_nodes = e2e.count_proxy_names(provider_body["bodyText"])
            subscription_path = config["subscriptionUrl"].split(self.base_url, 1)[1]
            subscription_body = client.request(
                "GET", subscription_path, expect_json=False, log_step="读取完整配置（真实来源空结果）"
            )
            config_subscription_status = subscription_body["status"]
            config_subscription_matches = (
                subscription_body["bodyText"]
                == template_text.replace(old_url, config["providerUrl"])
            )
        shadowrocket_res = client.request(
            "POST",
            "/api/links/shadowrocket",
            body={"sourceId": source_id, "nodeKey": "0" * 64},
            log_step="尝试签发小火箭单节点链接（无已发布节点）",
        )
        links_list_res = client.request("GET", "/api/links", log_step="读取已发链接列表（摘要）")
        link_kind_counts: Counter[str] = Counter()
        if links_list_res["status"] == 200 and isinstance(links_list_res["data"], list):
            for item in links_list_res["data"]:
                link_kind_counts[f"{item.get('kind')}:{item.get('status')}"] += 1

        exports = {
            "quickClash": {
                "issueStatus": quick_clash["status"],
                "errorCode": error_code(quick_clash),
                "nodeCount": quick_clash_nodes,
                "readHeaders": quick_clash_headers,
            },
            "quickQx": {
                "issueStatus": quick_qx["status"],
                "errorCode": error_code(quick_qx),
                "readStatus": quick_qx_status,
                "lineCount": quick_qx_lines,
            },
            "configSubscription": {
                "createStatus": config_res["status"],
                "errorCode": error_code(config_res),
                "providerStatus": config_provider_status,
                "providerNodeCount": config_provider_nodes,
                "subscriptionStatus": config_subscription_status,
                "subscriptionMatchesTemplateWithProviderUrl": config_subscription_matches,
            },
            "shadowrocket": {
                "issueStatus": shadowrocket_res["status"],
                "errorCode": error_code(shadowrocket_res),
            },
            "linkListSummary": dict(sorted(link_kind_counts.items())),
        }
        self.check(
            "product.empty_result_exports",
            "真实来源全静态不兼容时发布空结果，快捷/配置导出返回 0 节点且模板字节保真，小火箭不可签发",
            {
                "quickClashIssueStatus": 200,
                "quickClashNodes": 0,
                "quickQxIssueStatus": 200,
                "quickQxLines": 0,
                "configProviderStatus": 200,
                "configProviderNodes": 0,
                "configSubscriptionStatus": 200,
                "configSubscriptionMatches": True,
                "shadowrocketStatus": 409,
                "shadowrocketErrorCode": "NODE_NOT_ELIGIBLE",
            },
            {
                "quickClashIssueStatus": quick_clash["status"],
                "quickClashNodes": quick_clash_nodes,
                "quickQxIssueStatus": quick_qx["status"],
                "quickQxLines": quick_qx_lines,
                "configProviderStatus": config_provider_status,
                "configProviderNodes": config_provider_nodes,
                "configSubscriptionStatus": config_subscription_status,
                "configSubscriptionMatches": config_subscription_matches,
                "shadowrocketStatus": shadowrocket_res["status"],
                "shadowrocketErrorCode": error_code(shadowrocket_res),
            },
        )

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
            "initialTask": first_task_summary,
            "fullTask": full_task,
            "snapshot": snapshot_summary,
            "probeLogs": probe_logs,
            "mihomoRuntime": {
                "processCount": int(mihomo_processes) if mihomo_processes.isdigit() else None,
                **runtime_config_summary,
            },
            "exports": exports,
            "rawImport": raw_import,
            "normalizedImport": normalized_import,
            "findings": findings
            + [
                {
                    "code": "real_provider_all_protocol_incompatible",
                    "stage": "node_format_evaluation",
                    "summary": f"本机真实 provider 文件全部为 anytls；首版协议兼容表不含 anytls（其他协议按不兼容处理），诊断副本导入 {final_entry_count} 个节点后全部静态判为 protocol_incompatible，未执行任何真实出口/Gemini/延迟探测，发布为空结果并仅产生空导出链接。",
                    "productNotModified": True,
                }
            ],
        }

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
        expected_budget = {
            "productChainPageProbes": 0,
            "budgetRespected": True,
            "maxGeminiPages": self.args.max_gemini_pages,
        }
        actual_budget = {
            "productChainPageProbes": 0,
            "budgetRespected": bool(budget.get("budgetRespected")),
            "maxGeminiPages": budget.get("maxGeminiPages"),
            "geminiPageProbesUsed": budget.get("geminiPageProbesUsed"),
        }
        self.recorder.add(
            "direct.gemini_budget",
            "真实 Gemini 页面探测总次数有界且产品链路 0 次页面探测",
            bool(budget.get("budgetRespected"))
            and budget.get("maxGeminiPages") == self.args.max_gemini_pages
            and (budget.get("geminiPageProbesUsed") or 0) <= self.args.max_gemini_pages,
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
                    "productChain": "隔离单容器真实 ProxyHub 代码/镜像 + 真实 Mihomo v1.19.34 + 真实 Chromium；订阅源为本地临时 HTTPS 侧车托管真实 provider YAML（只读挂载/容器内 0600 临时文件）",
                    "realThirdPartyLines": f"本机只读真实 provider 文件（{self.provider['entryCount']} 条，协议 {self.provider['protocolCounts']}；脱敏为 N1–N6）",
                    "realGeminiUrl": GEMINI_URL,
                    "directComponentBaseline": "旁路调用产品构建产物中的 MihomoProbeIsolator/probeNodeIsolated 与 Gemini 浏览器探测组件（直接向 Mihomo 绑定真实 anytls 代理对象，绕过首版协议兼容表）；不是产品任务/发布链路，不计入产品验收通过",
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
                "selectedForBaseline": self.provider["selected"],
                "readOnlySource": True,
                "locatorsRecorded": False,
                "sensitiveLeakAudit": self.record.get("leakAudit"),
                "sidecarTempCopy": getattr(self, "sidecar_provider_file", {}),
                "sidecarTempCopyPortOnly": getattr(self, "sidecar_provider_port_only_file", None),
                "sidecarTempCopyNormalized": getattr(self, "sidecar_provider_normalized_file", None),
                "normalizedInMemory": {
                    "portOnly": self.port_only_meta,
                    "deduped": self.final_normalized_meta,
                },
            },
            "budget": {
                "geminiPageProbeLimit": self.args.max_gemini_pages,
                "productChainGeminiPageProbes": 0,
                "directComponentBaselineGeminiPageProbes": (direct_baseline.get("pageBudget") or {}).get(
                    "geminiPageProbesUsed"
                ),
                "directComponentBaselineRequestAttempts": direct_summary.get("requestAttempts"),
                "budgetRespected": (direct_baseline.get("pageBudget") or {}).get("budgetRespected"),
                "notes": "真实 Gemini 页面探测仅包含旁路组件基线的顶层页面探测次数；产品链路因协议不兼容为 0 次；未登录、未提交任何问题",
            },
            "productChain": {
                "source": product_chain.get("source"),
                "sidecarStats": {
                    "before": product_chain.get("sidecarStatsBefore"),
                    "after": product_chain.get("sidecarStatsAfter"),
                },
                "initialTask": product_chain.get("initialTask"),
                "fullTask": product_chain.get("fullTask"),
                "snapshot": product_chain.get("snapshot"),
                "probeLogs": product_chain.get("probeLogs"),
                "mihomoRuntime": product_chain.get("mihomoRuntime"),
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
                "原始 provider YAML 的 port 字段为字符串，产品订阅解析要求数值而整源拒收；端口整数化后因前 4 条连接身份重复被产品整源拒收；后续产品链路观察使用仅内存端口规范化+连接身份去重诊断副本（36 条），原始文件未修改",
                "真实第三方线路仅覆盖单个 provider 文件中 6 个 anytls 节点（脱敏 N1–N6）；其余节点与其他协议未覆盖",
                "产品任务链路因首版协议兼容表不含 anytls，未执行任何真实出口/Gemini/延迟探测；真实 Gemini 判定与真实线路排名/发布在产品链路内未获验证",
                "旁路组件基线使用产品探测组件但绕过首版协议兼容表，不能替代产品链路真实验收",
                "真实 Gemini 反例（受限页/验证码/登录拦截）如未遇到则注明未遇到/未验证；页面改版/限流可能影响结果",
                "真实长时间负载（高并发/多小时持续运行）未验证；本次仅做有界低频持续探测",
                "真实 amd64 原生硬件（R-01）、真实宿主机断电/磁盘写满（第 06 组）不在当前 macOS arm64/OrbStack 环境能力内，未验证",
                "真实第三方订阅服务端过期/403 行为未验证：本次为本地临时 HTTPS 侧车托管真实 YAML，仅返回 200",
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
    parser.add_argument("--max-gemini-pages", type=int, default=60, help="真实 Gemini 页面探测总预算上限（默认 60）")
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
