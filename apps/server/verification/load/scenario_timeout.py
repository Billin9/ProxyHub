"""PH27 单页 30 秒超时场景：慢页面在 30 秒内归为暂时无法确认，整轮正常结束。"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from harness import (
    AppContainer,
    MockSidecar,
    scenario_node,
    subscription_yaml,
    uuid_str,
    write_scenario,
)
from scenario_matrix import clone_client, wait_latest_task


def probe_record_reasons(app: AppContainer, task_id: str) -> list[dict[str, Any]]:
    script = (
        "import sqlite3,json,sys\n"
        "db=sqlite3.connect('/data/proxyhub.sqlite')\n"
        "rows=db.execute('select node_name,web_kind,web_reason,egress_state,latency_state,eligibility_state,eligibility_reason from probe_records where task_id=? order by node_name',(sys.argv[1],)).fetchall()\n"
        "print(json.dumps([{'nodeName':r[0],'webKind':r[1],'webReason':r[2],'egressState':r[3],'latencyState':r[4],'eligibilityState':r[5],'eligibilityReason':r[6]} for r in rows],ensure_ascii=False))"
    )
    proc = __import__("subprocess").run(
        ["docker", "exec", app.name, "python3", "-c", script, task_id],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        return []
    try:
        return json.loads(proc.stdout.strip())
    except json.JSONDecodeError:
        return []


def run_timeout_suite(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    temp_root: Path,
) -> dict[str, Any]:
    nodes = [
        {
            "id": "timeout-fast",
            "name": "快速通过节点",
            "port": 31000,
            "password": "fixture-ss-timeout-fast-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.30.1",
            "region": "jp",
            "latencyMs": 30,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        },
        {
            "id": "timeout-slow",
            "name": "慢页面节点",
            "port": 31001,
            "password": "fixture-ss-timeout-slow-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.30.2",
            "region": "us",
            "latencyMs": 40,
            "latencyFail": False,
            "web": "accessible",
            "pageFixture": "pages/accessible.html",
        },
        {
            "id": "timeout-restricted",
            "name": "明确受限节点",
            "port": 31002,
            "password": "fixture-ss-timeout-restricted-not-real",
            "cipher": "aes-128-gcm",
            "exitIp": "198.18.30.3",
            "region": "sg",
            "latencyMs": 50,
            "latencyFail": False,
            "web": "restricted",
            "pageFixture": "pages/restricted.html",
        },
    ]
    scenario_dir = temp_root / "timeout-scenario"
    scenario_dir.mkdir(parents=True, exist_ok=True)
    (scenario_dir / "sources").mkdir(parents=True, exist_ok=True)
    (scenario_dir / "sources" / "normal.yaml").write_text(subscription_yaml(nodes), encoding="utf-8")
    scenario = {
        "nodes": [scenario_node(node) for node in nodes],
        "sources": {"/s-a.yaml": {"default": "normal", "modes": {"normal": {"file": "sources/normal.yaml"}}}},
        "initialSourceModes": {"/s-a.yaml": "normal"},
        "modes": {
            "slow-page": {
                "nodeOverrides": {"timeout-slow": {"pageDelayMs": 35000}},
                "sourceModes": {"/s-a.yaml": "normal"},
            }
        },
    }
    write_scenario(scenario_dir, scenario)
    sidecar = MockSidecar(
        name=f"ph27-timeout-side-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        scenario_dir=scenario_dir,
    )
    base_url = f"https://hub.mock.test:{sidecar.https_host_port}"
    app = AppContainer(
        name=f"ph27-timeout-app-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar.ip,
        base_url=base_url,
        volume=f"ph27-timeout-vol-{uuid_str()[:8]}",
        memory_limit="1g",
        extra_env={
            "PROXYHUB_LIGHTWEIGHT_CONCURRENCY": "12",
            "PROXYHUB_BROWSER_CONCURRENCY": "2",
            "PROXYHUB_MAX_PAGES_PER_NODE": "1",
            "PROXYHUB_PAGE_TIMEOUT_MS": "30000",
            "PROXYHUB_ITEM_TIMEOUT_MS": "60000",
            "PROXYHUB_UNKNOWN_RETRIES": "0",
        },
    )
    checks: list[dict[str, Any]] = []

    def check(check_id: str, name: str, passed: bool, expected: Any, actual: Any) -> None:
        checks.append(
            {"id": check_id, "name": name, "passed": bool(passed), "expected": expected, "actual": actual}
        )

    try:
        app.init_admin()
        client = app.client
        sidecar.set_mode("slow-page")
        sidecar.reset_counters()
        added = client.request(
            "POST",
            "/api/sources",
            body={"name": "慢页面超时测试", "url": "https://sources.mock.test:8443/s-a.yaml"},
            log_step="添加慢页面超时测试源",
        )
        if added["status"] != 200:
            raise AssertionError(f"添加来源失败：{added['bodyText'][:300]}")
        wall_started = time.monotonic()
        task_view = wait_latest_task(client, trigger="manual_single", timeout=120)
        wall_ms = round((time.monotonic() - wall_started) * 1000, 1)
        task_id = task_view["task"]["id"]
        task = task_view["task"]
        from datetime import datetime

        duration_ms = round(
            (
                datetime.fromisoformat(task["finishedAt"].replace("Z", "+00:00"))
                - datetime.fromisoformat(task["startedAt"].replace("Z", "+00:00"))
            ).total_seconds()
            * 1000,
            1,
        )
        time.sleep(0.2)
        logs = app.logs()
        from harness import parse_probe_log

        probe_stats = parse_probe_log(logs, task_id)
        snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        records = probe_record_reasons(app, task_id)
        by_name = {item["nodeName"]: item for item in records}
        slow = by_name.get("慢页面节点")
        fast = by_name.get("快速通过节点")
        restricted = by_name.get("明确受限节点")
        mock = sidecar.stats()
        page_req_started = any(
            int((mock.get("geminiDocumentRequestsByNode") or {}).get(node_id, 0)) >= 1
            for node_id in ("timeout-slow",)
        )
        check(
            "timeout30.round",
            "慢页面单项在 30 秒超时后整轮正常结束且耗时接近 30 秒（未等待 35 秒）",
            task["status"] == "completed"
            and task["endReason"] == "normal"
            and 29_000 <= duration_ms < 35_000
            and page_req_started,
            {"endReason": "normal", "durationMs": "29000–35000", "slowPageRequested": True},
            {
                "endReason": task["endReason"],
                "durationMs": duration_ms,
                "slowPageRequested": page_req_started,
            },
        )
        check(
            "timeout30.verdict",
            "慢页面节点归为暂时无法确认（timeout），快速节点可访问、受限节点明确受限",
            slow is not None
            and slow["webKind"] == "unknown"
            and slow["webReason"] == "timeout"
            and fast is not None
            and fast["webKind"] == "accessible"
            and restricted is not None
            and restricted["webKind"] == "restricted",
            {
                "slow": {"webKind": "unknown", "webReason": "timeout"},
                "fast": {"webKind": "accessible"},
                "restricted": {"webKind": "restricted"},
            },
            {"slow": slow, "fast": fast, "restricted": restricted},
        )
        check(
            "timeout30.publish",
            "只发布快速通过节点，慢页面与受限节点不进入排名",
            snapshot["state"] == "published"
            and snapshot["stats"]["checkedCount"] == 3
            and snapshot["stats"]["webAccessibleCount"] == 1
            and snapshot["stats"]["webRestrictedCount"] == 1
            and snapshot["stats"]["webUnknownCount"] == 1
            and snapshot["stats"]["probe"]["retryCount"] == 0
            and snapshot["stats"]["probe"]["unknownReasonCounts"] == {"page_timeout": 1}
            and snapshot["stats"]["rankedNodeCount"] == 1
            and sorted(
                node["name"] for region in snapshot["regions"] for node in region["nodes"]
            ) == ["快速通过节点"],
            {"checked": 3, "accessible": 1, "restricted": 1, "unknown": 1, "ranked": 1, "published": ["快速通过节点"]},
            {
                "state": snapshot["state"],
                "stats": snapshot["stats"],
                "published": sorted(
                    node["name"] for region in snapshot["regions"] for node in region["nodes"]
                ),
            },
        )
        result = {
            "platform": platform_name,
            "task": {
                "id": task_id,
                "status": task["status"],
                "endReason": task["endReason"],
                "startedAt": task["startedAt"],
                "finishedAt": task["finishedAt"],
            },
            "durationMs": duration_ms,
            "wallMs": wall_ms,
            "pageTimeoutMs": 30000,
            "itemTimeoutMs": 60000,
            "probeLogStats": probe_stats,
            "probingSummary": {
                "slow": slow,
                "fast": fast,
                "restricted": restricted,
            },
            "snapshot": {
                "state": snapshot["state"],
                "stats": snapshot["stats"],
                "published": sorted(
                    node["name"] for region in snapshot["regions"] for node in region["nodes"]
                ),
            },
            "mock": {
                "geminiDocumentRequestsByNode": mock.get("geminiDocumentRequestsByNode"),
                "latencyRequestsByNode": mock.get("latencyRequestsByNode"),
            },
            "memoryPeakBytes": app.memory_peak_bytes(),
            "inspect": app.inspect(),
            "checks": checks,
            "passed": all(item["passed"] for item in checks),
        }
        return result
    finally:
        app.remove()
        app.remove_volume()
        sidecar.remove()
