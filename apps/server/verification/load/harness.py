"""ProxyHub PH27 压测公共工具（仅使用 Python 标准库与 Docker CLI）。

提供：
- 测试 CA / 服务器证书生成；
- 受控 HTTPS 管理/订阅客户端（严格校验证书链）；
- 受控网络 sidecar 与应用容器生命周期；
- 2,000 / 200 候选（规模夹具同一生成规则）的节点行为、订阅 YAML 与场景文件生成；
- 探针日志统计解析与环境信息采集。
"""
from __future__ import annotations

import base64
import datetime as dt
import gzip
import hashlib
import http.client
import json
import os
import platform
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[3]
FIXTURES_DIR = REPO_ROOT / "fixtures"
LOAD_DIR = HERE
ADMIN_SCRIPT = REPO_ROOT / "docker" / "admin-password.sh"
TEMPLATE_PATH = FIXTURES_DIR / "templates" / "clash" / "single-provider.yaml"

HOSTNAMES = [
    "hub.mock.test",
    "sources.mock.test",
    "geoip.mock.test",
    "egress.mock.test",
    "gemini.mock.test",
    "latency.mock.test",
    "node.mock.test",
]
INTERNAL_HTTPS_PORT = 8443
INTERNAL_CONTROL_PORT = 18080
ADMIN_PASSWORD = "ph27-load-password-1"

REGION_LABELS = {"JP": "东京", "SG": "狮城", "US": "西雅图", "DE": "法兰克福"}
REGIONS = ["JP", "SG", "US", "DE"]


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def uuid_str() -> str:
    return str(uuid.uuid4())


def run_cmd(
    args: list[str],
    *,
    input_text: str | None = None,
    timeout: float = 120.0,
    check: bool = True,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        args,
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
        env=env,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"命令失败（exit={proc.returncode}）：{' '.join(args)}\n"
            f"stdout:\n{proc.stdout[-2000:]}\nstderr:\n{proc.stderr[-2000:]}"
        )
    return proc


def docker_exec(container: str, cmd: list[str], timeout: float = 60.0) -> str:
    return run_cmd(["docker", "exec", container, *cmd], timeout=timeout).stdout.strip()


def wait_until(predicate: Any, timeout: float, interval: float = 0.2, label: str = "条件") -> None:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
            last_error = None
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(interval)
    if last_error is not None:
        raise RuntimeError(f"等待{label}超时：{last_error}")
    raise RuntimeError(f"等待{label}超时")


def redact_path(raw: str) -> str:
    result = re.sub(r"(/sub/[A-Za-z0-9_-]+/)[^/?#]*", r"\1[REDACTED]", raw)
    result = re.sub(r"([?&](?:token|key|secret|password)=)[^&#\s]*", r"\1[REDACTED]", result, flags=re.I)
    return result


def write_certificates(cert_dir: Path) -> None:
    cert_dir.mkdir(parents=True, exist_ok=True)
    san = ",".join(f"DNS:{name}" for name in HOSTNAMES)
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
    run_cmd(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(cert_dir / "ca.key"), "-out", str(cert_dir / "ca.crt"),
            "-days", "3", "-subj", "/CN=ProxyHub PH27 Load Test CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign",
            "-addext", "subjectKeyIdentifier=hash",
            "-addext", "authorityKeyIdentifier=keyid:always",
        ],
        timeout=60,
    )
    run_cmd(
        [
            "openssl", "req", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(cert_dir / "server.key"), "-out", str(cert_dir / "server.csr"),
            "-subj", "/CN=hub.mock.test",
        ],
        timeout=60,
    )
    run_cmd(
        [
            "openssl", "x509", "-req", "-in", str(cert_dir / "server.csr"),
            "-CA", str(cert_dir / "ca.crt"), "-CAkey", str(cert_dir / "ca.key"),
            "-CAcreateserial", "-out", str(cert_dir / "server.crt"),
            "-days", "3", "-extfile", str(ext_path),
        ],
        timeout=60,
    )
    os.chmod(cert_dir, 0o755)
    for name in ("ca.crt", "ca.key", "server.crt", "server.key", "server.csr"):
        os.chmod(cert_dir / name, 0o644)


def count_proxy_names(yaml_text: str) -> int:
    return sum(1 for line in yaml_text.splitlines() if line.strip().startswith("- name:"))


