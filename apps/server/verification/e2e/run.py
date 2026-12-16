#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""ProxyHub PH23 首轮联调端到端验证（隔离单容器 + 受控网络）。

- 构建并启动真实应用镜像（Node 应用 + Mihomo + 无头 Chromium）；
- 使用独立的受控网络容器提供：受控 HTTPS 订阅源、可信 HTTPS 反向代理、
  按节点区分的 Shadowsocks 出口、出口 GeoIP 与 Gemini 访问页面；
- 在空数据卷上初始化管理员，通过真实浏览器页面（Playwright）添加两份受控订阅，
  跟踪拉取、缓存、逐节点检测、去重排名与首版发布；
- 在同一轮结果上核对快捷地址、命名配置与专属节点刷新、小火箭链接与二维码、
  复制/订阅读取不新增探测、反向代理与应用日志不含令牌、敏感响应不缓存、
  仅暴露应用服务端口；
- 输出脱敏操作记录与验证记录 JSON（默认同目录 record.json）。

输出记录明确标注：模拟环境/受控出口，不包含真实第三方线路或真实 Gemini 页面证据。
只有引用本记录时，真实线路、真实设备与长时间压测需另行在获准环境验证。
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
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
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[3]
DOCKERFILE = REPO_ROOT / "docker" / "Dockerfile"
TEMPLATE_PATH = REPO_ROOT / "fixtures" / "templates" / "clash" / "single-provider.yaml"
FIXTURES_DIR = REPO_ROOT / "fixtures"
UI_FLOW = HERE / "ui-flow.mjs"
MOCK_NETWORK = HERE / "mock-network.mjs"
ADMIN_SCRIPT = REPO_ROOT / "docker" / "admin-password.sh"

ADMIN_PASSWORD = "ph23-e2e-password-1"
INTERNAL_HTTPS_PORT = 8443
CONTROL_PORT = 18080
HOSTNAMES = [
    "hub.mock.test",
    "sources.mock.test",
    "geoip.mock.test",
    "egress.mock.test",
    "gemini.mock.test",
    "latency.mock.test",
    "node.mock.test",
]
SOURCE_A = {"name": "主线路", "url": f"https://sources.mock.test:{INTERNAL_HTTPS_PORT}/sub-a.yaml"}
SOURCE_B = {"name": "备用线路", "url": f"https://sources.mock.test:{INTERNAL_HTTPS_PORT}/sub-b.yaml"}

TOKEN_PATTERN = re.compile(r"/sub/[A-Za-z0-9_-]+/([A-Za-z0-9_-]{20,})")


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def redact_path(raw: str) -> str:
    result = re.sub(r"(/sub/[A-Za-z0-9_-]+/)[^/?#]*", r"\1[REDACTED]", raw)
    result = re.sub(r"([?&](?:token|key|secret|password)=)[^&#\s]*", r"\1[REDACTED]", result, flags=re.I)
    return result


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
            f"命令失败（exit={proc.returncode}）：{' '.join(args)}\nstdout:\n{proc.stdout[-2000:]}\nstderr:\n{proc.stderr[-2000:]}"
        )
    return proc


def docker_exec(cmd: list[str], container: str, timeout: float = 60.0) -> str:
    proc = run_cmd(["docker", "exec", container, *cmd], timeout=timeout)
    return proc.stdout.strip()


class CheckRecorder:
    def __init__(self) -> None:
        self.checks: list[dict[str, Any]] = []

    def add(self, check_id: str, name: str, passed: bool, expected: Any, actual: Any) -> None:
        self.checks.append(
            {
                "id": check_id,
                "name": name,
                "passed": bool(passed),
                "expected": expected,
                "actual": actual,
            }
        )
        mark = "PASS" if passed else "FAIL"
        print(f"[{mark}] {check_id} {name}")

    def run(self, check_id: str, name: str, expected: Any, fn: Any) -> Any:
        try:
            actual = fn()
        except Exception as exc:  # noqa: BLE001
            self.add(check_id, name, False, expected, f"异常：{exc}")
            raise
        self.add(check_id, name, actual == expected, expected, actual)
        if actual != expected:
            raise AssertionError(f"{check_id} 失败：期望 {expected!r}，实际 {actual!r}")
        return actual

    @property
    def all_passed(self) -> bool:
        return all(item["passed"] for item in self.checks)


class TrustedHttpsClient:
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
                super().__init__(host, port, timeout=60)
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
        }

    def login(self, password: str) -> dict[str, Any]:
        response = self.request(
            "POST",
            "/api/sessions",
            body={"password": password, "remember": False},
            headers={"Origin": self.base_url},
            log_step="管理员登录",
        )
        if response["status"] != 200:
            raise AssertionError(f"登录失败：HTTP {response['status']} {response['bodyText'][:200]}")
        raw_cookie = response["setCookie"]
        if not raw_cookie:
            raise AssertionError("登录响应缺少 Set-Cookie")
        self.cookie = raw_cookie.split(";", 1)[0]
        return response


def uuid_str() -> str:
    return str(uuid.uuid4())


