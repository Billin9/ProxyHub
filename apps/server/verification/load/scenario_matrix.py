"""PH27 并发/订阅数/候选规模矩阵与单容器启动、10,000 行渲染基准。"""
from __future__ import annotations

import concurrent.futures
import json
import shutil
import statistics
import threading
import time
from pathlib import Path
from typing import Any, Callable

from harness import (
    ADMIN_PASSWORD,
    FIXTURES_DIR,
    LOAD_DIR,
    REPO_ROOT,
    TEMPLATE_PATH,
    AppContainer,
    LoadClient,
    MockSidecar,
    build_matrix_scenario,
    count_proxy_names,
    expected_round_counts,
    generate_scale_nodes,
    image_info,
    page_request_summary,
    parse_probe_log,
    sha256_file,
    utc_now,
    uuid_str,
    write_certificates,
    write_scenario,
)

PROBE_STAT_KEYS = (
    "sourceFetches",
    "ssConnectionsTotal",
    "egressRequests",
    "geminiRequests",
    "geminiDocumentRequests",
    "latencyRequests",
    "geoipRequests",
)


def clone_client(client: LoadClient) -> LoadClient:
    # 直接复用已验证的 SSLContext 与 Cookie，避免重复读 CA 文件。
    other = object.__new__(LoadClient)
    other.host = client.host
    other.host_port = client.host_port
    other.base_url = client.base_url
    other.context = client.context
    other.cookie = client.cookie
    other.operation_log = []
    return other


