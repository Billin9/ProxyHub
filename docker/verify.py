#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""ProxyHub 单容器验证入口（PH03，宿主侧）。

职责：
1. 按指定平台构建容器镜像（默认 linux/arm64，或 linux/amd64）；
2. 仅在 127.0.0.1 上发布应用入口 8080/tcp，启动容器执行内置自检；
3. 在容器保持阶段从宿主侧复核端口映射、内核监听绑定、控制接口鉴权与应用入口可达性；
4. 发送 SIGTERM 验证优雅退出与清理，采集镜像体积、启动耗时和内存；
5. 输出 JSON 记录，明确区分原生运行、模拟运行和只构建。

仅使用 Python 标准库与 Docker CLI；不会推送或发布镜像。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import platform
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

DOCKER_DIR = Path(__file__).resolve().parent
DEFAULT_IMAGE_REPO = "proxyhub/container"
APP_PORT = 8080
CONTROLLER_PORT = 19090
PROBE_PORT = 18101


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def log(message: str) -> None:
    print(f"[verify] {message}", flush=True)


def ms_since(start: float) -> float:
    return round((time.monotonic() - start) * 1000.0, 1)


def mib(value: int | None) -> float | None:
    if value is None:
        return None
    return round(value / (1024.0 * 1024.0), 1)


def normalize_arch(arch: str) -> str:
    value = (arch or "").lower()
    if value in ("aarch64", "arm64", "arm64/v8"):
        return "arm64"
    if value in ("x86_64", "amd64", "x86-64"):
        return "amd64"
    return value


def run_cmd(args: list[str], timeout: float = 120.0, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"命令失败（exit={proc.returncode}）：{' '.join(args)}\n"
            f"stdout:\n{proc.stdout[-2000:]}\nstderr:\n{proc.stderr[-2000:]}"
        )
    return proc


def run_cmd_bytes(args: list[str], timeout: float = 60.0) -> tuple[int, str]:
    proc = subprocess.run(args, capture_output=True, timeout=timeout, check=False)
    out = proc.stdout.decode("utf-8", "replace") + proc.stderr.decode("utf-8", "replace")
    return proc.returncode, out


def decode_ipv4(hex_addr: str) -> str:
    return socket.inet_ntoa(struct.pack("<I", int(hex_addr, 16)))


def decode_ipv6(hex_addr: str) -> str:
    words = [int(hex_addr[i : i + 8], 16) for i in range(0, 32, 8)]
    raw = b"".join(struct.pack("<I", word) for word in words)
    return socket.inet_ntop(socket.AF_INET6, raw)


def parse_proc_net_tcp(text: str) -> list[dict]:
    observed: set[tuple[str, str, int]] = set()
    for raw_line in text.splitlines():
        parts = raw_line.split()
        if len(parts) < 4 or parts[3] != "0A" or ":" not in parts[1]:
            continue
        try:
            addr_hex, port_hex = parts[1].split(":")
            port = int(port_hex, 16)
            if len(addr_hex) == 8:
                address, proto = decode_ipv4(addr_hex), "tcp"
            elif len(addr_hex) == 32:
                address, proto = decode_ipv6(addr_hex), "tcp6"
            else:
                continue
        except (ValueError, OSError):
            continue
        observed.add((proto, address, port))
    return [
        {"protocol": proto, "address": address, "port": port}
        for proto, address, port in sorted(observed, key=lambda item: (item[2], item[0], item[1]))
    ]


def is_loopback(address: str) -> bool:
    return address in ("127.0.0.1", "::1") or address.startswith("127.")


def is_wildcard(address: str) -> bool:
    return address in ("0.0.0.0", "::")


def try_connect(host: str, port: int, timeout: float = 1.0) -> dict:
    t_start = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return {"reachable": True, "error": None, "elapsed_ms": ms_since(t_start)}
    except OSError as exc:
        return {"reachable": False, "error": f"{type(exc).__name__}: {exc}", "elapsed_ms": ms_since(t_start)}


def host_http_get(url: str, timeout: float = 5.0) -> tuple[int, bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout) as response:
            return response.status, response.read(4096)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(4096)