class LoadClient:
    """使用测试 CA 严格校验证书的 HTTPS 客户端（SNI/主机名 = hub.mock.test）。"""

    def __init__(self, host: str, host_port: int, ca_cert: Path) -> None:
        self.host = host
        self.host_port = host_port
        self.base_url = f"https://{host}:{host_port}"
        self.context = ssl.create_default_context(cafile=str(ca_cert))
        self.cookie: str | None = None
        self.operation_log: list[dict[str, Any]] = []

    def request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        headers: dict[str, str] | None = None,
        expect_json: bool = True,
        log_step: str | None = None,
        record_operation: bool = True,
        timeout: float = 120.0,
    ) -> dict[str, Any]:
        started = time.monotonic()
        request_headers = {"Accept": "application/json", "Connection": "close"}
        if method not in ("GET", "HEAD", "OPTIONS"):
            request_headers["Origin"] = self.base_url
        payload: bytes | None = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            request_headers["Content-Type"] = "application/json"
        if headers:
            request_headers.update(headers)
        if self.cookie and "Cookie" not in request_headers:
            request_headers["Cookie"] = self.cookie

        class _Conn(http.client.HTTPConnection):
            def __init__(inner_self, host: str, port: int, context: ssl.SSLContext) -> None:
                super().__init__(host, port, timeout=timeout)
                inner_self._context = context

            def connect(inner_self) -> None:
                raw = socket.create_connection(("127.0.0.1", inner_self.port), inner_self.timeout)
                inner_self.sock = inner_self._context.wrap_socket(raw, server_hostname=inner_self.host)

        conn = _Conn(self.host, self.host_port, self.context)
        try:
            conn.request(method, path, body=payload, headers=request_headers)
            response = conn.getresponse()
            raw_body = response.read()
            status = response.status
            header_map = {key.lower(): value for key, value in response.getheaders()}
            set_cookie = response.getheader("Set-Cookie")
        finally:
            conn.close()
        duration_ms = round((time.monotonic() - started) * 1000, 1)
        data: Any = None
        text = raw_body.decode("utf-8", "replace")
        if expect_json and raw_body:
            try:
                parsed = json.loads(text)
                data = parsed.get("data") if isinstance(parsed, dict) and "data" in parsed else parsed
            except json.JSONDecodeError:
                data = None
        if record_operation and (log_step or not path.startswith("/assets/")):
            entry: dict[str, Any] = {
                "at": utc_now(),
                "step": log_step or "",
                "method": method,
                "path": redact_path(path),
                "status": status,
                "durationMs": duration_ms,
            }
            if status >= 400:
                try:
                    parsed_error = json.loads(text).get("error")
                    if isinstance(parsed_error, dict):
                        entry["errorCode"] = parsed_error.get("code")
                        entry["errorMessage"] = str(parsed_error.get("message", ""))[:200]
                except Exception:  # noqa: BLE001
                    pass
            self.operation_log.append(entry)
        return {
            "status": status,
            "headers": header_map,
            "bodyBytes": raw_body,
            "bodyText": text,
            "data": data,
            "setCookie": set_cookie,
            "durationMs": duration_ms,
        }

    def login(self, password: str = ADMIN_PASSWORD) -> dict[str, Any]:
        response = self.request(
            "POST",
            "/api/sessions",
            body={"password": password, "remember": False},
            headers={"Origin": self.base_url},
            log_step="管理员登录",
        )
        if response["status"] != 200:
            raise AssertionError(f"登录失败：HTTP {response['status']} {response['bodyText'][:300]}")
        raw_cookie = response["setCookie"]
        if not raw_cookie:
            raise AssertionError("登录响应缺少 Set-Cookie")
        self.cookie = raw_cookie.split(";", 1)[0]
        return response