def wait_task(client: LoadClient, task_id: str, timeout: float = 1200.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        response = client.request("GET", f"/api/tasks/{task_id}", record_operation=False)
        if response["status"] == 200 and response["data"]:
            view = response["data"]
            last = view
            if view["task"]["status"] == "completed":
                return view
        time.sleep(0.25)
    raise TimeoutError(f"等待任务 {task_id} 完成超时：{json.dumps(last, ensure_ascii=False)[:500]}")


def wait_latest_task(
    client: LoadClient,
    *,
    trigger: str | None = None,
    timeout: float = 120.0,
    min_tasks: int = 1,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        response = client.request("GET", "/api/tasks", record_operation=False)
        if response["status"] == 200 and response["data"]:
            tasks = response["data"]["tasks"]
            last = tasks[:1]
            if len(tasks) >= min_tasks and tasks:
                view = tasks[0]
                if (trigger is None or view["task"]["trigger"] == trigger) and view["task"]["status"] == "completed":
                    return view
        time.sleep(0.2)
    raise TimeoutError(f"等待最近任务完成超时：{json.dumps(last, ensure_ascii=False)[:500]}")


def probe_counter_snapshot(stats: dict[str, Any]) -> dict[str, Any]:
    return {key: stats.get(key) for key in PROBE_STAT_KEYS}


def create_config_subscriptions(
    client: LoadClient,
    count: int,
    template_text: str,
) -> dict[str, Any]:
    started = time.monotonic()
    configs: list[dict[str, Any]] = []
    first_template_version: str | None = None
    for index in range(count):
        if index == 0:
            template = {
                "kind": "upload",
                "filename": "single-provider.yaml",
                "content": template_text,
            }
        else:
            template = {"kind": "stored", "templateVersionId": first_template_version}
        response = client.request(
            "POST",
            "/api/config-subscriptions",
            body={
                "name": f"PH27 压测订阅 {index + 1:03d}",
                "client": "clash",
                "template": template,
                "targetId": "main",
                "regionLimit": 5,
            },
            headers={"Idempotency-Key": uuid_str()},
            record_operation=False,
        )
        if response["status"] != 200 or not response["data"] or not response["data"].get("config"):
            raise AssertionError(
                f"创建第 {index + 1} 份配置订阅失败：HTTP {response['status']} {response['bodyText'][:300]}"
            )
        config = response["data"]["config"]
        if first_template_version is None:
            first_template_version = config["templateVersionId"]
        configs.append(
            {
                "id": config["id"],
                "shortId": config["shortId"],
                "providerUrl": config["providerUrl"],
                "subscriptionUrl": config["subscriptionUrl"],
                "regionLimit": config["regionLimit"],
            }
        )
    return {
        "count": len(configs),
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "configs": configs,
    }


def percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[index], 1)


def read_config_providers(
    client: LoadClient,
    configs: list[dict[str, Any]],
) -> dict[str, Any]:
    started = time.monotonic()
    durations: list[float] = []
    node_counts: list[int] = []
    errors: list[str] = []

    def fetch(config: dict[str, Any]) -> tuple[int, int, str | None]:
        worker = clone_client(client)
        path = config["providerUrl"].split(client.base_url, 1)[1]
        t0 = time.monotonic()
        try:
            response = worker.request("GET", path, expect_json=False, record_operation=False)
            elapsed = (time.monotonic() - t0) * 1000
            if response["status"] != 200:
                return -1, int(elapsed), f"HTTP {response['status']}"
            return count_proxy_names(response["bodyText"]), int(elapsed), None
        except Exception as exc:  # noqa: BLE001
            return -1, int((time.monotonic() - t0) * 1000), str(exc)

    workers = min(8, max(1, len(configs)))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for count, elapsed, error in pool.map(fetch, configs):
            durations.append(float(elapsed))
            if error is not None:
                errors.append(error)
            else:
                node_counts.append(count)
    return {
        "requests": len(configs),
        "concurrency": workers,
        "totalMs": round((time.monotonic() - started) * 1000, 1),
        "p50Ms": percentile(durations, 50),
        "p95Ms": percentile(durations, 95),
        "maxMs": round(max(durations), 1) if durations else None,
        "errors": errors,
        "nodeCounts": sorted(set(node_counts)),
        "allNodeCountsMatch": len(set(node_counts)) == 1,
    }


def run_concurrent_reads(
    client: LoadClient,
    task_id: str,
    quick_path: str,
    *,
    workers: int = 4,
    iterations: int = 12,
    wait_running: bool = True,
    expected_snapshot_checked: int | None = None,
) -> dict[str, Any]:
    started = time.monotonic()
    durations: list[float] = []
    statuses: list[int] = []
    errors: list[str] = []
    snapshots_seen: list[dict[str, Any]] = []
    lock = threading.Lock()

    def worker(index: int) -> None:
        local = clone_client(client)
        for iteration in range(iterations):
            target = ["/api/home/snapshot", "/api/sources", quick_path][iteration % 3]
            t0 = time.monotonic()
            try:
                response = local.request(
                    "GET",
                    target,
                    expect_json=not target.startswith("/sub/"),
                    record_operation=False,
                )
                elapsed = (time.monotonic() - t0) * 1000
                with lock:
                    durations.append(elapsed)
                    statuses.append(response["status"])
                if response["status"] != 200:
                    with lock:
                        errors.append(f"worker {index} {target} HTTP {response['status']}")
                elif target == "/api/home/snapshot" and isinstance(response["data"], dict):
                    data = response["data"]
                    with lock:
                        snapshots_seen.append(
                            {
                                "state": data.get("state"),
                                "checkedCount": (data.get("stats") or {}).get("checkedCount"),
                                "regionCount": len(data.get("regions") or []),
                            }
                        )
                elif target == quick_path and "proxies:" not in response["bodyText"]:
                    with lock:
                        errors.append(f"worker {index} 订阅响应缺少 proxies")
            except Exception as exc:  # noqa: BLE001
                with lock:
                    errors.append(f"worker {index} {target} 异常：{exc}")
            time.sleep(0.03)

    threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(workers)]
    if wait_running:
        # 等待任务确实进入运行态再开始读取
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            current = client.request("GET", "/api/tasks/current", record_operation=False)
            running = (current["data"] or {}).get("running") if current["status"] == 200 else None
            if running and running["task"]["id"] == task_id:
                break
            time.sleep(0.05)
    else:
        time.sleep(0.3)
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    return {
        "taskId": task_id,
        "workers": workers,
        "iterationsPerWorker": iterations,
        "requests": len(durations),
        "totalMs": round((time.monotonic() - started) * 1000, 1),
        "p50Ms": percentile(durations, 50),
        "p95Ms": percentile(durations, 95),
        "maxMs": round(max(durations), 1) if durations else None,
        "errors": errors,
        "statuses": sorted(set(statuses)),
        "snapshotStatesObserved": sorted(
            {json.dumps(item, ensure_ascii=False, sort_keys=True) for item in snapshots_seen}
        ),
        "expectedSnapshotCheckedCount": expected_snapshot_checked,
    }


