#!/usr/bin/env python3
"""ProxyHub 单容器自检入口（PH03）。

在单个容器内依次验证：
1. Mihomo 启动、控制接口独立密钥鉴权、控制端口与探测监听器仅绑定容器回环；
2. Playwright 无头 Chromium（仅 headless shell）启动，打开本地测试页并完成聚焦、输入、清空且不提交；
3. 浏览器与 Mihomo 进程退出、端口关闭、临时目录清理；
4. 记录平台、版本、启动耗时与内存峰值。

自检只依赖容器内本地回环资源；不访问外部网络、不读取真实节点。
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.client
import http.server
import importlib.metadata
import ipaddress
import json
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import string
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from collections import defaultdict
from pathlib import Path

APP_PORT = 8080
CONTROLLER_PORT = 19090
PROBE_PORT = 18101
PROBE_LISTENER_NAME = "selfcheck-probe"
MIHOMO_BIN = "/usr/local/bin/mihomo"
BROWSER_ROOT = Path("/ms-playwright")
SCRIPT_DIR = Path(__file__).resolve().parent
TEMPLATE_PATH = SCRIPT_DIR / "mihomo-selfcheck.yaml.template"
TEST_PAGE_PATH = SCRIPT_DIR / "test_page.html"
PROBE_TEXT = "ProxyHub check 123"
PLAYWRIGHT_ARGS = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--no-first-run",
    "--no-default-browser-check",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
]


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def log(message: str) -> None:
    print(f"[selfcheck] {message}", flush=True)


def ms_since(start: float) -> float:
    return round((time.monotonic() - start) * 1000.0, 1)


class SelfCheckError(RuntimeError):
    """自检项目失败时抛出，由顶层记录并执行清理。"""


def read_int_file(path: str) -> int | None:
    try:
        return int(Path(path).read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def cgroup_memory_current() -> int | None:
    for path in ("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"):
        value = read_int_file(path)
        if value is not None:
            return value
    return None


def cgroup_memory_peak() -> int | None:
    for path in ("/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"):
        value = read_int_file(path)
        if value is not None:
            return value
    return None


def cgroup_memory_limit() -> int | None:
    try:
        raw = Path("/sys/fs/cgroup/memory.max").read_text(encoding="utf-8").strip()
    except OSError:
        return read_int_file("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    if raw == "max":
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def cgroup_memory_events() -> dict[str, int]:
    events: dict[str, int] = {}
    try:
        lines = Path("/sys/fs/cgroup/memory.events").read_text(encoding="utf-8").splitlines()
    except OSError:
        return events
    for line in lines:
        parts = line.split()
        if len(parts) == 2 and parts[1].isdigit():
            events[parts[0]] = int(parts[1])
    return events


def mib(value: int | None) -> float | None:
    if value is None:
        return None
    return round(value / (1024.0 * 1024.0), 1)


def write_json_atomic(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, path)


def decode_ipv4(hex_addr: str) -> str:
    return socket.inet_ntoa(struct.pack("<I", int(hex_addr, 16)))


def decode_ipv6(hex_addr: str) -> str:
    words = [int(hex_addr[i : i + 8], 16) for i in range(0, 32, 8)]
    raw = b"".join(struct.pack("<I", word) for word in words)
    return socket.inet_ntop(socket.AF_INET6, raw)


def read_listening_tcp() -> list[dict]:
    """读取容器网络命名空间内的 TCP LISTEN 套接字。"""
    observed: set[tuple[str, str, int]] = set()
    for path, is_v6 in (("/proc/net/tcp", False), ("/proc/net/tcp6", True)):
        try:
            lines = Path(path).read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines[1:]:
            parts = line.split()
            if len(parts) < 4 or parts[3] != "0A":
                continue
            try:
                addr_hex, port_hex = parts[1].split(":")
                port = int(port_hex, 16)
                address = decode_ipv6(addr_hex) if is_v6 else decode_ipv4(addr_hex)
            except (ValueError, OSError):
                continue
            observed.add(("tcp6" if is_v6 else "tcp", address, port))
    return [
        {"protocol": proto, "address": address, "port": port}
        for proto, address, port in sorted(observed, key=lambda item: (item[2], item[0], item[1]))
    ]


def is_loopback(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_loopback
    except ValueError:
        return False


def is_wildcard(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_unspecified
    except ValueError:
        return False


def http_request(port: int, path: str, headers: dict[str, str] | None = None, timeout: float = 2.0) -> tuple[int, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path, headers=headers or {})
        response = conn.getresponse()
        body = response.read()
        return response.status, body
    finally:
        conn.close()


def wait_until(predicate, timeout: float, interval: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


def process_list() -> list[tuple[int, list[str]]]:
    result: list[tuple[int, list[str]]] = []
    self_pid = os.getpid()
    try:
        entries = list(Path("/proc").iterdir())
    except OSError:
        return result
    for entry in entries:
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid == self_pid:
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        if not raw:
            continue
        argv = [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]
        if argv:
            result.append((pid, argv))
    return result


def matching_processes(patterns: list[str]) -> list[dict]:
    matches = []
    lowered = [pattern.lower() for pattern in patterns]
    for pid, argv in process_list():
        joined = " ".join(argv).lower()
        if any(pattern in joined for pattern in lowered):
            matches.append({"pid": pid, "cmdline": " ".join(argv)[:300]})
    return matches


class MemorySampler(threading.Thread):
    """周期性采样 cgroup memory.current，按阶段记录峰值。"""

    def __init__(self) -> None:
        super().__init__(daemon=True)
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._phase = "init"
        self.samples: dict[str, list[int]] = defaultdict(list)

    def set_phase(self, phase: str) -> None:
        with self._lock:
            self._phase = phase

    def run(self) -> None:
        while not self._stop_event.is_set():
            value = cgroup_memory_current()
            if value is not None:
                with self._lock:
                    self.samples[self._phase].append(value)
            self._stop_event.wait(0.05)

    def stop(self) -> None:
        self._stop_event.set()
        self.join(timeout=2.0)


class SelfCheckHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class SelfCheckHandler(http.server.BaseHTTPRequestHandler):
    server_version = "ProxyHubSelfCheck/1"

    def log_message(self, format: str, *args) -> None:  # 静默访问日志
        return

    def do_GET(self) -> None:
        path = urllib.parse.urlsplit(self.path).path
        if path == "/__selfcheck/health":
            payload = json.dumps({"status": "ok", "service": "proxyhub-selfcheck-app-stub"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if path == "/__selfcheck/page":
            payload = self.server.test_page_bytes  # type: ignore[attr-defined]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()


class SelfChecker:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.started_monotonic = time.monotonic()
        self.started_at_utc = utc_now()
        self.finished_at_utc: str | None = None
        self.error: str | None = None
        self.checks: list[dict] = []
        self.timings: dict[str, float] = {}
        self.runtime: dict = {}
        self.versions: dict = {}
        self.network: dict = {}
        self.browser_check: dict = {}
        self.memory: dict = {}
        self.cleanup_report: dict = {}
        self.stop_event = threading.Event()
        self.holding = False

        self.runtime_dir: Path | None = None
        self.tmp_dir: Path | None = None
        self.mihomo_home: Path | None = None
        self.config_path: Path | None = None
        self.mihomo_log_path: Path | None = None
        self.mihomo_log_handle = None
        self.mihomo_proc: subprocess.Popen | None = None
        self.server: SelfCheckHTTPServer | None = None
        self.server_thread: threading.Thread | None = None
        self.sampler: MemorySampler | None = None
        self.controller_secret: str | None = None
        self.cleanup_started = False

    # ---------- 记录与断言 ----------

    def record_check(self, name: str, passed: bool, detail: str) -> bool:
        self.checks.append({"name": name, "passed": bool(passed), "detail": detail})
        log(f"{'通过' if passed else '失败'}：{name} — {detail}")
        return bool(passed)

    def require(self, name: str, passed: bool, detail: str) -> None:
        if not self.record_check(name, passed, detail):
            raise SelfCheckError(f"{name}：{detail}")

    def check_signal(self) -> None:
        if self.stop_event.is_set() and not self.holding:
            raise SelfCheckError("自检进行中收到终止信号")

    # ---------- 环境信息 ----------

    def collect_runtime_info(self) -> None:
        os_release = {}
        try:
            for line in Path("/etc/os-release").read_text(encoding="utf-8").splitlines():
                if "=" in line:
                    key, value = line.split("=", 1)
                    os_release[key] = value.strip().strip('"')
        except OSError:
            pass
        status = {}
        try:
            for line in Path("/proc/self/status").read_text(encoding="utf-8").splitlines():
                if ":" in line:
                    key, value = line.split(":", 1)
                    status[key.strip()] = value.strip()
        except OSError:
            pass
        uid = os.getuid()
        gid = os.getgid()
        try:
            import pwd, grp

            user_name = pwd.getpwuid(uid).pw_name
            group_name = grp.getgrgid(gid).gr_name
        except Exception:
            user_name, group_name = str(uid), str(gid)
        cgroup_version = "2" if Path("/sys/fs/cgroup/cgroup.controllers").exists() else "1"
        self.runtime = {
            "os": os_release.get("PRETTY_NAME", platform.platform()),
            "kernel": f"{platform.system()} {platform.release()} {platform.machine()}",
            "machine": platform.machine(),
            "python": platform.python_version(),
            "uid": uid,
            "gid": gid,
            "user": user_name,
            "group": group_name,
            "effective_capabilities_hex": status.get("CapEff"),
            "no_new_privs": status.get("NoNewPrivs"),
            "seccomp": status.get("Seccomp"),
            "cgroup_version": cgroup_version,
            "expected_mihomo_version": os.environ.get("PROXYHUB_MIHOMO_VERSION"),
            "expected_playwright_version": os.environ.get("PROXYHUB_PLAYWRIGHT_VERSION"),
            "pid": os.getpid(),
            "pid1": os.getpid() == 1,
        }
        self.require(
            "runtime_non_root_user",
            uid != 0,
            f"容器运行用户 {user_name}(uid={uid}, gid={gid})，CapEff={status.get('CapEff')}，cgroup v{cgroup_version}",
        )

    def check_image_payload(self) -> None:
        bundles = (
            sorted(p.name for p in BROWSER_ROOT.iterdir() if not p.name.startswith("."))
            if BROWSER_ROOT.exists()
            else []
        )
        self.versions["browser_bundles"] = bundles
        headless = [name for name in bundles if name.startswith("chromium_headless_shell-")]
        forbidden = [
            name
            for name in bundles
            if name.startswith(("chromium-", "firefox-", "webkit-", "ffmpeg-"))
        ]
        total_bytes = 0
        for path in BROWSER_ROOT.rglob("*"):
            if path.is_file():
                try:
                    total_bytes += path.stat().st_size
                except OSError:
                    pass
        self.versions["browser_bundle_bytes"] = total_bytes
        self.require(
            "image_browser_bundle_only_headless_shell",
            len(headless) == 1 and not forbidden,
            f"/ms-playwright 内容：{bundles}；无完整 Chromium/Firefox/WebKit/ffmpeg",
        )
        self.require(
            "image_mihomo_binary_present",
            Path(MIHOMO_BIN).is_file() and os.access(MIHOMO_BIN, os.X_OK),
            f"{MIHOMO_BIN} 存在且可执行",
        )

    # ---------- 应用入口占位与本地测试页 ----------

    def start_app_stub(self) -> None:
        test_page = TEST_PAGE_PATH.read_bytes()
        try:
            server = SelfCheckHTTPServer(("0.0.0.0", APP_PORT), SelfCheckHandler)
        except OSError as exc:
            raise SelfCheckError(f"应用入口占位服务无法监听 0.0.0.0:{APP_PORT}：{exc}") from exc
        server.test_page_bytes = test_page  # type: ignore[attr-defined]
        thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name="selfcheck-app-stub",
            daemon=True,
        )
        thread.start()
        self.server = server
        self.server_thread = thread
        status, body = self._retry_http_get(APP_PORT, "/__selfcheck/health", timeout=3.0)
        self.require(
            "app_entry_stub_listening",
            status == 200 and (b'"status": "ok"' in body or b'"status":"ok"' in body),
            f"应用入口占位服务监听 0.0.0.0:{APP_PORT}，健康检查 HTTP {status}",
        )

    def _retry_http_get(self, port: int, path: str, timeout: float = 3.0) -> tuple[int, bytes]:
        deadline = time.monotonic() + timeout
        last_exc: Exception | None = None
        while time.monotonic() < deadline:
            try:
                return http_request(port, path, timeout=1.0)
            except OSError as exc:
                last_exc = exc
                time.sleep(0.05)
        raise SelfCheckError(f"HTTP GET 127.0.0.1:{port}{path} 失败：{last_exc}")

    def stop_app_stub(self) -> None:
        if self.server is not None:
            try:
                self.server.shutdown()
                self.server.server_close()
            except Exception:
                pass
            self.server = None
        if self.server_thread is not None:
            self.server_thread.join(timeout=2.0)
            self.server_thread = None

    # ---------- Mihomo ----------

    def start_mihomo(self) -> None:
        assert self.runtime_dir is not None
        assert self.mihomo_home is not None
        assert self.config_path is not None
        self.controller_secret = secrets.token_hex(32)
        template = TEMPLATE_PATH.read_text(encoding="utf-8")
        rendered = string.Template(template).substitute(
            CONTROLLER_PORT=str(CONTROLLER_PORT),
            CONTROLLER_SECRET=self.controller_secret,
            PROBE_PORT=str(PROBE_PORT),
        )
        self.config_path.write_text(rendered, encoding="utf-8")
        os.chmod(self.config_path, 0o600)
        config_mode = os.stat(self.config_path).st_mode & 0o777
        secret_is_random = (
            len(self.controller_secret) == 64
            and all(ch in "0123456789abcdef" for ch in self.controller_secret)
        )
        self.require(
            "mihomo_controller_secret_ephemeral",
            secret_is_random and "${CONTROLLER_SECRET}" in template and config_mode == 0o600,
            f"控制接口密钥每次运行随机生成（256 bit），配置模板使用占位符，运行时配置权限 {oct(config_mode)}",
        )

        self.mihomo_log_path = self.runtime_dir / "mihomo.log"
        self.mihomo_log_handle = open(self.mihomo_log_path, "wb")
        t_start = time.monotonic()
        self.mihomo_proc = subprocess.Popen(
            [MIHOMO_BIN, "-d", str(self.mihomo_home), "-f", str(self.config_path)],
            stdout=self.mihomo_log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        deadline = time.monotonic() + 10.0
        api_payload = None
        while time.monotonic() < deadline:
            if self.mihomo_proc.poll() is not None:
                raise SelfCheckError(
                    f"Mihomo 启动后提前退出（exit={self.mihomo_proc.returncode}）：{self._mihomo_log_tail()}"
                )
            try:
                status, body = http_request(
                    CONTROLLER_PORT,
                    "/version",
                    headers={"Authorization": f"Bearer {self.controller_secret}"},
                    timeout=0.5,
                )
                if status == 200:
                    api_payload = json.loads(body.decode("utf-8"))
                    break
            except (OSError, ValueError):
                pass
            time.sleep(0.02)
        if api_payload is None:
            raise SelfCheckError(f"Mihomo 控制接口未就绪：{self._mihomo_log_tail()}")
        self.timings["mihomo_start_ms"] = ms_since(t_start)
        api_version = str(api_payload.get("version", ""))
        expected_mihomo = os.environ.get("PROXYHUB_MIHOMO_VERSION", "1.19.34")
        version_proc = subprocess.run(
            [MIHOMO_BIN, "-v"], capture_output=True, text=True, timeout=5, check=False
        )
        binary_line = (version_proc.stdout or version_proc.stderr).strip().splitlines()[0] if (version_proc.stdout or version_proc.stderr).strip() else ""
        self.versions["mihomo_api"] = api_version
        self.versions["mihomo_binary"] = binary_line
        self.require(
            "mihomo_version_pinned",
            api_version == f"v{expected_mihomo}" and f"v{expected_mihomo}" in binary_line,
            f"控制接口版本 {api_version}，二进制版本行 {binary_line!r}，期望 v{expected_mihomo}",
        )
        self.sampler.set_phase("mihomo")  # type: ignore[union-attr]

        # 控制接口独立密钥：无密钥、错误密钥均应 401，正确密钥已得到 200。
        no_auth_status, _ = self._safe_http_status(CONTROLLER_PORT, "/version", None)
        wrong_auth_status, _ = self._safe_http_status(
            CONTROLLER_PORT, "/version", {"Authorization": f"Bearer wrong-{secrets.token_hex(8)}"}
        )
        self.network["controller"] = {
            "port": CONTROLLER_PORT,
            "secret_source": "ephemeral-random-per-run",
            "secret_bits": 256,
            "authorized_status": 200,
            "unauthorized_status": no_auth_status,
            "wrong_secret_status": wrong_auth_status,
        }
        self.require(
            "mihomo_controller_secret_enforced",
            no_auth_status == 401 and wrong_auth_status == 401,
            f"控制接口 127.0.0.1:{CONTROLLER_PORT}：无密钥 {no_auth_status}、错误密钥 {wrong_auth_status}、正确密钥 200",
        )

        # 确认控制接口与探测监听器均已绑定。
        bound = wait_until(
            lambda: any(x["port"] == CONTROLLER_PORT and is_loopback(x["address"]) for x in read_listening_tcp())
            and any(x["port"] == PROBE_PORT and is_loopback(x["address"]) for x in read_listening_tcp()),
            timeout=5.0,
        )
        self.require("mihomo_listeners_bound", bound, "控制接口与探测监听器已进入 LISTEN")
        self.evaluate_listener_bindings("listener_bindings_loopback_only")

        rendered_lines = [line.strip() for line in rendered.splitlines()]
        has_reject = any(line == "- MATCH,REJECT" for line in rendered_lines)
        has_direct = any(re.search(r"\bDIRECT\b", line) for line in rendered_lines if not line.startswith("#"))
        self.require(
            "mihomo_rule_reject_without_direct",
            has_reject and not has_direct,
            "自检配置包含 MATCH,REJECT 兜底且未配置 DIRECT",
        )
        self.check_probe_listener_no_direct_fallback()
        self.check_mihomo_log_binding()

    def _safe_http_status(self, port: int, path: str, headers: dict[str, str] | None) -> tuple[int, bytes]:
        try:
            return http_request(port, path, headers=headers, timeout=2.0)
        except OSError as exc:
            return 0, str(exc).encode("utf-8")

    def evaluate_listener_bindings(self, check_name: str, require_pass: bool = True) -> None:
        listeners = read_listening_tcp()
        controller = [item for item in listeners if item["port"] == CONTROLLER_PORT]
        probe = [item for item in listeners if item["port"] == PROBE_PORT]
        app = [item for item in listeners if item["port"] == APP_PORT]
        controller_loopback = bool(controller) and all(is_loopback(item["address"]) for item in controller)
        probe_loopback = bool(probe) and all(is_loopback(item["address"]) for item in probe)
        app_wildcard = bool(app) and all(is_wildcard(item["address"]) for item in app)
        non_loopback = [
            item
            for item in listeners
            if not is_loopback(item["address"]) and item["port"] != APP_PORT
        ]
        unexpected_ports = sorted(
            {item["port"] for item in listeners} - {APP_PORT, CONTROLLER_PORT, PROBE_PORT}
        )
        passed = controller_loopback and probe_loopback and app_wildcard and not non_loopback and not unexpected_ports
        detail = (
            f"非回环监听端口={sorted({item['port'] for item in listeners if not is_loopback(item['address'])})}，"
            f"控制接口={[item['address'] for item in controller]}，"
            f"探测监听器={[item['address'] for item in probe]}，应用入口={[item['address'] for item in app]}，"
            f"额外监听端口={unexpected_ports}"
        )
        self.network["listeners_observed"] = listeners
        self.network["app_entry"] = {"port": APP_PORT, "binds": sorted({item["address"] for item in app})}
        self.network["probe_listener"] = {
            "name": PROBE_LISTENER_NAME,
            "port": PROBE_PORT,
            "binds": sorted({item["address"] for item in probe}),
        }
        if require_pass:
            self.require(check_name, passed, detail)
        else:
            self.record_check(check_name, passed, detail)

    def check_probe_listener_no_direct_fallback(self) -> None:
        """经探测监听器请求本地应用入口：Mihomo 应尝试绑定节点并在失败时重试，不能直连命中 200。"""
        t_start = time.monotonic()
        status: int | None = None
        error: str | None = None
        conn = http.client.HTTPConnection("127.0.0.1", PROBE_PORT, timeout=0.8)
        try:
            conn.request("GET", f"http://127.0.0.1:{APP_PORT}/__selfcheck/health")
            response = conn.getresponse()
            status = response.status
            response.read(64)
        except OSError as exc:
            error = f"{type(exc).__name__}: {exc}"
        finally:
            conn.close()
        elapsed = ms_since(t_start)

        # 目标应用入口健康检查若走直连会返回 200；无法直连成功即说明未回退直连。
        # Mihomo 对占位节点连接失败可能立即返回 502，也可能先重试，因此日志证据仅作记录。
        time.sleep(0.05)
        log_text = self._mihomo_log_text()
        dial_marker = "dial SELFCHECK_PLACEHOLDER"
        log_evidence = dial_marker in log_text and f"--> 127.0.0.1:{APP_PORT}" in log_text
        not_direct_hit = status != 200
        self.network["probe_listener"]["no_direct_fallback_status"] = status
        self.network["probe_listener"]["no_direct_fallback_error"] = error
        self.network["probe_listener"]["no_direct_fallback_ms"] = elapsed
        self.network["probe_listener"]["no_direct_fallback_log_evidence"] = log_evidence
        self.require(
            "probe_listener_no_direct_fallback",
            not_direct_hit,
            f"经 127.0.0.1:{PROBE_PORT} 访问本地目标：状态 {status}，错误 {error}，耗时 {elapsed} ms；"
            f"未直连命中 200（日志占位节点拨号记录={log_evidence}）",
        )

    def check_mihomo_log_binding(self) -> None:
        log_text = self._mihomo_log_text()
        api_line = any(f"RESTful API listening at: 127.0.0.1:{CONTROLLER_PORT}" in line for line in log_text.splitlines())
        probe_line = any(f"proxy listening at: 127.0.0.1:{PROBE_PORT}" in line for line in log_text.splitlines())
        self.network["mihomo_log_confirms_loopback_binding"] = api_line and probe_line

    def _mihomo_log_text(self) -> str:
        if self.mihomo_log_handle is not None:
            try:
                self.mihomo_log_handle.flush()
            except Exception:
                pass
        if self.mihomo_log_path is not None and self.mihomo_log_path.exists():
            try:
                return self.mihomo_log_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                return ""
        return ""

    def _mihomo_log_tail(self, lines: int = 8) -> str:
        text = self._mihomo_log_text().strip().splitlines()
        return " | ".join(text[-lines:]) if text else "(日志为空)"

    # ---------- 浏览器 ----------

    def run_browser_check(self) -> None:
        from playwright.sync_api import sync_playwright

        expected_pw = os.environ.get("PROXYHUB_PLAYWRIGHT_VERSION", "1.66.0")
        pw_version = importlib.metadata.version("playwright")
        self.versions["playwright"] = pw_version
        self.require(
            "playwright_version_pinned",
            pw_version == expected_pw,
            f"playwright {pw_version}，期望 {expected_pw}",
        )

        self.sampler.set_phase("browser")  # type: ignore[union-attr]
        playwright = sync_playwright().start()
        browser = None
        t_cleanup: float | None = None
        try:
            t_launch = time.monotonic()
            browser = playwright.chromium.launch(headless=True, args=PLAYWRIGHT_ARGS)
            self.timings["browser_launch_ms"] = ms_since(t_launch)
            chromium_version = browser.version
            self.versions["chromium"] = chromium_version

            # browserType.executable_path 固定返回完整 Chromium 路径，这里改为读取实际运行的进程。
            chrome_procs = []
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and not chrome_procs:
                chrome_procs = [
                    argv
                    for _pid, argv in process_list()
                    if any("chrome-headless-shell" in token or "chromium_headless_shell" in token for token in argv)
                ]
                if not chrome_procs:
                    time.sleep(0.02)
            actual_executable = ""
            for argv in chrome_procs:
                for token in argv:
                    if token.startswith("/ms-playwright/") and "chrome-headless-shell" in token:
                        actual_executable = token
                        break
                if actual_executable:
                    break
            if not actual_executable and chrome_procs:
                actual_executable = chrome_procs[0][0] if chrome_procs[0] else ""
            self.versions["chromium_executable"] = actual_executable
            self.versions["chromium_process_count"] = len(chrome_procs)
            self.require(
                "chromium_headless_shell_selected",
                bool(actual_executable)
                and "chromium_headless_shell" in actual_executable
                and "chrome-headless-shell" in os.path.basename(actual_executable),
                f"实际启动进程使用 {actual_executable!r}（相关进程数 {len(chrome_procs)}）",
            )
            self.require("chromium_launched", bool(chromium_version), f"无头 Chromium 版本 {chromium_version}")

            context = browser.new_context(viewport={"width": 1280, "height": 800}, locale="en-US")
            page = context.new_page()
            requests_seen: list[str] = []
            page.on("request", lambda request: requests_seen.append(request.url))
            page_url = f"http://127.0.0.1:{APP_PORT}/__selfcheck/page"
            t_goto = time.monotonic()
            page.goto(page_url, wait_until="domcontentloaded", timeout=20000)
            locator = page.locator("#probe-input")
            locator.wait_for(state="visible", timeout=15000)
            self.timings["page_open_to_input_visible_ms"] = ms_since(t_goto)

            visible = locator.is_visible()
            box = locator.bounding_box()
            hit_test_ok = page.evaluate(
                """() => {
                    const el = document.getElementById('probe-input');
                    const r = el.getBoundingClientRect();
                    const x = r.left + r.width / 2;
                    const y = r.top + r.height / 2;
                    const hit = document.elementFromPoint(x, y);
                    return !!hit && (hit === el || el.contains(hit));
                }"""
            )
            self.browser_check.update(
                {
                    "page_url": page_url,
                    "input_visible": bool(visible),
                    "input_box": box,
                    "hit_test_ok": bool(hit_test_ok),
                }
            )
            self.require(
                "local_page_visible_and_hit_test",
                bool(visible) and bool(box) and bool(hit_test_ok),
                f"本地测试页输入框可见={visible}，box={box}，命中测试={hit_test_ok}",
            )

            t_interaction = time.monotonic()
            locator.click()
            focused = page.evaluate(
                """() => {
                    const el = document.getElementById('probe-input');
                    return document.activeElement === el || el.contains(document.activeElement);
                }"""
            )
            self.browser_check["focused"] = bool(focused)
            self.require("browser_focus_input", bool(focused), "真实点击后 document.activeElement 位于输入框内")

            page.keyboard.type(PROBE_TEXT)
            typed_value = page.evaluate("() => document.getElementById('probe-input').textContent")
            typed_ok = typed_value == PROBE_TEXT
            self.browser_check["typed_text"] = typed_value
            self.browser_check["typed_ok"] = typed_ok
            self.require("browser_type_text", typed_ok, f"键入内容 {typed_value!r}")

            page.keyboard.press("Control+A")
            page.keyboard.press("Backspace")
            cleared_value = page.evaluate("() => document.getElementById('probe-input').textContent")
            cleared_ok = (cleared_value or "") == ""
            self.browser_check["cleared_text"] = cleared_value
            self.browser_check["cleared_ok"] = cleared_ok
            self.require("browser_clear_input", cleared_ok, f"Ctrl+A + Backspace 清空后内容 {cleared_value!r}")

            submit_count = page.evaluate("() => window.__submitCount")
            submit_events = page.evaluate("() => window.__submitEvents")
            url_unchanged = page.url == page_url
            self.browser_check.update(
                {
                    "submit_count": submit_count,
                    "submit_events": submit_events,
                    "url_unchanged": url_unchanged,
                    "url_after": page.url,
                }
            )
            self.require(
                "browser_did_not_submit",
                submit_count == 0 and not submit_events and url_unchanged,
                f"提交计数={submit_count}，事件={submit_events}，URL 未变化={url_unchanged}",
            )
            self.timings["browser_interaction_ms"] = ms_since(t_interaction)

            cookies = context.cookies()
            local_storage_items = page.evaluate("() => window.localStorage.length")
            fresh_ok = len(cookies) == 0 and local_storage_items == 0
            self.browser_check.update(
                {
                    "fresh_context": fresh_ok,
                    "cookies_count": len(cookies),
                    "local_storage_items": local_storage_items,
                    "viewport": {"width": 1280, "height": 800},
                }
            )
            self.require(
                "browser_anonymous_fresh_context",
                fresh_ok,
                f"全新未登录上下文：cookies={len(cookies)}，localStorage={local_storage_items}",
            )

            external_requests = [
                url
                for url in requests_seen
                if not (urllib.parse.urlsplit(url).hostname == "127.0.0.1" and urllib.parse.urlsplit(url).port == APP_PORT)
            ]
            self.browser_check["requests"] = sorted(set(requests_seen))
            self.browser_check["external_requests"] = external_requests
            self.require(
                "browser_no_external_requests",
                not external_requests,
                f"页面请求 {sorted(set(requests_seen))}；外部请求 {external_requests}",
            )

            t_cleanup = time.monotonic()
            page.close()
            context.close()
        finally:
            cleanup_start = t_cleanup if t_cleanup is not None else time.monotonic()
            if browser is not None:
                try:
                    browser.close()
                except Exception:
                    pass
            try:
                playwright.stop()
            except Exception:
                pass
            self.timings["browser_process_cleanup_ms"] = ms_since(cleanup_start)

        self.check_signal()
        residual_patterns = ["chrome-headless-shell", "headless_shell", "playwright/driver"]
        if self.tmp_dir is not None:
            residual_patterns.append(str(self.tmp_dir))
        wait_until(lambda: not matching_processes(residual_patterns), timeout=3.0)
        residuals = matching_processes(residual_patterns)
        self.cleanup_report["browser_processes_residual"] = residuals
        self.require(
            "browser_processes_exited",
            not residuals,
            f"浏览器与 Playwright 驱动进程已退出，残留={residuals}",
        )

        leftovers: list[str] = []
        if self.tmp_dir is not None and self.tmp_dir.exists():
            leftovers = sorted(str(path.relative_to(self.tmp_dir)) for path in self.tmp_dir.rglob("*"))
        self.cleanup_report["browser_temp_leftovers"] = leftovers
        profile_leftovers = [item for item in leftovers if "playwright" in item.lower()]
        self.record_check(
            "browser_temp_cleaned",
            not profile_leftovers,
            f"浏览器临时目录残留={leftovers}",
        )
        self.sampler.set_phase("post_browser")  # type: ignore[union-attr]

    # ---------- 主流程 ----------

    def prepare_runtime(self) -> None:
        self.runtime_dir = Path(tempfile.mkdtemp(prefix="proxyhub-selfcheck-"))
        self.tmp_dir = self.runtime_dir / "tmp"
        self.mihomo_home = self.runtime_dir / "mihomo-home"
        self.tmp_dir.mkdir(mode=0o700)
        self.mihomo_home.mkdir(mode=0o700)
        self.config_path = self.runtime_dir / "mihomo-selfcheck.yaml"
        os.environ["TMPDIR"] = str(self.tmp_dir)
        tempfile.tempdir = str(self.tmp_dir)
        os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(BROWSER_ROOT))
        self.sampler = MemorySampler()
        self.sampler.start()
        self.sampler.set_phase("baseline")

    def run(self) -> int:
        signal.signal(signal.SIGTERM, self._on_signal)
        signal.signal(signal.SIGINT, self._on_signal)
        log(f"开始自检（pid={os.getpid()}，架构={platform.machine()}）")
        try:
            self.prepare_runtime()
            self.collect_runtime_info()
            self.check_image_payload()

            t_app = time.monotonic()
            self.start_app_stub()
            self.timings["app_stub_listen_ms"] = ms_since(t_app)

            self.check_signal()
            self.start_mihomo()
            self.check_signal()
            self.run_browser_check()
            self.check_signal()

            self.evaluate_listener_bindings("post_browser_listener_bindings")
            self.sampler.set_phase("post_browser")  # type: ignore[union-attr]
            self.check_mihomo_log_still_clean()

            self.timings["checks_complete_ms"] = ms_since(self.started_monotonic)
            self.write_ready_file()
            self.wait_hold_if_requested()
        except SelfCheckError as exc:
            self.error = str(exc)
            log(f"自检失败：{self.error}")
        except Exception as exc:  # 保留堆栈便于排查
            self.error = f"{type(exc).__name__}: {exc}"
            log(f"自检异常：{self.error}")
            traceback.print_exc()
        finally:
            self.cleanup()

        self.finalize_report()
        try:
            self.write_report()
        except OSError as exc:
            log(f"写入自检报告失败：{exc}")
            return 1
        passed = self.error is None and all(item["passed"] for item in self.checks)
        log(
            f"自检{'通过' if passed else '未通过'}：共 {len(self.checks)} 项，"
            f"失败 {sum(1 for item in self.checks if not item['passed'])} 项，"
            f"耗时 {self.timings.get('total_ms', 0)} ms"
        )
        return 0 if passed else 1

    def _on_signal(self, signum, frame) -> None:
        del signum, frame
        self.stop_event.set()

    def check_mihomo_log_still_clean(self) -> None:
        log_text = self._mihomo_log_text()
        errors = [line for line in log_text.splitlines() if "level=error" in line or "level=fatal" in line]
        warnings = [line for line in log_text.splitlines() if "level=warning" in line]
        self.versions["mihomo_log_lines"] = len(log_text.splitlines())
        self.versions["mihomo_log_error_lines"] = len(errors)
        self.versions["mihomo_log_warning_lines"] = len(warnings)
        self.require("mihomo_log_no_errors", not errors, f"Mihomo 日志 {len(log_text.splitlines())} 行，错误 {len(errors)} 行")

    def write_ready_file(self) -> None:
        if not self.args.ready_file:
            return
        payload = {
            "status": "ready",
            "pid": os.getpid(),
            "started_at_utc": self.started_at_utc,
            "ready_at_utc": utc_now(),
            "checks_passed": len([item for item in self.checks if item["passed"]]),
            "timings": dict(self.timings),
        }
        write_json_atomic(Path(self.args.ready_file), payload)
        log(f"已写入就绪标记：{self.args.ready_file}")

    def wait_hold_if_requested(self) -> None:
        hold_seconds = max(0, int(self.args.hold_on_success))
        if hold_seconds <= 0:
            return
        self.holding = True
        log(f"自检项目已通过，保持运行最多 {hold_seconds} 秒等待宿主检查；收到 SIGTERM 后清理退出。")
        t_hold = time.monotonic()
        while not self.stop_event.is_set() and time.monotonic() - t_hold < hold_seconds:
            self.stop_event.wait(0.1)
        self.timings["hold_ms"] = ms_since(t_hold)
        self.cleanup_report["hold_stopped_by_signal"] = self.stop_event.is_set()
        self.holding = False
        log(
            "保持阶段结束："
            + ("收到终止信号，开始清理。" if self.stop_event.is_set() else "达到保持时长上限，开始清理。")
        )

    # ---------- 清理 ----------

    def cleanup(self) -> None:
        if self.cleanup_started:
            return
        self.cleanup_started = True
        t_cleanup = time.monotonic()
        log("开始清理自检资源与子进程…")

        # 1. 关闭应用入口占位服务
        self.stop_app_stub()

        # 2. 停止 Mihomo
        if self.mihomo_proc is not None:
            if self.mihomo_proc.poll() is None:
                try:
                    self.mihomo_proc.terminate()
                    self.mihomo_proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    self.mihomo_proc.kill()
                    self.mihomo_proc.wait(timeout=3.0)
            self.cleanup_report["mihomo_exit_code"] = self.mihomo_proc.returncode
            self.cleanup_report["mihomo_exited"] = self.mihomo_proc.poll() is not None
        if self.mihomo_log_handle is not None:
            try:
                self.mihomo_log_handle.flush()
                self.mihomo_log_handle.close()
            except Exception:
                pass
            self.mihomo_log_handle = None

        # 3. 端口释放检查
        def ports_closed() -> bool:
            listening = read_listening_tcp()
            return not any(
                item["port"] in (APP_PORT, CONTROLLER_PORT, PROBE_PORT) for item in listening
            )

        closed = wait_until(ports_closed, timeout=3.0)
        remaining_listeners = read_listening_tcp()
        self.cleanup_report["remaining_listeners"] = remaining_listeners
        self.cleanup_report["listeners_closed"] = closed
        self.record_check(
            "cleanup_ports_closed",
            closed,
            f"应用入口/控制接口/探测监听器端口均已关闭，剩余监听={remaining_listeners}",
        )

        # 4. 残留进程检查
        residual_patterns = ["/usr/local/bin/mihomo", "chrome-headless-shell", "headless_shell", "playwright/driver"]
        wait_until(lambda: not matching_processes(residual_patterns), timeout=3.0)
        residuals = matching_processes(residual_patterns)
        self.cleanup_report["residual_processes"] = residuals
        self.record_check(
            "cleanup_no_residual_processes",
            not residuals,
            f"Mihomo/浏览器/Playwright 进程均已退出，残留={residuals}",
        )

        # 5. 记录内存峰值（在删除运行目录前读取）
        sampled = {}
        if self.sampler is not None:
            self.sampler.set_phase("cleanup")
            self.sampler.stop()
            sampled = {
                phase: round(max(values) / (1024.0 * 1024.0), 1)
                for phase, values in self.sampler.samples.items()
                if values
            }
        peak = cgroup_memory_peak()
        events = cgroup_memory_events()
        sampled_peak = None
        if self.sampler is not None and self.sampler.samples:
            sampled_peak = max(max(values) for values in self.sampler.samples.values())
        self.memory = {
            "cgroup_version": self.runtime.get("cgroup_version"),
            "limit_bytes": cgroup_memory_limit(),
            "limit_mib": mib(cgroup_memory_limit()),
            "peak_bytes": peak,
            "peak_mib": mib(peak),
            "sampled_peak_mib": mib(sampled_peak),
            "phase_peak_mib": sampled,
            "memory_events": events,
            "oom_kill": events.get("oom_kill", 0),
        }
        self.record_check(
            "memory_no_oom",
            events.get("oom_kill", 0) == 0,
            f"cgroup 峰值 {mib(peak)} MiB（限制 {mib(cgroup_memory_limit())} MiB），oom_kill={events.get('oom_kill', 0)}",
        )

        # 6. 删除临时运行目录
        removed = False
        if self.runtime_dir is not None:
            try:
                shutil.rmtree(self.runtime_dir, ignore_errors=False)
            except OSError as exc:
                log(f"删除临时目录失败：{exc}")
            removed = not self.runtime_dir.exists()
        self.cleanup_report["runtime_dir_removed"] = removed
        self.record_check(
            "cleanup_runtime_dir_removed",
            removed,
            f"临时目录 {self.runtime_dir} 已删除",
        )

        self.timings["cleanup_ms"] = ms_since(t_cleanup)
        self.timings["total_ms"] = ms_since(self.started_monotonic)
        log("清理完成。")

    # ---------- 报告 ----------

    def finalize_report(self) -> None:
        self.finished_at_utc = utc_now()
        passed = self.error is None and all(item["passed"] for item in self.checks)
        self.report = {
            "schema": "proxyhub.container.selfcheck.v1",
            "status": "passed" if passed else "failed",
            "error": self.error,
            "started_at_utc": self.started_at_utc,
            "finished_at_utc": self.finished_at_utc,
            "duration_ms": self.timings.get("total_ms"),
            "runtime": self.runtime,
            "versions": self.versions,
            "network": self.network,
            "browser_check": self.browser_check,
            "timings_ms": self.timings,
            "memory": self.memory,
            "cleanup": self.cleanup_report,
            "checks": self.checks,
        }

    def write_report(self) -> None:
        report_path = Path(self.args.report)
        write_json_atomic(report_path, self.report)
        log(f"自检报告已写入：{report_path}")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub 单容器自检")
    parser.add_argument("--report", default="/tmp/proxyhub-selfcheck-report.json", help="JSON 报告输出路径")
    parser.add_argument("--ready-file", default=None, help="自检通过后写入的就绪标记路径")
    parser.add_argument(
        "--hold-on-success",
        type=int,
        default=0,
        help="自检项目全部通过后保持运行等待宿主检查的秒数（用于验证端口开放与优雅退出）",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    return SelfChecker(args).run()


if __name__ == "__main__":
    sys.exit(main())