def count_proxy_names(yaml_text: str) -> int:
    return sum(1 for line in yaml_text.splitlines() if line.strip().startswith("- name:"))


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
            "/CN=ProxyHub PH23 E2E Test CA",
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
    run_cmd(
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
            "/CN=hub.mock.test",
        ],
        timeout=60,
    )
    run_cmd(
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


def wait_until(predicate: Any, timeout: float, interval: float = 0.25, label: str = "条件") -> None:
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


def get_mock_stats(sidecar: str) -> dict[str, Any]:
    output = docker_exec(
        [
            "node",
            "-e",
            "fetch('http://127.0.0.1:18080/stats').then(r=>r.text()).then(t=>process.stdout.write(t))",
        ],
        sidecar,
    )
    return json.loads(output)


class E2ERunner:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.recorder = CheckRecorder()
        self.root = Path(tempfile.mkdtemp(prefix="proxyhub-ph23-e2e-"))
        self.cert_dir = self.root / "certs"
        self.network = f"ph23-e2e-net-{os.getpid()}"
        self.sidecar = f"ph23-e2e-mock-{os.getpid()}"
        self.app = f"ph23-e2e-app-{os.getpid()}"
        self.volume = f"ph23-e2e-vol-{os.getpid()}"
        self.image = args.image or f"proxyhub/app:e2e-{os.getpid()}"
        self.started_at = utc_now()
        self.started_monotonic = time.monotonic()
        self.sidecar_ip = ""
        self.host_proxy_port = 0
        self.base_url = ""
        self.client: TrustedHttpsClient | None = None
        self.record: dict[str, Any] = {}
        self.cleanup_containers: list[str] = []
        self.extra_volumes: list[str] = []
        self.image_built = False

    def cleanup(self) -> None:
        for name in [self.app, self.sidecar, *self.cleanup_containers]:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
        for volume in [self.volume, *self.extra_volumes]:
            subprocess.run(["docker", "volume", "rm", "-f", volume], capture_output=True, check=False)
        subprocess.run(["docker", "network", "rm", self.network], capture_output=True, check=False)
        if self.args.remove_image and self.image_built:
            subprocess.run(["docker", "image", "rm", "-f", self.image], capture_output=True, check=False)
        shutil.rmtree(self.root, ignore_errors=True)

    def build_image(self) -> dict[str, Any]:
        inspect = subprocess.run(
            ["docker", "image", "inspect", self.image],
            capture_output=True,
            text=True,
            check=False,
        )
        if self.args.no_build:
            if inspect.returncode != 0:
                raise RuntimeError(f"未找到本地镜像 {self.image}（使用了 --no-build）")
            return {"built": False, "buildSeconds": 0.0}
        started = time.monotonic()
        print(f"[e2e] 构建镜像 {self.image}（{self.args.platform}）…")
        proc = run_cmd(
            [
                "docker",
                "buildx",
                "build",
                "--load",
                "--platform",
                self.args.platform,
                "-f",
                str(DOCKERFILE),
                "-t",
                self.image,
                str(REPO_ROOT),
            ],
            timeout=1800,
        )
        self.image_built = True
        return {"built": True, "buildSeconds": round(time.monotonic() - started, 1), "stdoutTail": proc.stdout[-300:]}

    def inspect_image(self) -> dict[str, Any]:
        proc = run_cmd(["docker", "image", "inspect", self.image], timeout=30)
        info = json.loads(proc.stdout)[0]
        config = info.get("Config", {})
        return {
            "tag": self.image,
            "id": info.get("Id"),
            "sizeBytes": info.get("Size"),
            "sizeMiB": round((info.get("Size") or 0) / (1024 * 1024), 1),
            "architecture": info.get("Architecture"),
            "os": info.get("Os"),
            "user": config.get("User"),
            "exposedPorts": sorted((config.get("ExposedPorts") or {}).keys()),
            "labels": config.get("Labels") or {},
            "entrypoint": config.get("Entrypoint"),
            "cmd": config.get("Cmd"),
            "env": [entry for entry in (config.get("Env") or []) if "SECRET" not in entry.upper()],
        }

    def setup_containers(self) -> None:
        write_certificates(self.cert_dir)
        run_cmd(["docker", "network", "create", self.network], timeout=30)
        run_cmd(["docker", "volume", "create", self.volume], timeout=30)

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
            f"{FIXTURES_DIR}:/fixtures:ro",
            "-v",
            f"{HERE}:/test:ro",
            "-e",
            "MOCK_FIXTURE_DIR=/fixtures",
            "--entrypoint",
            "node",
            self.image,
            "/test/mock-network.mjs",
        ]
        run_cmd(sidecar_cmd, timeout=60)
        self.cleanup_containers.append(self.sidecar)
        wait_until(
            lambda: docker_exec(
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
            label="受控网络控制接口就绪",
        )
        self.sidecar_ip = docker_exec(
            ["sh", "-c", "hostname -I | awk '{print $1}'"], self.sidecar
        ).strip()
        if not self.sidecar_ip:
            self.sidecar_ip = run_cmd(
                [
                    "docker",
                    "inspect",
                    "-f",
                    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                    self.sidecar,
                ]
            ).stdout.strip()
        port_out = run_cmd(["docker", "port", self.sidecar, f"{INTERNAL_HTTPS_PORT}/tcp"]).stdout.strip()
        self.host_proxy_port = int(port_out.rsplit(":", 1)[1])
        self.base_url = f"https://hub.mock.test:{self.host_proxy_port}"

        app_env = [
            "-e",
            f"PROXYHUB_PUBLIC_BASE_URL={self.base_url}",
            "-e",
            "PROXYHUB_ISOLATED_TEST_MODE=1",
            "-e",
            f"PROXYHUB_TEST_ALLOWED_ADDRESSES={self.sidecar_ip}",
            "-e",
            "PROXYHUB_TEST_IGNORE_CERT_ERRORS=1",
            "-e",
            "NODE_EXTRA_CA_CERTS=/test-certs/ca.crt",
            "-e",
            "SSL_CERT_FILE=/test-certs/ca.crt",
            "-e",
            "PROXYHUB_EGRESS_URL=https://egress.mock.test/ip",
            "-e",
            "PROXYHUB_LATENCY_URL=http://latency.mock.test/generate_204",
            "-e",
            "PROXYHUB_GEMINI_URL=https://gemini.mock.test/",
            "-e",
            f"PROXYHUB_GEOIP_URL_TEMPLATE=https://geoip.mock.test:{INTERNAL_HTTPS_PORT}/geoip/{{ip}}",
            "-e",
            "PROXYHUB_EGRESS_REQUIRE_PROBE_ID=1",
            "-e",
            "PROXYHUB_PAGE_TIMEOUT_MS=15000",
            "-e",
            "PROXYHUB_ROUND_TIMEOUT_MS=120000",
            "-e",
            "PROXYHUB_ITEM_TIMEOUT_MS=20000",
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
            *app_env,
            self.image,
        ]
        run_cmd(app_cmd, timeout=60)
        self.cleanup_containers.append(self.app)
        self.client = TrustedHttpsClient("hub.mock.test", self.host_proxy_port, self.cert_dir / "ca.crt")
        wait_until(
            lambda: self.client.request("GET", "/api/health", expect_json=True, record_operation=False)["status"] == 200,
            30,
            label="应用健康检查就绪",
        )

    def init_admin(self) -> None:
        assert self.client is not None
        before = self.client.request("GET", "/api/session", log_step="初始化前会话状态")
        self.recorder.run(
            "admin.uninitialized",
            "空数据卷初始状态为未初始化",
            {"state": "uninitialized"},
            lambda: before["data"],
        )
        env = {**os.environ, "PROXYHUB_CONTAINER": self.app}
        proc = run_cmd(
            ["sh", str(ADMIN_SCRIPT), "init"],
            input_text=f"{ADMIN_PASSWORD}\n{ADMIN_PASSWORD}\n",
            env=env,
            timeout=60,
            check=False,
        )
        checks_passed = proc.returncode == 0 and "管理密码已初始化" in proc.stdout
        self.recorder.add(
            "admin.init",
            "宿主机 Docker 交互入口初始化管理员密码（输出不含密码）",
            checks_passed and ADMIN_PASSWORD not in proc.stdout and ADMIN_PASSWORD not in proc.stderr,
            {"exit": 0, "containsMessage": True, "leaksPassword": False},
            {
                "exit": proc.returncode,
                "containsMessage": "管理密码已初始化" in proc.stdout,
                "leaksPassword": ADMIN_PASSWORD in proc.stdout or ADMIN_PASSWORD in proc.stderr,
            },
        )
        if not checks_passed:
            raise AssertionError(f"初始化管理员失败：{proc.stderr}")
        after = self.client.request("GET", "/api/session", log_step="初始化后会话状态")
        self.recorder.run(
            "admin.anonymous_after_init",
            "初始化后会话状态为未登录",
            {"state": "anonymous"},
            lambda: {"state": after["data"].get("state")},
        )

    def run_ui_flow(self) -> dict[str, Any]:
        env = {
            **os.environ,
            "E2E_BASE_URL": self.base_url,
            "E2E_PASSWORD": ADMIN_PASSWORD,
            "E2E_SOURCE_A_NAME": SOURCE_A["name"],
            "E2E_SOURCE_A_URL": SOURCE_A["url"],
            "E2E_SOURCE_B_NAME": SOURCE_B["name"],
            "E2E_SOURCE_B_URL": SOURCE_B["url"],
        }
        started = time.monotonic()
        proc = run_cmd(["node", str(UI_FLOW)], env=env, timeout=180, check=False)
        elapsed = round(time.monotonic() - started, 1)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        payload: dict[str, Any] = {}
        for line in reversed(lines):
            if line.lstrip().startswith("{"):
                try:
                    payload = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
        passed = proc.returncode == 0 and payload.get("ok") is True
        self.recorder.add(
            "ui.full_flow",
            "真实页面完成登录、添加两份订阅、关闭重开进度、全量检测、排名与上限、快捷复制、小火箭二维码",
            passed,
            True,
            {"ok": payload.get("ok"), "steps": len(payload.get("steps", [])), "durationSeconds": elapsed},
        )
        if not passed:
            raise AssertionError(f"页面流程失败：{proc.stdout[-1000:]}\n{proc.stderr[-1000:]}")
        return payload

    def verify_sources_tasks_and_snapshot(self) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
        assert self.client is not None
        client = self.client
        login = client.login(ADMIN_PASSWORD)
        self.recorder.run(
            "auth.login",
            "管理员密码登录成功并签发会话 Cookie",
            "authenticated",
            lambda: login["data"].get("state"),
        )

        sources_res = client.request("GET", "/api/sources", log_step="读取来源列表")
        sources = sources_res["data"]
        self.recorder.run(
            "sources.count",
            "页面上添加的两份订阅已持久化",
            [SOURCE_A["name"], SOURCE_B["name"]],
            lambda: [item["name"] for item in sources],
        )
        self.recorder.run(
            "sources.cache_counts",
            "来源缓存节点数与清单版本正确（首次保存后经全量刷新）",
            {SOURCE_A["name"]: {"nodeCount": 3, "listVersion": 2}, SOURCE_B["name"]: {"nodeCount": 2, "listVersion": 2}},
            lambda: {
                item["name"]: {"nodeCount": item["nodeCount"], "listVersion": item["listVersion"]}
                for item in sources
            },
        )
        self.recorder.run(
            "sources.sync_and_task",
            "来源同步状态为已同步且最近单源任务已完成",
            True,
            lambda: all(
                item["syncState"] == "ok"
                and item["updateTask"] is not None
                and item["updateTask"]["status"] == "completed"
                and item["updateTask"]["outcome"] == "updated"
                for item in sources
            ),
        )

        tasks_res = client.request("GET", "/api/tasks", log_step="读取任务列表")
        tasks = tasks_res["data"]["tasks"]
        task_summaries = [
            {
                "id": view["task"]["id"],
                "trigger": view["task"]["trigger"],
                "scope": view["task"]["scope"],
                "status": view["task"]["status"],
                "endReason": view["task"]["endReason"],
                "requestedAt": view["task"]["requestedAt"],
                "startedAt": view["task"]["startedAt"],
                "finishedAt": view["task"]["finishedAt"],
                "sourceSnapshots": view["task"]["sourceSnapshots"],
                "requestCount": len(view["requests"]),
            }
            for view in tasks
        ]
        self.recorder.run(
            "tasks.full_round",
            "全量任务范围、状态、结束原因与来源清单版本可核对",
            {"status": "completed", "endReason": "normal", "scope": {"kind": "full"}, "snapshotCount": 2, "versions": [2, 2]},
            lambda: next(
                (
                    {
                        "status": task["status"],
                        "endReason": task["endReason"],
                        "scope": task["scope"],
                        "snapshotCount": len(task["sourceSnapshots"]),
                        "versions": sorted(snapshot["listVersion"] for snapshot in task["sourceSnapshots"]),
                    }
                    for task in task_summaries
                    if task["trigger"] == "manual_full"
                ),
                {},
            ),
        )
        self.recorder.run(
            "tasks.time_fields",
            "任务记录包含请求、开始与完成时间",
            True,
            lambda: all(
                isinstance(task["requestedAt"], str)
                and isinstance(task["startedAt"], str)
                and isinstance(task["finishedAt"], str)
                and task["requestedAt"] <= task["startedAt"] <= task["finishedAt"]
                for task in task_summaries
            ),
        )
        full_task = next(task for task in task_summaries if task["trigger"] == "manual_full")
        task_detail = client.request("GET", f"/api/tasks/{full_task['id']}", log_step="重开查询全量任务")
        self.recorder.run(
            "tasks.reopen_same",
            "关闭重开后任务接口返回同一任务与状态",
            {"id": full_task["id"], "status": "completed"},
            lambda: {"id": task_detail["data"]["task"]["id"], "status": task_detail["data"]["task"]["status"]},
        )
        for source in sources:
            detail = client.request(
                "GET",
                f"/api/sources/{source['id']}/update-task",
                log_step="重开查询来源最近任务",
            )
            expected_id = source["updateTask"]["id"]
            self.recorder.run(
                f"tasks.source_reopen.{source['name']}",
                f"来源「{source['name']}」重开后可读取同一最近任务",
                {"id": expected_id, "status": "completed"},
                lambda detail=detail, expected_id=expected_id: {
                    "id": detail["data"]["id"] if detail["data"] else None,
                    "status": detail["data"]["status"] if detail["data"] else None,
                },
            )

        snapshot_res = client.request("GET", "/api/home/snapshot", log_step="读取首页快照")
        snapshot = snapshot_res["data"]
        expected_stats = {
            "checkedCount": 5,
            "webAccessibleCount": 4,
            "webRestrictedCount": 1,
            "webUnknownCount": 0,
            "unlocatedCount": 0,
            "egressUnverifiableCount": 0,
            "egressChangedCount": 0,
            "latencyFailedCount": 0,
            "conversionErrorCount": 0,
            "protocolIncompatibleCount": 0,
            "duplicateEgressCount": 1,
            "rankedNodeCount": 3,
            "regionCount": 2,
        }
        self.recorder.run(
            "home.state_and_stats",
            "全量检测统计：5 检测、4 可访问、1 受限、3 排名出口、1 出口重复",
            {"state": "published", "limit": 10, "scope": {"kind": "full"}, "stats": expected_stats},
            lambda: {
                "state": snapshot["state"],
                "limit": snapshot["limit"],
                "scope": snapshot["scope"],
                "stats": snapshot["stats"],
            },
        )
        jp = next(region for region in snapshot["regions"] if region["regionCode"] == "jp")
        sg = next(region for region in snapshot["regions"] if region["regionCode"] == "sg")
        self.recorder.run(
            "home.ranking",
            "按出口去重与延迟排名：JP 为 B 共享→A 大阪，SG 为 B 新加坡",
            {
                "jp": ["B 共享", "A 大阪"],
                "sg": ["B 新加坡"],
                "jpRejected": {"restricted": 1, "duplicate": 1},
            },
            lambda: {
                "jp": [node["name"] for node in jp["nodes"]],
                "sg": [node["name"] for node in sg["nodes"]],
                "jpRejected": {"restricted": jp["rejected"]["restricted"], "duplicate": jp["rejected"]["duplicate"]},
            },
        )
        return snapshot, sources_res["data"], task_summaries

    def verify_probe_evidence(self) -> dict[str, Any]:
        stats = get_mock_stats(self.sidecar)
        self.recorder.run(
            "probe.source_fetches",
            "每份订阅在添加与全量刷新时各拉取一次（共 2 次/源）",
            {"/sub-a.yaml": 2, "/sub-b.yaml": 2},
            lambda: stats["sourceFetches"],
        )
        self.recorder.run(
            "probe.node_isolation_counts",
            "每个候选节点均经独立节点通道完成出口前后观测、页面与延迟探测",
            True,
            lambda: all(
                stats["ssConnections"].get(port, 0) >= 8
                and stats["egressRequests"].get(port, 0) >= 4
                and stats["geminiRequests"].get(port, 0) >= 2
                and stats["latencyRequests"].get(port, 0) >= 2
                for port in ("24001", "24002", "24003", "24004", "24005")
            ),
        )
        return stats

    def verify_quick_links_and_no_new_probes(self, baseline_stats: dict[str, Any]) -> dict[str, Any]:
        assert self.client is not None
        client = self.client
        baseline_tasks = client.request("GET", "/api/tasks", log_step="读取任务基线")["data"]["tasks"]
        quick1 = client.request(
            "POST", "/api/links/quick", body={"client": "clash", "regionLimit": 1}, log_step="签发快捷 Clash 地址（上限 1）"
        )
        if quick1["status"] != 200:
            raise AssertionError(f"快捷地址签发失败：HTTP {quick1['status']} {quick1['bodyText'][:300]}")
        self.recorder.run(
            "links.quick.issue",
            "快捷 Clash 地址使用可信 HTTPS 基址且按上限绑定",
            True,
            lambda: quick1["data"]["url"].startswith(f"{self.base_url}/sub/clash/")
            and quick1["data"]["link"]["regionLimit"] == 1,
        )
        url1 = quick1["data"]["url"]
        body1 = client.request("GET", url1.split(self.base_url, 1)[1], expect_json=False, log_step="读取快捷 Clash（上限 1）")
        self.recorder.run(
            "links.quick.content_limit1",
            "快捷地址上限 1 返回 JP/SG 各 1 个（共 2 个）且敏感响应禁止缓存",
            {"count": 2, "cacheControl": "no-store", "pragma": "no-cache", "nosniff": "nosniff"},
            lambda: {
                "count": count_proxy_names(body1["bodyText"]),
                "cacheControl": body1["headers"].get("cache-control"),
                "pragma": body1["headers"].get("pragma"),
                "nosniff": body1["headers"].get("x-content-type-options"),
            },
        )
        self.recorder.run(
            "links.quick.diff_only_selected_url",
            "快捷 Clash 输出包含本地上限内节点且不含受限节点",
            True,
            lambda: "B 共享" in body1["bodyText"]
            and "B 新加坡" in body1["bodyText"]
            and "A 受限" not in body1["bodyText"],
        )
        quick5 = client.request(
            "POST", "/api/links/quick", body={"client": "clash", "regionLimit": 5}, log_step="签发快捷 Clash 地址（上限 5）"
        )
        body5 = client.request("GET", quick5["data"]["url"].split(self.base_url, 1)[1], expect_json=False)
        self.recorder.run(
            "links.quick.content_limit5",
            "快捷地址上限 5 返回全部 3 个合格出口",
            3,
            lambda: count_proxy_names(body5["bodyText"]),
        )
        quick1_again = client.request(
            "POST", "/api/links/quick", body={"client": "clash", "regionLimit": 1}, log_step="再次签发快捷 Clash（上限 1）"
        )
        self.recorder.run(
            "links.quick.reuse",
            "相同客户端与上限重复复制复用原地址与短编号（1→5→1）",
            {"url": url1, "shortId": quick1["data"]["link"]["shortId"], "reused": True},
            lambda: {
                "url": quick1_again["data"]["url"],
                "shortId": quick1_again["data"]["link"]["shortId"],
                "reused": quick1_again["data"]["reused"],
            },
        )
        quick10 = client.request(
            "POST", "/api/links/quick", body={"client": "clash"}, log_step="签发快捷 Clash 地址（使用首页上限 10）"
        )
        body10 = client.request("GET", quick10["data"]["url"].split(self.base_url, 1)[1], expect_json=False)
        self.recorder.run(
            "links.quick.home_limit",
            "省略上限时使用首页当前上限 10，地址独立",
            {"regionLimit": 10, "count": 3, "distinct": True},
            lambda: {
                "regionLimit": quick10["data"]["link"]["regionLimit"],
                "count": count_proxy_names(body10["bodyText"]),
                "distinct": quick10["data"]["url"] not in (url1, quick5["data"]["url"]),
            },
        )
        quick_qx = client.request(
            "POST", "/api/links/quick", body={"client": "qx", "regionLimit": 1}, log_step="签发快捷 QX 地址（上限 1）"
        )
        qx_body = client.request("GET", quick_qx["data"]["url"].split(self.base_url, 1)[1], expect_json=False)
        qx_lines = [line for line in qx_body["bodyText"].splitlines() if line.strip()]
        self.recorder.run(
            "links.quick.qx",
            "快捷 QX Server Remote 按上限返回 2 行节点且与 Clash 地址独立",
            {"lines": 2, "distinctFromClash": True, "path": "/sub/qx/"},
            lambda: {
                "lines": len(qx_lines),
                "distinctFromClash": quick_qx["data"]["url"] != url1,
                "path": "/sub/qx/" if "/sub/qx/" in quick_qx["data"]["url"] else "",
            },
        )

        # 命名配置订阅：同一模板生成上限 1 与 5 两份
        template_text = TEMPLATE_PATH.read_text(encoding="utf-8")
        old_url = "https://subs.proxyhub-fixture.invalid/clash/main.yaml?token=fixture-single-token-001"
        preview = client.request(
            "POST",
            "/api/templates/preview",
            body={
                "kind": "upload",
                "client": "clash",
                "filename": "single-provider.yaml",
                "content": template_text,
            },
            log_step="预览 Clash 模板（脱敏）",
        )
        self.recorder.run(
            "configs.template_preview",
            "Clash 单目标模板自动选中唯一替换项",
            {"selectionMode": "auto_select", "selectedTargetId": "main"},
            lambda: {
                "selectionMode": preview["data"]["selectionMode"],
                "selectedTargetId": preview["data"]["selectedTargetId"],
            },
        )
        create1_id = uuid_str()
        create_payload1 = {
            "name": "日常精简版",
            "client": "clash",
            "template": {"kind": "upload", "filename": "single-provider.yaml", "content": template_text},
            "targetId": "main",
            "regionLimit": 1,
        }
        c1 = client.request(
            "POST",
            "/api/config-subscriptions",
            body=create_payload1,
            headers={"Idempotency-Key": create1_id},
            log_step="创建命名配置（上限 1）",
        )
        c1_again = client.request(
            "POST",
            "/api/config-subscriptions",
            body=create_payload1,
            headers={"Idempotency-Key": create1_id},
            log_step="相同操作标识重放配置创建",
        )
        self.recorder.run(
            "configs.idempotent",
            "相同请求标识与内容重试返回同一配置、短编号与两枚地址",
            True,
            lambda: c1["data"]["config"]["id"] == c1_again["data"]["config"]["id"]
            and c1["data"]["config"]["shortId"] == c1_again["data"]["config"]["shortId"]
            and c1["data"]["config"]["subscriptionUrl"] == c1_again["data"]["config"]["subscriptionUrl"]
            and c1["data"]["config"]["providerUrl"] == c1_again["data"]["config"]["providerUrl"]
            and c1_again["data"]["replayed"] is True,
        )
        config1 = c1["data"]["config"]
        c2 = client.request(
            "POST",
            "/api/config-subscriptions",
            body={
                "name": "日常完整版",
                "client": "clash",
                "template": {"kind": "stored", "templateVersionId": config1["templateVersionId"]},
                "targetId": "main",
                "regionLimit": 5,
            },
            headers={"Idempotency-Key": uuid_str()},
            log_step="创建命名配置（上限 5）",
        )
        config2 = c2["data"]["config"]
        self.recorder.run(
            "configs.independent",
            "同名同模板两份配置的标识、短编号、完整配置与专属节点地址彼此独立",
            True,
            lambda: config1["id"] != config2["id"]
            and config1["shortId"] != config2["shortId"]
            and config1["subscriptionUrl"] != config2["subscriptionUrl"]
            and config1["providerUrl"] != config2["providerUrl"]
            and config2["templateVersionId"] == config1["templateVersionId"],
        )
        provider1 = client.request(
            "GET", config1["providerUrl"].split(self.base_url, 1)[1], expect_json=False, log_step="读取专属节点（上限 1）"
        )
        provider2 = client.request(
            "GET", config2["providerUrl"].split(self.base_url, 1)[1], expect_json=False, log_step="读取专属节点（上限 5）"
        )
        self.recorder.run(
            "configs.provider_limits",
            "首页上限为 10 时两份配置仍分别按上限 1 与 5 返回 2 与 3 个节点",
            {"limit1": 2, "limit5": 3, "cacheControl": "no-store"},
            lambda: {
                "limit1": count_proxy_names(provider1["bodyText"]),
                "limit5": count_proxy_names(provider2["bodyText"]),
                "cacheControl": provider2["headers"].get("cache-control"),
            },
        )
        full1 = client.request(
            "GET", config1["subscriptionUrl"].split(self.base_url, 1)[1], expect_json=False, log_step="读取完整配置（上限 1）"
        )
        full2 = client.request(
            "GET", config2["subscriptionUrl"].split(self.base_url, 1)[1], expect_json=False, log_step="读取完整配置（上限 5）"
        )
        self.recorder.run(
            "configs.byte_fidelity",
            "完整配置仅替换选中 URL，其余字节逐字保留（且两份配置只含各自专属地址）",
            True,
            lambda: full1["bodyText"] == template_text.replace(old_url, config1["providerUrl"])
            and full2["bodyText"] == template_text.replace(old_url, config2["providerUrl"]),
        )
        # 修改首页上限为 10 后再次读取，并验证查询参数不能改变上限
        limit_res = client.request("PUT", "/api/preferences/home-limit", body={"limit": 10}, log_step="设置首页上限 10")
        self.recorder.run("home.limit_10", "首页上限可设置为 10", 10, lambda: limit_res["data"]["limit"])
        provider2_query = client.request(
            "GET",
            config2["providerUrl"].split(self.base_url, 1)[1] + "?limit=99&client=clash",
            expect_json=False,
            log_step="带参数读取专属节点（验证忽略查询参数）",
        )
        self.recorder.run(
            "configs.query_params_ignored",
            "订阅地址忽略查询参数，不能改变上限或客户端",
            count_proxy_names(provider2["bodyText"]),
            lambda: count_proxy_names(provider2_query["bodyText"]),
        )

        # 小火箭单节点链接与二维码
        jp_node = next(
            region for region in client.request("GET", "/api/home/snapshot", log_step="读取快照定位节点")["data"]["regions"] if region["regionCode"] == "jp"
        )["nodes"][0]
        source_id, node_key = jp_node["id"].split(":", 1)
        rocket = client.request(
            "POST",
            "/api/links/shadowrocket",
            body={"sourceId": source_id, "nodeKey": node_key},
            log_step="签发小火箭单节点链接",
        )
        rocket_data = rocket["data"]
        rocket_body = client.request(
            "GET", rocket_data["url"].split(self.base_url, 1)[1], expect_json=False, log_step="读取小火箭单节点订阅"
        )
        decoded_uri = base64.b64decode(rocket_body["bodyText"].strip()).decode("utf-8").strip()
        self.recorder.run(
            "shadowrocket.link_qr",
            "小火箭单节点链接复用、二维码分享链接与订阅读取一致",
            True,
            lambda: rocket_data["url"].startswith(f"{self.base_url}/sub/rocket/")
            and rocket_data["qrAvailable"] is True
            and isinstance(rocket_data["qrPayload"], str)
            and rocket_data["qrPayload"].startswith("ss://")
            and decoded_uri == rocket_data["qrPayload"],
        )
        rocket_reuse = client.request(
            "POST",
            "/api/links/shadowrocket",
            body={"sourceId": source_id, "nodeKey": node_key},
            log_step="重复获取小火箭单节点链接",
        )
        self.recorder.run(
            "shadowrocket.reuse",
            "同一节点重复获取复用同一地址与短编号",
            {"url": rocket_data["url"], "shortId": rocket_data["link"]["shortId"], "reused": True},
            lambda: {
                "url": rocket_reuse["data"]["url"],
                "shortId": rocket_reuse["data"]["link"]["shortId"],
                "reused": rocket_reuse["data"]["reused"],
            },
        )

        # 撤销快捷地址后旧地址永久失效，重新复制生成新地址
        revoke = client.request(
            "POST",
            f"/api/links/{quick1['data']['link']['id']}/revoke",
            body={},
            log_step="撤销快捷 Clash 地址（上限 1）",
        )
        revoked_read = client.request(
            "GET", url1.split(self.base_url, 1)[1], expect_json=False, log_step="读取已撤销快捷地址"
        )
        quick1_new = client.request(
            "POST", "/api/links/quick", body={"client": "clash", "regionLimit": 1}, log_step="撤销后重新签发快捷地址（上限 1）"
        )
        self.recorder.run(
            "links.revoke",
            "撤销后旧地址 404 且禁止缓存；重新复制生成新令牌与新短编号",
            {
                "revoked": True,
                "oldStatus": 404,
                "sameUrl": False,
                "sameShortId": False,
                "cacheControl": "no-store",
            },
            lambda: {
                "revoked": revoke["data"]["alreadyRevoked"] is False,
                "oldStatus": revoked_read["status"],
                "sameUrl": quick1_new["data"]["url"] == url1,
                "sameShortId": quick1_new["data"]["link"]["shortId"] == quick1["data"]["link"]["shortId"],
                "cacheControl": revoked_read["headers"].get("cache-control"),
            },
        )
        history = client.request("GET", "/api/links?includeRevoked=true", log_step="读取已发链接历史")
        revoked_entry = next(
            (item for item in history["data"] if item["id"] == quick1["data"]["link"]["id"]), None
        )
        self.recorder.run(
            "links.revoke_history",
            "已撤销链接保留在历史记录中并标记为 revoked",
            {"status": "revoked", "valid": False},
            lambda: {"status": revoked_entry["status"] if revoked_entry else None, "valid": revoked_entry["valid"] if revoked_entry else None},
        )

        # 复制与订阅读取不新增探测
        after_stats = get_mock_stats(self.sidecar)
        probe_keys = [
            "sourceFetches",
            "ssConnections",
            "ssRequests",
            "egressRequests",
            "geminiRequests",
            "latencyRequests",
            "geoipRequests",
        ]
        self.recorder.run(
            "probe.no_extra_on_reads",
            "快捷地址、命名配置、专属节点、小火箭与首页上限操作均未新增拉取或探测",
            {key: baseline_stats[key] for key in probe_keys},
            lambda: {key: after_stats[key] for key in probe_keys},
        )
        after_tasks = client.request("GET", "/api/tasks", log_step="读取任务列表（复制与读取后）")["data"]["tasks"]
        self.recorder.run(
            "probe.no_extra_tasks",
            "复制与订阅读取未新增检测任务轮次",
            len(baseline_tasks),
            lambda: len(after_tasks),
        )
        return {
            "urls": {
                "quick1": url1,
                "quick5": quick5["data"]["url"],
                "quick1Again": quick1_again["data"]["url"],
                "quick10": quick10["data"]["url"],
                "quickQx": quick_qx["data"]["url"],
                "quick1New": quick1_new["data"]["url"],
                "config1Subscription": config1["subscriptionUrl"],
                "config1Provider": config1["providerUrl"],
                "config2Subscription": config2["subscriptionUrl"],
                "config2Provider": config2["providerUrl"],
                "rocket": rocket_data["url"],
            },
            "configs": {"config1": config1["id"], "config2": config2["id"]},
            "mockStats": after_stats,
            "providerQuery": provider2_query,
        }

    def verify_logs_and_exposure(
        self,
        artifacts: dict[str, Any],
        snapshot: dict[str, Any],
    ) -> None:
        assert self.client is not None
        client = self.client
        # 通过可信 HTTPS 代理再读取一次并携带查询参数令牌，核对日志不泄露。
        artifacts["providerQuery"] = client.request(
            "GET",
            artifacts["urls"]["config2Provider"].split(self.base_url, 1)[1] + "?token=leak-check-secret-value",
            expect_json=False,
            log_step="带令牌查询参数读取专属节点（验证日志脱敏）",
        )
        tokens: list[str] = []
        for url in artifacts["urls"].values():
            match = TOKEN_PATTERN.search(url)
            if match:
                tokens.append(match.group(1))
        unique_tokens = sorted(set(tokens))
        self.recorder.run(
            "security.tokens_present",
            "已签发的快捷/配置/专属/小火箭地址均使用高熵独立令牌",
            True,
            lambda: len(unique_tokens) >= 9 and all(len(token) >= 32 for token in unique_tokens),
        )
        stats = get_mock_stats(self.sidecar)
        proxy_log_text = json.dumps(stats["proxyLog"], ensure_ascii=False)
        app_logs = run_cmd(["docker", "logs", self.app], timeout=30)
        app_log_text = app_logs.stdout + app_logs.stderr
        combined = proxy_log_text + app_log_text
        leaked = [token for token in tokens if token in combined]
        leak_query = "leak-check-secret-value" in combined
        self.recorder.run(
            "security.logs_no_tokens",
            "反向代理与应用程序日志均不包含订阅令牌或查询参数令牌",
            {"leakedTokens": 0, "leakedQueryToken": False, "redactedMarkerPresent": True},
            lambda: {
                "leakedTokens": len(leaked),
                "leakedQueryToken": leak_query,
                "redactedMarkerPresent": "[REDACTED]" in proxy_log_text and "[REDACTED]" in app_log_text,
            },
        )
        self.recorder.run(
            "security.sensitive_headers",
            "敏感订阅响应带 Cache-Control: no-store、Pragma: no-cache、nosniff，且代理不缓存",
            {"cacheControl": "no-store", "pragma": "no-cache", "nosniff": "nosniff", "proxyCache": "BYPASS"},
            lambda: {
                "cacheControl": artifacts["providerQuery"]["headers"].get("cache-control"),
                "pragma": artifacts["providerQuery"]["headers"].get("pragma"),
                "nosniff": artifacts["providerQuery"]["headers"].get("x-content-type-options"),
                "proxyCache": artifacts["providerQuery"]["headers"].get("x-proxy-cache"),
            },
        )
        # 可信 HTTPS 证书复核
        context = ssl.create_default_context(cafile=str(self.cert_dir / "ca.crt"))
        with socket.create_connection(("127.0.0.1", self.host_proxy_port), timeout=10) as raw:
            with context.wrap_socket(raw, server_hostname="hub.mock.test") as tls_sock:
                cert = tls_sock.getpeercert()
        subject = {key: value for item in cert.get("subject", ()) for key, value in item}
        san = [value for kind, value in cert.get("subjectAltName", ()) if kind == "DNS"]
        self.recorder.run(
            "security.trusted_https",
            "可信 HTTPS 基址证书校验通过并覆盖所需域名",
            {"verified": True, "cn": "hub.mock.test", "hasAllHosts": True},
            lambda: {
                "verified": True,
                "cn": subject.get("commonName"),
                "hasAllHosts": all(host in san for host in HOSTNAMES),
            },
        )
        # 容器暴露面
        image_info = json.loads(run_cmd(["docker", "image", "inspect", self.image]).stdout)[0]
        app_info = json.loads(run_cmd(["docker", "inspect", self.app]).stdout)[0]
        port_bindings = app_info.get("HostConfig", {}).get("PortBindings") or {}
        published_ports = run_cmd(["docker", "port", self.app]).stdout.strip()
        listeners = docker_exec(
            [
                "sh",
                "-c",
                "awk 'NR>1 && $4==\"0A\" {print $2}' /proc/net/tcp /proc/net/tcp6 2>/dev/null",
            ],
            self.app,
        ).splitlines()
        decoded: list[str] = []
        for raw_entry in listeners:
            if ":" not in raw_entry:
                continue
            addr_hex, port_hex = raw_entry.rsplit(":", 1)
            port = int(port_hex, 16)
            if len(addr_hex) == 8:
                address = socket.inet_ntoa(bytes.fromhex(addr_hex)[::-1])
            else:
                words = [int(addr_hex[i : i + 8], 16) for i in range(0, 32, 8)]
                address = socket.inet_ntop(socket.AF_INET6, b"".join(w.to_bytes(4, "little") for w in words))
            decoded.append(f"{address}:{port}")
        non_loopback = sorted(entry for entry in decoded if not entry.startswith("127.") and not entry.startswith("::1"))
        config_dir_list = docker_exec(["sh", "-c", "ls /data/mihomo/runtime/probe-config-*.yaml 2>/dev/null | tail -1"], self.app)
        control_port: int | None = None
        if config_dir_list:
            config_text = docker_exec(["cat", config_dir_list], self.app)
            match = re.search(r"external-controller:\s*127\.0\.0\.1:(\d+)", config_text)
            if match:
                control_port = int(match.group(1))
        control_reachable_from_sidecar = False
        if control_port is not None:
            probe = run_cmd(
                [
                    "docker",
                    "exec",
                    self.sidecar,
                    "node",
                    "-e",
                    (
                        "const net=require('net');const s=net.connect(%d,'%s');"
                        "s.setTimeout(1000);s.on('connect',()=>{console.log('open');s.destroy();});"
                        "s.on('error',()=>{console.log('refused');});"
                        "s.on('timeout',()=>{console.log('timeout');s.destroy();});"
                    )
                    % (control_port, self.app),
                ],
                timeout=15,
                check=False,
            )
            control_reachable_from_sidecar = probe.stdout.strip() == "open"
        self.recorder.run(
            "exposure.image_ports",
            "镜像仅声明应用端口 8080/tcp",
            ["8080/tcp"],
            lambda: sorted((image_info["Config"].get("ExposedPorts") or {}).keys()),
        )
        self.recorder.run(
            "exposure.app_host_ports",
            "应用容器未向宿主机发布额外端口（仅经反向代理访问）",
            {"bindings": {}, "dockerPort": ""},
            lambda: {"bindings": port_bindings, "dockerPort": published_ports},
        )
        self.recorder.run(
            "exposure.listeners",
            "容器内非回环监听仅应用 8080；Mihomo 控制端口仅绑定回环且不可从外部网络访问",
            {"nonLoopback": ["0.0.0.0:8080"], "controlLoopbackOnly": True},
            lambda: {
                "nonLoopback": non_loopback,
                "controlLoopbackOnly": control_port is not None and not control_reachable_from_sidecar,
            },
        )

    def verify_recovery_integration(self, artifacts: dict[str, Any]) -> None:
        """核对 PH24 恢复入口与隔离守卫在应用镜像中的集成行为。"""
        assert self.client is not None
        client = self.client
        files_ok = run_cmd(
            [
                "docker",
                "exec",
                self.app,
                "sh",
                "-c",
                "test -f /app/apps/server/dist/recovery-cli.js && test -f /app/apps/server/dist/admin-cli.js",
            ],
            check=False,
        ).returncode == 0
        self.recorder.add(
            "recovery.image_paths",
            "镜像保留 admin-cli.js 与 recovery-cli.js 构建产物（/app/apps/server/dist/）",
            files_ok,
            True,
            files_ok,
        )
        if not files_ok:
            raise AssertionError("镜像缺少 admin-cli.js 或 recovery-cli.js")

        wrapper = str(REPO_ROOT / "docker" / "recovery.sh")
        wrapper_env = {**os.environ, "PROXYHUB_CONTAINER": self.app}
        status_proc = run_cmd(["sh", wrapper, "status"], env=wrapper_env, timeout=60, check=False)
        normal = status_proc.returncode == 0 and "数据卷恢复隔离状态：正常" in status_proc.stdout
        self.recorder.add(
            "recovery.wrapper_status",
            "宿主机 docker/recovery.sh status 可经容器内恢复 CLI 读取正常状态",
            normal,
            {"exit": 0, "normal": True},
            {"exit": status_proc.returncode, "normal": normal},
        )
        if not normal:
            raise AssertionError(f"recovery.sh status 失败：{status_proc.stdout}{status_proc.stderr}")

        trusted_path = self.root / "trusted-state-test.json"
        export_proc = run_cmd(
            ["sh", wrapper, "export-trust", str(trusted_path)],
            env=wrapper_env,
            timeout=60,
            check=False,
        )
        export_state: dict[str, Any] = {"exit": export_proc.returncode}
        if trusted_path.exists():
            stat = trusted_path.stat()
            export_state["mode"] = oct(stat.st_mode & 0o777)
            try:
                parsed_trust = json.loads(trusted_path.read_text(encoding="utf-8"))
                export_state["kind"] = parsed_trust.get("kind")
            except Exception:  # noqa: BLE001
                export_state["kind"] = None
            trusted_path.unlink(missing_ok=True)
        expected_export = {"exit": 0, "mode": "0o600", "kind": "proxyhub-trusted-state"}
        self.recorder.add(
            "recovery.wrapper_export_trust",
            "宿主机 docker/recovery.sh export-trust 可导出 0600 可信状态记录（仅核对结构，不写入记录内容）",
            export_state == expected_export,
            expected_export,
            export_state,
        )
        if export_state != expected_export:
            raise AssertionError(f"recovery.sh export-trust 失败：{export_proc.stdout}{export_proc.stderr}")

        isolate_proc = run_cmd(["sh", wrapper, "isolate"], env=wrapper_env, timeout=60, check=False)
        status_isolated_proc = run_cmd(
            ["sh", wrapper, "status"], env=wrapper_env, timeout=60, check=False
        )
        isolated_marker = "已进入恢复隔离状态" in isolate_proc.stdout or "已处于恢复隔离状态" in isolate_proc.stdout
        status_isolated = (
            status_isolated_proc.returncode == 0
            and "数据卷恢复隔离状态：已隔离" in status_isolated_proc.stdout
        )
        health = client.request("GET", "/api/health", log_step="恢复隔离期间健康检查")
        root = client.request("GET", "/", expect_json=False, log_step="恢复隔离期间静态页面")
        provider = client.request(
            "GET",
            artifacts["urls"]["config2Provider"].split(self.base_url, 1)[1],
            expect_json=False,
            log_step="恢复隔离期间订阅地址",
        )

        def error_code(response: dict[str, Any]) -> str | None:
            try:
                parsed = json.loads(response["bodyText"])
                code = parsed.get("error", {}).get("code")
                return code if isinstance(code, str) else None
            except Exception:  # noqa: BLE001
                return None

        expected = {
            "isolateExit": 0,
            "isolateMessage": True,
            "statusIsolated": True,
            "health": {"status": 503, "code": "RECOVERY_ISOLATED"},
            "root": {"status": 503, "code": "RECOVERY_ISOLATED"},
            "subscription": {"status": 503, "code": "RECOVERY_ISOLATED"},
            "headers": {"cacheControl": "no-store", "pragma": "no-cache", "nosniff": "nosniff"},
        }
        actual = {
            "isolateExit": isolate_proc.returncode,
            "isolateMessage": isolated_marker,
            "statusIsolated": status_isolated,
            "health": {"status": health["status"], "code": error_code(health)},
            "root": {"status": root["status"], "code": error_code(root)},
            "subscription": {"status": provider["status"], "code": error_code(provider)},
            "headers": {
                "cacheControl": health["headers"].get("cache-control"),
                "pragma": health["headers"].get("pragma"),
                "nosniff": health["headers"].get("x-content-type-options"),
            },
        }
        self.recorder.add(
            "recovery.volume_isolation_guard",
            "docker/recovery.sh isolate 后健康检查、页面与订阅地址均返回 503 RECOVERY_ISOLATED 且禁止缓存",
            actual == expected,
            expected,
            actual,
        )
        if actual != expected:
            raise AssertionError(f"数据卷隔离守卫行为不符：期望 {expected!r}，实际 {actual!r}")

        # 宿主机环境变量强制隔离启动：确认不启动调度/Mihomo，所有 HTTP 请求一律 503。
        iso_name = f"ph23-e2e-iso-{os.getpid()}"
        iso_volume = f"ph23-e2e-isovol-{os.getpid()}"
        self.cleanup_containers.append(iso_name)
        self.extra_volumes.append(iso_volume)
        run_cmd(["docker", "volume", "create", iso_volume], timeout=30)
        try:
            run_cmd(
                [
                    "docker",
                    "run",
                    "-d",
                    "--name",
                    iso_name,
                    "--platform",
                    self.args.platform,
                    "-p",
                    "127.0.0.1::8080",
                    "--mount",
                    f"source={iso_volume},target=/data",
                    "-e",
                    "PROXYHUB_RECOVERY_ISOLATED=1",
                    self.image,
                ],
                timeout=60,
            )
            port_output = run_cmd(["docker", "port", iso_name, "8080/tcp"]).stdout.strip()
            iso_port = int(port_output.rsplit(":", 1)[1])

            def isolated_request(path: str) -> dict[str, Any]:
                conn = http.client.HTTPConnection("127.0.0.1", iso_port, timeout=5)
                try:
                    conn.request("GET", path, headers={"Connection": "close"})
                    response = conn.getresponse()
                    body = response.read().decode("utf-8", "replace")
                    headers = {key.lower(): value for key, value in response.getheaders()}
                    return {"status": response.status, "headers": headers, "body": body}
                finally:
                    conn.close()

            def server_ready() -> bool:
                try:
                    isolated_request("/api/health")
                    return True
                except Exception:  # noqa: BLE001
                    return False

            wait_until(server_ready, 20, label="强制隔离容器启动")
            iso_health = isolated_request("/api/health")
            iso_root = isolated_request("/")
            try:
                iso_code = json.loads(iso_health["body"]).get("error", {}).get("code")
                root_code = json.loads(iso_root["body"]).get("error", {}).get("code")
            except Exception:  # noqa: BLE001
                iso_code = None
                root_code = None
            mihomo_output = docker_exec(["sh", "-c", "pgrep -x mihomo || true"], iso_name).strip()
            expected_iso = {
                "health": {"status": 503, "code": "RECOVERY_ISOLATED"},
                "root": {"status": 503, "code": "RECOVERY_ISOLATED"},
                "cacheControl": "no-store",
                "mihomoStarted": False,
            }
            actual_iso = {
                "health": {"status": iso_health["status"], "code": iso_code},
                "root": {"status": iso_root["status"], "code": root_code},
                "cacheControl": iso_health["headers"].get("cache-control"),
                "mihomoStarted": mihomo_output != "",
            }
            self.recorder.add(
                "recovery.env_isolation_startup",
                "PROXYHUB_RECOVERY_ISOLATED=1 启动时拒绝全部 HTTP 请求且不启动 Mihomo 探测内核",
                actual_iso == expected_iso,
                expected_iso,
                actual_iso,
            )
            if actual_iso != expected_iso:
                raise AssertionError(f"环境变量强制隔离行为不符：期望 {expected_iso!r}，实际 {actual_iso!r}")
        finally:
            subprocess.run(["docker", "rm", "-f", iso_name], capture_output=True, check=False)
            subprocess.run(["docker", "volume", "rm", "-f", iso_volume], capture_output=True, check=False)

    def collect_versions(self) -> dict[str, Any]:
        image_info = json.loads(run_cmd(["docker", "image", "inspect", self.image]).stdout)[0]
        app_info = json.loads(run_cmd(["docker", "inspect", self.app]).stdout)[0]
        labels = image_info.get("Config", {}).get("Labels") or {}
        node_version = docker_exec(["node", "--version"], self.app)
        mihomo_version = docker_exec(["mihomo", "-v"], self.app).splitlines()[0]
        playwright_version = docker_exec(
            ["python3", "-c", "import importlib.metadata; print(importlib.metadata.version('playwright'))"],
            self.app,
        )
        browser_dirs = docker_exec(["sh", "-c", "ls /ms-playwright"], self.app).splitlines()
        browser_version = ""
        try:
            browser_version = docker_exec(
                [
                    "sh",
                    "-c",
                    "for f in /ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux-*/chrome-headless-shell; do \"$f\" --version; break; done",
                ],
                self.app,
            )
        except Exception:  # noqa: BLE001
            browser_version = "unknown"
        docker_version = run_cmd(["docker", "version", "--format", "{{.Server.Version}}"]).stdout.strip()
        return {
            "host": {
                "platform": platform.platform(),
                "machine": platform.machine(),
                "python": platform.python_version(),
                "docker": docker_version,
                "openssl": run_cmd(["openssl", "version"]).stdout.strip(),
            },
            "image": {
                "tag": self.image,
                "id": image_info.get("Id"),
                "sizeBytes": image_info.get("Size"),
                "sizeMiB": round((image_info.get("Size") or 0) / (1024 * 1024), 1),
                "labels": labels,
                "exposedPorts": sorted((image_info.get("Config", {}).get("ExposedPorts") or {}).keys()),
            },
            "container": {
                "node": node_version,
                "mihomo": mihomo_version,
                "playwrightPython": playwright_version,
                "playwrightBrowserDirs": browser_dirs,
                "chromium": browser_version,
                "user": app_info.get("Config", {}).get("User"),
            },
        }

    def write_record(self, payload: dict[str, Any]) -> None:
        output = Path(self.args.output)
        if not output.is_absolute():
            output = HERE / output
        output.parent.mkdir(parents=True, exist_ok=True)

        def sanitize(value: Any) -> Any:
            if isinstance(value, dict):
                return {key: sanitize(item) for key, item in value.items()}
            if isinstance(value, list):
                return [sanitize(item) for item in value]
            if isinstance(value, str):
                return redact_path(value)
            return value

        output.write_text(
            json.dumps(sanitize(payload), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[e2e] 已写入记录：{output}")

    def execute(self) -> int:
        exit_code = 0
        try:
            build_info = self.build_image()
            image_info = self.inspect_image()
            print("[e2e] 启动受控网络与应用容器…")
            self.setup_containers()
            self.init_admin()
            ui_result = self.run_ui_flow()
            snapshot, sources, tasks = self.verify_sources_tasks_and_snapshot()
            baseline_stats = self.verify_probe_evidence()
            artifacts = self.verify_quick_links_and_no_new_probes(baseline_stats)
            exposure_snapshot = {
                "regions": [
                    {
                        "regionCode": region["regionCode"],
                        "nodes": [node["name"] for node in region["nodes"]],
                        "rejected": region["rejected"],
                    }
                    for region in snapshot["regions"]
                ],
                "stats": snapshot["stats"],
                "limit": snapshot["limit"],
                "scope": snapshot["scope"],
                "state": snapshot["state"],
                "publishedAt": snapshot["publishedAt"],
            }
            self.verify_logs_and_exposure(artifacts, snapshot)
            self.verify_recovery_integration(artifacts)
            versions = self.collect_versions()
            final_mock = get_mock_stats(self.sidecar)
            app_logs = run_cmd(["docker", "logs", self.app], timeout=30)
            record = {
                "schemaVersion": 1,
                "phase": "PH23",
                "generatedAt": utc_now(),
                "startedAt": self.started_at,
                "durationSeconds": round(time.monotonic() - self.started_monotonic, 1),
                "branch": run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], check=False).stdout.strip(),
                "head": run_cmd(["git", "rev-parse", "HEAD"], check=False).stdout.strip(),
                "environment": {
                    "classification": "isolated_single_container_controlled_network",
                    "evidenceCategories": {
                        "simulatedEnvironment": "受控 HTTPS 反向代理、受控订阅源、受控 Shadowsocks 出口、模拟 Gemini 页面与 GeoIP（fixtures/pages/accessible.html 等）",
                        "controlledEgress": "5 个受控节点行为（3 个 JP、1 个 SG、1 个受限；其中 2 个共享出口），出口 IP 使用 RFC 5737 文档地址",
                        "realThirdPartyLines": "未验证（本次未使用真实第三方代理线路、真实 Gemini 页面或真实设备）",
                    },
                    "note": "本记录只证明单容器内应用、Mihomo、无头 Chromium、受控网络与分发服务的集成链路；真实线路、真实设备与压测（PH25–PH28）需另行在获准环境按同一脚本与记录结构复验。",
                },
                "versions": versions,
                "build": build_info,
                "image": image_info,
                "inputs": {
                    "sourceA": {"name": SOURCE_A["name"], "url": SOURCE_A["url"]},
                    "sourceB": {"name": SOURCE_B["name"], "url": SOURCE_B["url"]},
                    "template": {"path": "fixtures/templates/clash/single-provider.yaml", "sha256": sha256_file(TEMPLATE_PATH)},
                    "mockNetwork": {"path": "apps/server/verification/e2e/mock-network.mjs", "sha256": sha256_file(MOCK_NETWORK)},
                    "uiFlow": {"path": "apps/server/verification/e2e/ui-flow.mjs", "sha256": sha256_file(UI_FLOW)},
                    "hostnames": HOSTNAMES,
                },
                "checks": self.recorder.checks,
                "summary": {"passed": sum(1 for c in self.recorder.checks if c["passed"]), "total": len(self.recorder.checks)},
                "uiFlow": ui_result,
                "round": exposure_snapshot,
                "sources": [
                    {
                        "id": item["id"],
                        "name": item["name"],
                        "domain": item["domain"],
                        "nodeCount": item["nodeCount"],
                        "listVersion": item["listVersion"],
                        "syncState": item["syncState"],
                        "lastSuccessAt": item["lastSuccessAt"],
                        "enabled": item["enabled"],
                        "updateTask": item["updateTask"],
                    }
                    for item in sources
                ],
                "tasks": tasks,
                "mockNetworkStats": {
                    "sourceFetches": final_mock["sourceFetches"],
                    "geoipRequests": final_mock["geoipRequests"],
                    "proxyRequests": final_mock["proxyRequests"],
                    "ssConnections": final_mock["ssConnections"],
                    "ssRequests": final_mock["ssRequests"],
                    "egressRequests": final_mock["egressRequests"],
                    "geminiRequests": final_mock["geminiRequests"],
                    "latencyRequests": final_mock["latencyRequests"],
                    "proxyLogRedactedSample": final_mock["proxyLog"][-12:],
                    "proxyLogContainsRawToken": any(
                        token in json.dumps(final_mock["proxyLog"], ensure_ascii=False)
                        for token in TOKEN_PATTERN.findall(" ".join(artifacts["urls"].values()))
                    ),
                },
                "applicationLogSummary": {
                    "lineCount": len(app_logs.stdout.splitlines()),
                    "containsRedactedMarker": "[REDACTED]" in app_logs.stdout,
                    "containsRawToken": any(
                        token in app_logs.stdout + app_logs.stderr
                        for token in TOKEN_PATTERN.findall(" ".join(artifacts["urls"].values()))
                    ),
                    "redactedSample": [
                        line[-400:] for line in app_logs.stdout.splitlines() if "/sub/" in line
                    ][-5:],
                },
                "operationLog": self.client.operation_log if self.client else [],
                "pending": [
                    "真实第三方代理线路与真实 Gemini 页面/受限/验证码/登录拦截反例（需获准环境）",
                    "真实设备 Clash / Quantumult X / Shadowrocket 导入与缓存行为",
                    "amd64 原生运行与 200/2000 候选、1/10/100 订阅长时间压测（PH27/PH28）",
                    "PH24 交互式恢复（按可信记录还原/确认换发）由 PH24 单元测试覆盖，本次仅验证镜像内恢复入口与隔离守卫；旧卷恢复与换发中断重启（PH26）待测",
                ],
            }
            self.write_record(record)
            if not self.recorder.all_passed:
                exit_code = 1
            print(
                f"[e2e] 完成：检查 {record['summary']['passed']}/{record['summary']['total']} 通过，"
                f"耗时 {record['durationSeconds']} 秒"
            )
        except Exception as exc:  # noqa: BLE001
            exit_code = 1
            print(f"[e2e] 失败：{exc}", file=sys.stderr)
            record = {
                "schemaVersion": 1,
                "phase": "PH23",
                "generatedAt": utc_now(),
                "startedAt": self.started_at,
                "durationSeconds": round(time.monotonic() - self.started_monotonic, 1),
                "error": str(exc),
                "checks": self.recorder.checks,
                "summary": {
                    "passed": sum(1 for c in self.recorder.checks if c["passed"]),
                    "total": len(self.recorder.checks),
                },
                "operationLog": self.client.operation_log if self.client else [],
            }
            try:
                self.write_record(record)
            except Exception:  # noqa: BLE001
                pass
        finally:
            self.cleanup()
        return exit_code


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub PH23 隔离实例端到端验证")
    parser.add_argument("--build", dest="no_build", action="store_false", help="构建应用镜像（默认）")
    parser.add_argument("--no-build", dest="no_build", action="store_true", help="复用已有镜像（--image）")
    parser.set_defaults(no_build=False)
    parser.add_argument("--image", default="", help="镜像标签；默认按进程号生成")
    parser.add_argument("--platform", default="linux/arm64", help="目标平台（默认 linux/arm64）")
    parser.add_argument("--output", default="record.json", help="验证记录输出路径（相对当前脚本目录）")
    parser.add_argument("--remove-image", action="store_true", help="结束后删除本次构建的镜像")
    return parser.parse_args(argv)


if __name__ == "__main__":
    sys.exit(E2ERunner(parse_args(sys.argv[1:])).execute())