def revoke_during_round(
    client: LoadClient,
    task_id: str,
    link_id: str,
    sub_path: str,
) -> dict[str, Any]:
    # 等待检测进入运行态后再撤销，覆盖「检测进行中撤销立即生效」。
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        current = client.request("GET", "/api/tasks/current", record_operation=False)
        running = (current["data"] or {}).get("running") if current["status"] == 200 else None
        if running and running["task"]["id"] == task_id:
            break
        time.sleep(0.05)
    started = time.monotonic()
    response = client.request(
        "POST",
        f"/api/links/{link_id}/revoke",
        body={},
        log_step="检测进行中撤销快捷地址",
    )
    api_ms = round((time.monotonic() - started) * 1000, 1)
    visible_started = time.monotonic()
    last_status = None
    last_headers: dict[str, Any] = {}
    while time.monotonic() - visible_started < 5.0:
        sub = clone_client(client).request("GET", sub_path, expect_json=False, record_operation=False)
        last_status = sub["status"]
        last_headers = sub["headers"]
        if sub["status"] == 404:
            break
        time.sleep(0.01)
    return {
        "linkId": link_id,
        "revokeApiMs": api_ms,
        "revokeResponseMs": response["durationMs"],
        "alreadyRevoked": (response["data"] or {}).get("alreadyRevoked"),
        "firstReadAfterRevokeStatus": last_status,
        "visible404Ms": round((time.monotonic() - visible_started) * 1000, 1),
        "cacheControl": last_headers.get("cache-control"),
    }


def run_startup_and_browser(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    sidecar_ip: str,
    base_url: str,
    temp_root: Path,
) -> dict[str, Any]:
    app = AppContainer(
        name=f"ph27-startup-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar_ip,
        base_url=base_url,
        volume=f"ph27-startup-vol-{uuid_str()[:8]}",
        memory_limit="1g",
    )
    try:
        idle_peak = app.memory_peak_bytes()
        idle_current = app.memory_current_bytes()
        proc = run_python_in_app(app, "/test/browser_check.py", timeout=120)
        browser_result: dict[str, Any] = {"exitCode": proc.returncode}
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        for line in reversed(lines):
            if line.startswith("{"):
                try:
                    browser_result["output"] = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
        browser_result["stderrTail"] = proc.stderr[-500:]
        return {
            "platform": platform_name,
            "image": image,
            "startupMs": app.startup_ms,
            "memoryLimit": "1g",
            "idleMemoryPeakBytes": idle_peak,
            "idleMemoryCurrentBytes": idle_current,
            "browser": browser_result,
            "inspect": app.inspect(),
        }
    finally:
        app.remove()
        app.remove_volume()


def run_python_in_app(app: AppContainer, script: str, args: list[str] | None = None, timeout: float = 180.0):
    import subprocess

    cmd = ["docker", "exec", app.name, "python3", script, *(args or [])]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)


