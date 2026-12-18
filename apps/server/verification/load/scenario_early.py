"""PH27 2,000 候选早到通过与整轮中断（截止/取消/内核异常）场景。"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from harness import (
    AppContainer,
    MockSidecar,
    build_early_scenario,
    generate_scale_nodes,
    parse_probe_log,
    scenario_node,
    uuid_str,
    write_scenario,
)
from scenario_matrix import clone_client, wait_latest_task, wait_task


def snapshot_brief(snapshot: dict[str, Any]) -> dict[str, Any]:
    return {
        "state": snapshot.get("state"),
        "publishedAt": snapshot.get("publishedAt"),
        "stats": snapshot.get("stats"),
        "carryOver": snapshot.get("carryOver"),
        "cacheRetest": snapshot.get("cacheRetest"),
        "regions": [
            {
                "regionCode": region["regionCode"],
                "nodes": [
                    {
                        "id": node["id"],
                        "name": node["name"],
                        "origin": node["origin"],
                        "confirmedAt": node["confirmedAt"],
                    }
                    for node in region["nodes"]
                ],
            }
            for region in snapshot.get("regions", [])
        ],
        "nodeNames": sorted(
            node["name"] for region in snapshot.get("regions", []) for node in region["nodes"]
        ),
    }


def find_node(snapshot: dict[str, Any], name: str) -> dict[str, Any] | None:
    for region in snapshot.get("regions", []):
        for node in region["nodes"]:
            if node["name"] == name:
                return node
    return None


def issue_rocket(client, node: dict[str, Any]) -> dict[str, Any]:
    source_id, node_key = node["id"].split(":", 1)
    response = client.request(
        "POST",
        "/api/links/shadowrocket",
        body={"sourceId": source_id, "nodeKey": node_key},
        log_step="签发旧版节点小火箭链接",
    )
    if response["status"] != 200 or not response["data"]:
        raise AssertionError(f"签发小火箭链接失败：HTTP {response['status']} {response['bodyText'][:300]}")
    path = response["data"]["url"].split(client.base_url, 1)[1]
    return {"id": response["data"]["link"]["id"], "path": path, "url": response["data"]["url"]}


def rocket_status(client, link: dict[str, Any]) -> int:
    return clone_client(client).request(
        "GET", link["path"], expect_json=False, record_operation=False
    )["status"]


def setup_old_batch(app: AppContainer, sidecar: MockSidecar) -> dict[str, Any]:
    client = app.client
    sidecar.set_mode("phase1")
    sidecar.reset_counters()
    added = client.request(
        "POST",
        "/api/sources",
        body={"name": "早到/中断测试线路", "url": "https://sources.mock.test:8443/s-a.yaml"},
        log_step="添加早到/中断测试线路（phase1 两个旧节点）",
    )
    if added["status"] != 200:
        raise AssertionError(f"添加来源失败：HTTP {added['status']} {added['bodyText'][:300]}")
    source_id = added["data"]["source"]["id"]
    old_task = wait_latest_task(client, trigger="manual_single", timeout=120)
    old_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
    old_keep = find_node(old_snapshot, "旧版保留节点")
    old_lose = find_node(old_snapshot, "旧版落选节点")
    if old_keep is None or old_lose is None:
        raise AssertionError(f"旧版引导轮未发布两个旧节点：{old_snapshot.get('regions')}")
    keep_link = issue_rocket(client, old_keep)
    lose_link = issue_rocket(client, old_lose)
    return {
        "sourceId": source_id,
        "oldTaskId": old_task["task"]["id"],
        "oldPublishedAt": old_snapshot["publishedAt"],
        "oldKeep": old_keep,
        "oldLose": old_lose,
        "oldKeepLink": keep_link,
        "oldLoseLink": lose_link,
        "oldSnapshot": snapshot_brief(old_snapshot),
        "oldLinksStatus": {"keep": rocket_status(client, keep_link), "lose": rocket_status(client, lose_link)},
    }


def wait_for_nodes_probed(sidecar: MockSidecar, node_ids: list[str], timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        stats = sidecar.stats()
        latency = stats.get("latencyRequestsByNode") or {}
        documents = stats.get("geminiDocumentRequestsByNode") or {}
        last = {"latency": latency, "documents": documents}
        if all(int(latency.get(node_id, 0)) >= 1 for node_id in node_ids):
            return last
        time.sleep(0.1)
    raise TimeoutError(f"等待节点探测完成超时：{json.dumps(last, ensure_ascii=False)[:500]}")


def run_early_normal(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    sidecar: MockSidecar,
    base_url: str,
) -> dict[str, Any]:
    app = AppContainer(
        name=f"ph27-early-normal-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar.ip,
        base_url=base_url,
        volume=f"ph27-early-normal-vol-{uuid_str()[:8]}",
        memory_limit="1g",
        extra_env={
            "PROXYHUB_LIGHTWEIGHT_CONCURRENCY": "12",
            "PROXYHUB_BROWSER_CONCURRENCY": "2",
            "PROXYHUB_MAX_PAGES_PER_NODE": "1",
            "PROXYHUB_PAGE_TIMEOUT_MS": "30000",
            # 其余节点在出口阶段延迟 3 秒。新单项预算有下限，用出口超时触发一次完整复测。
            "PROXYHUB_EGRESS_TIMEOUT_MS": "1000",
            "PROXYHUB_UNKNOWN_RETRIES": "1",
            "PROXYHUB_ROUND_TIMEOUT_MS": "1200000",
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
        old = setup_old_batch(app, sidecar)
        sidecar.set_mode("early-normal")
        sidecar.reset_counters()
        submitted = client.request(
            "POST",
            "/api/tasks",
            body={"scope": {"kind": "full"}},
            headers={"Idempotency-Key": uuid_str()},
            log_step="提交 2,000 候选早到通过全量轮",
        )
        task_id = submitted["data"]["task"]["task"]["id"]
        wall_started = time.monotonic()
        task_view = wait_task(client, task_id, timeout=900)
        wall_ms = round((time.monotonic() - wall_started) * 1000, 1)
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
        snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        time.sleep(0.2)
        logs = app.logs()
        probe_stats = parse_probe_log(logs, task_id)
        stats = snapshot["stats"]
        names = snapshot_brief(snapshot)["nodeNames"]
        early_node = find_node(snapshot, "早到通过节点")
        old_keep_status = rocket_status(client, old["oldKeepLink"])
        old_lose_status = rocket_status(client, old["oldLoseLink"])
        mock = sidecar.stats()

        check(
            "early.normal.end",
            "2,000 候选早到通过、其余出口查询超时且复测后整轮正常结束",
            task["status"] == "completed"
            and task["endReason"] == "normal"
            and task_view["interrupted"] is False,
            {"status": "completed", "endReason": "normal", "interrupted": False},
            {"status": task["status"], "endReason": task["endReason"], "interrupted": task_view["interrupted"]},
        )
        check(
            "early.normal.publish-one",
            "按全量规则仅发布早到通过的 1 条，其余 1,999 条归为无法确认",
            stats["checkedCount"] == 2000
            and stats["webAccessibleCount"] == 1
            and stats["webUnknownCount"] == 1999
            and stats["rankedNodeCount"] == 1
            and names == ["早到通过节点"]
            and early_node is not None
            and early_node["origin"] == "current_round",
            {"checked": 2000, "accessible": 1, "unknown": 1999, "ranked": 1, "published": ["早到通过节点"]},
            {
                "checked": stats["checkedCount"],
                "accessible": stats["webAccessibleCount"],
                "unknown": stats["webUnknownCount"],
                "ranked": stats["rankedNodeCount"],
                "published": names,
                "earlyOrigin": early_node["origin"] if early_node else None,
            },
        )
        check(
            "early.normal.old-withdrawn",
            "旧版未在本轮通过的节点撤下并撤销其小火箭链接",
            old_keep_status == 404 and old_lose_status == 404 and snapshot["publishedAt"] != old["oldPublishedAt"],
            {"oldLinks": [404, 404], "publishedAtChanged": True},
            {"oldLinks": [old_keep_status, old_lose_status], "publishedAtChanged": snapshot["publishedAt"] != old["oldPublishedAt"]},
        )
        check(
            "early.normal.timeouts",
            "1,999 个候选各复测一次，最终仍为出口查询超时且无迟到丢弃",
            probe_stats is not None
            and probe_stats["jobCount"] == 2000
            and probe_stats["completedJobs"] == 2000
            and probe_stats["itemTimeouts"] + probe_stats["pageTimeouts"] == 0
            and stats["probe"]["retryCount"] == 1999
            and stats["probe"]["unknownReasonCounts"] == {"egress_timeout": 1999}
            and probe_stats["droppedStaleResults"] == 0,
            {"jobCount": 2000, "completedJobs": 2000, "retryCount": 1999, "egress_timeout": 1999, "dropped": 0},
            {"log": probe_stats, "probe": stats.get("probe")},
        )
        result = {
            "platform": platform_name,
            "task": {
                "id": task_id,
                "status": task["status"],
                "endReason": task["endReason"],
                "interrupted": task_view["interrupted"],
                "startedAt": task["startedAt"],
                "finishedAt": task["finishedAt"],
            },
            "durationMs": duration_ms,
            "wallMs": wall_ms,
            "publishedAt": snapshot["publishedAt"],
            "oldPublishedAt": old["oldPublishedAt"],
            "publishedNames": names,
            "stats": stats,
            "old": {
                "oldPublishedAt": old["oldPublishedAt"],
                "oldLinksStatusBefore": old["oldLinksStatus"],
                "oldLinksStatusAfter": {"keep": old_keep_status, "lose": old_lose_status},
            },
            "probeLogStats": probe_stats,
            "mockDocumentRequests": mock.get("geminiDocumentRequests"),
            "memoryPeakBytes": app.memory_peak_bytes(),
            "inspect": app.inspect(),
            "checks": checks,
            "passed": all(item["passed"] for item in checks),
        }
        return result
    finally:
        app.remove()
        app.remove_volume()


def run_interrupted_case(
    *,
    interrupt: str,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    sidecar: MockSidecar,
    base_url: str,
    restart_check: bool = False,
) -> dict[str, Any]:
    extra_env: dict[str, str] = {
        "PROXYHUB_LIGHTWEIGHT_CONCURRENCY": "12",
        "PROXYHUB_BROWSER_CONCURRENCY": "2",
        "PROXYHUB_MAX_PAGES_PER_NODE": "1",
        "PROXYHUB_PAGE_TIMEOUT_MS": "30000",
        "PROXYHUB_ITEM_TIMEOUT_MS": "60000",
    }
    if interrupt == "deadline":
        extra_env["PROXYHUB_ROUND_TIMEOUT_MS"] = "5000"
    else:
        extra_env["PROXYHUB_ROUND_TIMEOUT_MS"] = "300000"
    volume = f"ph27-early-{interrupt}-vol-{uuid_str()[:8]}"
    app = AppContainer(
        name=f"ph27-early-{interrupt}-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        sidecar_ip=sidecar.ip,
        base_url=base_url,
        volume=volume,
        memory_limit="1g",
        extra_env=extra_env,
    )
    checks: list[dict[str, Any]] = []

    def check(check_id: str, name: str, passed: bool, expected: Any, actual: Any) -> None:
        checks.append(
            {"id": check_id, "name": name, "passed": bool(passed), "expected": expected, "actual": actual}
        )

    try:
        app.init_admin()
        client = app.client
        old = setup_old_batch(app, sidecar)
        sidecar.set_mode("phase2")
        sidecar.reset_counters()
        submitted = client.request(
            "POST",
            "/api/tasks",
            body={"scope": {"kind": "full"}},
            headers={"Idempotency-Key": uuid_str()},
            log_step=f"提交 2,000 候选全量轮（{interrupt} 中断）",
        )
        task_id = submitted["data"]["task"]["task"]["id"]
        # 等待早到通过节点与旧落选节点都完成探测（确保准备阶段的“部分新结果”和“明确落选”已存在）
        probed = wait_for_nodes_probed(sidecar, ["early-pass", "old-lose"], timeout=30)
        time.sleep(0.6)

        interrupt_info: dict[str, Any] = {"kind": interrupt}
        if interrupt == "cancel":
            started = time.monotonic()
            cancel_response = client.request(
                "POST",
                f"/api/tasks/{task_id}/cancel",
                body={},
                log_step="取消运行中的全量任务",
            )
            interrupt_info["apiMs"] = round((time.monotonic() - started) * 1000, 1)
            interrupt_info["cancelStatus"] = cancel_response["status"]
            interrupt_info["returnedEndReason"] = (
                (cancel_response["data"] or {}).get("task", {}).get("endReason")
                if isinstance(cancel_response.get("data"), dict)
                else None
            )
        elif interrupt == "kernel":
            started = time.monotonic()
            kill_output = app.exec(
                [
                    "sh",
                    "-c",
                    "for p in /proc/[0-9]*; do c=$(cat $p/comm 2>/dev/null); [ \"$c\" = \"mihomo\" ] && kill -9 ${p#/proc/} 2>/dev/null; done; echo done",
                ],
                timeout=30,
            )
            interrupt_info["killMs"] = round((time.monotonic() - started) * 1000, 1)
            interrupt_info["killOutput"] = kill_output

        task_view = wait_task(client, task_id, timeout=120)
        task = task_view["task"]
        from datetime import datetime

        duration_ms = None
        if task.get("startedAt") and task.get("finishedAt"):
            duration_ms = round(
                (
                    datetime.fromisoformat(task["finishedAt"].replace("Z", "+00:00"))
                    - datetime.fromisoformat(task["startedAt"].replace("Z", "+00:00"))
                ).total_seconds()
                * 1000,
                1,
            )
        time.sleep(0.3)
        snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        snapshot_after = snapshot_brief(snapshot)
        keep_node = find_node(snapshot, "旧版保留节点")
        lose_node = find_node(snapshot, "旧版落选节点")
        early_node = find_node(snapshot, "早到通过节点")
        keep_status = rocket_status(client, old["oldKeepLink"])
        lose_status = rocket_status(client, old["oldLoseLink"])
        expected_reason = {"deadline": "timeout", "cancel": "cancelled", "kernel": "engine_exit"}[interrupt]

        check(
            f"interrupt.{interrupt}.end",
            f"{interrupt}：任务整轮中断（endReason={expected_reason}）",
            task["status"] == "completed"
            and task["endReason"] == expected_reason
            and task_view["interrupted"] is True,
            {"status": "completed", "endReason": expected_reason, "interrupted": True},
            {"status": task["status"], "endReason": task["endReason"], "interrupted": task_view["interrupted"]},
        )
        check(
            f"interrupt.{interrupt}.no-partial-publish",
            f"{interrupt}：早到通过项不发布，旧版保留且保持原发布时间",
            early_node is None
            and keep_node is not None
            and keep_node["origin"] == "carried_over"
            and keep_node["confirmedAt"] == old["oldKeep"]["confirmedAt"]
            and snapshot["publishedAt"] == old["oldPublishedAt"],
            {
                "earlyPublished": False,
                "oldKeepOrigin": "carried_over",
                "publishedAt": old["oldPublishedAt"],
            },
            {
                "earlyPublished": early_node is not None,
                "oldKeepOrigin": keep_node["origin"] if keep_node else None,
                "oldKeepConfirmedAt": keep_node["confirmedAt"] if keep_node else None,
                "publishedAt": snapshot["publishedAt"],
            },
        )
        check(
            f"interrupt.{interrupt}.withdraw-loser",
            f"{interrupt}：明确落选的旧节点撤下且其小火箭链接永久失效，保留节点链接仍有效",
            lose_node is None
            and keep_status == 200
            and lose_status == 404,
            {"losePublished": False, "keepLink": 200, "loseLink": 404},
            {"losePublished": lose_node is not None, "keepLink": keep_status, "loseLink": lose_status},
        )

        # 迟到响应检查：等待一段时间后快照与发布时间不得被迟到结果改变。
        time.sleep(2.0)
        late_snapshot = client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
        late_brief = snapshot_brief(late_snapshot)
        check(
            f"interrupt.{interrupt}.late-response",
            f"{interrupt}：迟到响应未污染保留的旧版结果",
            late_brief == snapshot_after,
            "快照前后一致",
            "一致" if late_brief == snapshot_after else {"before": snapshot_after, "after": late_brief},
        )
        logs = app.logs()
        probe_stats = parse_probe_log(logs, task_id)

        restart_result: dict[str, Any] | None = None
        if restart_check:
            # 原卷重启：保留旧版资格、原发布时间与有效链接，不恢复明确落选项。
            app.remove()  # 不删除数据卷
            restarted = AppContainer(
                name=f"ph27-early-{interrupt}-restart-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
                network=network,
                platform_name=platform_name,
                image=image,
                cert_dir=cert_dir,
                sidecar_ip=sidecar.ip,
                base_url=base_url,
                volume=volume,
                memory_limit="1g",
                extra_env=extra_env,
            )
            try:
                restarted.client.login()
                r_client = restarted.client
                r_snapshot = r_client.request("GET", "/api/home/snapshot", record_operation=False)["data"]
                r_keep = find_node(r_snapshot, "旧版保留节点")
                r_lose = find_node(r_snapshot, "旧版落选节点")
                r_early = find_node(r_snapshot, "早到通过节点")
                r_keep_status = rocket_status(r_client, old["oldKeepLink"])
                r_lose_status = rocket_status(r_client, old["oldLoseLink"])
                r_tasks = r_client.request("GET", "/api/tasks", record_operation=False)["data"]
                check(
                    f"interrupt.{interrupt}.restart-eligibility",
                    f"{interrupt}：原卷重启后旧版资格、发布时间与链接状态保持一致，早到通过项仍未发布",
                    r_early is None
                    and r_keep is not None
                    and r_keep["origin"] == "carried_over"
                    and r_keep["confirmedAt"] == old["oldKeep"]["confirmedAt"]
                    and r_lose is None
                    and r_snapshot["publishedAt"] == old["oldPublishedAt"]
                    and r_keep_status == 200
                    and r_lose_status == 404
                    and (r_tasks.get("running") is None),
                    {
                        "earlyPublished": False,
                        "oldKeepOrigin": "carried_over",
                        "publishedAt": old["oldPublishedAt"],
                        "links": [200, 404],
                        "running": None,
                    },
                    {
                        "earlyPublished": r_early is not None,
                        "oldKeepOrigin": r_keep["origin"] if r_keep else None,
                        "oldKeepConfirmedAt": r_keep["confirmedAt"] if r_keep else None,
                        "losePublished": r_lose is not None,
                        "publishedAt": r_snapshot["publishedAt"],
                        "links": [r_keep_status, r_lose_status],
                        "running": r_tasks.get("running"),
                    },
                )
                restart_result = {
                    "snapshot": snapshot_brief(r_snapshot),
                    "links": {"keep": r_keep_status, "lose": r_lose_status},
                    "running": r_tasks.get("running"),
                    "startupMs": restarted.startup_ms,
                }
            finally:
                restarted.remove()
                restarted.remove_volume()
        else:
            app.remove_volume()

        result = {
            "platform": platform_name,
            "interrupt": interrupt,
            "task": {
                "id": task_id,
                "status": task["status"],
                "endReason": task["endReason"],
                "interrupted": task_view["interrupted"],
                "startedAt": task["startedAt"],
                "finishedAt": task["finishedAt"],
            },
            "durationMs": duration_ms,
            "probedBeforeInterrupt": probed,
            "interruptInfo": interrupt_info,
            "old": {
                "oldPublishedAt": old["oldPublishedAt"],
                "oldKeepConfirmedAt": old["oldKeep"]["confirmedAt"],
                "oldLinksStatusBefore": old["oldLinksStatus"],
            },
            "after": {
                "snapshot": snapshot_after,
                "oldKeepLink": keep_status,
                "oldLoseLink": lose_status,
                "earlyPublished": early_node is not None,
            },
            "probeLogStats": probe_stats,
            "restart": restart_result,
            "memoryPeakBytes": app.memory_peak_bytes() if interrupt != "cancel" or not restart_check else None,
            "checks": checks,
            "passed": all(item["passed"] for item in checks),
        }
        return result
    finally:
        app.remove()
        app.remove_volume()
        if restart_check:
            run_cmd_ignore = __import__("subprocess").run
            run_cmd_ignore(["docker", "volume", "rm", "-f", volume], capture_output=True)


def run_early_suite(
    *,
    platform_name: str,
    image: str,
    network: str,
    cert_dir: Path,
    temp_root: Path,
) -> dict[str, Any]:
    nodes = generate_scale_nodes(2000)
    scenario_dir = temp_root / "early-scenario"
    scenario_dir.mkdir(parents=True, exist_ok=True)
    scenario = build_early_scenario(scenario_dir, nodes)
    write_scenario(scenario_dir, scenario)
    sidecar = MockSidecar(
        name=f"ph27-early-side-{platform_name.replace('/', '-')}-{uuid_str()[:6]}",
        network=network,
        platform_name=platform_name,
        image=image,
        cert_dir=cert_dir,
        scenario_dir=scenario_dir,
    )
    base_url = f"https://hub.mock.test:{sidecar.https_host_port}"
    try:
        print(f"[early:{platform_name}] 运行 2,000 候选早到通过正常结束 …", flush=True)
        normal = run_early_normal(
            platform_name=platform_name,
            image=image,
            network=network,
            cert_dir=cert_dir,
            sidecar=sidecar,
            base_url=base_url,
        )
        interrupted = []
        for interrupt in ("deadline", "cancel", "kernel"):
            print(f"[early:{platform_name}] 运行 2,000 候选中断（{interrupt}）…", flush=True)
            result = run_interrupted_case(
                interrupt=interrupt,
                platform_name=platform_name,
                image=image,
                network=network,
                cert_dir=cert_dir,
                sidecar=sidecar,
                base_url=base_url,
                restart_check=(interrupt == "cancel"),
            )
            interrupted.append(result)
        return {"normalEarlyPass": normal, "interrupted": interrupted}
    finally:
        sidecar.remove()