class MockSidecar:
    """受控网络 sidecar：受控订阅源/GeoIP/反向代理 + N 个 Shadowsocks 节点。"""

    def __init__(
        self,
        *,
        name: str,
        network: str,
        platform_name: str,
        image: str,
        cert_dir: Path,
        scenario_dir: Path,
    ) -> None:
        self.name = name
        self.https_host_port: int = 0
        self.control_host_port: int = 0
        self.ip: str = ""
        aliases: list[str] = []
        for hostname in HOSTNAMES:
            aliases.extend(["--network-alias", hostname])
        args = [
            "docker", "run", "-d", "--name", name, "--platform", platform_name,
            "--network", network, *aliases,
            "-p", f"127.0.0.1::{INTERNAL_HTTPS_PORT}",
            "-p", f"127.0.0.1::{INTERNAL_CONTROL_PORT}",
            "-v", f"{cert_dir}:/test-certs:ro",
            "-v", f"{FIXTURES_DIR}:/fixtures:ro",
            "-v", f"{scenario_dir}:/scenario:ro",
            "-v", f"{LOAD_DIR}:/test:ro",
            "-e", "MOCK_FIXTURE_DIR=/fixtures",
            "-e", "MOCK_SCENARIO_FILE=/scenario/scenario.json",
            "--entrypoint", "node", image, "/test/mock-load-network.mjs",
        ]
        run_cmd(args, timeout=60)
        wait_until(self._port_mapped, 20, label="受控网络端口映射")
        https_out = run_cmd(["docker", "port", name, f"{INTERNAL_HTTPS_PORT}/tcp"]).stdout.strip()
        control_out = run_cmd(["docker", "port", name, f"{INTERNAL_CONTROL_PORT}/tcp"]).stdout.strip()
        self.https_host_port = int(https_out.rsplit(":", 1)[1])
        self.control_host_port = int(control_out.rsplit(":", 1)[1])
        wait_until(self.health, 30, label="受控网络控制接口就绪")
        self.ip = docker_exec(name, ["sh", "-c", "hostname -I | awk '{print $1}'"])
        if not self.ip:
            self.ip = run_cmd(
                ["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name]
            ).stdout.strip()

    def _control(self, method: str, path: str, body: Any = None) -> dict[str, Any]:
        conn = http.client.HTTPConnection("127.0.0.1", self.control_host_port, timeout=30)
        try:
            payload = None if body is None else json.dumps(body).encode("utf-8")
            headers = {"Connection": "close"}
            if payload is not None:
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=payload, headers=headers)
            res = conn.getresponse()
            raw = res.read()
            if res.status >= 400:
                raise RuntimeError(f"mock 控制接口失败：{method} {path} -> {res.status} {raw[:200]!r}")
            return json.loads(raw.decode("utf-8")) if raw else {}
        finally:
            conn.close()

    def _port_mapped(self) -> bool:
        proc = run_cmd(["docker", "port", self.name, f"{INTERNAL_CONTROL_PORT}/tcp"], check=False, timeout=10)
        return proc.returncode == 0 and ":" in proc.stdout.strip()

    def health(self) -> bool:
        try:
            data = self._control("GET", "/health")
            return data.get("status") == "ok"
        except Exception:  # noqa: BLE001
            return False

    def stats(self) -> dict[str, Any]:
        return self._control("GET", "/stats")

    def reset_counters(self) -> None:
        self._control("POST", "/reset-counters", {})

    def set_mode(self, name: str) -> dict[str, Any]:
        return self._control("POST", "/mode", {"name": name})

    def set_source_mode(self, path: str, mode: str) -> dict[str, Any]:
        return self._control("POST", "/source-mode", {"path": path, "mode": mode})

    def logs(self) -> str:
        proc = run_cmd(["docker", "logs", self.name], timeout=30, check=False)
        return proc.stdout + proc.stderr

    def remove(self) -> None:
        run_cmd(["docker", "rm", "-f", self.name], check=False, timeout=30)


