#!/usr/bin/env python3
"""10,000 行合成数据渲染基准（在应用容器内使用 Playwright 驱动真实页面）。"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Any

REGIONS = ["JP", "SG", "US", "DE"]
REGION_NAMES = {"jp": "日本", "sg": "新加坡", "us": "美国", "de": "德国"}


def load_rows(rows_file: Path) -> list[dict[str, Any]]:
    if rows_file.exists():
        rows = json.loads(rows_file.read_text(encoding="utf-8"))
        if isinstance(rows, list) and len(rows) == 10000:
            return rows
    rows = []
    for i in range(10000):
        rows.append(
            {
                "row": i + 1,
                "node_id": f"row-{i + 1:05d}",
                "name": f"合成节点 {i + 1:05d}",
                "region": REGIONS[i % 4],
                "exit_ip": f"2001:db8:{i // 65536:x}:{(i // 256) % 256:x}:{i % 256:x}::{(i % 9999) + 1}",
                "latency_ms": 40 + (i % 300),
                "status": "ranked" if i % 3 else "restricted",
            }
        )
    return rows


def build_snapshot(rows: list[dict[str, Any]]) -> dict[str, Any]:
    now = "2026-12-17T00:00:00.000Z"
    grouped: dict[str, list[dict[str, Any]]] = {code: [] for code in REGION_NAMES}
    for row in rows:
        code = str(row["region"]).lower()
        grouped.setdefault(code, []).append(
            {
                "id": f"src-render:{row['node_id']}",
                "name": row["name"],
                "egressIp": row["exit_ip"],
                "latencyMs": int(row["latency_ms"]),
                "origin": "current_round",
                "confirmedAt": now,
                "sourceId": "src-render",
                "sourceName": "10,000 行合成来源",
                "shadowrocketAvailable": True,
                "shadowrocketDisabledReason": None,
            }
        )
    regions = []
    for code, nodes in grouped.items():
        regions.append(
            {
                "regionCode": code,
                "regionName": REGION_NAMES.get(code, code.upper()),
                "nodes": nodes,
                "rejected": {
                    "restricted": 0,
                    "unknown": 0,
                    "egressUnverifiable": 0,
                    "egressChanged": 0,
                    "latencyFailed": 0,
                    "conversionError": 0,
                    "duplicate": 0,
                },
            }
        )
    return {
        "limit": 10000,
        "state": "published",
        "regions": regions,
        "stats": {
            "checkedCount": len(rows),
            "webAccessibleCount": len(rows),
            "webRestrictedCount": 0,
            "webUnknownCount": 0,
            "unlocatedCount": 0,
            "egressUnverifiableCount": 0,
            "egressChangedCount": 0,
            "latencyFailedCount": 0,
            "conversionErrorCount": 0,
            "protocolIncompatibleCount": 0,
            "duplicateEgressCount": 0,
            "rankedNodeCount": len(rows),
            "regionCount": len(regions),
        },
        "scope": {"kind": "full"},
        "carryOver": None,
        "suspension": None,
        "cacheRetest": None,
        "unpublishedReason": None,
        "publishedAt": now,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows-file", type=Path, required=True)
    parser.add_argument("--url", default="http://127.0.0.1:8080/")
    parser.add_argument("--screenshot", default="/tmp/ph27-render-10000.png")
    args = parser.parse_args()

    from playwright.sync_api import sync_playwright

    rows = load_rows(args.rows_file)
    snapshot = build_snapshot(rows)
    result: dict[str, Any] = {
        "rows": len(rows),
        "regions": len(snapshot["regions"]),
        "requestedLimit": snapshot["limit"],
    }
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()

        def handle(route: Any) -> None:
            url = route.request.url
            if "/api/session" in url:
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(
                        {
                            "data": {
                                "state": "authenticated",
                                "remember": False,
                                "expiresAt": "2026-12-18T00:00:00.000Z",
                            }
                        }
                    ),
                )
            elif "/api/sources" in url:
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(
                        {
                            "data": [
                                {
                                    "id": "src-render",
                                    "name": "10,000 行合成来源",
                                    "url": "https://render.invalid/sub.yaml",
                                    "domain": "render.invalid",
                                    "nodeCount": 10000,
                                    "listVersion": 1,
                                    "syncState": "ok",
                                    "syncMessage": "已同步",
                                    "lastSuccessAt": "2026-12-17T00:00:00.000Z",
                                    "errorMessage": None,
                                    "enabled": True,
                                    "updateTask": None,
                                }
                            ]
                        }
                    ),
                )
            elif "/api/home/snapshot" in url:
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"data": snapshot}),
                )
            else:
                route.continue_()

        context.route("**/api/**", handle)
        started = time.monotonic()
        page.goto(args.url, wait_until="domcontentloaded", timeout=60_000)
        page.wait_for_function(
            "document.querySelectorAll('table tbody tr').length >= 10000",
            timeout=120_000,
        )
        render_ms = round((time.monotonic() - started) * 1000, 1)
        metrics = page.evaluate(
            """() => {
                const rows = document.querySelectorAll('table tbody tr').length;
                const tables = document.querySelectorAll('table').length;
                const nodes = document.querySelectorAll('*').length;
                const heap = performance.memory ? performance.memory.usedJSHeapSize : null;
                const t0 = performance.now();
                const text = document.body.innerText.length;
                const queryMs = performance.now() - t0;
                return { rows, tables, nodes, heap, textLength: text, queryMs };
            }"""
        )
        page.screenshot(path=args.screenshot, full_page=False)
        result.update(
            {
                "ok": metrics["rows"] >= 10000,
                "renderMs": render_ms,
                "rowElements": metrics["rows"],
                "tables": metrics["tables"],
                "domNodes": metrics["nodes"],
                "jsHeapBytes": metrics["heap"],
                "textLength": metrics["textLength"],
                "interactionQueryMs": round(metrics["queryMs"], 2),
                "browserVersion": browser.version,
                "screenshot": args.screenshot,
            }
        )
        browser.close()
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
