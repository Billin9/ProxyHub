"""PH27 故障与上限回归：慢源、异常压缩、体积/条目超限、旧缓存保留、并发读取与撤销延迟。"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from harness import (
    AppContainer,
    MockSidecar,
    build_matrix_scenario,
    fault_files,
    make_fault_nodes,
    page_request_summary,
    scenario_node,
    utc_now,
    uuid_str,
    write_scenario,
)
from scenario_matrix import (
    clone_client,
    percentile,
    run_concurrent_reads,
    wait_latest_task,
    wait_task,
)


def source_item(client, source_id: str) -> dict[str, Any]:
    response = client.request("GET", "/api/sources", record_operation=False)
    for item in response["data"] or []:
        if item["id"] == source_id:
            return item
    raise AssertionError(f"未找到来源 {source_id}")


def source_brief(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": item.get("id"),
        "name": item.get("name"),
        "nodeCount": item.get("nodeCount"),
        "listVersion": item.get("listVersion"),
        "syncState": item.get("syncState"),
        "syncMessage": item.get("syncMessage"),
        "lastSuccessAt": item.get("lastSuccessAt"),
        "errorMessage": item.get("errorMessage"),
        "enabled": item.get("enabled"),
        "updateTask": item.get("updateTask"),
    }


def snapshot_brief(snapshot: dict[str, Any]) -> dict[str, Any]:
    return {
        "state": snapshot.get("state"),
        "publishedAt": snapshot.get("publishedAt"),
        "stats": snapshot.get("stats"),
        "cacheRetest": snapshot.get("cacheRetest"),
        "carryOver": snapshot.get("carryOver"),
        "regions": [
            {
                "regionCode": region["regionCode"],
                "nodes": sorted(node["name"] for node in region["nodes"]),
                "rejected": region["rejected"],
            }
            for region in snapshot.get("regions", [])
        ],
        "nodeNames": sorted(
            node["name"] for region in snapshot.get("regions", []) for node in region["nodes"]
        ),
    }


def run_faults_suite(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    temp_root: Path,
) -> dict[str, Any]:
    nodes = make_fault_nodes()
    scenario_dir = temp_root / "fault-scenario"
    scenario_dir.mkdir(parents=True, exist_ok=True)
    sources = fault_files(scenario_dir, nodes)
    scenario = {
        "nodes": [scenario_node(node) for node in nodes],
        "sources": sources["sources"],
        "initialSourceModes": sources["initialSourceModes"],
        "modes": {},
    }
    write_scenario(scenario_dir, scenario)

    sidecar = MockSidecar(
        name=f"ph27-faults-side-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        scenario_dir=scenario_dir,
    )
    base_url = f"https://hub.mock.test:{sidecar.https_host_port}"
    app = AppContainer(
        name=f"ph27-faults-app-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar.ip,
        base_url=base_url,
        volume=f"ph27-fault-vol-{uuid_str()[:8]}",
        memory_limit="1g",
    )
    checks: list[dict[str, Any]] = []

    def check(check_id: str, name: str, passed: bool, expected: Any, actual: Any) -> None:
        checks.append(
            {"id": check_id, "name": name, "passed": bool(passed), "expected": expected, "actual": actual}
        )

    try:
        client = app.client
        app.init_admin()
        sidecar.reset_counters()
        added_a = client.request(
            "POST",
            "/api/sources",
            body={"name": "故障对照线路 A", "url": "https://sources.mock.test:8443/s-a.yaml"},
            log_step="添加对照来源 A",
        )
        if added_a["status"] != 200:
            raise AssertionError(f"添加来源 A 失败：{added_a['bodyText'][:300]}")
        source_a_id = added_a["data"]["source"]["id"]
        wait_latest_task(client, trigger="manual_single", timeout=120)

        added_b = client.request(
            "POST",
            "/api/sources",
            body={"name": "故障注入线路 B", "url": "https://sources.mock.test:8443/s-b.yaml"},
            log_step="添加故障来源 B",
        )
        if added_b["status"] != 200:
            raise AssertionError(f"添加来源 B 失败：{added_b['bodyText'][:300]}")
        source_b_id = added_b["data"]["source"]["id"]
        # 等待最近（B）的单源任务完成
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            tasks = client.request("GET", "/api/tasks", record_operation=False)["data"]["tasks"]
            if tasks and tasks[0]["task"]["status"] == "completed" and len(tasks) >= 2:
                break
            time.sleep(0.2)
        else:
            raise TimeoutError("等待来源 B 首轮检测完成超时")

        initial_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        initial_a = source_item(client, source_a_id)
        initial_b = source_item(client, source_b_id)
        initial_b_brief = source_brief(initial_b)
        initial_snapshot_brief = snapshot_brief(initial_snapshot)
        check(
            "faults.setup",
            "两个来源各 3 个节点完成首轮发布",
            initial_snapshot["stats"]["checkedCount"] == 3
            and initial_snapshot["state"] == "published"
            and len(initial_snapshot_brief["nodeNames"]) == 6
            and initial_b["nodeCount"] == 3,
            {"state": "published", "checkedCount": 3, "publishedNodes": 6, "bNodeCount": 3},
            {
                "state": initial_snapshot["state"],
                "checkedCount": initial_snapshot["stats"]["checkedCount"],
                "publishedNodes": len(initial_snapshot_brief["nodeNames"]),
                "bNodeCount": initial_b["nodeCount"],
            },
        )

        quick = client.request(
            "POST",
            "/api/links/quick",
            body={"client": "clash", "regionLimit": 5},
            log_step="签发故障回归用快捷地址",
        )
        quick_url = quick["data"]["url"]
        quick_path = quick_url.split(base_url, 1)[1]
        quick_id = quick["data"]["link"]["id"]
        b_snapshot_node = next(
            node
            for region in initial_snapshot["regions"]
            if region["regionCode"] == "us"
            for node in region["nodes"]
        )
        source_part, node_key = b_snapshot_node["id"].split(":", 1)
        rocket = client.request(
            "POST",
            "/api/links/shadowrocket",
            body={"sourceId": source_part, "nodeKey": node_key},
            log_step="签发故障回归用小火箭链接",
        )
        rocket_url = rocket["data"]["url"]
        rocket_path = rocket_url.split(base_url, 1)[1]
        rocket_id = rocket["data"]["link"]["id"]

        mode_specs = [
            ("bad-gzip", "解压失败"),
            ("entries-over", "条目数超过上限"),
            ("bytes-over", "下载体积上限"),
            ("decompressed-over", "解压后超过体积上限"),
            ("corrupt", "YAML"),
            ("slow", "超时"),
        ]
        fault_results: list[dict[str, Any]] = []
        for mode, keyword in mode_specs:
            before_a = source_brief(source_item(client, source_a_id))
            before_b = source_brief(source_item(client, source_b_id))
            before_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
            sidecar.set_source_mode("/s-b.yaml", mode)
            sidecar.reset_counters()
            refresh_started = time.monotonic()
            refreshed = client.request(
                "POST",
                f"/api/sources/{source_b_id}/refresh",
                body={},
                log_step=f"故障模式 {mode}：提交来源 B 立即更新",
            )
            if refreshed["status"] != 202 or not refreshed["data"]:
                raise AssertionError(
                    f"提交来源 B 刷新失败（{mode}）：HTTP {refreshed['status']} {refreshed['bodyText'][:300]}"
                )
            task_id = refreshed["data"]["id"]
            reads_result: dict[str, Any] | None = None
            if mode == "slow":
                reads_result = run_concurrent_reads(
                    client,
                    task_id,
                    quick_path,
                    workers=4,
                    iterations=12,
                    wait_running=False,
                    expected_snapshot_checked=before_snapshot["stats"]["checkedCount"],
                )
            task_view = wait_task(client, task_id, timeout=120)
            wall_ms = round((time.monotonic() - refresh_started) * 1000, 1)
            source_a_after = source_brief(source_item(client, source_a_id))
            source_b_after_item = source_item(client, source_b_id)
            source_b_after = source_brief(source_b_after_item)
            snapshot_after = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
            mock_stats = sidecar.stats()
            probes = page_request_summary(mock_stats)
            error_text = f"{source_b_after.get('errorMessage') or ''} {source_b_after.get('syncMessage') or ''}"
            task = task_view["task"]

            check(
                f"faults.{mode}.rejected-with-cache",
                f"{mode}：整源拒收并保留旧缓存与成功时间",
                source_b_after["syncState"] == "failed_using_cache"
                and source_b_after["listVersion"] == before_b["listVersion"]
                and source_b_after["nodeCount"] == before_b["nodeCount"] == 3
                and source_b_after["lastSuccessAt"] == before_b["lastSuccessAt"]
                and keyword in error_text
                and "正在使用缓存" in (source_b_after.get("syncMessage") or ""),
                {
                    "syncState": "failed_using_cache",
                    "listVersion": before_b["listVersion"],
                    "nodeCount": 3,
                    "lastSuccessAt": before_b["lastSuccessAt"],
                    "errorContains": keyword,
                },
                {
                    "syncState": source_b_after["syncState"],
                    "listVersion": source_b_after["listVersion"],
                    "nodeCount": source_b_after["nodeCount"],
                    "lastSuccessAt": source_b_after["lastSuccessAt"],
                    "errorMessage": source_b_after.get("errorMessage"),
                    "syncMessage": source_b_after.get("syncMessage"),
                },
            )
            check(
                f"faults.{mode}.other-source-unaffected",
                f"{mode}：另一来源的拉取时间、版本与缓存不受影响",
                source_a_after == before_a,
                before_a,
                source_a_after,
            )
            check(
                f"faults.{mode}.cached-probe",
                f"{mode}：使用缓存清单复测并在整轮正常结束后保留已发布节点",
                task["status"] == "completed"
                and task["endReason"] == "normal"
                and source_b_after["updateTask"] is not None
                and source_b_after["updateTask"]["status"] == "completed"
                and source_b_after["updateTask"]["outcome"] == "failed_using_cache"
                and snapshot_after["state"] == "published"
                and len(snapshot_after["regions"]) == 2
                and len(snapshot_after["stats"])
                and snapshot_after["stats"]["checkedCount"] == 3,
                {"endReason": "normal", "outcome": "failed_using_cache", "state": "published", "checkedCount": 3},
                {
                    "endReason": task["endReason"],
                    "outcome": (source_b_after.get("updateTask") or {}).get("outcome"),
                    "state": snapshot_after["state"],
                    "checkedCount": snapshot_after["stats"]["checkedCount"],
                },
            )
            # 缓存节点确实被复测：三个 B 节点均产生页面/出口/延迟请求
            b_node_ids = ["fault-00004", "fault-00005", "fault-00006"]
            cached_probe_counts = {
                node_id: {
                    "pageDocuments": (mock_stats.get("geminiDocumentRequestsByNode") or {}).get(node_id, 0),
                    "egress": (mock_stats.get("egressRequestsByNode") or {}).get(node_id, 0),
                    "latency": (mock_stats.get("latencyRequestsByNode") or {}).get(node_id, 0),
                }
                for node_id in b_node_ids
            }
            check(
                f"faults.{mode}.cache-used",
                f"{mode}：复测使用旧缓存中的 3 个节点（未接受新清单任何条目）",
                all(item["pageDocuments"] >= 1 and item["egress"] >= 2 and item["latency"] >= 1 for item in cached_probe_counts.values())
                and probes["sourceFetches"].get("/s-b.yaml") == 1,
                {"allCachedNodesProbed": True, "bFetchCount": 1},
                {"cachedProbeCounts": cached_probe_counts, "sourceFetches": probes["sourceFetches"]},
            )
            if mode == "slow":
                check(
                    "faults.slow.timeout-budget",
                    "慢源（35 秒延迟）在 30 秒拉取超时内失败，未等待完整 35 秒",
                    keyword in error_text and 30000 <= wall_ms < 40000,
                    {"errorContains": "超时", "wallMsRange": [30000, 40000]},
                    {"errorText": error_text[:200], "wallMs": wall_ms},
                )
                assert reads_result is not None
                snapshot_states = reads_result.get("snapshotStatesObserved", [])
                check(
                    "faults.slow.concurrent-reads",
                    "慢源期间并发读取成功、响应一致且旧发布结果保留",
                    len(reads_result.get("errors", [])) == 0
                    and reads_result.get("statuses") == [200]
                    and len(snapshot_states) == 1
                    and str(before_snapshot["stats"]["checkedCount"]) in snapshot_states[0],
                    {"errors": [], "statuses": [200], "singleOldSnapshotState": True},
                    {
                        "errors": reads_result.get("errors"),
                        "statuses": reads_result.get("statuses"),
                        "snapshotStatesObserved": snapshot_states,
                    },
                )
            fault_results.append(
                {
                    "mode": mode,
                    "keyword": keyword,
                    "taskId": task_id,
                    "wallMs": wall_ms,
                    "beforeSourceB": before_b,
                    "afterSourceB": source_b_after,
                    "beforeSnapshot": {
                        "state": before_snapshot["state"],
                        "publishedAt": before_snapshot["publishedAt"],
                        "checkedCount": before_snapshot["stats"]["checkedCount"],
                        "nodeNames": snapshot_brief(before_snapshot)["nodeNames"],
                    },
                    "afterSnapshot": {
                        "state": snapshot_after["state"],
                        "publishedAt": snapshot_after["publishedAt"],
                        "checkedCount": snapshot_after["stats"]["checkedCount"],
                        "cacheRetest": snapshot_after.get("cacheRetest"),
                        "nodeNames": snapshot_brief(snapshot_after)["nodeNames"],
                    },
                    "cachedProbeCounts": cached_probe_counts,
                    "sourceFetches": probes["sourceFetches"],
                    "mockProbeSummary": probes,
                    "concurrentReads": reads_result,
                }
            )
            # 恢复 normal 模式以便后续对比；无需额外任务。
            sidecar.set_source_mode("/s-b.yaml", "normal")

        # 超限/故障后撤销链接：旧地址立即 404 且界面/历史状态可见。
        before_quick = clone_client(client).request("GET", quick_path, expect_json=False, record_operation=False)
        before_rocket = clone_client(client).request("GET", rocket_path, expect_json=False, record_operation=False)
        revoke_started = time.monotonic()
        revoke_quick = client.request(
            "POST",
            f"/api/links/{quick_id}/revoke",
            body={},
            log_step="故障回归后撤销快捷地址",
        )
        quick_api_ms = round((time.monotonic() - revoke_started) * 1000, 1)
        quick_visible_ms = round((time.monotonic() - revoke_started) * 1000, 1)
        quick_after = clone_client(client).request("GET", quick_path, expect_json=False, record_operation=False)
        rocket_revoke_started = time.monotonic()
        revoke_rocket = client.request(
            "POST",
            f"/api/links/{rocket_id}/revoke",
            body={},
            log_step="故障回归后撤销小火箭链接",
        )
        rocket_api_ms = round((time.monotonic() - rocket_revoke_started) * 1000, 1)
        rocket_after = clone_client(client).request("GET", rocket_path, expect_json=False, record_operation=False)
        history = client.request("GET", "/api/links?includeRevoked=true", record_operation=False)
        history_by_id = {item["id"]: item for item in (history["data"] or [])}
        check(
            "faults.revoke.visible",
            "故障/超限后撤销快捷与小火箭链接立即生效（订阅 404、界面历史标记 revoked、禁缓存）",
            before_quick["status"] == 200
            and before_rocket["status"] == 200
            and quick_after["status"] == 404
            and rocket_after["status"] == 404
            and quick_after["headers"].get("cache-control") == "no-store"
            and history_by_id.get(quick_id, {}).get("status") == "revoked"
            and history_by_id.get(rocket_id, {}).get("status") == "revoked",
            {
                "before": [200, 200],
                "after": [404, 404],
                "cacheControl": "no-store",
                "historyStatus": ["revoked", "revoked"],
            },
            {
                "before": [before_quick["status"], before_rocket["status"]],
                "after": [quick_after["status"], rocket_after["status"]],
                "cacheControl": quick_after["headers"].get("cache-control"),
                "historyStatus": [
                    history_by_id.get(quick_id, {}).get("status"),
                    history_by_id.get(rocket_id, {}).get("status"),
                ],
            },
        )

        result = {
            "platform": platform_name,
            "setup": {
                "sources": {"a": initial_a, "b": initial_b},
                "snapshot": initial_snapshot_brief,
            },
            "faults": fault_results,
            "revocation": {
                "quick": {
                    "beforeStatus": before_quick["status"],
                    "afterStatus": quick_after["status"],
                    "apiMs": quick_api_ms,
                    "visible404Ms": quick_visible_ms,
                    "cacheControl": quick_after["headers"].get("cache-control"),
                    "status": history_by_id.get(quick_id, {}).get("status"),
                },
                "rocket": {
                    "beforeStatus": before_rocket["status"],
                    "afterStatus": rocket_after["status"],
                    "apiMs": rocket_api_ms,
                    "status": history_by_id.get(rocket_id, {}).get("status"),
                },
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