class AppContainer:
    """ProxyHub 应用容器（单容器：Node 应用 + Mihomo + Chromium）。"""

    def __init__(
        self,
        *,
        name: str,
        network: str,
        platform_name: str,
        image: str,
        cert_dir: Path,
        sidecar_ip: str,
        base_url: str,
        volume: str,
        memory_limit: str | None = "1g",
        extra_env: dict[str, str] | None = None,
        scenario_dir: Path | None = None,
    ) -> None:
        self.name = name
        self.volume = volume
        self.base_url = base_url
        self.client = LoadClient("hub.mock.test", 0, cert_dir / "ca.crt")
        # 先从反向代理宿主端口取得客户端连接参数
        self.client = LoadClient("hub.mock.test", int(base_url.rsplit(":", 1)[1]), cert_dir / "ca.crt")
        run_cmd(["docker", "volume", "create", volume], timeout=30)
        env = {
            "PROXYHUB_PUBLIC_BASE_URL": base_url,
            "PROXYHUB_ISOLATED_TEST_MODE": "1",
            "PROXYHUB_TEST_ALLOWED_ADDRESSES": sidecar_ip,
            "PROXYHUB_TEST_IGNORE_CERT_ERRORS": "1",
            "NODE_EXTRA_CA_CERTS": "/test-certs/ca.crt",
            "SSL_CERT_FILE": "/test-certs/ca.crt",
            "PROXYHUB_EGRESS_URL": "https://egress.mock.test/ip",
            "PROXYHUB_LATENCY_URL": "http://latency.mock.test/generate_204",
            "PROXYHUB_GEMINI_URL": "https://gemini.mock.test/",
            "PROXYHUB_GEOIP_URL_TEMPLATE": f"https://geoip.mock.test:{INTERNAL_HTTPS_PORT}/geoip/{{ip}}",
            "PROXYHUB_EGRESS_REQUIRE_PROBE_ID": "1",
        }
        if extra_env:
            env.update(extra_env)
        args = [
            "docker", "run", "-d", "--name", name, "--platform", platform_name,
            "--network", network, "--network-alias", "proxyhub-app",
            "--mount", f"source={volume},target=/data",
            "-v", f"{cert_dir}:/test-certs:ro",
            "-v", f"{LOAD_DIR}:/test:ro",
        ]
        if scenario_dir is not None:
            args.extend(["-v", f"{scenario_dir}:/scenario:ro"])
        if memory_limit and memory_limit != "none":
            args.extend(["--memory", memory_limit, "--memory-swap", memory_limit])
        for key, value in env.items():
            args.extend(["-e", f"{key}={value}"])
        args.append(image)
        started = time.monotonic()
        run_cmd(args, timeout=60)
        wait_until(self.is_healthy, 30, label="应用健康检查就绪")
        self.startup_ms = round((time.monotonic() - started) * 1000, 1)

    def is_healthy(self) -> bool:
        try:
            response = self.client.request("GET", "/api/health", record_operation=False, timeout=5)
            return response["status"] == 200
        except Exception:  # noqa: BLE001
            return False

    def init_admin(self, password: str = ADMIN_PASSWORD) -> None:
        env = {**os.environ, "PROXYHUB_CONTAINER": self.name}
        proc = run_cmd(
            ["sh", str(ADMIN_SCRIPT), "init"],
            input_text=f"{password}\n{password}\n",
            env=env,
            timeout=60,
            check=False,
        )
        if proc.returncode != 0 or "管理密码已初始化" not in proc.stdout:
            raise AssertionError(f"初始化管理员失败：{proc.stdout}\n{proc.stderr}")
        if password in proc.stdout or password in proc.stderr:
            raise AssertionError("初始化管理员输出泄露密码")
        self.client.login(password)

    def exec(self, cmd: list[str], timeout: float = 60.0) -> str:
        return docker_exec(self.name, cmd, timeout=timeout)

    def logs(self) -> str:
        proc = run_cmd(["docker", "logs", self.name], timeout=30, check=False)
        return proc.stdout

    def memory_peak_bytes(self) -> int | None:
        try:
            return int(self.exec(["cat", "/sys/fs/cgroup/memory.peak"]))
        except Exception:  # noqa: BLE001
            return None

    def memory_current_bytes(self) -> int | None:
        try:
            return int(self.exec(["cat", "/sys/fs/cgroup/memory.current"]))
        except Exception:  # noqa: BLE001
            return None

    def oom_killed(self) -> int | None:
        try:
            text = self.exec(["cat", "/sys/fs/cgroup/memory.events"])
            for line in text.splitlines():
                if line.startswith("oom_kill "):
                    return int(line.split()[1])
        except Exception:  # noqa: BLE001
            return None
        return None

    def inspect(self) -> dict[str, Any]:
        raw = run_cmd(["docker", "inspect", self.name], timeout=30, check=False)
        if raw.returncode != 0:
            return {}
        info = json.loads(raw.stdout)[0]
        state = info.get("State", {})
        host = info.get("HostConfig", {})
        return {
            "status": state.get("Status"),
            "running": state.get("Running"),
            "oomKilled": state.get("OOMKilled"),
            "exitCode": state.get("ExitCode"),
            "memoryBytes": host.get("Memory"),
            "memorySwapBytes": host.get("MemorySwap"),
            "nanoCpus": host.get("NanoCpus"),
        }

    def stop(self) -> None:
        run_cmd(["docker", "stop", "-t", "10", self.name], check=False, timeout=30)

    def remove(self) -> None:
        run_cmd(["docker", "rm", "-f", self.name], check=False, timeout=30)

    def remove_volume(self) -> None:
        run_cmd(["docker", "volume", "rm", "-f", self.volume], check=False, timeout=30)


# ---------------------------------------------------------------------------
# 规模数据：与 fixtures/tools/build_fixtures.py 的 generate_scale_nodes 同规则
# ---------------------------------------------------------------------------