def run_render_benchmark(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    sidecar_ip: str,
    base_url: str,
    scenario_dir: Path,
    output_dir: Path,
    screenshot_name: str,
) -> dict[str, Any]:
    rows_file = scenario_dir / "scale-10000.rows.json"
    if not rows_file.exists():
        rows = []
        for i in range(10000):
            rows.append(
                {
                    "row": i + 1,
                    "node_id": f"row-{i + 1:05d}",
                    "name": f"合成节点 {i + 1:05d}",
                    "region": ["JP", "SG", "US", "DE"][i % 4],
                    "exit_ip": f"2001:db8:{i // 65536:x}:{(i // 256) % 256:x}:{i % 256:x}::{(i % 9999) + 1}",
                    "latency_ms": 40 + (i % 300),
                    "status": "ranked" if i % 3 else "restricted",
                }
            )
        rows_file.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    app = AppContainer(
        name=f"ph27-render-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar_ip,
        base_url=base_url,
        volume=f"ph27-render-vol-{uuid_str()[:8]}",
        # 渲染基准使用 2 GiB 以测得实际峰值；1 GiB 限制下的运行在矩阵与启动检查中覆盖。
        memory_limit="2g",
        scenario_dir=scenario_dir,
    )
    try:
        screenshot_remote = f"/tmp/{screenshot_name}"
        start = time.monotonic()
        proc = run_python_in_app(
            app,
            "/test/render_benchmark.py",
            [
                "--rows-file",
                "/scenario/scale-10000.rows.json",
                "--url",
                "http://127.0.0.1:8080/",
                "--screenshot",
                screenshot_remote,
            ],
            timeout=240,
        )
        wall_ms = round((time.monotonic() - start) * 1000, 1)
        result: dict[str, Any] = {
            "exitCode": proc.returncode,
            "wallMs": wall_ms,
            "stdoutTail": proc.stdout[-2000:],
            "stderrTail": proc.stderr[-1000:],
        }
        for line in reversed([line for line in proc.stdout.splitlines() if line.strip()]):
            if line.startswith("{"):
                try:
                    result["output"] = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
        local_shot = output_dir / screenshot_name
        copy = __import__("subprocess").run(
            ["docker", "cp", f"{app.name}:{screenshot_remote}", str(local_shot)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        result["screenshot"] = {
            "file": screenshot_name,
            "copied": copy.returncode == 0,
            "bytes": local_shot.stat().st_size if local_shot.exists() else None,
        }
        result["memoryLimit"] = "2g"
        result["memoryPeakBytes"] = app.memory_peak_bytes()
        result["memoryCurrentBytes"] = app.memory_current_bytes()
        result["oomKilled"] = app.oom_killed()
        result["memoryEvents"] = app.exec(["cat", "/sys/fs/cgroup/memory.events"], timeout=10)
        result["inspect"] = app.inspect()
        return result
    finally:
        app.remove()
        app.remove_volume()


def run_matrix_case(
    *,
    case_id: str,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    sidecar: MockSidecar,
    base_url: str,
    temp_root: Path,
    candidates: int,
    browser_concurrency: int,
    subscription_count: int,
    concurrent_reads: bool = False,
    timeout: float = 1800.0,
    memory_limit: str = "1g",
) -> dict[str, Any]:
    app = AppContainer(
        name=f"ph27-{case_id}-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar.ip,
        base_url=base_url,
        volume=f"ph27-vol-{case_id}-{uuid_str()[:6]}",
        memory_limit=memory_limit,
        extra_env={
            "PROXYHUB_LIGHTWEIGHT_CONCURRENCY": "12",
            "PROXYHUB_BROWSER_CONCURRENCY": str(browser_concurrency),
            "PROXYHUB_MAX_PAGES_PER_NODE": "1",
            "PROXYHUB_PAGE_TIMEOUT_MS": "30000",
        },
    )
    checks: list[dict[str, Any]] = []

    def check(check_id: str, name: str, passed: bool, expected: Any, actual: Any) -> None:
        checks.append(
            {"id": check_id, "name": name, "passed": bool(passed), "expected": expected, "actual": actual}
        )

    try:
        client = app.client
        app.init_admin()
        template_text = TEMPLATE_PATH.read_text(encoding="utf-8")
        subs = create_config_subscriptions(client, subscription_count, template_text)
        check(
            "matrix.configs.created",
            f"创建 {subscription_count} 份命名配置订阅",
            subs["count"] == subscription_count,
            subscription_count,
            subs["count"],
        )

        # 预热基线：添加来源（bootstrap 单节点）并等待自动单源任务完成。
        sidecar.set_source_mode("/s-a.yaml", "bootstrap")
        sidecar.reset_counters()
        added = client.request(
            "POST",
            "/api/sources",
            body={"name": "PH27 压测线路", "url": "https://sources.mock.test:8443/s-a.yaml"},
            log_step="添加压测订阅源（bootstrap 单节点）",
        )
        if added["status"] != 200:
            raise AssertionError(f"添加来源失败：HTTP {added['status']} {added['bodyText'][:300]}")
        source_id = added["data"]["source"]["id"]
        bootstrap_view = wait_latest_task(client, trigger="manual_single", timeout=120)
        bootstrap_ms = None
        if bootstrap_view["task"]["startedAt"] and bootstrap_view["task"]["finishedAt"]:
            bootstrap_ms = round(
                (
                    __import__("datetime").datetime.fromisoformat(
                        bootstrap_view["task"]["finishedAt"].replace("Z", "+00:00")
                    )
                    - __import__("datetime").datetime.fromisoformat(
                        bootstrap_view["task"]["startedAt"].replace("Z", "+00:00")
                    )
                ).total_seconds()
                * 1000,
                1,
            )
        bootstrap_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        check(
            "matrix.bootstrap.published",
            "bootstrap 单节点发布成功",
            bootstrap_snapshot["state"] == "published" and bootstrap_snapshot["stats"]["checkedCount"] == 1,
            {"state": "published", "checkedCount": 1},
            {"state": bootstrap_snapshot["state"], "checkedCount": bootstrap_snapshot["stats"]["checkedCount"]},
        )

        # 准备互不干扰的两条快捷地址：一条用于并发读取，另一条用于检测期间撤销延迟。
        read_quick = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 5},
            log_step="签发并发读取用快捷 Clash 地址（上限 5）",
        )
        read_url = read_quick["data"]["url"] if read_quick["status"] == 200 else ""
        read_path = read_url.split(base_url, 1)[1] if read_url.startswith(base_url) else ""
        revoke_quick = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "qx", "regionLimit": 5},
            log_step="签发撤销测试用快捷 QX 地址（上限 5）",
        )
        revoke_url = revoke_quick["data"]["url"] if revoke_quick["status"] == 200 else ""
        revoke_path = revoke_url.split(base_url, 1)[1] if revoke_url.startswith(base_url) else ""
        revoke_link_id = revoke_quick["data"]["link"]["id"] if revoke_quick["status"] == 200 else ""
        client.request("PUT", "/api/preferences/home-limit", body={"limit": 10}, record_operation=False)

        # 切换到完整规模清单，提交全量任务。
        sidecar.set_source_mode("/s-a.yaml", f"full-{candidates}")
        sidecar.reset_counters()
        baseline_stats = sidecar.stats()
        base_peak = app.memory_peak_bytes()
        base_current = app.memory_current_bytes()
        submitted = client.request(
            "POST",
            "/api/tasks",
            body={"scope": {"kind": "full"}},
            headers={"Idempotency-Key": uuid_str()},
            log_step=f"提交全量任务（{candidates} 候选 × {browser_concurrency} 浏览器并发 × {subscription_count} 订阅）",
        )
        if submitted["status"] != 202 or not submitted["data"] or not submitted["data"].get("task"):
            raise AssertionError(f"提交全量任务失败：HTTP {submitted['status']} {submitted['bodyText'][:300]}")
        task_id = submitted["data"]["task"]["task"]["id"]
        wall_started = time.monotonic()

        reads_result: dict[str, Any] | None = None
        revoke_result: dict[str, Any] | None = None
        if concurrent_reads:
            read_thread_holder: dict[str, Any] = {}

            def run_reads() -> None:
                try:
                    read_thread_holder["value"] = run_concurrent_reads(client, task_id, read_path)
                except Exception as exc:  # noqa: BLE001
                    read_thread_holder["error"] = str(exc)

            def run_revoke() -> None:
                try:
                    read_thread_holder["revoke"] = revoke_during_round(
                        client, task_id, revoke_link_id, revoke_path
                    )
                except Exception as exc:  # noqa: BLE001
                    read_thread_holder["revokeError"] = str(exc)

            reads_thread = threading.Thread(target=run_reads, daemon=True)
            revoke_thread = threading.Thread(target=run_revoke, daemon=True)
            reads_thread.start()
            revoke_thread.start()
            task_view = wait_task(client, task_id, timeout=timeout)
            reads_thread.join(timeout=90)
            revoke_thread.join(timeout=30)
            reads_result = read_thread_holder.get("value") or {"error": read_thread_holder.get("error")}
            revoke_result = read_thread_holder.get("revoke") or {"error": read_thread_holder.get("revokeError")}
        else:
            task_view = wait_task(client, task_id, timeout=timeout)
        wall_ms = round((time.monotonic() - wall_started) * 1000, 1)

        task = task_view["task"]
        started_at = task.get("startedAt")
        finished_at = task.get("finishedAt")
        duration_ms = None
        if started_at and finished_at:
            from datetime import datetime

            duration_ms = round(
                (
                    datetime.fromisoformat(finished_at.replace("Z", "+00:00"))
                    - datetime.fromisoformat(started_at.replace("Z", "+00:00"))
                ).total_seconds()
                * 1000,
                1,
            )

        # 任务完成后：峰值内存、日志统计、最终发布快照。
        time.sleep(0.15)
        peak_bytes = app.memory_peak_bytes()
        current_bytes = app.memory_current_bytes()
        oom_kills = app.oom_killed()
        logs_text = app.logs()
        probe_log_stats = parse_probe_log(logs_text, task_id)
        final_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        final_stats = sidecar.stats()
        probe_summary = page_request_summary(final_stats)

        # 订阅读取基准（同时验证读取不新增探测）。
        stats_before_reads = probe_counter_snapshot(final_stats)
        config_reads = read_config_providers(client, subs["configs"])
        stats_after_reads = probe_counter_snapshot(sidecar.stats())

        expected = expected_round_counts(candidates)
        stats = final_snapshot["stats"]
        regions = final_snapshot["regions"]
        actual = {
            "checked": stats["checkedCount"],
            "accessible": stats["webAccessibleCount"],
            "restricted": stats["webRestrictedCount"],
            "unknown": stats["webUnknownCount"],
            "rankedExits": stats["rankedNodeCount"],
            "duplicateExit": stats["duplicateEgressCount"],
            "latencyFailed": stats["latencyFailedCount"],
            "unlocated": stats.get("unlocatedCount", 0),
            "egressUnverifiable": stats.get("egressUnverifiableCount", 0),
            "egressChanged": stats.get("egressChangedCount", 0),
            "protocolIncompatible": stats.get("protocolIncompatibleCount", 0),
            "conversionError": stats.get("conversionErrorCount", 0),
            "regionCount": stats["regionCount"],
            "selectedAtLimit5": sum(min(5, len(region["nodes"])) for region in regions),
            "selectedAtLimit10": sum(min(10, len(region["nodes"])) for region in regions),
            "regions": [
                {
                    "regionCode": region["regionCode"],
                    "ranked": len(region["nodes"]),
                    "rejected": region["rejected"],
                }
                for region in sorted(regions, key=lambda item: item["regionCode"])
            ],
        }
        expected_subset = {
            "checked": expected["checked"],
            "accessible": expected["accessible"],
            "restricted": expected["restricted"],
            "unknown": expected["unknown"],
            "rankedExits": expected["rankedExits"],
            "duplicateExit": expected["duplicateExit"],
            "latencyFailed": expected["latencyFailed"],
            "unlocated": 0,
            "egressUnverifiable": 0,
            "egressChanged": 0,
            "protocolIncompatible": 0,
            "conversionError": 0,
            "selectedAtLimit5": expected["selectedAtLimit5"],
            "selectedAtLimit10": expected["selectedAtLimit10"],
        }
        actual_subset = {key: actual[key] for key in expected_subset}
        check(
            "matrix.round.stats",
            f"{candidates} 候选基线计数与排名符合规模夹具预期",
            actual_subset == expected_subset,
            expected_subset,
            actual_subset,
        )
        check(
            "matrix.round.normal",
            "整轮正常完成且未中断",
            task["status"] == "completed" and task["endReason"] == "normal" and task_view["interrupted"] is False,
            {"status": "completed", "endReason": "normal", "interrupted": False},
            {"status": task["status"], "endReason": task["endReason"], "interrupted": task_view["interrupted"]},
        )
        check(
            "matrix.probes.unique-candidates",
            "每个候选至少一次页面文档请求（重试重复请求单独计数且有界）",
            probe_summary["candidateNodesWithPageRequest"] == candidates
            and probe_summary["maxPageRequestsPerNode"] <= 4,
            {"candidateNodesWithPageRequest": candidates, "maxPageRequestsPerNode": 4},
            {
                "candidateNodesWithPageRequest": probe_summary["candidateNodesWithPageRequest"],
                "maxPageRequestsPerNode": probe_summary["maxPageRequestsPerNode"],
                "repeatedPageRequests": probe_summary["repeatedPageRequests"],
            },
        )
        check(
            "matrix.probes.not-scaled-by-subscriptions",
            "检测请求数仅随候选数变化，不随订阅数增加",
            probe_summary["geminiDocumentRequests"] <= candidates * 2
            and probe_summary["candidateNodesWithPageRequest"] == candidates
            and stats_before_reads == stats_after_reads,
            {"subscriptionCount": subscription_count, "candidateNodesWithPageRequest": candidates, "readsAddProbes": False},
            {
                "subscriptionCount": subscription_count,
                "geminiDocumentRequests": probe_summary["geminiDocumentRequests"],
                "readsAddProbes": stats_before_reads != stats_after_reads,
            },
        )
        check(
            "matrix.configs.read",
            "所有配置专属节点地址可读且按各自上限（5）返回节点，读取不新增探测",
            len(config_reads["errors"]) == 0
            and config_reads["allNodeCountsMatch"]
            and config_reads["nodeCounts"] == [20],
            {"errors": [], "nodeCounts": [20]},
            {"errors": config_reads["errors"], "nodeCounts": config_reads["nodeCounts"]},
        )
        check(
            "matrix.memory.limit",
            "1 GiB 内存限制下容器未 OOM 且健康",
            app.is_healthy() and (oom_kills in (None, 0)),
            {"healthy": True, "oomKill": 0},
            {"healthy": app.is_healthy(), "oomKill": oom_kills},
        )
        if probe_log_stats is None:
            check(
                "matrix.log.stats",
                "应用日志包含本轮脱敏执行统计",
                False,
                "包含 [probe] 统计行",
                "未找到",
            )
        else:
            check(
                "matrix.log.stats",
                "应用日志包含本轮脱敏执行统计（活跃/页面并发/排队/超时）",
                True,
                "存在统计",
                probe_log_stats,
            )

        if concurrent_reads:
            assert reads_result is not None and revoke_result is not None
            check(
                "matrix.concurrent-reads",
                "检测期间并发读取快照/来源/订阅全部成功且无半成品",
                len(reads_result.get("errors", [])) == 0
                and reads_result.get("statuses") == [200]
                and reads_result.get("requests", 0) >= 40,
                {"errors": [], "statuses": [200]},
                {
                    "errors": reads_result.get("errors"),
                    "statuses": reads_result.get("statuses"),
                    "requests": reads_result.get("requests"),
                },
            )
            check(
                "matrix.revoke.latency",
                "检测期间撤销快捷地址立即生效：API 成功、订阅地址随后 404、仍禁缓存",
                (revoke_result or {}).get("firstReadAfterRevokeStatus") == 404
                and (revoke_result or {}).get("cacheControl") == "no-store",
                {"status": 404, "cacheControl": "no-store"},
                {
                    "status": (revoke_result or {}).get("firstReadAfterRevokeStatus"),
                    "cacheControl": (revoke_result or {}).get("cacheControl"),
                },
            )
            after_revoke = clone_client(client).request("GET", revoke_path, expect_json=False, record_operation=False)
            after_read_link = clone_client(client).request("GET", read_path, expect_json=False, record_operation=False)
            history = client.request("GET", "/api/links?includeRevoked=true", record_operation=False)
            revoked_entry = next(
                (item for item in (history["data"] or []) if item.get("id") == revoke_link_id), None
            )
            check(
                "matrix.revoke.persistent",
                "撤销后旧地址在新一轮发布完成后仍保持 404、未撤销地址继续可用且历史标记 revoked",
                after_revoke["status"] == 404
                and after_read_link["status"] == 200
                and revoked_entry is not None
                and revoked_entry.get("status") == "revoked"
                and revoked_entry.get("valid") is False,
                {"oldStatus": 404, "otherLinkStatus": 200, "historyStatus": "revoked"},
                {
                    "oldStatus": after_revoke["status"],
                    "otherLinkStatus": after_read_link["status"],
                    "historyStatus": revoked_entry.get("status") if revoked_entry else None,
                },
            )

        inspect = app.inspect()
        result = {
            "id": case_id,
            "platform": platform_name,
            "candidates": candidates,
            "browserConcurrency": browser_concurrency,
            "lightweightConcurrency": 12,
            "pageTimeoutMs": 30000,
            "subscriptionCount": subscription_count,
            "configCreation": {"count": subs["count"], "durationMs": subs["durationMs"]},
            "task": {
                "id": task_id,
                "trigger": task["trigger"],
                "scope": task["scope"],
                "status": task["status"],
                "endReason": task["endReason"],
                "interrupted": task_view["interrupted"],
                "startedAt": started_at,
                "finishedAt": finished_at,
                "requestedAt": task.get("requestedAt"),
            },
            "bootstrapMs": bootstrap_ms,
            "durationMs": duration_ms,
            "wallMs": wall_ms,
            "memory": {
                "limitBytes": inspect.get("memoryBytes"),
                "baselinePeakBytes": base_peak,
                "peakBytes": peak_bytes,
                "peakMiB": round((peak_bytes or 0) / (1024 * 1024), 1),
                "currentBytes": current_bytes,
                "baselineCurrentBytes": base_current,
                "oomKillEvents": oom_kills,
            },
            "queue": probe_log_stats,
            "expected": expected_subset,
            "actual": actual,
            "fullStats": stats,
            "probes": probe_summary,
            "failureRate": {
                "jobCount": (probe_log_stats or {}).get("jobCount"),
                "completedJobs": (probe_log_stats or {}).get("completedJobs"),
                "itemTimeouts": (probe_log_stats or {}).get("itemTimeouts"),
                "pageTimeouts": (probe_log_stats or {}).get("pageTimeouts"),
                "droppedStaleResults": (probe_log_stats or {}).get("droppedStaleResults"),
                "probeFailureRate": (
                    round(
                        (
                            ((probe_log_stats or {}).get("jobCount", 0)
                             - (probe_log_stats or {}).get("completedJobs", 0))
                            / max(1, (probe_log_stats or {}).get("jobCount", 0))
                        ),
                        4,
                    )
                    if probe_log_stats
                    else None
                ),
                "verdictRates": {
                    "unknownPerChecked": round(actual["unknown"] / max(1, actual["checked"]), 4),
                    "restrictedPerChecked": round(actual["restricted"] / max(1, actual["checked"]), 4),
                    "note": "受控模拟节点中未知/受限为本轮预期判定，不是探测请求失败；probeFailureRate 为未完成探测项占比。",
                },
            },
            "configReads": config_reads,
            "concurrentReads": reads_result,
            "revokeLatency": revoke_result,
            "inspect": inspect,
            "checks": checks,
            "passed": all(item["passed"] for item in checks),
        }
        return result
    finally:
        app.remove()
        app.remove_volume()


