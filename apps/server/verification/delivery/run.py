#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""ProxyHub PH29 干净环境 Docker 生命周期复验（启动、可信 HTTPS 基址、数据卷、
管理员初始化、订阅导入、重启/重建与旧备份恢复）。

本脚本只使用仓库内代码、脱敏 fixtures 与本地受控网络（`../e2e/mock-network.mjs`）：
- 从干净数据卷启动单容器应用镜像，核对启动、端口暴露面与数据卷；
- 通过测试 CA 校验可信 HTTPS 基址，完成管理员初始化、登录、订阅导入与发布；
- 同容器重启、原数据卷重建容器后核对密码、会话、来源缓存、发布结果与既有地址；
- 复制备份数据卷并模拟改密/撤销后的当前实例，分别验证两条旧备份恢复路径：
  1) 按宿主机可信状态记录还原权限（旧备份密码/已撤销地址不得复活）；
  2) 无法核实时经宿主机确认重设密码、清除会话并换发全部链接；
- 恢复隔离期间核对所有 HTTP 请求 503 RECOVERY_ISOLATED、禁缓存且不设 Cookie。

证据分类：受控模拟环境 + 受控 Shadowsocks 出口 + 模拟 Gemini 页面；不是真实第三方
线路、真实 Gemini 页面或真实设备验收。默认输出同目录 `record.json`（脱敏）。
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

# 复用 e2e/run.py 时不写入 __pycache__，保持工作树只包含受控文件。
sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[3]
DOCKERFILE = REPO_ROOT / "docker" / "Dockerfile"
E2E_DIR = HERE.parent / "e2e"
MOCK_NETWORK = E2E_DIR / "mock-network.mjs"
FIXTURES_DIR = REPO_ROOT / "fixtures"
ADMIN_SCRIPT = REPO_ROOT / "docker" / "admin-password.sh"
RECOVERY_SCRIPT = REPO_ROOT / "docker" / "recovery.sh"

ADMIN_PASSWORD = "ph29-delivery-admin-1"
TRUSTED_PASSWORD = "ph29-delivery-admin-2"
REISSUE_PASSWORD = "ph29-delivery-admin-3"
NEW_SOURCE_A = {"name": "主线路", "url": f"https://sources.mock.test:8443/sub-a.yaml"}
NEW_SOURCE_B = {"name": "备用线路", "url": f"https://sources.mock.test:8443/sub-b.yaml"}


def _load_e2e() -> Any:
    spec = importlib.util.spec_from_file_location("proxyhub_ph23_e2e", E2E_DIR / "run.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 e2e/run.py 复用受控网络与测试 CA 辅助函数")
    module = importlib.util.module_from_spec(spec)
    sys.modules["proxyhub_ph23_e2e"] = module
    spec.loader.exec_module(module)
    return module


e2e = _load_e2e()


def utc_now() -> str:
    return e2e.utc_now()


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def token_of_url(url: str) -> str:
    parts = url.split("/sub/", 1)
    if len(parts) != 2:
        return ""
    return parts[1].split("/", 1)[1].split("?", 1)[0]


def error_code(response: dict[str, Any]) -> str | None:
    try:
        parsed = json.loads(response["bodyText"])
        value = parsed.get("error", {}).get("code")
        return value if isinstance(value, str) else None
    except Exception:  # noqa: BLE001
        return None


def api_error_code(response: dict[str, Any]) -> str | None:
    return error_code(response)