def generate_scale_nodes(count: int) -> list[dict[str, Any]]:
    """生成与规模夹具同分布的候选：200/2000 分别为 1/10 与完整规模。

    分布（每 20 个候选）：accessible 12、restricted 4、unknown 2、duplicate 1、latency-failed 1；
    在生成器循环中 rem=16/17 落在 JP/SG，rem=18 落在 US（重复出口），rem=19 落在 DE（延迟失败）。
    """
    nodes: list[dict[str, Any]] = []
    ranked_by_region: dict[str, list[dict[str, Any]]] = {region: [] for region in REGIONS}
    for i in range(count):
        region = REGIONS[i % 4]
        rem = i % 20
        ip = f"198.18.{(i + 1) // 256}.{(i + 1) % 256}"
        node: dict[str, Any] = {
            "id": f"scale-{i + 1:05d}",
            "name": f"规模节点 {i + 1:05d}",
            "port": 31000 + i,
            "password": f"fixture-ss-scale-{i + 1:05d}-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": ip,
            "region": region.lower(),
            "latencyMs": 30 + (i % 50) * 3,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        }
        if rem <= 11:
            node["latencyMs"] = 30 + (i % 50) * 3
            ranked_by_region[region].append(node)
        elif rem <= 15:
            node["web"] = "restricted"
            node["pageFixture"] = "pages/restricted.html"
            node["latencyMs"] = 90
        elif rem <= 17:
            node["web"] = "unknown"
            # 规模基线保留 unknown 计数；受控页面选用快速验证码页以限制整轮耗时，
            # 30 秒页面超时由独立场景验证。
            node["pageFixture"] = "pages/captcha.html"
            node["latencyMs"] = 100
        elif rem == 18:
            target = ranked_by_region[region][len(ranked_by_region[region]) // 2]
            node["exitIp"] = target["exitIp"]
            node["latencyMs"] = int(target["latencyMs"]) + 400 + i
            # 与夹具生成器一致：重复出口节点不进入后续重复项的目标候选池。
        else:
            node["latencyFail"] = True
            node["latencyMs"] = 100
        nodes.append(node)
    return nodes


def expected_round_counts(count: int) -> dict[str, Any]:
    accessible = count * 14 // 20
    return {
        "checked": count,
        "accessible": accessible,
        "restricted": count // 5,
        "unknown": count // 10,
        "duplicateExit": count // 20,
        "latencyFailed": count // 20,
        "rankedExits": accessible - count // 10,
        "selectedAtLimit5": 20 if count >= 200 else 0,
        "selectedAtLimit10": 40 if count >= 200 else 0,
    }


def subscription_yaml(nodes: list[dict[str, Any]]) -> str:
    lines = ["# ProxyHub PH27 合成压测订阅（全部虚构，不访问真实第三方）", "proxies:"]
    for node in nodes:
        lines.append(f"- name: {node['name']}")
        lines.append("  type: ss")
        lines.append("  server: node.mock.test")
        lines.append(f"  port: {node['port']}")
        lines.append("  cipher: aes-128-gcm")
        lines.append(f"  password: {node['password']}")
    return "\n".join(lines) + "\n"


def scenario_node(node: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": node["id"],
        "name": node["name"],
        "port": node["port"],
        "password": node["password"],
        "cipher": node["cipher"],
        "exitIp": node["exitIp"],
        "region": node["region"],
        "latencyMs": node["latencyMs"],
        "latencyFail": node.get("latencyFail", False),
        "web": node["web"],
        "pageFixture": node["pageFixture"],
        "pageDelayMs": node.get("pageDelayMs", 0),
        "pageStatus": node.get("pageStatus", 200),
    }


def parse_probe_log(log_text: str, task_id: str) -> dict[str, int] | None:
    prefix = f"[probe] 任务 {task_id} 采样完成："
    for line in log_text.splitlines():
        index = line.find(prefix)
        if index < 0:
            continue
        text = line[index:]
        patterns = [
            ("samples", r"节点 (\d+) 个"),
            ("webAccessible", r"可访问 (\d+)"),
            ("webRestricted", r"受限 (\d+)"),
            ("webUnknown", r"无法确认 (\d+)"),
            ("rankedEligible", r"合格 (\d+)"),
            ("jobCount", r"候选 (\d+)"),
            ("completedJobs", r"完成 (\d+)"),
            ("maxActiveJobsObserved", r"活跃峰值 (\d+)"),
            ("maxActivePagesObserved", r"页面并发峰值 (\d+)"),
            ("maxActivePerNodeObserved", r"单节点页面峰值 (\d+)"),
            ("maxQueuedWaitersObserved", r"页面排队峰值 (\d+)"),
            ("browserTotalAcquired", r"页面总计 (\d+)"),
            ("itemTimeouts", r"单项超时 (\d+)"),
            ("pageTimeouts", r"页面超时 (\d+)"),
            ("droppedStaleResults", r"丢弃迟到 (\d+)"),
            ("retryCount", r"复测 (\d+)"),
            ("retryAccessibleCount", r"复测可访问 (\d+)"),
            ("maxQueueWaitMs", r"最长排队 (\d+) ms"),
        ]
        result: dict[str, Any] = {}
        for key, pattern in patterns:
            match = re.search(pattern, text)
            if match:
                result[key] = int(match.group(1))
        reason_match = re.search(r"原因 (.+)$", text)
        if reason_match:
            result["unknownReasons"] = reason_match.group(1).strip()
        return result
    return None


def page_request_summary(stats: dict[str, Any]) -> dict[str, Any]:
    by_node: dict[str, int] = stats.get("geminiDocumentRequestsByNode", {})
    egress_by_node: dict[str, int] = stats.get("egressRequestsByNode", {})
    latency_by_node: dict[str, int] = stats.get("latencyRequestsByNode", {})
    doc_values = list(by_node.values())
    return {
        "geminiDocumentRequests": stats.get("geminiDocumentRequests", 0),
        "geminiRequestsIncludingAssets": stats.get("geminiRequests", 0),
        "candidateNodesWithPageRequest": len(by_node),
        "repeatedPageRequests": sum(max(0, value - 1) for value in doc_values),
        "maxPageRequestsPerNode": max(doc_values) if doc_values else 0,
        "pageRequestDistribution": {
            str(key): doc_values.count(key) for key in sorted(set(doc_values))
        },
        "egressRequests": stats.get("egressRequests", 0),
        "latencyRequests": stats.get("latencyRequests", 0),
        "geoipRequests": stats.get("geoipRequests", 0),
        "ssConnectionsTotal": stats.get("ssConnectionsTotal", 0),
        "sourceFetches": stats.get("sourceFetches", {}),
        "egressRequestsPerNodeDistribution": _distribution(egress_by_node),
        "latencyRequestsPerNodeDistribution": _distribution(latency_by_node),
        "geminiMaxActiveObserved": stats.get("geminiMaxActiveObserved", 0),
    }


def _distribution(mapping: dict[str, int]) -> dict[str, int]:
    values = list(mapping.values())
    return {str(key): values.count(key) for key in sorted(set(values))}


def collect_host_info() -> dict[str, Any]:
    docker_version = run_cmd(
        ["docker", "version", "--format", "{{.Client.Version}}|{{.Server.Version}}|{{.Server.Arch}}"],
        check=False,
    ).stdout.strip()
    parts = docker_version.split("|")
    info = run_cmd(["docker", "info", "--format", "{{json .}}"], check=False)
    docker_info: dict[str, Any] = {}
    if info.returncode == 0:
        try:
            raw = json.loads(info.stdout)
            docker_info = {
                "driver": raw.get("Driver"),
                "cgroupVersion": raw.get("CgroupVersion"),
                "cgroupDriver": raw.get("CgroupDriver"),
                "operatingSystem": raw.get("OperatingSystem"),
                "architecture": raw.get("Architecture"),
                "nCPU": raw.get("NCPU"),
                "memTotal": raw.get("MemTotal"),
                "kernels": raw.get("KernelVersion"),
            }
        except Exception:  # noqa: BLE001
            docker_info = {}
    uname = run_cmd(["uname", "-a"], check=False).stdout.strip()
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "pythonVersion": platform.python_version(),
        "hostUname": uname,
        "dockerClientVersion": parts[0] if len(parts) > 0 else None,
        "dockerServerVersion": parts[1] if len(parts) > 1 else None,
        "dockerEngineArch": parts[2] if len(parts) > 2 else None,
        "dockerInfo": docker_info,
    }


