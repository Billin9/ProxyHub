#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""ProxyHub PH27 压测与资源上限验证入口（隔离单容器 + 受控网络）。

- matrix：arm64/amd64 镜像启动、浏览器可用性、200/2,000 候选 × 1/10/100 份订阅 ×
  浏览器并发 1/2/4 矩阵、并发读取、撤销延迟与 10,000 行合成数据渲染；
- faults：慢源、异常压缩、条目/体积/解压超限、整源拒收、旧缓存保留、并发读取与撤销；
- early：2,000 候选仅 1 条早到通过（其余单项超时、整轮正常）以及整轮截止/取消/
  内核异常中断不部分发布、旧版时间保留、撤下落选项、迟到响应与原卷重启核对。

仅使用受控网络与合成本地数据，不访问真实第三方服务。
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from harness import (
    HERE,
    REPO_ROOT,
    collect_host_info,
    create_network,
    image_info,
    remove_network,
    sha256_file,
    utc_now,
    write_certificates,
    build_image,
)
from scenario_early import run_early_suite
from scenario_faults import run_faults_suite
from scenario_matrix import run_matrix_suite
from scenario_timeout import run_timeout_suite

MATRIX_CASE_DEFS: dict[str, dict[str, Any]] = {
    "c200-b2-s1": {"id": "c200-b2-s1", "candidates": 200, "browser": 2, "subs": 1, "concurrent": True},
    "c200-b1-s1": {"id": "c200-b1-s1", "candidates": 200, "browser": 1, "subs": 1},
    "c200-b4-s1": {"id": "c200-b4-s1", "candidates": 200, "browser": 4, "subs": 1},
    "c200-b2-s10": {"id": "c200-b2-s10", "candidates": 200, "browser": 2, "subs": 10},
    "c200-b2-s100": {"id": "c200-b2-s100", "candidates": 200, "browser": 2, "subs": 100},
    "c2000-b2-s1": {"id": "c2000-b2-s1", "candidates": 2000, "browser": 2, "subs": 1},
    "c2000-b2-s100": {"id": "c2000-b2-s100", "candidates": 2000, "browser": 2, "subs": 100},
}
MATRIX_DEFAULT_ORDER = [
    "c200-b2-s1",
    "c200-b1-s1",
    "c200-b4-s1",
    "c200-b2-s10",
    "c200-b2-s100",
    "c2000-b2-s1",
    "c2000-b2-s100",
]


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ProxyHub PH27 压测与资源上限验证")
    parser.add_argument("--platform", default="linux/arm64", help="目标平台（linux/arm64 或 linux/amd64）")
    parser.add_argument("--image", default="", help="应用镜像标签；默认 proxyhub/app:ph27-<arch>")
    parser.add_argument("--build", dest="no_build", action="store_false", help="构建镜像（默认）")
    parser.add_argument("--no-build", dest="no_build", action="store_true", help="复用已有镜像，不构建")
    parser.set_defaults(no_build=False)
    parser.add_argument(
        "--scenarios",
        default="matrix,faults,early,timeout30",
        help="逗号分隔：matrix,faults,early,timeout30（默认全部）",
    )
    parser.add_argument(
        "--matrix-cases",
        default="",
        help="逗号分隔的矩阵用例 ID；留空使用完整矩阵。可用："
        + ",".join(MATRIX_DEFAULT_ORDER),
    )
    parser.add_argument("--output", default="", help="记录 JSON 输出路径（相对当前脚本目录或绝对路径）")
    parser.add_argument("--memory-limit", default="1g", help="矩阵应用容器内存限制（默认 1g；amd64 模拟可用 2g）")
    parser.add_argument("--temp-dir", default="", help="临时目录（默认系统临时目录）")
    parser.add_argument("--keep-temp", action="store_true", help="保留临时目录（排查用）")
    parser.add_argument(
        "--merge",
        action="store_true",
        help="与 --output 已有记录合并：矩阵按用例 ID、其他场景按场景名覆盖，便于补跑",
    )
    return parser.parse_args(argv)