class VerifyError(RuntimeError):
    pass


class Verifier:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.target_platform = self._normalize_platform(args.platform)
        self.target_arch = self.target_platform.split("/")[-1]
        self.image_tag = args.image_tag or f"{DEFAULT_IMAGE_REPO}:verify-{self.target_arch}"
        self.container_name = f"proxyhub-selfcheck-{self.target_arch}-{os.getpid()}"
        self.started_at_utc = utc_now()
        self.finished_at_utc: str | None = None
        self.error: str | None = None
        self.checks: list[dict] = []
        self.notes: dict = {}
        self.image_info: dict = {}
        self.execution: dict = {}
        self.run_info: dict = {}
        self.selfcheck_report: dict | None = None
        self.outdir: Path | None = None
        self.container_created = False
        self.image_built = False
        self.host_ports_before: dict = {}

    @staticmethod
    def _normalize_platform(value: str) -> str:
        aliases = {
            "arm64": "linux/arm64",
            "linux/arm64": "linux/arm64",
            "arm64/v8": "linux/arm64",
            "amd64": "linux/amd64",
            "x86_64": "linux/amd64",
            "linux/amd64": "linux/amd64",
        }
        normalized = aliases.get(value)
        if not normalized:
            raise SystemExit(f"不支持的平台 {value!r}，可选 linux/arm64 或 linux/amd64")
        return normalized

    # ---------- 检查记录 ----------

    def record(self, name: str, passed: bool, detail: str) -> bool:
        self.checks.append({"name": name, "passed": bool(passed), "detail": detail})
        log(f"{'通过' if passed else '失败'}：{name} — {detail}")
        return bool(passed)

    def require(self, name: str, passed: bool, detail: str) -> None:
        if not self.record(name, passed, detail):
            raise VerifyError(f"{name}：{detail}")

    # ---------- 环境与镜像 ----------

    def detect_environment(self) -> None:
        docker_version_raw = run_cmd(["docker", "version", "--format", "{{json .}}"]).stdout
        docker_version = json.loads(docker_version_raw)
        info_raw = run_cmd(["docker", "info", "--format", "{{json .}}"]).stdout
        info = json.loads(info_raw)
        host_machine = platform.machine()
        engine_arch = info.get("Architecture", "")
        host_arch = normalize_arch(host_machine)
        normalized_engine = normalize_arch(engine_arch)

        if self.args.build_only:
            mode = "build-only"
            mode_note = "只执行镜像构建并记录镜像元数据，未启动容器。"
        elif normalized_engine == self.target_arch:
            if host_arch == normalized_engine:
                mode = "native"
                mode_note = (
                    "目标架构与宿主及 Docker 引擎架构一致，容器在 Linux 引擎中按目标指令集原生执行"
                    "（本机为虚拟化 Linux 引擎，非裸机硬件）。"
                )
            else:
                mode = "native-engine"
                mode_note = "目标架构与 Docker 引擎架构一致，但宿主架构不同；由引擎原生执行。"
        else:
            mode = "emulated"
            mode_note = (
                f"目标架构 {self.target_arch} 与 Docker 引擎架构 {normalized_engine} 不同，"
                "容器经引擎模拟执行；耗时与内存结果不代表目标架构原生硬件表现。"
            )

        self.execution = {
            "mode": mode,
            "mode_note": mode_note,
            "target_platform": self.target_platform,
            "host_machine": host_machine,
            "host_arch": host_arch,
            "host_platform": platform.platform(),
            "verify_python": platform.python_version(),
            "docker_engine_arch": engine_arch,
            "docker_engine_arch_normalized": normalized_engine,
            "docker_engine_os": info.get("OperatingSystem"),
            "docker_server_version": docker_version.get("Server", {}).get("Version"),
            "docker_client_version": docker_version.get("Client", {}).get("Version"),
            "docker_engine_name": info.get("Name"),
            "docker_cpus": info.get("NCPU"),
            "docker_memory_bytes": info.get("MemTotal"),
            "docker_memory_mib": mib(info.get("MemTotal")),
            "docker_cgroup_version": info.get("CgroupVersion"),
            "docker_storage_driver": info.get("Driver"),
            "docker_kernel_version": info.get("KernelVersion"),
        }

        # 记录启动前宿主机 19090/18101 是否已有监听，避免把无关宿主服务误判为容器暴露。
        self.host_ports_before = {
            str(port): try_connect("127.0.0.1", port, timeout=0.5) for port in (CONTROLLER_PORT, PROBE_PORT)
        }

    def build_image(self) -> None:
        dockerfile = DOCKER_DIR / "Dockerfile"
        log(f"构建 {self.target_platform} 镜像 {self.image_tag}（上下文 {DOCKER_DIR.parent}）")
        t_build = time.monotonic()
        try:
            proc = run_cmd(
                [
                    "docker",
                    "buildx",
                    "build",
                    "--load",
                    "--platform",
                    self.target_platform,
                    "-f",
                    str(dockerfile),
                    "-t",
                    self.image_tag,
                    str(DOCKER_DIR.parent),
                ],
                timeout=1800,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise VerifyError(f"镜像构建超时：{exc}") from exc
        build_seconds = ms_since(t_build) / 1000.0
        if proc.returncode != 0:
            raise VerifyError(
                f"镜像构建失败（exit={proc.returncode}）：\n{proc.stdout[-3000:]}\n{proc.stderr[-3000:]}"
            )
        self.image_built = True
        inspect_raw = run_cmd(["docker", "image", "inspect", self.image_tag]).stdout
        image = json.loads(inspect_raw)[0]
        config = image.get("Config", {})
        exposed = sorted((config.get("ExposedPorts") or {}).keys())
        self.image_info = {
            "tag": self.image_tag,
            "id": image.get("Id"),
            "created": image.get("Created"),
            "size_bytes": image.get("Size"),
            "size_mib": mib(image.get("Size")),
            "architecture": image.get("Architecture"),
            "os": image.get("Os"),
            "user": config.get("User"),
            "exposed_ports": exposed,
            "entrypoint": config.get("Entrypoint"),
            "cmd": config.get("Cmd"),
            "working_dir": config.get("WorkingDir"),
            "labels": config.get("Labels") or {},
            "env": config.get("Env") or [],
            "layer_count": len(image.get("RootFS", {}).get("Layers", [])),
            "build_seconds": round(build_seconds, 2),
        }
        self.record(
            "image_built",
            image.get("Architecture") == "arm64" if self.target_arch == "arm64" else image.get("Architecture") == "amd64",
            f"镜像 {self.image_tag}，架构 {image.get('Architecture')}，大小 {mib(image.get('Size'))} MiB，构建 {build_seconds:.1f} s",
        )
        self.require(
            "image_exposes_only_app_entry",
            exposed == ["8080/tcp"],
            f"镜像 ExposedPorts={exposed}，仅开放应用入口 8080/tcp",
        )

    # ---------- 容器运行与宿主检查 ----------

    def start_container(self) -> None:
        assert self.outdir is not None
        memory_limit = self.args.memory_limit
        cmd = [
            "docker",
            "run",
            "-d",
            "--name",
            self.container_name,
            "--platform",
            self.target_platform,
            "-p",
            f"127.0.0.1::{APP_PORT}",
            "-v",
            f"{self.outdir}:/out",
            "--security-opt",
            "no-new-privileges:true",
        ]
        if memory_limit and memory_limit.lower() != "none":
            cmd.extend(["--memory", memory_limit, "--memory-swap", memory_limit])
        cmd.extend(
            [
                self.image_tag,
                "selfcheck",
                "--report",
                "/out/report.json",
                "--ready-file",
                "/out/ready.json",
                "--hold-on-success",
                "120",
            ]
        )
        self.notes["container_memory_limit"] = memory_limit
        t_start = time.monotonic()
        log(f"启动容器 {self.container_name}（仅发布 127.0.0.1::8080，内存限制 {memory_limit}）")
        proc = run_cmd(cmd, timeout=120, check=False)
        if proc.returncode != 0:
            raise VerifyError(f"docker run 失败：\n{proc.stdout}\n{proc.stderr}")
        self.container_created = True
        ready_file = self.outdir / "ready.json"
        deadline = time.monotonic() + 240.0
        ready_payload = None
        while time.monotonic() < deadline:
            if ready_file.exists():
                try:
                    payload = json.loads(ready_file.read_text(encoding="utf-8"))
                    if payload.get("status") == "ready":
                        ready_payload = payload
                        break
                except (OSError, ValueError):
                    pass
            inspect = self.inspect_container()
            if not inspect.get("State", {}).get("Running", False):
                logs = run_cmd(["docker", "logs", self.container_name], check=False)
                report_path = self.outdir / "report.json"
                report_text = report_path.read_text(encoding="utf-8") if report_path.exists() else "(无报告文件)"
                raise VerifyError(
                    f"容器在自检完成前退出（exit={inspect.get('State', {}).get('ExitCode')}）：\n"
                    f"logs:\n{logs.stdout[-2000:]}{logs.stderr[-2000:]}\nreport:\n{report_text[-3000:]}"
                )
            time.sleep(0.05)
        if ready_payload is None:
            raise VerifyError("等待容器自检就绪超时（120 秒内未写入 ready.json）")
        self.run_info["host_run_to_ready_ms"] = ms_since(t_start)
        self.run_info["ready_payload"] = ready_payload
        self.record(
            "container_selfcheck_ready",
            True,
            f"容器启动到就绪 {self.run_info['host_run_to_ready_ms']} ms，"
            f"容器内自检阶段耗时 {ready_payload.get('timings', {}).get('checks_complete_ms')} ms",
        )

    def inspect_container(self) -> dict:
        proc = run_cmd(["docker", "inspect", self.container_name], check=False)
        if proc.returncode != 0:
            return {}
        try:
            return json.loads(proc.stdout)[0]
        except (ValueError, IndexError):
            return {}

    def run_host_checks(self) -> None:
        inspect = self.inspect_container()
        if not inspect:
            raise VerifyError("无法检查运行中的容器")
        network = inspect.get("NetworkSettings", {})
        ports = network.get("Ports", {}) or {}
        published = {
            "all_ports": sorted(ports.keys()),
            "bindings": [],
        }
        for container_port, bindings in sorted(ports.items()):
            for binding in bindings or []:
                published["bindings"].append(
                    {
                        "container_port": container_port,
                        "host_ip": binding.get("HostIp"),
                        "host_port": binding.get("HostPort"),
                    }
                )
        self.run_info["published_ports"] = published
        self.require(
            "container_publishes_only_app_entry",
            published["all_ports"] == ["8080/tcp"]
            and len(published["bindings"]) == 1
            and published["bindings"][0]["host_ip"] == "127.0.0.1"
            and str(published["bindings"][0]["container_port"]) == "8080/tcp",
            f"容器端口映射：{published}",
        )
        host_port = int(published["bindings"][0]["host_port"])

        # 从宿主访问应用入口
        health_url = f"http://127.0.0.1:{host_port}/__selfcheck/health"
        t_health = time.monotonic()
        try:
            status, body = host_http_get(health_url, timeout=5.0)
            payload = json.loads(body.decode("utf-8"))
        except Exception as exc:
            raise VerifyError(f"宿主访问应用入口失败 {health_url}：{exc}") from exc
        health = {
            "url": health_url,
            "status": status,
            "body": payload,
            "elapsed_ms": ms_since(t_health),
        }
        self.run_info["host_health"] = health
        self.require(
            "host_can_reach_app_entry_only",
            status == 200 and payload.get("status") == "ok",
            f"宿主访问 {health_url} 返回 HTTP {status}，耗时 {health['elapsed_ms']} ms",
        )

        # 从宿主检查未发布的控制接口与探测监听器端口
        container_ip = network.get("IPAddress") or ""
        if not container_ip:
            networks = network.get("Networks") or {}
            for entry in networks.values():
                if entry.get("IPAddress"):
                    container_ip = entry["IPAddress"]
                    break
        self.run_info["container_ip"] = container_ip
        connect_checks = {}
        for label, host, port in [
            ("host_loopback_controller", "127.0.0.1", CONTROLLER_PORT),
            ("host_loopback_probe", "127.0.0.1", PROBE_PORT),
        ]:
            result = try_connect(host, port, timeout=0.8)
            before = self.host_ports_before.get(str(port), {}).get("reachable", False)
            result["reachable_before"] = before
            connect_checks[label] = result
        if container_ip:
            for label, port in [
                ("container_ip_app_entry", APP_PORT),
                ("container_ip_controller", CONTROLLER_PORT),
                ("container_ip_probe", PROBE_PORT),
            ]:
                connect_checks[label] = try_connect(container_ip, port, timeout=1.0)
        self.run_info["host_connect_checks"] = connect_checks

        host_loopback_ok = all(
            (not connect_checks[label]["reachable"]) or connect_checks[label]["reachable_before"]
            for label in ("host_loopback_controller", "host_loopback_probe")
        )
        self.require(
            "host_loopback_does_not_expose_controller_or_probe",
            host_loopback_ok,
            f"宿主 127.0.0.1:{CONTROLLER_PORT}/{PROBE_PORT} 未被容器新开放："
            f"{connect_checks['host_loopback_controller']} / {connect_checks['host_loopback_probe']}",
        )
        if container_ip:
            container_ip_ok = not connect_checks["container_ip_controller"]["reachable"] and not connect_checks[
                "container_ip_probe"
            ]["reachable"]
            self.require(
                "container_ip_does_not_reach_controller_or_probe",
                container_ip_ok,
                f"从宿主直连容器 IP {container_ip}：控制接口={connect_checks['container_ip_controller']}，"
                f"探测监听器={connect_checks['container_ip_probe']}；应用入口={connect_checks['container_ip_app_entry']}",
            )
        else:
            self.notes["container_ip_check"] = "容器无 bridge IP（可能使用非默认网络），以容器内监听表和端口映射为准。"

        # 通过 docker exec 独立复核容器内监听绑定与鉴权
        tcp_code, tcp_out = run_cmd_bytes(
            ["docker", "exec", self.container_name, "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"]
        )
        if tcp_code != 0:
            raise VerifyError(f"docker exec 读取 /proc/net/tcp 失败：{tcp_out}")
        listeners = parse_proc_net_tcp(tcp_out)
        self.run_info["container_observed_listeners"] = listeners
        controller_listeners = [item for item in listeners if item["port"] == CONTROLLER_PORT]
        probe_listeners = [item for item in listeners if item["port"] == PROBE_PORT]
        app_listeners = [item for item in listeners if item["port"] == APP_PORT]
        unexpected = [
            item for item in listeners if item["port"] not in (APP_PORT, CONTROLLER_PORT, PROBE_PORT)
        ]
        bindings_ok = (
            bool(controller_listeners)
            and all(is_loopback(item["address"]) for item in controller_listeners)
            and bool(probe_listeners)
            and all(is_loopback(item["address"]) for item in probe_listeners)
            and bool(app_listeners)
            and all(is_wildcard(item["address"]) for item in app_listeners)
            and not unexpected
        )
        self.require(
            "container_internal_listener_bindings",
            bindings_ok,
            f"容器内监听表：应用入口={app_listeners}，控制接口={controller_listeners}，"
            f"探测监听器={probe_listeners}，额外监听={unexpected}",
        )

        uid_code, uid_out = run_cmd_bytes(["docker", "exec", self.container_name, "id", "-u"])
        uid = uid_out.strip() if uid_code == 0 else ""
        self.run_info["container_uid"] = uid
        self.require(
            "container_runs_unprivileged",
            uid not in ("", "0"),
            f"容器内默认执行用户 uid={uid}（镜像 User={self.image_info.get('user')}）",
        )

        probe_script = (
            "import http.client, json\n"
            "def req(h):\n"
            "    c=http.client.HTTPConnection('127.0.0.1', 19090, timeout=2)\n"
            "    try:\n"
            "        c.request('GET', '/version', headers=h)\n"
            "        r=c.getresponse(); r.read(); return r.status\n"
            "    finally:\n"
            "        c.close()\n"
            "print(json.dumps({"
            "'no_auth': req({}), "
            "'wrong_auth': req({'Authorization': 'Bearer wrong-host-check'})"
            "}))\n"
        )
        auth_code, auth_out = run_cmd_bytes(
            ["docker", "exec", self.container_name, "python3", "-c", probe_script]
        )
        auth_payload = {}
        if auth_code == 0:
            try:
                auth_payload = json.loads(auth_out.strip())
            except ValueError:
                pass
        self.run_info["host_side_controller_auth"] = {
            "exit_code": auth_code,
            "payload": auth_payload,
            "stderr_stdout_tail": auth_out[-500:],
        }
        self.require(
            "controller_rejects_missing_or_wrong_secret_from_host_exec",
            auth_payload == {"no_auth": 401, "wrong_auth": 401},
            f"容器内独立查询控制接口：{auth_payload}",
        )

    def stop_and_collect(self) -> None:
        assert self.outdir is not None
        t_stop = time.monotonic()
        log("向容器发送 SIGTERM，验证清理与退出…")
        stop_proc = run_cmd(["docker", "stop", "--time", "15", self.container_name], timeout=30, check=False)
        self.run_info["host_stop_ms"] = ms_since(t_stop)
        if stop_proc.returncode != 0:
            log(f"docker stop 返回 {stop_proc.returncode}：{stop_proc.stderr.strip()}")
        inspect = self.inspect_container()
        state = inspect.get("State", {})
        self.run_info["container_exit_code"] = state.get("ExitCode")
        self.run_info["container_oom_killed"] = state.get("OOMKilled")
        self.run_info["container_finished_at"] = state.get("FinishedAt")
        logs = run_cmd(["docker", "logs", self.container_name], check=False)
        self.run_info["container_log_lines"] = len((logs.stdout + logs.stderr).splitlines())
        report_path = self.outdir / "report.json"
        if not report_path.exists():
            raise VerifyError(
                f"容器退出后未生成自检报告：logs=\n{(logs.stdout + logs.stderr)[-2000:]}"
            )
        report = json.loads(report_path.read_text(encoding="utf-8"))
        self.selfcheck_report = report
        self.require(
            "container_graceful_exit",
            state.get("ExitCode") == 0 and state.get("OOMKilled") is False,
            f"docker stop 后容器退出码={state.get('ExitCode')}，OOMKilled={state.get('OOMKilled')}，"
            f"停止耗时 {self.run_info['host_stop_ms']} ms",
        )
        self.require(
            "selfcheck_passed",
            report.get("status") == "passed",
            f"容器自检状态={report.get('status')}，失败项="
            f"{[c['name'] for c in report.get('checks', []) if not c['passed']]}",
        )
        self.require(
            "selfcheck_exit_cleanup",
            report.get("cleanup", {}).get("hold_stopped_by_signal") is True
            and report.get("cleanup", {}).get("runtime_dir_removed") is True
            and report.get("cleanup", {}).get("listeners_closed") is True,
            f"保持阶段收到信号并清理：{report.get('cleanup', {})}",
        )
        # 容器退出后，宿主映射端口应已关闭
        published = self.run_info.get("published_ports", {}).get("bindings", [])
        if published:
            host_port = int(published[0]["host_port"])
            after = try_connect("127.0.0.1", host_port, timeout=0.8)
            self.run_info["host_port_after_stop"] = after
            self.require(
                "published_port_closed_after_exit",
                not after["reachable"],
                f"容器退出后宿主映射端口 127.0.0.1:{host_port} 已关闭：{after}",
            )

    # ---------- 清理 ----------

    def cleanup_resources(self) -> None:
        if self.container_created:
            inspect = self.inspect_container()
            if inspect:
                run_cmd(["docker", "rm", "-f", self.container_name], check=False)
                log(f"已移除测试容器 {self.container_name}")
            self.run_info["container_removed"] = not self.inspect_container()
            self.container_created = False
        if self.outdir is not None and self.outdir.exists():
            shutil.rmtree(self.outdir, ignore_errors=True)
        if self.image_built and not self.args.keep_image:
            proc = run_cmd(["docker", "image", "rm", "-f", self.image_tag], check=False)
            self.image_info["removed_after_verify"] = proc.returncode == 0
            if proc.returncode == 0:
                log(f"已移除测试镜像 {self.image_tag}")
        elif self.image_built:
            self.image_info["removed_after_verify"] = False

    # ---------- 主流程 ----------

    def run(self) -> int:
        log(f"开始验证：平台 {self.target_platform}，镜像 {self.image_tag}")
        try:
            self.detect_environment()
            self.build_image()
            if self.args.build_only:
                pending = [
                    "目标架构运行验证（原生或模拟）",
                    "容器内自检、浏览器交互与进程退出清理",
                    "端口开放、控制接口鉴权与监听器回环绑定",
                    "启动耗时、镜像运行内存与资源记录",
                ]
                self.notes["pending"] = pending
                self.record(
                    "build_only_mode",
                    True,
                    "仅构建模式：已记录镜像架构、版本标签与体积，运行阶段待有对应环境后执行",
                )
            else:
                self.outdir = Path(tempfile.mkdtemp(prefix="proxyhub-verify-"))
                os.chmod(self.outdir, 0o777)
                self.start_container()
                self.run_host_checks()
                self.stop_and_collect()
        except VerifyError as exc:
            self.error = str(exc)
            log(f"验证失败：{self.error}")
        except Exception as exc:
            import traceback

            self.error = f"{type(exc).__name__}: {exc}"
            log(f"验证异常：{self.error}")
            traceback.print_exc()
        finally:
            try:
                self.cleanup_resources()
            except Exception as exc:
                log(f"清理资源异常：{exc}")
            self.finished_at_utc = utc_now()

        passed = self.error is None and all(item["passed"] for item in self.checks)
        if self.args.build_only:
            status = "built-only" if passed else "failed"
        else:
            status = "passed" if passed else "failed"
        record = {
            "schema": "proxyhub.container.verify.v1",
            "status": status,
            "error": self.error,
            "started_at_utc": self.started_at_utc,
            "finished_at_utc": self.finished_at_utc,
            "execution": self.execution,
            "image": self.image_info,
            "host_checks": self.checks,
            "run": self.run_info,
            "selfcheck": self.selfcheck_report,
            "notes": self.notes,
        }
        if self.args.output:
            output_path = Path(self.args.output)
            output_path.parent.mkdir(parents=True, exist_ok=True)
            output_path.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            log(f"验证记录已写入：{output_path}")
        log(
            f"验证结束：status={status}，模式={self.execution.get('mode')}，"
            f"检查项 {len(self.checks)}，失败 {sum(1 for c in self.checks if not c['passed'])}"
        )
        if self.args.print_json and not self.args.output:
            print(json.dumps(record, ensure_ascii=False, indent=2))
        return 0 if status in ("passed", "built-only") else 1


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub 单容器构建与验证（宿主侧）")
    parser.add_argument(
        "--platform",
        default="linux/arm64" if normalize_arch(platform.machine()) == "arm64" else "linux/amd64",
        help="目标平台：linux/arm64 或 linux/amd64（默认当前宿主架构）",
    )
    parser.add_argument("--image-tag", default=None, help="本地镜像标签")
    parser.add_argument("--output", default=None, help="JSON 记录输出路径")
    parser.add_argument("--memory-limit", default="1g", help="容器内存限制（默认 1g，传 none 表示不限制）")
    parser.add_argument("--build-only", action="store_true", help="只构建镜像，不运行容器")
    parser.add_argument("--keep-image", action="store_true", help="验证结束后保留本地镜像")
    parser.add_argument("--print-json", action="store_true", help="未指定 --output 时打印完整 JSON")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    return Verifier(args).run()


if __name__ == "__main__":
    sys.exit(main())