def image_info(image: str) -> dict[str, Any]:
    raw = run_cmd(["docker", "image", "inspect", image], timeout=30, check=False)
    if raw.returncode != 0:
        return {"tag": image, "missing": True}
    info = json.loads(raw.stdout)[0]
    config = info.get("Config", {}) or {}
    return {
        "tag": image,
        "id": info.get("Id"),
        "sizeBytes": info.get("Size"),
        "sizeMiB": round((info.get("Size") or 0) / (1024 * 1024), 1),
        "architecture": info.get("Architecture"),
        "os": info.get("Os"),
        "exposedPorts": sorted((config.get("ExposedPorts") or {}).keys()),
        "entrypoint": config.get("Entrypoint"),
        "cmd": config.get("Cmd"),
        "createdAt": info.get("Created"),
    }


def build_image(platform_name: str, image: str) -> dict[str, Any]:
    started = time.monotonic()
    proc = run_cmd(
        [
            "docker", "buildx", "build", "--load", "--platform", platform_name,
            "-f", str(REPO_ROOT / "docker" / "Dockerfile"), "-t", image, str(REPO_ROOT),
        ],
        timeout=900,
    )
    return {
        "command": f"docker buildx build --load --platform {platform_name} -f docker/Dockerfile -t {image} .",
        "durationSeconds": round(time.monotonic() - started, 1),
        "exitCode": proc.returncode,
        "logTail": "\n".join(proc.stdout.splitlines()[-5:]),
    }


def create_network(name: str) -> None:
    run_cmd(["docker", "network", "create", name], timeout=30)


def remove_network(name: str) -> None:
    run_cmd(["docker", "network", "rm", name], check=False, timeout=30)