def check_summary(record: dict[str, Any]) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    scenario_status: dict[str, Any] = {}

    def add(items: list[dict[str, Any]] | None) -> None:
        if items:
            checks.extend(items)

    matrix = record.get("scenarios", {}).get("matrix")
    if matrix:
        browser = ((matrix.get("startup") or {}).get("browser") or {}).get("output") or {}
        checks.append(
            {
                "id": "startup.browser",
                "name": "精简镜像内无头 Chromium 可用",
                "passed": browser.get("ok") is True,
                "expected": {"ok": True},
                "actual": browser,
            }
        )
        for case in matrix.get("cases", []):
            add(case.get("checks"))
        render = matrix.get("render") or {}
        render_output = render.get("output") or {}
        checks.append(
            {
                "id": "render.10000",
                "name": "10,000 行合成数据页面渲染完成",
                "passed": render.get("exitCode") == 0 and render_output.get("ok") is True,
                "expected": {"exitCode": 0, "ok": True, "rows": 10000},
                "actual": {
                    "exitCode": render.get("exitCode"),
                    "ok": render_output.get("ok"),
                    "rows": render_output.get("rowElements"),
                    "renderMs": render_output.get("renderMs"),
                },
            }
        )
        scenario_status["matrix"] = all(item["passed"] for item in checks if item["id"].startswith(("startup.", "matrix.", "render.")))

    faults = record.get("scenarios", {}).get("faults")
    if faults:
        add(faults.get("checks"))
        scenario_status["faults"] = bool(faults.get("passed"))

    timeout = record.get("scenarios", {}).get("timeout30")
    if timeout:
        add(timeout.get("checks"))
        scenario_status["timeout30"] = bool(timeout.get("passed"))

    early = record.get("scenarios", {}).get("early")
    if early:
        add((early.get("normalEarlyPass") or {}).get("checks"))
        for item in early.get("interrupted", []):
            add(item.get("checks"))
        scenario_status["early"] = bool((early.get("normalEarlyPass") or {}).get("passed")) and all(
            item.get("passed") for item in early.get("interrupted", [])
        )

    errors = record.get("errors", [])
    return {
        "passed": sum(1 for item in checks if item.get("passed")),
        "total": len(checks),
        "allPassed": all(item.get("passed") for item in checks) and not errors,
        "scenarioStatus": scenario_status,
        "failedChecks": [item for item in checks if not item.get("passed")],
        "errors": errors,
    }


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    arch = args.platform.split("/")[-1]
    image = args.image or f"proxyhub/app:ph27-{arch}"
    scenarios = [item.strip() for item in args.scenarios.split(",") if item.strip()]
    valid = {"matrix", "faults", "early", "timeout30"}
    unknown = [item for item in scenarios if item not in valid]
    if unknown:
        print(f"未知场景：{unknown}", file=sys.stderr)
        return 2

    if args.matrix_cases:
        case_ids = [item.strip() for item in args.matrix_cases.split(",") if item.strip()]
        for case_id in case_ids:
            if case_id not in MATRIX_CASE_DEFS:
                print(f"未知矩阵用例：{case_id}", file=sys.stderr)
                return 2
        cases = [MATRIX_CASE_DEFS[case_id] for case_id in case_ids]
    else:
        cases = [MATRIX_CASE_DEFS[case_id] for case_id in MATRIX_DEFAULT_ORDER]

    started_at = utc_now()
    started_monotonic = time.monotonic()
    temp_root = Path(args.temp_dir) if args.temp_dir else Path(tempfile.mkdtemp(prefix="proxyhub-ph27-load-"))
    temp_root.mkdir(parents=True, exist_ok=True)
    cert_dir = temp_root / "certs"
    write_certificates(cert_dir)
    network = f"ph27-load-net-{os_pid()}"
    create_network(network)
    output_path = Path(args.output)
    if not output_path.is_absolute():
        output_path = HERE / "records" / args.output if args.output else HERE / "records" / f"linux-{arch}.json"
    output_path.parent.mkdir(parents=True, exist_ok=True)

    build_info: dict[str, Any] | None = None
    record: dict[str, Any] = {
        "schemaVersion": 1,
        "phase": "PH27",
        "generatedAt": started_at,
        "startedAt": started_at,
        "branch": git_output(["rev-parse", "--abbrev-ref", "HEAD"]),
        "head": git_output(["rev-parse", "HEAD"]),
        "platform": args.platform,
        "environment": {
            "classification": "isolated_single_container_controlled_network",
            "evidenceCategories": {
                "simulatedEnvironment": "受控 HTTPS 反向代理、受控订阅源、按节点行为配置的 Shadowsocks 出口、模拟 Gemini 页面与 GeoIP；全部主机名为 *.mock.test，仅存在于隔离 Docker 网络",
                "syntheticData": "200/2,000 候选与 10,000 行渲染数据由规模夹具同规则合成，凭据与地址均为虚构占位值",
                "realThirdPartyLines": "未验证（本记录不使用真实第三方代理线路、真实 Gemini 页面或真实设备）",
            },
            "host": collect_host_info(),
        },
        "scenarios": {},
        "errors": [],
    }

    try:
        if not args.no_build:
            print(f"[ph27] 构建镜像 {image}（{args.platform}）…", flush=True)
            build_info = build_image(args.platform, image)
            record["build"] = build_info
        else:
            record["build"] = {"reused": True, "image": image}
        record["image"] = image_info(image)
        if record["image"].get("missing"):
            raise RuntimeError(f"镜像不存在：{image}（移除 --no-build 或指定 --image）")

        if "matrix" in scenarios:
            print(f"[ph27] 运行矩阵/启动/渲染场景（{args.platform}）…", flush=True)
            try:
                record["scenarios"]["matrix"] = run_matrix_suite(
                    platform_name=args.platform,
                    image=image,
                    network=network,
                    cert_dir=cert_dir,
                    temp_root=temp_root / "matrix",
                    output_dir=output_path.parent,
                    cases=cases,
                    memory_limit=args.memory_limit,
                )
            except Exception as exc:  # noqa: BLE001
                record["errors"].append(f"matrix: {exc}")
                print(f"[ph27] matrix 失败：{exc}", file=sys.stderr, flush=True)

        if "faults" in scenarios:
            print(f"[ph27] 运行故障与上限回归场景（{args.platform}）…", flush=True)
            try:
                record["scenarios"]["faults"] = run_faults_suite(
                    platform_name=args.platform,
                    image=image,
                    network=network,
                    cert_dir=cert_dir,
                    temp_root=temp_root / "faults",
                )
            except Exception as exc:  # noqa: BLE001
                record["errors"].append(f"faults: {exc}")
                print(f"[ph27] faults 失败：{exc}", file=sys.stderr, flush=True)

        if "early" in scenarios:
            print(f"[ph27] 运行早到通过/中断场景（{args.platform}）…", flush=True)
            try:
                record["scenarios"]["early"] = run_early_suite(
                    platform_name=args.platform,
                    image=image,
                    network=network,
                    cert_dir=cert_dir,
                    temp_root=temp_root / "early",
                )
            except Exception as exc:  # noqa: BLE001
                record["errors"].append(f"early: {exc}")
                print(f"[ph27] early 失败：{exc}", file=sys.stderr, flush=True)

        if "timeout30" in scenarios:
            print(f"[ph27] 运行单页 30 秒超时场景（{args.platform}）…", flush=True)
            try:
                record["scenarios"]["timeout30"] = run_timeout_suite(
                    platform_name=args.platform,
                    image=image,
                    network=network,
                    cert_dir=cert_dir,
                    temp_root=temp_root / "timeout30",
                )
            except Exception as exc:  # noqa: BLE001
                record["errors"].append(f"timeout30: {exc}")
                print(f"[ph27] timeout30 失败：{exc}", file=sys.stderr, flush=True)
    finally:
        remove_network(network)
        if not args.keep_temp:
            shutil.rmtree(temp_root, ignore_errors=True)

    record["generatedAt"] = utc_now()
    record["durationSeconds"] = round(time.monotonic() - started_monotonic, 1)
    if args.merge and output_path.exists():
        try:
            existing = json.loads(output_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            existing = None
        if isinstance(existing, dict):
            merged_scenarios = dict(existing.get("scenarios") or {})
            for name, value in (record.get("scenarios") or {}).items():
                if name == "matrix" and isinstance(value, dict):
                    previous = merged_scenarios.get("matrix") if isinstance(merged_scenarios.get("matrix"), dict) else {}
                    by_id = {case["id"]: case for case in previous.get("cases", [])}
                    for case in value.get("cases", []):
                        by_id[case["id"]] = case
                    merged_matrix = dict(previous)
                    merged_matrix.update(value)
                    merged_matrix["cases"] = list(by_id.values())
                    merged_scenarios["matrix"] = merged_matrix
                else:
                    merged_scenarios[name] = value
            record["scenarios"] = merged_scenarios
            previous_errors = existing.get("errors") or []
            record["errors"] = [*previous_errors, *record.get("errors", [])]
            record["mergedAt"] = record["generatedAt"]
            record["originalStartedAt"] = existing.get("startedAt")
            if existing.get("branch") and not record.get("branch"):
                record["branch"] = existing["branch"]
            if existing.get("head") and not record.get("head"):
                record["head"] = existing["head"]
    record["inputs"] = {
        "runPy": {"path": "apps/server/verification/load/run.py", "sha256": sha256_file(HERE / "run.py")},
        "harness": {"path": "apps/server/verification/load/harness.py", "sha256": sha256_file(HERE / "harness.py")},
        "mockNetwork": {
            "path": "apps/server/verification/load/mock-load-network.mjs",
            "sha256": sha256_file(HERE / "mock-load-network.mjs"),
        },
        "renderBenchmark": {
            "path": "apps/server/verification/load/render_benchmark.py",
            "sha256": sha256_file(HERE / "render_benchmark.py"),
        },
        "template": {
            "path": "fixtures/templates/clash/single-provider.yaml",
            "sha256": sha256_file(REPO_ROOT / "fixtures" / "templates" / "clash" / "single-provider.yaml"),
        },
    }
    record["summary"] = check_summary(record)
    output_path.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"[ph27] 记录已写入 {output_path}：检查 {record['summary']['passed']}/{record['summary']['total']} 通过，"
        f"耗时 {record['durationSeconds']} 秒",
        flush=True,
    )
    for failure in record["summary"]["failedChecks"]:
        print(f"[ph27] 失败项：{failure['id']} {failure['name']}", flush=True)
    for error in record["errors"]:
        print(f"[ph27] 场景异常：{error}", flush=True)
    return 0 if record["summary"]["allPassed"] else 1


def os_pid() -> int:
    import os

    return os.getpid()


def git_output(args: list[str]) -> str | None:
    import subprocess

    proc = subprocess.run(["git", *args], cwd=str(REPO_ROOT), capture_output=True, text=True, check=False)
    return proc.stdout.strip() or None


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