def run_matrix_suite(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    temp_root: Path,
    output_dir: Path,
    cases: list[dict[str, Any]] | None = None,
    memory_limit: str = "1g",
) -> dict[str, Any]:
    nodes = generate_scale_nodes(2000)
    scenario_dir = temp_root / "matrix-scenario"
    scenario = build_matrix_scenario(scenario_dir, nodes)
    write_scenario(scenario_dir, scenario)
    sidecar = MockSidecar(
        name=f"ph27-matrix-side-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        scenario_dir=scenario_dir,
    )
    base_url = f"https://hub.mock.test:{sidecar.https_host_port}"
    try:
        startup = run_startup_and_browser(
            platform_name=platform_name,
            image=image,
            network=network,
            cert_dir=cert_dir,
            sidecar_ip=sidecar.ip,
            base_url=base_url,
            temp_root=temp_root,
        )
        if cases is None:
            cases = [
                {"id": "c200-b2-s1", "candidates": 200, "browser": 2, "subs": 1, "concurrent": True},
                {"id": "c200-b1-s1", "candidates": 200, "browser": 1, "subs": 1},
                {"id": "c200-b4-s1", "candidates": 200, "browser": 4, "subs": 1},
                {"id": "c200-b2-s10", "candidates": 200, "browser": 2, "subs": 10},
                {"id": "c200-b2-s100", "candidates": 200, "browser": 2, "subs": 100},
                {"id": "c2000-b2-s1", "candidates": 2000, "browser": 2, "subs": 1},
                {"id": "c2000-b2-s100", "candidates": 2000, "browser": 2, "subs": 100},
            ]
        case_results = []
        for case in cases:
            print(f"[matrix:{platform_name}] 运行 {case['id']} …", flush=True)
            result = run_matrix_case(
                case_id=case["id"],
                platform_name=platform_name,
                image=image,
                network=network,
                cert_dir=cert_dir,
                sidecar=sidecar,
                base_url=base_url,
                temp_root=temp_root,
                candidates=case["candidates"],
                browser_concurrency=case["browser"],
                subscription_count=case["subs"],
                concurrent_reads=case.get("concurrent", False),
                memory_limit=memory_limit,
            )
            case_results.append(result)
            print(
                f"[matrix:{platform_name}] {case['id']} 完成：{result['durationMs']} ms，"
                f"峰值 {result['memory']['peakMiB']} MiB，检查 {sum(1 for c in result['checks'] if c['passed'])}/{len(result['checks'])}",
                flush=True,
            )
        render_result = run_render_benchmark(
            platform_name=platform_name,
            image=image,
            network=network,
            cert_dir=cert_dir,
            sidecar_ip=sidecar.ip,
            base_url=base_url,
            scenario_dir=scenario_dir,
            output_dir=output_dir,
            screenshot_name=f"render-10000-{platform_name.replace('/', '-')}.png",
        )
        return {
            "startup": startup,
            "cases": case_results,
            "render": render_result,
        }
    finally:
        sidecar.remove()