def build_matrix_scenario(scenario_dir: Path, nodes: list[dict[str, Any]]) -> dict[str, Any]:
    """构建 matrix 场景：bootstrap 单节点 + 200/2000 列表，共用同一组节点行为。"""
    sources_dir = scenario_dir / "sources"
    sources_dir.mkdir(parents=True, exist_ok=True)
    (sources_dir / "bootstrap.yaml").write_text(subscription_yaml(nodes[:1]), encoding="utf-8")
    (sources_dir / "full-200.yaml").write_text(subscription_yaml(nodes[:200]), encoding="utf-8")
    (sources_dir / "full-2000.yaml").write_text(subscription_yaml(nodes[:2000]), encoding="utf-8")
    files = {
        "/s-a.yaml": {
            "default": "bootstrap",
            "modes": {
                "bootstrap": {"file": "sources/bootstrap.yaml"},
                "full-200": {"file": "sources/full-200.yaml"},
                "full-2000": {"file": "sources/full-2000.yaml"},
            },
        }
    }
    return {
        "nodes": [scenario_node(node) for node in nodes],
        "sources": files,
        "initialSourceModes": {"/s-a.yaml": "bootstrap"},
        "modes": {},
    }


def write_scenario(scenario_dir: Path, scenario: dict[str, Any]) -> None:
    scenario_dir.mkdir(parents=True, exist_ok=True)
    (scenario_dir / "scenario.json").write_text(
        json.dumps(scenario, ensure_ascii=False), encoding="utf-8"
    )