class DeliveryRunner:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.recorder = e2e.CheckRecorder()
        self.root = Path(tempfile.mkdtemp(prefix="proxyhub-ph29-"))
        self.cert_dir = self.root / "certs"
        self.backup_tar = self.root / "volume-backup.tar"
        self.trusted_file = self.root / "trusted-state.json"
        suffix = f"{os.getpid()}"
        self.network = f"ph29-net-{suffix}"
        self.sidecar = f"ph29-mock-{suffix}"
        self.app = f"ph29-app-{suffix}"
        self.volume = f"ph29-vol-{suffix}"
        self.trusted_app = f"ph29-app-trusted-{suffix}"
        self.trusted_volume = f"ph29-vol-trusted-{suffix}"
        self.reissue_app = f"ph29-app-reissue-{suffix}"
        self.reissue_volume = f"ph29-vol-reissue-{suffix}"
        self.image = args.image or f"proxyhub/app:ph29-{suffix}"
        self.started_at = utc_now()
        self.started_monotonic = time.monotonic()
        self.sidecar_ip = ""
        self.host_proxy_port = 0
        self.base_url = ""
        self.client: Any = None
        self.image_built = False
        self.containers: list[str] = []
        self.volumes: list[str] = [self.volume, self.trusted_volume, self.reissue_volume]
        self.image_info: dict[str, Any] = {}
        self.build_info: dict[str, Any] = {}
        self.l0: dict[str, Any] = {}
        self.l1: dict[str, Any] = {}
        self.s0_cookie = ""
        self.s1_cookie = ""
        self.visible_states: list[dict[str, Any]] = []
        self.trusted_summary: dict[str, Any] = {}

    # ------------------------------------------------------------------ cleanup
    def cleanup(self) -> None:
        for name in self.containers:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
        for volume in self.volumes:
            subprocess.run(["docker", "volume", "rm", "-f", volume], capture_output=True, check=False)
        subprocess.run(["docker", "network", "rm", self.network], capture_output=True, check=False)
        if self.args.remove_image and self.image_built:
            subprocess.run(["docker", "image", "rm", "-f", self.image], capture_output=True, check=False)
        shutil.rmtree(self.root, ignore_errors=True)

    # ------------------------------------------------------------------ image
    def build_image(self) -> None:
        inspect = subprocess.run(
            ["docker", "image", "inspect", self.image],
            capture_output=True,
            text=True,
            check=False,
        )
        if self.args.no_build:
            if inspect.returncode != 0:
                raise RuntimeError(f"未找到本地镜像 {self.image}（使用了 --no-build）")
            self.build_info = {"built": False, "seconds": 0.0}
            return
        started = time.monotonic()
        cmd = [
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
        ]
        if self.args.no_cache:
            cmd.append("--no-cache")
        cmd.append(str(REPO_ROOT))
        print(f"[ph29] 构建镜像 {self.image}（{self.args.platform}）…")
        e2e.run_cmd(cmd, timeout=1800)
        self.image_built = True
        self.build_info = {
            "built": True,
            "seconds": round(time.monotonic() - started, 1),
            "noCache": bool(self.args.no_cache),
        }

    def inspect_image(self) -> None:
        info = json.loads(e2e.run_cmd(["docker", "image", "inspect", self.image]).stdout)[0]
        config = info.get("Config", {})
        self.image_info = {
            "tag": self.image,
            "id": info.get("Id"),
            "architecture": info.get("Architecture"),
            "sizeMiB": round((info.get("Size") or 0) / (1024 * 1024), 1),
            "user": config.get("User"),
            "exposedPorts": sorted((config.get("ExposedPorts") or {}).keys()),
            "labels": config.get("Labels") or {},
        }

    # ------------------------------------------------------------------ network
    def setup_network(self) -> None:
        e2e.write_certificates(self.cert_dir)
        e2e.run_cmd(["docker", "network", "create", self.network], timeout=30)
        aliases: list[str] = []
        for hostname in e2e.HOSTNAMES:
            aliases.extend(["--network-alias", hostname])
        e2e.run_cmd(
            [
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
                f"127.0.0.1::{e2e.INTERNAL_HTTPS_PORT}",
                "-v",
                f"{self.cert_dir}:/test-certs:ro",
                "-v",
                f"{FIXTURES_DIR}:/fixtures:ro",
                "-v",
                f"{E2E_DIR}:/test:ro",
                "-e",
                "MOCK_FIXTURE_DIR=/fixtures",
                "--entrypoint",
                "node",
                self.image,
                "/test/mock-network.mjs",
            ],
            timeout=60,
        )
        self.containers.append(self.sidecar)
        e2e.wait_until(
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
            label="受控网络就绪",
        )
        self.sidecar_ip = e2e.docker_exec(
            ["sh", "-c", "hostname -I | awk '{print $1}'"], self.sidecar
        ).strip()
        port_out = e2e.run_cmd(["docker", "port", self.sidecar, f"{e2e.INTERNAL_HTTPS_PORT}/tcp"]).stdout.strip()
        self.host_proxy_port = int(port_out.rsplit(":", 1)[1])
        self.base_url = f"https://hub.mock.test:{self.host_proxy_port}"
        self.client = e2e.TrustedHttpsClient("hub.mock.test", self.host_proxy_port, self.cert_dir / "ca.crt")

    def create_volume(self, name: str) -> None:
        e2e.run_cmd(["docker", "volume", "create", name], timeout=30)

    def app_env_args(self) -> list[str]:
        return [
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
            f"PROXYHUB_GEOIP_URL_TEMPLATE=https://geoip.mock.test:{e2e.INTERNAL_HTTPS_PORT}/geoip/{{ip}}",
            "-e",
            "PROXYHUB_EGRESS_REQUIRE_PROBE_ID=1",
            "-e",
            "PROXYHUB_PAGE_TIMEOUT_MS=15000",
            "-e",
            "PROXYHUB_ROUND_TIMEOUT_MS=120000",
            "-e",
            "PROXYHUB_ITEM_TIMEOUT_MS=20000",
        ]

    def run_app(self, name: str, volume: str, *, env_extra: list[str] | None = None) -> None:
        cmd = [
            "docker",
            "run",
            "-d",
            "--name",
            name,
            "--platform",
            self.args.platform,
            "--network",
            self.network,
            "--network-alias",
            "proxyhub-app",
            "--mount",
            f"source={volume},target=/data",
            "-v",
            f"{self.cert_dir}:/test-certs:ro",
            *self.app_env_args(),
            *(env_extra or []),
            self.image,
        ]
        e2e.run_cmd(cmd, timeout=60)
        if name not in self.containers:
            self.containers.append(name)

    def wait_health_status(self, expected: set[int], timeout: float = 30.0) -> dict[str, Any]:
        assert self.client is not None
        last: dict[str, Any] = {}

        def ready() -> bool:
            nonlocal last
            try:
                last = self.client.request(
                    "GET", "/api/health", expect_json=True, record_operation=False
                )
                return last["status"] in expected
            except Exception:  # noqa: BLE001
                return False

        e2e.wait_until(ready, timeout, label=f"健康检查状态进入 {sorted(expected)}")
        return last

    # ------------------------------------------------------------------ volume helpers
    def backup_volume(self, volume: str) -> None:
        e2e.run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--user",
                "0:0",
                "--entrypoint",
                "sh",
                "-v",
                f"{volume}:/data",
                "-v",
                f"{self.root}:/backup:rw",
                self.image,
                "-c",
                "tar -C /data -cf /backup/volume-backup.tar .",
            ],
            timeout=60,
        )

    def restore_volume(self, volume: str) -> None:
        self.create_volume(volume)
        e2e.run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--user",
                "0:0",
                "--entrypoint",
                "sh",
                "-v",
                f"{volume}:/data",
                "-v",
                f"{self.root}:/backup:ro",
                self.image,
                "-c",
                "tar -C /data -xf /backup/volume-backup.tar && chown -R 10001:10001 /data",
            ],
            timeout=60,
        )

    def isolate_volume_offline(self, volume: str) -> dict[str, Any]:
        proc = e2e.run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--platform",
                self.args.platform,
                "--entrypoint",
                "node",
                "--mount",
                f"source={volume},target=/data",
                self.image,
                "/app/apps/server/dist/recovery-cli.js",
                "isolate",
            ],
            timeout=60,
            check=False,
        )
        return {
            "exit": proc.returncode,
            "isolated": "恢复隔离状态" in proc.stdout or "已置为恢复隔离状态" in proc.stdout,
            "stdoutHead": proc.stdout.strip().splitlines()[:1],
        }

    def copy_volume_tree(self, volume: str) -> dict[str, Any]:
        proc = e2e.run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--platform",
                self.args.platform,
                "--entrypoint",
                "sh",
                "--mount",
                f"source={volume},target=/data",
                self.image,
                "-c",
                "test -f /data/proxyhub.sqlite && test -d /data/sources && ls -1 /data | sort",
            ],
            timeout=30,
            check=False,
        )
        return {"exit": proc.returncode, "entries": proc.stdout.strip().splitlines()}

    def wrapper(self, container: str, args: list[str], *, input_text: str | None = None, timeout: float = 120.0) -> subprocess.CompletedProcess[str]:
        return e2e.run_cmd(
            ["sh", str(RECOVERY_SCRIPT), *args],
            env={**os.environ, "PROXYHUB_CONTAINER": container},
            input_text=input_text,
            timeout=timeout,
            check=False,
        )

    # ------------------------------------------------------------------ API helpers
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
        assert self.client is not None
        return self.client.request(
            method,
            path,
            body=body,
            headers=headers,
            expect_json=expect_json,
            log_step=log_step,
            record_operation=record_operation,
        )

    def login(self, password: str) -> tuple[dict[str, Any], str]:
        assert self.client is not None
        self.client.cookie = None
        response = self.client.request(
            "POST",
            "/api/sessions",
            body={"password": password, "remember": False},
            headers={"Origin": self.base_url},
            log_step="管理员登录",
        )
        cookie = ""
        if response["status"] == 200 and response["setCookie"]:
            cookie = response["setCookie"].split(";", 1)[0]
            self.client.cookie = cookie
        return response, cookie

    def poll_sources(self, expected: dict[str, int], timeout: float = 60.0) -> list[dict[str, Any]]:
        deadline = time.monotonic() + timeout
        last: list[dict[str, Any]] = []
        while time.monotonic() < deadline:
            response = self.request("GET", "/api/sources", record_operation=False)
            data = response.get("data")
            if response["status"] == 200 and isinstance(data, list):
                last = data
                if len(data) == len(expected) and all(
                    item.get("nodeCount") == expected.get(item.get("name", ""))
                    and isinstance(item.get("updateTask"), dict)
                    and item["updateTask"].get("status") == "completed"
                    for item in data
                ):
                    return data
            time.sleep(0.4)
        raise TimeoutError(f"等待来源缓存/任务完成超时：{last}")

    def wait_full_round(self, timeout: float = 90.0) -> None:
        deadline = time.monotonic() + timeout
        last: dict[str, Any] = {}
        while time.monotonic() < deadline:
            response = self.request("GET", "/api/home/snapshot", record_operation=False)
            data = response.get("data")
            if response["status"] == 200 and isinstance(data, dict):
                last = data
                stats = data.get("stats") or {}
                if data.get("state") == "published" and stats.get("checkedCount") == 5 and stats.get("rankedNodeCount") == 3:
                    return
            time.sleep(0.4)
        raise TimeoutError(f"等待全量发布完成超时：{json.dumps(last, ensure_ascii=False)[:500]}")

    def assert_check(self, check_id: str, name: str, expected: Any, actual: Any) -> None:
        self.recorder.add(check_id, name, actual == expected, expected, actual)
        if actual != expected:
            raise AssertionError(f"{check_id} 失败：期望 {expected!r}，实际 {actual!r}")

    # ------------------------------------------------------------------ probes
    def probe_subscription_path(self, path: str, *, cookie: str | None = None) -> dict[str, Any]:
        headers = None
        if cookie is not None:
            headers = {"Cookie": cookie}
        return self.request("GET", path, headers=headers, expect_json=False)

    def probe_api(self, method: str, path: str, *, cookie: str | None = None, body: Any = None) -> dict[str, Any]:
        headers: dict[str, str] = {}
        if cookie is not None:
            headers["Cookie"] = cookie
        return self.request(method, path, body=body, headers=headers, expect_json=False)

    def isolated_state(self, stage: str, *, s0_cookie: str, l0_path: str) -> dict[str, Any]:
        health = self.request("GET", "/api/health", expect_json=False)
        root = self.request("GET", "/", expect_json=False)
        management = self.probe_api("GET", "/api/links", cookie=s0_cookie)
        login = self.request(
            "POST",
            "/api/sessions",
            body={"password": ADMIN_PASSWORD, "remember": False},
            headers={"Origin": self.base_url},
            expect_json=False,
        )
        session = self.probe_api("GET", "/api/session", cookie=s0_cookie)
        link = self.probe_subscription_path(l0_path)
        entries = {"health": health, "root": root, "management": management, "login": login, "session": session, "link": link}
        all_503 = all(item["status"] == 503 and error_code(item) == "RECOVERY_ISOLATED" for item in entries.values())
        headers_ok = all(
            item["headers"].get("cache-control") == "no-store"
            and item["headers"].get("pragma") == "no-cache"
            and item["headers"].get("x-content-type-options") == "nosniff"
            for item in entries.values()
        )
        no_cookie = all(not item.get("setCookie") for item in entries.values())
        return {
            "stage": stage,
            "isolated": all_503 and headers_ok and no_cookie,
            "health": {"status": health["status"], "code": error_code(health)},
            "root": {"status": root["status"], "code": error_code(root)},
            "management": {"status": management["status"], "code": error_code(management)},
            "login": {"status": login["status"], "code": error_code(login)},
            "session": {"status": session["status"], "code": error_code(session)},
            "link": {"status": link["status"], "code": error_code(link)},
            "headers": {"noStore": headers_ok, "noSetCookie": no_cookie},
        }

    # ------------------------------------------------------------------ main flow
    def execute(self) -> int:
        exit_code = 0
        try:
            self.build_image()
            self.inspect_image()
            self.setup_network()
            self.create_volume(self.volume)
            self.run_app(self.app, self.volume)
            health = self.wait_health_status({200})
            self.verify_startup(health)
            self.verify_trusted_base()
            self.verify_admin_init()
            self.verify_import_and_publish()
            self.verify_restart_and_recreate()
            self.verify_recovery()
            record = self.build_record()
            self.write_record(record)
            if not self.recorder.all_passed:
                exit_code = 1
            print(
                f"[ph29] 完成：检查 {record['summary']['passed']}/{record['summary']['total']} 通过，"
                f"耗时 {record['durationSeconds']} 秒"
            )
        except Exception as exc:  # noqa: BLE001
            exit_code = 1
            print(f"[ph29] 失败：{exc}", file=sys.stderr)
            try:
                record = self.build_record(error=str(exc))
                self.write_record(record)
            except Exception:  # noqa: BLE001
                pass
        finally:
            self.cleanup()
        return exit_code

    def verify_startup(self, health: dict[str, Any]) -> None:
        data = health.get("data") or {}
        self.assert_check(
            "startup.health",
            "全新数据卷首次启动：应用经可信 HTTPS 反向代理健康检查返回 200",
            {"status": 200, "service": "proxyhub", "state": "ok"},
            {"status": health["status"], "service": data.get("service"), "state": data.get("status")},
        )
        mount_info = json.loads(
            e2e.run_cmd(["docker", "inspect", "-f", "{{json .Mounts}}", self.app]).stdout
        )
        data_mounts = [m for m in mount_info if m.get("Destination") == "/data"]
        self.assert_check(
            "startup.data_volume",
            "数据卷挂载到容器 /data（命名卷）",
            {"count": 1, "type": "volume", "source": self.volume},
            {
                "count": len(data_mounts),
                "type": data_mounts[0].get("Type") if data_mounts else None,
                "source": data_mounts[0].get("Name") if data_mounts else None,
            },
        )
        tree = self.copy_volume_tree(self.volume)
        self.assert_check(
            "startup.database_created",
            "空数据卷启动后自动创建 SQLite 数据库与来源目录",
            {"exit": 0, "hasDb": True, "hasSourcesDir": True},
            {
                "exit": tree["exit"],
                "hasDb": "proxyhub.sqlite" in tree["entries"],
                "hasSourcesDir": "sources" in tree["entries"],
            },
        )
        ports = e2e.run_cmd(["docker", "port", self.app], check=False).stdout.strip()
        self.assert_check(
            "startup.exposure",
            "镜像仅声明 8080/tcp，应用容器不向宿主机发布端口，以非 root 用户 proxyhub 运行",
            {"exposedPorts": ["8080/tcp"], "publishedPorts": "", "user": "proxyhub"},
            {
                "exposedPorts": self.image_info["exposedPorts"],
                "publishedPorts": ports,
                "user": self.image_info["user"],
            },
        )

    def verify_trusted_base(self) -> None:
        response = self.request("GET", "/api/session", log_step="初始化前会话状态")
        self.assert_check(
            "trusted_base.uninitialized",
            "可信 HTTPS 基址（测试 CA 严格校验）可访问，空数据卷初始状态为未初始化",
            {"status": 200, "state": "uninitialized"},
            {"status": response["status"], "state": (response.get("data") or {}).get("state")},
        )
        cross = self.request(
            "POST",
            "/api/sessions",
            body={"password": ADMIN_PASSWORD, "remember": False},
            headers={"Origin": "https://evil.example"},
            log_step="跨站登录写入",
        )
        self.assert_check(
            "trusted_base.csrf_rejected",
            "管理写入校验可信基址来源：跨站 Origin 被拒绝（403 CSRF_REJECTED）",
            {"status": 403, "code": "CSRF_REJECTED"},
            {"status": cross["status"], "code": api_error_code(cross)},
        )

    def verify_admin_init(self) -> None:
        proc = e2e.run_cmd(
            ["sh", str(ADMIN_SCRIPT), "init"],
            input_text=f"{ADMIN_PASSWORD}\n{ADMIN_PASSWORD}\n",
            env={**os.environ, "PROXYHUB_CONTAINER": self.app},
            timeout=60,
            check=False,
        )
        self.assert_check(
            "admin.init",
            "宿主机 Docker 交互入口在空数据卷初始化管理员密码（输出不含密码）",
            {"exit": 0, "message": True, "leaksPassword": False},
            {
                "exit": proc.returncode,
                "message": "管理密码已初始化" in proc.stdout,
                "leaksPassword": ADMIN_PASSWORD in proc.stdout or ADMIN_PASSWORD in proc.stderr,
            },
        )
        if proc.returncode != 0:
            raise AssertionError(f"管理员初始化失败：{proc.stderr}")
        after = self.request("GET", "/api/session", log_step="初始化后会话状态")
        self.assert_check(
            "admin.anonymous_after_init",
            "初始化后未登录状态为 anonymous",
            "anonymous",
            (after.get("data") or {}).get("state"),
        )
        login, _ = self.login(ADMIN_PASSWORD)
        set_cookie = login["setCookie"] or ""
        attrs = {
            "secure": "; Secure" in f";{set_cookie}",
            "httponly": "; HttpOnly" in f";{set_cookie}",
            "samesite": "; SameSite=Strict" in f";{set_cookie}",
        }
        self.assert_check(
            "admin.login_cookie",
            "登录成功并签发 Secure/HttpOnly/SameSite=Strict 会话 Cookie",
            {"status": 200, "state": "authenticated", "cookie": {"secure": True, "httponly": True, "samesite": True}},
            {
                "status": login["status"],
                "state": (login.get("data") or {}).get("state"),
                "cookie": attrs,
            },
        )
        if login["status"] != 200:
            raise AssertionError(f"管理员登录失败：{login['bodyText'][:300]}")

    def verify_import_and_publish(self) -> None:
        source_ids: dict[str, str] = {}
        for source in (NEW_SOURCE_A, NEW_SOURCE_B):
            response = self.request(
                "POST",
                "/api/sources",
                body=source,
                log_step=f"导入订阅源「{source['name']}」",
            )
            self.assert_check(
                f"import.add.{source['name']}",
                f"添加订阅源「{source['name']}」立即拉取并保存脱敏清单",
                {"status": 200, "ok": True},
                {"status": response["status"], "ok": (response.get("data") or {}).get("ok")},
            )
            data = response.get("data") or {}
            source_info = data.get("source") or {}
            if source_info.get("id"):
                source_ids[source["name"]] = source_info["id"]
        sources = self.poll_sources({"主线路": 3, "备用线路": 2})
        self.assert_check(
            "import.cached",
            "两份订阅源均完成首次同步并缓存节点（3 + 2）",
            {"count": 2, "nodes": {"主线路": 3, "备用线路": 2}},
            {
                "count": len(sources),
                "nodes": {item["name"]: item["nodeCount"] for item in sources},
            },
        )
        submit = self.request(
            "POST",
            "/api/tasks",
            body={"scope": {"kind": "full"}},
            headers={"Idempotency-Key": str(__import__("uuid").uuid4())},
            log_step="提交全量检测",
        )
        self.assert_check(
            "import.full_task_submitted",
            "提交全量检测任务返回 202",
            {"status": 202},
            {"status": submit["status"]},
        )
        self.wait_full_round()
        snapshot = self.request("GET", "/api/home/snapshot", log_step="读取发布结果")
        data = snapshot.get("data") or {}
        stats = data.get("stats") or {}
        jp = next((r for r in data.get("regions", []) if r.get("regionCode") == "jp"), None)
        sg = next((r for r in data.get("regions", []) if r.get("regionCode") == "sg"), None)
        self.assert_check(
            "import.published_round",
            "全量检测完成并发布首版排名（5 检测、4 可访问、1 受限、3 排名出口）",
            {
                "state": "published",
                "checkedCount": 5,
                "webAccessibleCount": 4,
                "webRestrictedCount": 1,
                "rankedNodeCount": 3,
                "jp": ["B 共享", "A 大阪"],
                "sg": ["B 新加坡"],
            },
            {
                "state": data.get("state"),
                "checkedCount": stats.get("checkedCount"),
                "webAccessibleCount": stats.get("webAccessibleCount"),
                "webRestrictedCount": stats.get("webRestrictedCount"),
                "rankedNodeCount": stats.get("rankedNodeCount"),
                "jp": [n["name"] for n in (jp or {}).get("nodes", [])],
                "sg": [n["name"] for n in (sg or {}).get("nodes", [])],
            },
        )
        quick = self.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 1},
            log_step="签发快捷 Clash 地址",
        )
        qdata = quick.get("data") or {}
        link = qdata.get("link") or {}
        url = qdata.get("url") or ""
        self.assert_check(
            "import.quick_link_base",
            "生成的快捷订阅地址使用部署者配置的可信 HTTPS 基址",
            {"status": 200, "prefix": f"{self.base_url}/sub/clash/"},
            {
                "status": quick["status"],
                "prefix": url[: len(f"{self.base_url}/sub/clash/")],
            },
        )
        if quick["status"] != 200 or not url.startswith(f"{self.base_url}/sub/clash/"):
            raise AssertionError(f"快捷地址签发失败：{quick['status']} {quick['bodyText'][:300]}")
        path = url.split(self.base_url, 1)[1]
        content = self.probe_subscription_path(path)
        self.assert_check(
            "import.quick_link_content",
            "快捷地址经 HTTPS 返回上限 1 的 2 个合格出口，且响应禁止缓存",
            {"status": 200, "nodeCount": 2, "cacheControl": "no-store", "pragma": "no-cache", "nosniff": "nosniff"},
            {
                "status": content["status"],
                "nodeCount": e2e.count_proxy_names(content["bodyText"]),
                "cacheControl": content["headers"].get("cache-control"),
                "pragma": content["headers"].get("pragma"),
                "nosniff": content["headers"].get("x-content-type-options"),
            },
        )
        self.l0 = {
            "id": link.get("id"),
            "shortId": link.get("shortId"),
            "url": url,
            "path": path,
            "urlRedacted": e2e.redact_path(url),
            "token": token_of_url(url),
        }

    def verify_restart_and_recreate(self) -> None:
        assert self.client is not None
        self.s0_cookie = self.client.cookie or ""
        # 1) 同容器重启
        e2e.run_cmd(["docker", "restart", self.app], timeout=60)
        self.wait_health_status({200})
        after_restart = self.request("GET", "/api/session", headers={"Cookie": self.s0_cookie}, log_step="重启后会话")
        sources_restart = self.request("GET", "/api/sources", log_step="重启后来源")
        snapshot_restart = self.request("GET", "/api/home/snapshot", log_step="重启后快照")
        link_restart = self.probe_subscription_path(self.l0["path"])
        quick_again = self.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 1},
            log_step="重启后再次签发快捷地址",
        )
        restart_actual = {
            "session": (after_restart.get("data") or {}).get("state"),
            "sources": {item["name"]: item["nodeCount"] for item in (sources_restart.get("data") or [])},
            "state": (snapshot_restart.get("data") or {}).get("state"),
            "linkStatus": link_restart["status"],
            "linkNodes": e2e.count_proxy_names(link_restart["bodyText"]),
            "reused": (quick_again.get("data") or {}).get("reused"),
            "sameUrl": (quick_again.get("data") or {}).get("url") == self.l0["url"],
            "shortId": (quick_again.get("data", {}).get("link") or {}).get("shortId"),
        }
        self.assert_check(
            "restart.same_container",
            "同容器重启后会话、来源缓存、发布结果与既有地址保持可用（不换发）",
            {
                "session": "authenticated",
                "sources": {"主线路": 3, "备用线路": 2},
                "state": "published",
                "linkStatus": 200,
                "linkNodes": 2,
                "reused": True,
                "sameUrl": True,
                "shortId": self.l0["shortId"],
            },
            restart_actual,
        )
        # 2) 原数据卷重建容器
        e2e.run_cmd(["docker", "rm", "-f", self.app], timeout=60)
        self.run_app(self.app, self.volume)
        self.wait_health_status({200})
        self.client.cookie = self.s0_cookie
        after_recreate = self.request("GET", "/api/session", headers={"Cookie": self.s0_cookie}, log_step="重建后会话")
        sources_recreate = self.request("GET", "/api/sources", log_step="重建后来源")
        snapshot_recreate = self.request("GET", "/api/home/snapshot", log_step="重建后快照")
        link_recreate = self.probe_subscription_path(self.l0["path"])
        # 原密码仍可登录（新会话）
        login_again, cookie_again = self.login(ADMIN_PASSWORD)
        self.assert_check(
            "restart.recreate_same_volume",
            "使用原数据卷重建容器后密码、会话、来源缓存、发布结果与既有地址保持可用",
            {
                "session": "authenticated",
                "sources": {"主线路": 3, "备用线路": 2},
                "state": "published",
                "linkStatus": 200,
                "linkNodes": 2,
                "loginStatus": 200,
                "newCookieIssued": True,
            },
            {
                "session": (after_recreate.get("data") or {}).get("state"),
                "sources": {item["name"]: item["nodeCount"] for item in (sources_recreate.get("data") or [])},
                "state": (snapshot_recreate.get("data") or {}).get("state"),
                "linkStatus": link_recreate["status"],
                "linkNodes": e2e.count_proxy_names(link_recreate["bodyText"]),
                "loginStatus": login_again["status"],
                "newCookieIssued": bool(cookie_again),
            },
        )
        self.s0_cookie = cookie_again or self.s0_cookie
        status = self.wrapper(self.app, ["status"])
        self.assert_check(
            "restart.not_isolated",
            "正常重启与重建容器不触发恢复隔离（docker/recovery.sh status 为正常）",
            {"exit": 0, "normal": True},
            {
                "exit": status.returncode,
                "normal": "数据卷恢复隔离状态：正常" in status.stdout,
            },
        )
        self.backup_volume(self.volume)
        self.assert_check(
            "recovery.backup_created",
            "备份前数据卷已完整复制为独立归档（旧备份卷副本）",
            {"exists": True, "bytesPositive": True},
            {
                "exists": self.backup_tar.exists(),
                "bytesPositive": self.backup_tar.exists() and self.backup_tar.stat().st_size > 0,
            },
        )

    def mutate_live_state(self) -> None:
        """在当前实例上改密、撤销旧快捷地址并签发新地址，生成可信状态记录。"""
        assert self.client is not None
        # 改密：撤销全部旧会话（S0 会话失效）
        change = self.request(
            "PUT",
            "/api/password",
            body={"currentPassword": ADMIN_PASSWORD, "newPassword": TRUSTED_PASSWORD},
            log_step="备份后改密",
        )
        self.assert_check(
            "recovery.live_change_password",
            "备份后在当前实例上改密成功并撤销全部旧会话",
            {"status": 200, "changed": True},
            {"status": change["status"], "changed": (change.get("data") or {}).get("changed")},
        )
        self.client.cookie = None
        old_login, _ = self.login(ADMIN_PASSWORD)
        self.assert_check(
            "recovery.live_old_password_rejected",
            "改密后旧密码登录被拒绝（401）",
            {"status": 401},
            {"status": old_login["status"]},
        )
        login_new, cookie_new = self.login(TRUSTED_PASSWORD)
        if login_new["status"] != 200:
            raise AssertionError(f"新密码登录失败：{login_new['status']}")
        self.s1_cookie = cookie_new
        # 撤销备份中有效的旧快捷地址
        revoke = self.request(
            "POST",
            f"/api/links/{self.l0['id']}/revoke",
            body={},
            log_step="撤销快捷地址",
        )
        self.assert_check(
            "recovery.live_revoke_old_link",
            "备份后撤销旧快捷地址成功，旧地址立即 404",
            {"status": 200, "oldStatus": 404, "revoked": True},
            {
                "status": revoke["status"],
                "oldStatus": self.probe_subscription_path(self.l0["path"])["status"],
                "revoked": bool((revoke.get("data") or {}).get("link", {}).get("revokedAt")),
            },
        )
        # 签发新快捷地址（仅存在于当前实例，不在旧备份中）
        quick = self.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 1},
            log_step="备份后签发新快捷地址",
        )
        qdata = quick.get("data") or {}
        url_new = qdata.get("url") or ""
        path_new = url_new.split(self.base_url, 1)[1] if url_new.startswith(self.base_url) else ""
        content_new = self.probe_subscription_path(path_new) if path_new else {"status": 0, "bodyText": ""}
        self.assert_check(
            "recovery.live_issue_new_link",
            "备份后重新签发快捷地址得到新令牌/新短编号，新地址 200",
            {
                "status": 200,
                "newUrl": True,
                "newShortId": True,
                "newStatus": 200,
                "newNodes": 2,
            },
            {
                "status": quick["status"],
                "newUrl": bool(url_new) and url_new != self.l0["url"],
                "newShortId": bool(qdata.get("link", {}).get("shortId"))
                and qdata.get("link", {}).get("shortId") != self.l0["shortId"],
                "newStatus": content_new["status"],
                "newNodes": e2e.count_proxy_names(content_new["bodyText"]),
            },
        )
        self.l1 = {
            "id": (qdata.get("link") or {}).get("id"),
            "shortId": (qdata.get("link") or {}).get("shortId"),
            "url": url_new,
            "path": path_new,
            "urlRedacted": e2e.redact_path(url_new),
            "token": token_of_url(url_new),
        }
        # 导出外部可信状态记录
        export = e2e.run_cmd(
            ["sh", str(RECOVERY_SCRIPT), "export-trust", str(self.trusted_file)],
            env={**os.environ, "PROXYHUB_CONTAINER": self.app},
            timeout=60,
            check=False,
        )
        summary: dict[str, Any] = {"exit": export.returncode}
        if self.trusted_file.exists():
            st_mode = self.trusted_file.stat().st_mode & 0o777
            summary["mode"] = oct(st_mode)
            summary["sha256"] = sha256_file(self.trusted_file)
            raw = json.loads(self.trusted_file.read_text(encoding="utf-8"))
            summary["kind"] = raw.get("kind")
            summary["schemaVersion"] = raw.get("schemaVersion")
            payload = raw.get("payload") if isinstance(raw.get("payload"), dict) else raw
            summary["counts"] = {
                "sessions": len(payload.get("sessions") or []),
                "links": len(payload.get("issuedLinks") or payload.get("links") or []),
                "revokedTokens": len(payload.get("revokedTokens") or []),
            }
            summary["leaksSecrets"] = any(
                secret in json.dumps(raw, ensure_ascii=False)
                for secret in (ADMIN_PASSWORD, TRUSTED_PASSWORD)
            )
        secrets_in_output = any(
            secret in export.stdout or secret in export.stderr
            for secret in (ADMIN_PASSWORD, TRUSTED_PASSWORD, self.l0.get("token", ""), self.l1.get("token", ""))
        )
        self.assert_check(
            "recovery.export_trust",
            "宿主机 docker/recovery.sh export-trust 导出 0600 可信状态记录（输出不含密码或令牌）",
            {"exit": 0, "mode": "0o600", "kind": "proxyhub-trusted-state", "leaksInOutput": False},
            {
                "exit": summary.get("exit"),
                "mode": summary.get("mode"),
                "kind": summary.get("kind"),
                "leaksInOutput": secrets_in_output,
            },
        )
        self.trusted_summary = {
            "mode": summary.get("mode"),
            "kind": summary.get("kind"),
            "schemaVersion": summary.get("schemaVersion"),
            "sha256Prefix": (summary.get("sha256") or "")[:16],
            "counts": summary.get("counts"),
        }
        self.visible_states.append(
            {
                "stage": "原实例（备份后改密/撤销/新建）",
                "isolated": False,
                "password": {"old": old_login["status"], "trusted": login_new["status"]},
                "links": {"old": self.probe_subscription_path(self.l0["path"])["status"], "new": content_new["status"]},
            }
        )

    def verify_recovery(self) -> None:
        self.mutate_live_state()
        self.collect_logs_check()
        # 同一网络里只保留一个使用 proxyhub-app 别名的应用容器，避免反向代理在多容器间轮询。
        e2e.run_cmd(["docker", "rm", "-f", self.app], timeout=60, check=False)
        self.verify_trusted_record_restore()
        self.verify_reissue_restore()

    def verify_trusted_record_restore(self) -> None:
        assert self.client is not None
        self.restore_volume(self.trusted_volume)
        isolate = self.isolate_volume_offline(self.trusted_volume)
        self.assert_check(
            "recovery.trusted.isolate_volume",
            "旧备份卷副本通过一次性容器执行 recovery-cli isolate 成功置为隔离",
            {"exit": 0, "isolated": True},
            {"exit": isolate["exit"], "isolated": isolate["isolated"]},
        )
        self.run_app(self.trusted_app, self.trusted_volume)
        self.wait_health_status({503})
        state = self.isolated_state("旧卷隔离后首次请求（可信记录路径）", s0_cookie=self.s0_cookie, l0_path=self.l0["path"])
        self.visible_states.append(
            {
                "stage": "旧卷隔离后首次请求（可信记录路径）",
                "isolated": state["isolated"],
                "health": state["health"],
                "link": state["link"],
                "headers": state["headers"],
            }
        )
        self.assert_check(
            "recovery.trusted.isolated_first_request",
            "恢复隔离期间健康检查、页面、登录、旧会话、管理接口与旧地址全部 503 RECOVERY_ISOLATED 且禁缓存、不设 Cookie",
            True,
            state["isolated"],
        )
        proc = self.wrapper(
            self.trusted_app,
            ["recover", "--trusted-record", str(self.trusted_file)],
            input_text="确认\n",
        )
        secrets = (ADMIN_PASSWORD, TRUSTED_PASSWORD, self.l0.get("token", ""), self.l1.get("token", ""), "$argon2")
        leaks = any(secret in proc.stdout or secret in proc.stderr for secret in secrets if secret)
        self.assert_check(
            "recovery.trusted.recover_cmd",
            "宿主机按可信状态记录恢复权限并解除隔离（输出不含密码/令牌/哈希）",
            {"exit": 0, "restoredMessage": True, "unisolatedMessage": True, "leaks": False},
            {
                "exit": proc.returncode,
                "restoredMessage": "按可信状态记录恢复权限" in proc.stdout,
                "unisolatedMessage": "隔离已解除" in proc.stdout,
                "leaks": leaks,
            },
        )
        if proc.returncode != 0:
            raise AssertionError(f"可信记录恢复失败：{proc.stdout[-500:]}\n{proc.stderr[-500:]}")
        self.wait_health_status({200})
        status = self.wrapper(self.trusted_app, ["status"])
        self.assert_check(
            "recovery.trusted.status",
            "可信记录恢复后隔离解除并记录最近恢复动作为按可信记录还原权限",
            {"exit": 0, "normal": True, "lastAction": True},
            {
                "exit": status.returncode,
                "normal": "数据卷恢复隔离状态：正常" in status.stdout,
                "lastAction": "最近恢复：按可信记录还原权限" in status.stdout,
            },
        )
        self.client.cookie = None
        old_login, _ = self.login(ADMIN_PASSWORD)
        new_login, new_cookie = self.login(TRUSTED_PASSWORD)
        old_session = self.probe_api("GET", "/api/sources", cookie=self.s0_cookie)
        trusted_session = self.request(
            "GET", "/api/session", headers={"Cookie": self.s1_cookie}, log_step="可信记录恢复后可信会话"
        )
        old_link = self.probe_subscription_path(self.l0["path"])
        new_link = self.probe_subscription_path(self.l1["path"])
        sources = self.request("GET", "/api/sources", log_step="可信记录恢复后来源")
        snapshot = self.request("GET", "/api/home/snapshot", log_step="可信记录恢复后快照")
        actual = {
            "oldPassword": old_login["status"],
            "trustedPassword": new_login["status"],
            "oldSessionSources": old_session["status"],
            "trustedSession": (trusted_session.get("data") or {}).get("state"),
            "oldLink": old_link["status"],
            "newLink": new_link["status"],
            "newLinkNodes": e2e.count_proxy_names(new_link["bodyText"]),
            "sources": {item["name"]: item["nodeCount"] for item in (sources.get("data") or [])},
            "state": (snapshot.get("data") or {}).get("state"),
            "checkedCount": (snapshot.get("data") or {}).get("stats", {}).get("checkedCount"),
        }
        self.assert_check(
            "recovery.trusted.visible_state",
            "可信记录恢复后：旧备份密码/旧会话/已撤销地址保持失效，可信密码/会话/新地址有效，原始清单与发布结果保留",
            {
                "oldPassword": 401,
                "trustedPassword": 200,
                "oldSessionSources": 401,
                "trustedSession": "authenticated",
                "oldLink": 404,
                "newLink": 200,
                "newLinkNodes": 2,
                "sources": {"主线路": 3, "备用线路": 2},
                "state": "published",
                "checkedCount": 5,
            },
            actual,
        )
        if new_cookie:
            self.client.cookie = new_cookie
        self.visible_states.append(
            {
                "stage": "按可信记录还原后（可信记录路径）",
                "isolated": False,
                "password": {"old": old_login["status"], "trusted": new_login["status"]},
                "session": {"old": old_session["status"], "trusted": actual["trustedSession"]},
                "links": {"old": actual["oldLink"], "new": actual["newLink"]},
                "sources": actual["sources"],
            }
        )
        e2e.run_cmd(["docker", "rm", "-f", self.trusted_app], timeout=60, check=False)
        e2e.run_cmd(["docker", "volume", "rm", "-f", self.trusted_volume], timeout=60, check=False)

    def verify_reissue_restore(self) -> None:
        assert self.client is not None
        self.restore_volume(self.reissue_volume)
        isolate = self.isolate_volume_offline(self.reissue_volume)
        self.assert_check(
            "recovery.reissue.isolate_volume",
            "第二份旧备份卷副本通过一次性容器执行 recovery-cli isolate 成功置为隔离",
            {"exit": 0, "isolated": True},
            {"exit": isolate["exit"], "isolated": isolate["isolated"]},
        )
        self.run_app(self.reissue_app, self.reissue_volume)
        self.wait_health_status({503})
        state = self.isolated_state("旧卷隔离后首次请求（确认换发路径）", s0_cookie=self.s0_cookie, l0_path=self.l0["path"])
        self.visible_states.append(
            {
                "stage": "旧卷隔离后首次请求（确认换发路径）",
                "isolated": state["isolated"],
                "health": state["health"],
                "link": state["link"],
                "headers": state["headers"],
            }
        )
        self.assert_check(
            "recovery.reissue.isolated_first_request",
            "无法核实路径的隔离旧卷：全部外部请求 503 RECOVERY_ISOLATED 且禁缓存、不设 Cookie",
            True,
            state["isolated"],
        )
        proc = self.wrapper(
            self.reissue_app,
            ["recover"],
            input_text=f"确认\n{REISSUE_PASSWORD}\n{REISSUE_PASSWORD}\n",
        )
        secrets = (ADMIN_PASSWORD, TRUSTED_PASSWORD, REISSUE_PASSWORD, self.l0.get("token", ""), self.l1.get("token", ""), "$argon2")
        leaks = any(secret in proc.stdout or secret in proc.stderr for secret in secrets if secret)
        self.assert_check(
            "recovery.reissue.recover_cmd",
            "宿主机确认换发：重设密码、清除会话、换发链接并解除隔离（输出不含密码/令牌/哈希）",
            {"exit": 0, "reissuedMessage": True, "unisolatedMessage": True, "leaks": False},
            {
                "exit": proc.returncode,
                "reissuedMessage": "换发完成并已校验旧凭据与旧地址全部失效" in proc.stdout,
                "unisolatedMessage": "隔离已解除" in proc.stdout,
                "leaks": leaks,
            },
        )
        if proc.returncode != 0:
            raise AssertionError(f"确认换发失败：{proc.stdout[-500:]}\n{proc.stderr[-500:]}")
        self.wait_health_status({200})
        status = self.wrapper(self.reissue_app, ["status"])
        self.assert_check(
            "recovery.reissue.status",
            "确认换发后隔离解除并记录最近恢复动作为确认后换发全部链接",
            {"exit": 0, "normal": True, "lastAction": True},
            {
                "exit": status.returncode,
                "normal": "数据卷恢复隔离状态：正常" in status.stdout,
                "lastAction": "最近恢复：确认后换发全部链接" in status.stdout,
            },
        )
        self.client.cookie = None
        old_login, _ = self.login(ADMIN_PASSWORD)
        new_login, new_cookie = self.login(REISSUE_PASSWORD)
        old_session = self.probe_api("GET", "/api/sources", cookie=self.s0_cookie)
        old_link = self.probe_subscription_path(self.l0["path"])
        links_list = self.request("GET", "/api/links", log_step="换发后查询有效地址")
        raw_links = links_list.get("data")
        valid_links: list[dict[str, Any]] = raw_links if isinstance(raw_links, list) else []
        new_quick = next(
            (
                item
                for item in valid_links
                if item.get("kind") == "quick_provider"
                and item.get("client") == "clash"
                and item.get("regionLimit") == 1
                and item.get("valid") is True
            ),
            None,
        )
        new_path = ""
        new_content = {"status": 0, "bodyText": ""}
        if isinstance(new_quick, dict):
            new_url = str(new_quick.get("url") or "")
            if new_url.startswith(self.base_url):
                new_path = new_url.split(self.base_url, 1)[1]
                new_content = self.probe_subscription_path(new_path)
        sources = self.request("GET", "/api/sources", log_step="换发后来源")
        snapshot = self.request("GET", "/api/home/snapshot", log_step="换发后快照")
        actual = {
            "oldPassword": old_login["status"],
            "newPassword": new_login["status"],
            "oldSessionSources": old_session["status"],
            "oldLink": old_link["status"],
            "newQuickFound": new_quick is not None,
            "newUrlDiffers": bool(new_path) and new_path != self.l0["path"],
            "newShortIdDiffers": isinstance(new_quick, dict)
            and new_quick.get("shortId") != self.l0["shortId"],
            "newLinkStatus": new_content["status"],
            "newLinkNodes": e2e.count_proxy_names(new_content["bodyText"]),
            "sources": {item["name"]: item["nodeCount"] for item in (sources.get("data") or [])},
            "state": (snapshot.get("data") or {}).get("state"),
            "checkedCount": (snapshot.get("data") or {}).get("stats", {}).get("checkedCount"),
        }
        self.assert_check(
            "recovery.reissue.visible_state",
            "确认换发后：旧密码/旧会话/旧地址全部失效，新密码与新换发快捷地址有效，原始清单与发布结果保留",
            {
                "oldPassword": 401,
                "newPassword": 200,
                "oldSessionSources": 401,
                "oldLink": 404,
                "newQuickFound": True,
                "newUrlDiffers": True,
                "newShortIdDiffers": True,
                "newLinkStatus": 200,
                "newLinkNodes": 2,
                "sources": {"主线路": 3, "备用线路": 2},
                "state": "published",
                "checkedCount": 5,
            },
            actual,
        )
        self.visible_states.append(
            {
                "stage": "确认换发后（确认换发路径）",
                "isolated": False,
                "password": {"old": old_login["status"], "new": new_login["status"]},
                "session": {"old": old_session["status"]},
                "links": {"old": actual["oldLink"], "new": actual["newLinkStatus"]},
                "sources": actual["sources"],
            }
        )
        if new_cookie:
            self.client.cookie = new_cookie
        e2e.run_cmd(["docker", "rm", "-f", self.reissue_app], timeout=60, check=False)
        e2e.run_cmd(["docker", "volume", "rm", "-f", self.reissue_volume], timeout=60, check=False)

    def collect_logs_check(self) -> None:
        logs = e2e.run_cmd(["docker", "logs", self.app], timeout=30, check=False)
        text = logs.stdout + logs.stderr
        secrets = [ADMIN_PASSWORD, TRUSTED_PASSWORD, self.l0.get("token", ""), self.l1.get("token", "")]
        leaked = any(secret in text for secret in secrets if secret)
        self.assert_check(
            "logs.no_secrets",
            "主实例容器日志不包含管理员密码或订阅令牌，并以 [REDACTED] 脱敏订阅路径",
            {"leaks": False, "hasRedactedMarker": True},
            {"leaks": leaked, "hasRedactedMarker": "[REDACTED]" in text},
        )

    # ------------------------------------------------------------------ record
    def build_record(self, error: str | None = None) -> dict[str, Any]:
        branch = e2e.run_cmd(["git", "-C", str(REPO_ROOT), "rev-parse", "--abbrev-ref", "HEAD"], check=False).stdout.strip()
        head = e2e.run_cmd(["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"], check=False).stdout.strip()
        docker_version = e2e.run_cmd(["docker", "version", "--format", "{{.Server.Version}}"], check=False).stdout.strip()
        checks = self.recorder.checks
        record: dict[str, Any] = {
            "schemaVersion": 1,
            "phase": "PH29",
            "generatedAt": utc_now(),
            "startedAt": self.started_at,
            "durationSeconds": round(time.monotonic() - self.started_monotonic, 1),
            "branch": branch,
            "head": head,
            "environment": {
                "classification": "isolated_single_container_clean_volume_controlled_network",
                "evidenceCategories": {
                    "controlledEnvironment": "本地受控 HTTPS 反向代理/订阅源、受控 Shadowsocks 出口、模拟 Gemini 页面与 GeoIP（全部 *.mock.test，测试 CA 自签）",
                    "cleanDataVolume": "每条恢复路径使用独立命名卷与全新容器；旧备份卷副本由备份归档恢复得到",
                    "realThirdPartyLines": "未验证（未访问真实第三方代理节点或真实 Gemini 页面）",
                    "realDevices": "未验证（未操作真实 Clash / Quantumult X / Shadowrocket 客户端）",
                },
                "note": "本记录只验证单容器镜像在干净环境下的启动、可信基址、数据卷、管理员初始化、订阅导入、重启/重建与旧备份恢复；真实线路、真实设备与 Firefox/Safari 等未覆盖。",
            },
            "versions": {
                "host": {
                    "platform": platform.platform(),
                    "machine": platform.machine(),
                    "python": platform.python_version(),
                    "docker": docker_version,
                },
                "image": self.image_info,
                "build": self.build_info,
            },
            "inputs": {
                "dockerfile": {"path": "docker/Dockerfile", "sha256": sha256_file(DOCKERFILE)},
                "mockNetwork": {"path": "apps/server/verification/e2e/mock-network.mjs", "sha256": sha256_file(MOCK_NETWORK)},
                "composeExample": {"path": "docker/compose.example.yml", "sha256": sha256_file(REPO_ROOT / "docker" / "compose.example.yml")},
                "nginxExample": {"path": "docker/nginx-proxy.conf.example", "sha256": sha256_file(REPO_ROOT / "docker" / "nginx-proxy.conf.example")},
            },
            "checks": checks,
            "summary": {
                "passed": sum(1 for c in checks if c["passed"]),
                "total": len(checks),
                "allPassed": all(c["passed"] for c in checks) and error is None,
            },
            "links": {
                "backupOldQuick": self.l0.get("urlRedacted"),
                "liveNewQuick": self.l1.get("urlRedacted"),
                "note": "令牌已在写入记录前替换为 [REDACTED]；短编号仅用于区分记录，不是鉴权凭据。",
            },
            "trustedRecord": self.trusted_summary,
            "recoveryVisibleStates": self.visible_states,
            "pending": [
                "真实第三方代理线路、真实 Gemini 页面（受限/验证码/登录拦截反例）与真实设备客户端导入/缓存行为（第 02/12 组）",
                "真实 amd64 原生硬件运行与长时间真实负载；PH27 记录已覆盖受控环境双架构（amd64 为模拟运行）",
                "Mihomo 分发许可与第三方声明需维护者决策并随镜像附许可证文本（见 THIRD_PARTY_NOTICES.md）",
                "本脚本按受控网络测试开关运行，不用于生产部署",
            ],
        }
        if error is not None:
            record["error"] = error
        return record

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
                text = e2e.redact_path(value)
                for secret in (ADMIN_PASSWORD, TRUSTED_PASSWORD, REISSUE_PASSWORD, self.l0.get("token"), self.l1.get("token")):
                    if secret:
                        text = text.replace(secret, "[REDACTED]")
                return text
            return value

        output.write_text(json.dumps(sanitize(payload), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[ph29] 已写入记录：{output}")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub PH29 干净环境 Docker 生命周期复验")
    parser.add_argument("--build", dest="no_build", action="store_false", help="构建应用镜像（默认）")
    parser.add_argument("--no-build", dest="no_build", action="store_true", help="复用已有镜像（需配合 --image）")
    parser.set_defaults(no_build=False)
    parser.add_argument("--no-cache", action="store_true", help="构建镜像时禁用 Docker 构建缓存")
    parser.add_argument("--image", default="", help="镜像标签；默认按进程号生成")
    parser.add_argument("--platform", default="linux/arm64", help="目标平台（默认 linux/arm64）")
    parser.add_argument("--output", default="record.json", help="验证记录输出路径（相对本脚本目录）")
    parser.add_argument("--remove-image", action="store_true", help="结束后删除本次构建的镜像")
    return parser.parse_args(argv)


if __name__ == "__main__":
    sys.exit(DeliveryRunner(parse_args(sys.argv[1:])).execute())