def fault_files(scenario_dir: Path, fault_nodes: list[dict[str, Any]]) -> dict[str, Any]:
    """生成故障注入场景文件：慢源、坏压缩、条目/体积超限、损坏 YAML。"""
    sources_dir = scenario_dir / "sources"
    faults_dir = scenario_dir / "faults"
    sources_dir.mkdir(parents=True, exist_ok=True)
    faults_dir.mkdir(parents=True, exist_ok=True)
    normal_yaml = subscription_yaml(fault_nodes)
    (sources_dir / "fault-normal.yaml").write_text(normal_yaml, encoding="utf-8")

    # 5,001 条目（默认 maxEntries=5000 超限整源拒收）；全部为虚构条目。
    over_lines = ["proxies:"]
    for i in range(5001):
        over_lines.extend(
            [
                f"- name: 超限条目 {i + 1:05d}",
                "  type: ss",
                "  server: node.mock.test",
                f"  port: {41000 + (i % 20000)}",
                "  cipher: aes-128-gcm",
                f"  password: fixture-ss-oversize-{i + 1:05d}-not-real",
            ]
        )
    (faults_dir / "entries-over.yaml").write_text("\n".join(over_lines) + "\n", encoding="utf-8")

    # 原始下载体积 > 4 MiB（default maxDownloadBytes）。
    filler = "a" * (4 * 1024 * 1024 + 4096)
    (faults_dir / "bytes-over.yaml").write_text(
        "proxies:\n" + normal_yaml.split("\n", 1)[1] + f"# {filler}\n", encoding="utf-8"
    )

    # 解压后 > 8 MiB（default maxDecompressedBytes），压缩体本身很小。
    decompressed = "proxies:\n" + normal_yaml.split("\n", 1)[1] + f"# {'b' * (8 * 1024 * 1024 + 4096)}\n"
    (faults_dir / "decompressed-over.yaml.gz").write_bytes(gzip.compress(decompressed.encode("utf-8"), mtime=0))

    # 损坏压缩体直接复用仓库夹具。
    shutil.copyfile(FIXTURES_DIR / "sources" / "responses" / "bad-gzip.bin", faults_dir / "bad-gzip.bin")

    # 结构损坏 YAML（缺少 proxies / 语法错误）。
    (faults_dir / "corrupt.yaml").write_text("proxies: [unterminated\n  ::::\n", encoding="utf-8")

    # 源 A 固定正常列表（fault_nodes 的前半）；源 B 使用后半节点并注入故障模式。
    source_a = fault_nodes[: len(fault_nodes) // 2]
    source_b = fault_nodes[len(fault_nodes) // 2 :]
    (sources_dir / "fault-a.yaml").write_text(subscription_yaml(source_a), encoding="utf-8")
    (sources_dir / "fault-b.yaml").write_text(subscription_yaml(source_b), encoding="utf-8")

    return {
        "sources": {
            "/s-a.yaml": {"default": "normal", "modes": {"normal": {"file": "sources/fault-a.yaml"}}},
            "/s-b.yaml": {
                "default": "normal",
                "modes": {
                    "normal": {"file": "sources/fault-b.yaml"},
                    "slow": {"file": "sources/fault-b.yaml", "delayMs": 35000},
                    "bad-gzip": {"file": "faults/bad-gzip.bin", "encoding": "gzip"},
                    "entries-over": {"file": "faults/entries-over.yaml"},
                    "bytes-over": {"file": "faults/bytes-over.yaml"},
                    "decompressed-over": {"file": "faults/decompressed-over.yaml.gz", "encoding": "gzip"},
                    "corrupt": {"file": "faults/corrupt.yaml"},
                },
            },
        },
        "initialSourceModes": {"/s-a.yaml": "normal", "/s-b.yaml": "normal"},
    }


def make_fault_nodes() -> list[dict[str, Any]]:
    """6 个正常节点用于故障注入：3 个 JP、3 个 US，全部可访问、出口互不重复。"""
    nodes: list[dict[str, Any]] = []
    for i in range(6):
        region = "JP" if i < 3 else "US"
        nodes.append(
            {
                "id": f"fault-{i + 1:05d}",
                "name": f"故障测试节点 {i + 1:05d}",
                "port": 31000 + i,
                "password": f"fixture-ss-fault-{i + 1:05d}-not-real",
                "cipher": "aes-128-gcm",
                "exitIp": f"198.18.10.{i + 1}",
                "region": region.lower(),
                "latencyMs": 40 + i * 10,
                "latencyFail": False,
                "web": "accessible",
                "pageFixture": "pages/accessible.html",
            }
        )
    return nodes


def build_early_scenario(scenario_dir: Path, nodes: list[dict[str, Any]]) -> dict[str, Any]:
    """早到通过/中断场景：节点 0 早到通过，节点 1/2 为旧版发布节点，其余 1,997 个页面延迟 35 秒。

    phase1（bootstrap）只返回 old-keep 与 old-lose 两个节点，快速建立旧版；
    phase2 返回全部 2,000 节点并覆盖行为：old-keep 页面延迟、old-lose 明确受限、
    其余非早到节点出口延迟；early-normal 返回全部 2,000 节点，仅 early 快速通过。
    """
    sources_dir = scenario_dir / "sources"
    sources_dir.mkdir(parents=True, exist_ok=True)
    early_nodes = [
        {
            "id": "early-pass",
            "name": "早到通过节点",
            "port": 31000,
            "password": "fixture-ss-early-pass-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.20.1",
            "region": "jp",
            "latencyMs": 30,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        },
        {
            "id": "old-keep",
            "name": "旧版保留节点",
            "port": 31001,
            "password": "fixture-ss-old-keep-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.20.2",
            "region": "jp",
            "latencyMs": 40,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        },
        {
            "id": "old-lose",
            "name": "旧版落选节点",
            "port": 31002,
            "password": "fixture-ss-old-lose-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.20.3",
            "region": "sg",
            "latencyMs": 50,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        },
    ]
    rest: list[dict[str, Any]] = []
    for i in range(3, len(nodes)):
        rest.append(
            {
                "id": nodes[i]["id"],
                "name": f"延迟节点 {i + 1:05d}",
                "port": 31000 + i,
                "password": nodes[i]["password"],
                "cipher": "aes-128-gcm",
                "exitIp": nodes[i]["exitIp"],
                "region": nodes[i]["region"],
                "latencyMs": 100,
                "latencyFail": False,
                "web": "accessible",
                "pageFixture": "pages/accessible.html",
            }
        )
    all_nodes = early_nodes + rest
    (sources_dir / "phase1.yaml").write_text(
        subscription_yaml([early_nodes[1], early_nodes[2]]), encoding="utf-8"
    )
    ordered_phase2 = [early_nodes[0], early_nodes[1], early_nodes[2], *rest]
    (sources_dir / "phase2.yaml").write_text(subscription_yaml(ordered_phase2), encoding="utf-8")

    # 节点行为覆盖：其余节点在出口查询阶段延迟，使出口超时发生在页面步骤之前，
    # 避免慢页面占满浏览器并发槽而拖慢或饿死早到/落选节点的页面探测。
    others_delay = {node["id"]: {"exitDelayMs": 3000} for node in ordered_phase2[1:]}
    early_normal_overrides = dict(others_delay)
    interrupted_overrides = {
        **others_delay,
        "old-keep": {"exitDelayMs": 3000},
        "old-lose": {
            "exitDelayMs": 0,
            "web": "restricted",
            "pageFixture": "pages/restricted.html",
        },
    }
    return {
        "nodes": [scenario_node(node) for node in all_nodes],
        "sources": {
            "/s-a.yaml": {
                "default": "phase1",
                "modes": {
                    "phase1": {"file": "sources/phase1.yaml"},
                    "phase2": {"file": "sources/phase2.yaml"},
                },
            }
        },
        "initialSourceModes": {"/s-a.yaml": "phase1"},
        "modes": {
            "phase1": {"nodeOverrides": {}, "sourceModes": {"/s-a.yaml": "phase1"}},
            "phase2": {
                "nodeOverrides": interrupted_overrides,
                "sourceModes": {"/s-a.yaml": "phase2"},
            },
            "early-normal": {
                "nodeOverrides": early_normal_overrides,
                "sourceModes": {"/s-a.yaml": "phase2"},
            },
        },
    }
