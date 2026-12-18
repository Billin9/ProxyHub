#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml>=6.0"]
# ///
"""生成 ProxyHub PH02 脱敏样例中的派生数据、模板索引与清单。

用法：
  uv run fixtures/tools/build_fixtures.py                # 重建受控生成文件与 manifest.json
  uv run fixtures/tools/build_fixtures.py --scale-out DIR # 额外生成 2,000 节点与 10,000 行合成数据
所有生成结果均为确定性输出，不读取主工作区，不访问网络。
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

import yaml

FIXTURES = Path(__file__).resolve().parents[1]
REPO = FIXTURES.parent

FIXTURE_DOMAIN = "proxyhub-fixture.invalid"
CRED_POLICY = (
    "全部域名使用 .invalid 或 example.com 保留域，IP 使用 RFC 5737/3849 文档地址或 "
    "RFC 2544 基准测试保留地址；密码、令牌、UUID 均为虚构占位值，不对应任何真实服务或凭据。"
)
SCHEMA_VERSION = 1

UNKNOWN_REASON_PAGES = {
    "captcha": "pages/captcha.html",
    "login_intercept": "pages/login-wall.html",
    "timeout": "pages/accessible.html",
    "blank": "pages/blank.html",
    "static_title_only": "pages/static-title-only.html",
    "unrendered_http200": "pages/http200-unrendered.html",
    "page_unrecognized": "pages/unknown-page.html",
}


def write_json(rel: str, data: object) -> None:
    path = FIXTURES / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8")


def write_text(rel: str, text: str, *, newline: str = "\n", bom: bool = False) -> None:
    path = FIXTURES / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    content = text.replace("\r\n", "\n").replace("\n", newline)
    data = content.encode("utf-8")
    if bom:
        data = b"\xef\xbb\xbf" + data
    path.write_bytes(data)


def write_yaml_subscription(rel: str, title: str, source_name: str, source_url: str, proxies: list[dict]) -> None:
    header = (
        f"# ProxyHub 脱敏来源订阅：{title}\n"
        f"# 来源名称：{source_name}；链接：{source_url}\n"
        f"# 候选数：{len(proxies)}；全部服务器、密码与令牌均为虚构，仅用于本地测试。\n"
    )
    body = yaml.safe_dump({"proxies": proxies}, allow_unicode=True, sort_keys=False, default_flow_style=False)
    write_text(rel, header + body)


def proxy_entry(node: dict) -> dict:
    protocol = node.get("protocol", "ss")
    if protocol == "ss":
        return {
            "name": node["name"],
            "type": "ss",
            "server": node["server"],
            "port": node["port"],
            "cipher": node.get("cipher", "aes-128-gcm"),
            "password": node["password"],
        }
    raise ValueError(f"unsupported proxy protocol in builder: {protocol}")


def make_ss_node(
    node_id: str,
    name: str,
    source_id: str,
    exit_ip: str | None,
    latency_ms: int | None,
    *,
    port: int,
    exit_geo: str | None = "auto",
    verdict: str = "accessible",
    page_fixture: str | None = None,
    page_region: object = "auto",
    internal_flags: object = "all_true",
    unknown_reason: str | None = None,
    exit_ip_before: str | None = None,
    exit_ip_after: str | None = None,
    latency_error: str | None = None,
    mock_delay_ms: int | None = None,
) -> dict:
    if verdict == "accessible":
        if page_fixture is None:
            if page_region is None:
                page_fixture = "pages/accessible-no-region.html"
            elif isinstance(page_region, str) and exit_geo not in ("auto", None) and page_region != exit_geo:
                page_fixture = "pages/accessible-region-kr.html"
            elif internal_flags == "false":
                page_fixture = "pages/accessible-flags-false.html"
            elif internal_flags == "missing":
                page_fixture = "pages/accessible-flags-missing.html"
            else:
                page_fixture = "pages/accessible.html"
    elif verdict == "restricted":
        page_fixture = page_fixture or "pages/restricted.html"
    elif verdict == "unknown":
        page_fixture = page_fixture or UNKNOWN_REASON_PAGES[unknown_reason or "page_unrecognized"]
    else:
        page_fixture = page_fixture or None

    resolved_geo = exit_geo
    if resolved_geo == "auto":
        resolved_geo = node_id.split("-")[0].upper() if node_id.split("-")[0].upper() in {"JP", "SG", "US", "DE"} else None
    geo = resolved_geo if isinstance(resolved_geo, str) and resolved_geo not in {"auto"} else None
    if isinstance(geo, str) and geo in {"JP", "SG", "US", "DE"} and page_region == "auto":
        page_region = geo
    elif geo is None and page_region == "auto":
        page_region = None
    if exit_ip is not None:
        before = exit_ip if exit_ip_before is None else exit_ip_before
        after = exit_ip if exit_ip_after is None else exit_ip_after
    else:
        before = exit_ip_before
        after = exit_ip_after
    gemini: dict = {"verdict": verdict, "page_fixture": page_fixture, "page_region": page_region}
    if internal_flags != "all_true":
        gemini["internal_flags"] = internal_flags
    else:
        gemini["internal_flags"] = {"alpha": True, "beta": True}
    if verdict == "unknown":
        gemini["unknown_reason"] = unknown_reason or "page_unrecognized"
    if mock_delay_ms is not None:
        gemini["mock_delay_ms"] = mock_delay_ms
    return {
        "node_id": node_id,
        "source_id": source_id,
        "name": name,
        "protocol": "ss",
        "server": f"edge-{node_id}.{FIXTURE_DOMAIN}",
        "port": port,
        "cipher": "aes-128-gcm",
        "password": f"fixture-ss-{node_id}-not-real",
        "exit_ip": exit_ip_after if exit_ip_after is not None else exit_ip,
        "exit_ip_before": before,
        "exit_ip_after": after,
        "exit_geo": geo,
        "latency_ms": latency_ms,
        "latency_error": latency_error,
        "gemini": gemini,
        "static_compatible": True,
    }


class IpPool:
    def __init__(self, preused: list[str] | None = None):
        self.used = set(preused or [])
        self.blocks = [(192, 0, 2), (198, 51, 100), (203, 0, 113)]
        self.index = 0

    def next(self) -> str:
        while True:
            if self.index >= len(self.blocks) * 254:
                raise RuntimeError("文档地址池已耗尽")
            block = self.blocks[self.index // 254]
            last = self.index % 254 + 1
            self.index += 1
            ip = f"{block[0]}.{block[1]}.{block[2]}.{last}"
            if ip not in self.used:
                self.used.add(ip)
                return ip


def derive_expectations(nodes: list[dict], limits: tuple[int, ...] = (1, 2, 3, 5, 10)) -> tuple[list[dict], dict]:
    """按设计方案计算每个节点的预期归属、原因、地区排名与各上限入选数。"""
    out = copy.deepcopy(nodes)
    for node in out:
        gem = node["gemini"]
        verdict = gem["verdict"]
        exp: dict = {
            "accessibility": verdict,
            "ranking_eligible": False,
            "ranked": False,
            "rank": None,
            "group": node.get("exit_geo"),
            "reason": None,
            "reason_detail": None,
        }
        if not node.get("static_compatible", True) or verdict == "not_probed":
            exp["accessibility"] = "not_probed"
            exp["reason"] = "protocol_incompatible"
            exp["group"] = None
        elif verdict == "restricted":
            exp["reason"] = "gemini_restricted"
        elif verdict == "unknown":
            exp["reason"] = "gemini_unknown"
            exp["reason_detail"] = gem.get("unknown_reason")
        elif verdict != "accessible":
            exp["reason"] = "unknown"
        elif node.get("exit_ip_unverified"):
            exp["reason"] = "exit_ip_unverified"
        elif node.get("exit_ip_before") != node.get("exit_ip_after"):
            exp["reason"] = "exit_ip_changed"
        elif node.get("exit_geo") is None:
            exp["reason"] = "exit_geo_unknown"
        elif node.get("latency_ms") is None or node.get("latency_error"):
            exp["reason"] = "delay_failed"
            exp["reason_detail"] = node.get("latency_error") or "timeout"
        else:
            exp["ranking_eligible"] = True
        node["expected"] = exp

    eligible = [n for n in out if n["expected"]["ranking_eligible"]]
    winners_by_ip: dict[str, dict] = {}
    for node in sorted(eligible, key=lambda n: (n["latency_ms"], n["node_id"])):
        ip = node["exit_ip"]
        if ip not in winners_by_ip:
            winners_by_ip[ip] = node
        else:
            winner = winners_by_ip[ip]
            node["expected"]["ranking_eligible"] = False
            node["expected"]["reason"] = "duplicate_exit"
            node["expected"]["reason_detail"] = f"winner:{winner['node_id']}"
            node["expected"]["duplicate_of"] = winner["node_id"]

    ranked_by_region: dict[str, list[dict]] = {}
    for node in winners_by_ip.values():
        node["expected"]["ranked"] = True
        ranked_by_region.setdefault(node["exit_geo"], []).append(node)
    for region, nodes_r in ranked_by_region.items():
        nodes_r.sort(key=lambda n: (n["latency_ms"], n["node_id"]))
        for idx, node in enumerate(nodes_r, start=1):
            node["expected"]["rank"] = idx

    ranking = {
        region: [
            {
                "rank": n["expected"]["rank"],
                "node_id": n["node_id"],
                "source_id": n.get("source_id"),
                "name": n["name"],
                "exit_ip": n["exit_ip"],
                "latency_ms": n["latency_ms"],
                "page_region": n["gemini"].get("page_region"),
            }
            for n in nodes_r
        ]
        for region, nodes_r in sorted(ranked_by_region.items())
    }

    def count(pred) -> int:
        return sum(1 for n in out if pred(n))

    accessible_nodes = [n for n in out if n["gemini"]["verdict"] == "accessible" and n.get("static_compatible", True)]
    breakdown = {
        "exit_ip_unverified": count(lambda n: n["expected"]["reason"] == "exit_ip_unverified"),
        "exit_ip_changed": count(lambda n: n["expected"]["reason"] == "exit_ip_changed" and n["gemini"]["verdict"] == "accessible"),
        "exit_geo_unknown": count(lambda n: n["expected"]["reason"] == "exit_geo_unknown"),
        "delay_failed": count(lambda n: n["expected"]["reason"] == "delay_failed"),
        "duplicate_exit": count(lambda n: n["expected"]["reason"] == "duplicate_exit"),
        "ranked": count(lambda n: n["expected"]["ranked"]),
    }
    if sum(breakdown.values()) != len(accessible_nodes):
        raise AssertionError(f"可访问节点原因合计不一致: {breakdown} vs {len(accessible_nodes)}")

    regions_summary: dict[str, dict] = {}
    for node in out:
        region = node["expected"]["group"] or "UNKNOWN"
        info = regions_summary.setdefault(
            region,
            {
                "candidates": 0,
                "accessible": 0,
                "restricted": 0,
                "unknown": 0,
                "not_probed": 0,
                "by_reason": {},
                "ranked": len(ranked_by_region.get(region, [])),
            },
        )
        info["candidates"] += 1
        verdict = node["expected"]["accessibility"]
        info[verdict] = info.get(verdict, 0) + 1
        reason = node["expected"]["reason"] or "ranked"
        info["by_reason"][reason] = info["by_reason"].get(reason, 0) + 1

    zero_pass_regions = {}
    for region, info in regions_summary.items():
        if region == "UNKNOWN":
            continue
        if info["ranked"] == 0:
            non_rank_reasons = {k: v for k, v in info["by_reason"].items() if k != "ranked"}
            zero_pass_regions[region] = {"candidates": info["candidates"], "reasons": non_rank_reasons}

    at_limits = {}
    for limit in limits:
        per_region = {}
        selected_ids = []
        for region, items in ranking.items():
            chosen = items[:limit]
            per_region[region] = {
                "selected": len(chosen),
                "excess": len(items) - len(chosen),
                "node_ids": [x["node_id"] for x in chosen],
            }
            selected_ids.extend(x["node_id"] for x in chosen)
        at_limits[str(limit)] = {
            "selected_count": len(selected_ids),
            "excess": sum(len(items) for items in ranking.values()) - len(selected_ids),
            "per_region": per_region,
            "selected_node_ids": selected_ids,
        }

    summary = {
        "checked": len(out),
        "accessible": len(accessible_nodes),
        "restricted": count(lambda n: n["gemini"]["verdict"] == "restricted"),
        "unknown": count(lambda n: n["gemini"]["verdict"] == "unknown"),
        "not_probed": count(lambda n: not n.get("static_compatible", True) or n["gemini"]["verdict"] == "not_probed"),
        "accessible_breakdown": breakdown,
        "ranked_exits": sum(len(v) for v in ranking.values()),
        "region_count": len(ranking),
        "regions": regions_summary,
        "zero_pass_regions": zero_pass_regions,
    }
    round_info = {"summary": summary, "ranking": ranking, "at_limits": at_limits}
    return out, round_info


# ---------------------------------------------------------------------------
# 01 偏好和排名
# ---------------------------------------------------------------------------

def build_01() -> None:
    src = {
        "source_id": "src-8c7e",
        "name": "单地区八候选线路",
        "url": f"https://sources.{FIXTURE_DOMAIN}/sub/8c7e.yaml",
    }
    raw_nodes = [
        make_ss_node("jp-01", "东京 01", src["source_id"], "203.0.113.11", 40, port=21001, exit_geo="JP"),
        make_ss_node(
            "jp-02", "东京 02 网页地区不同", src["source_id"], "203.0.113.12", 55, port=21002, exit_geo="JP",
            page_fixture="pages/accessible-region-kr.html", page_region="KR",
        ),
        make_ss_node(
            "jp-03", "东京 03 无地区字段", src["source_id"], "203.0.113.13", 60, port=21003, exit_geo="JP",
            page_fixture="pages/accessible-no-region.html", page_region=None,
        ),
        make_ss_node(
            "jp-04", "东京 04 功能标记为假", src["source_id"], "203.0.113.14", 60, port=21004, exit_geo="JP",
            page_fixture="pages/accessible-flags-false.html", internal_flags="false",
        ),
        make_ss_node(
            "jp-05", "东京 05 功能标记缺失", src["source_id"], "203.0.113.15", 80, port=21005, exit_geo="JP",
            page_fixture="pages/accessible-flags-missing.html", internal_flags="missing",
        ),
        make_ss_node("jp-06", "东京 06", src["source_id"], "203.0.113.16", 90, port=21006, exit_geo="JP"),
        make_ss_node("jp-07", "东京 07", src["source_id"], "203.0.113.17", 100, port=21007, exit_geo="JP"),
        make_ss_node("jp-08", "东京 08 共用出口", src["source_id"], "203.0.113.11", 120, port=21008, exit_geo="JP"),
    ]
    nodes, info = derive_expectations(raw_nodes, limits=(1, 2, 3, 5, 7, 10))
    assert info["summary"]["checked"] == 8
    assert info["summary"]["accessible"] == 8
    assert info["summary"]["ranked_exits"] == 7
    expected_order = ["jp-01", "jp-02", "jp-03", "jp-04", "jp-05", "jp-06", "jp-07"]
    assert [x["node_id"] for x in info["ranking"]["JP"]] == expected_order
    assert nodes[-1]["expected"]["reason"] == "duplicate_exit"
    assert nodes[-1]["expected"]["duplicate_of"] == "jp-01"
    for limit, expect in {1: 1, 2: 2, 3: 3, 5: 5, 7: 7, 10: 7}.items():
        assert info["at_limits"][str(limit)]["selected_count"] == expect
    write_yaml_subscription(
        "sources/subscriptions/normal-8c7e.yaml",
        "验收 01：同地区 8 条候选（去重后 7 个出口）",
        src["name"], src["url"], [proxy_entry(n) for n in raw_nodes],
    )
    dataset = {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "01-ranking-8c7e",
        "title": "同一出口地区 8 条候选：网页地区不同、缺地区、功能标记为假/缺失、共用出口与同延迟",
        "acceptance_groups": ["01", "02", "05", "08"],
        "credential_policy": CRED_POLICY,
        "source": {**src, "clash_subscription": "sources/subscriptions/normal-8c7e.yaml"},
        "fixture_assertions": {
            "all_8_candidates_accessible": True,
            "unique_exits_after_dedupe": 7,
            "duplicate_pair": {"winner": "jp-01", "dropped": "jp-08", "exit_ip": "203.0.113.11"},
            "page_region_different_node": "jp-02",
            "missing_page_region_node": "jp-03",
            "flags_false_node": "jp-04",
            "flags_missing_node": "jp-05",
            "tie_latency_60_nodes_stable_order": ["jp-03", "jp-04"],
            "grouping_uses_exit_geojson_not_page_region": True,
            "selected_counts_by_limit": {str(k): info["at_limits"][str(k)]["selected_count"] for k in (1, 3, 5, 10)},
            "custom_limit_2_selected": info["at_limits"]["2"]["selected_count"],
            "invalid_limit_inputs_keep_previous_value": [
                {"input": "0", "case": "零"},
                {"input": "-1", "case": "负数"},
                {"input": "1.5", "case": "小数"},
                {"input": "", "case": "空"},
                {"input": "9007199254740992", "case": "超过 Number.MAX_SAFE_INTEGER (2^53)"},
                {"input": "999999999999999999999999", "case": "溢出/超长"},
                {"input": "cancel", "case": "取消"},
            ],
            "limit_change_does_not_retest": True,
            "saved_config_limits_independent": {
                "config_limit_1_selected": 1,
                "config_limit_5_selected": 5,
                "home_changed_to_10_still_returns": {"config_limit_1": 1, "config_limit_5": 5},
            },
        },
        "nodes": nodes,
        "expected_round": info,
    }
    write_json("datasets/ranking-8c7e.json", dataset)

    # 01b：同一出口快节点受限、慢节点可访问；零通过地区仍有原因
    raw_b = [
        make_ss_node(
            "jp-fast-restricted", "东京 快速受限", "src-01b", "198.51.100.20", 30, port=21101,
            exit_geo="JP", verdict="restricted", page_fixture="pages/restricted.html",
        ),
        make_ss_node("jp-slow-accessible", "东京 慢速可用", "src-01b", "198.51.100.20", 95, port=21102, exit_geo="JP"),
        make_ss_node(
            "sg-restricted-1", "狮城 受限 01", "src-01b", "198.51.100.31", 50, port=21103,
            exit_geo="SG", verdict="restricted",
        ),
        make_ss_node(
            "sg-restricted-2", "狮城 受限 02", "src-01b", "198.51.100.32", 60, port=21104,
            exit_geo="SG", verdict="restricted",
        ),
        make_ss_node(
            "sg-captcha-1", "狮城 验证码 01", "src-01b", "198.51.100.33", 70, port=21105,
            exit_geo="SG", verdict="unknown", unknown_reason="captcha",
        ),
    ]
    nodes_b, info_b = derive_expectations(raw_b, limits=(1, 5))
    assert info_b["ranking"]["JP"][0]["node_id"] == "jp-slow-accessible"
    assert "SG" not in info_b["ranking"]
    assert info_b["summary"]["zero_pass_regions"]["SG"]["reasons"] == {
        "gemini_restricted": 2, "gemini_unknown": 1,
    }
    write_yaml_subscription(
        "sources/subscriptions/zero-pass-and-pair.yaml",
        "验收 01：快节点明确受限 + 慢节点同出口可用；SG 零通过",
        "受限与零通过样例", f"https://sources.{FIXTURE_DOMAIN}/sub/zero-pass-pair.yaml",
        [proxy_entry(n) for n in raw_b],
    )
    write_json("datasets/zero-pass-restricted-pair.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "01b-zero-pass-and-restricted-pair",
        "title": "同一出口快节点受限不淘汰慢节点；地区零通过仍保留原因",
        "acceptance_groups": ["01", "08"],
        "credential_policy": CRED_POLICY,
        "source": {
            "source_id": "src-01b", "name": "受限与零通过样例",
            "url": f"https://sources.{FIXTURE_DOMAIN}/sub/zero-pass-pair.yaml",
            "clash_subscription": "sources/subscriptions/zero-pass-and-pair.yaml",
        },
        "fixture_assertions": {
            "fast_restricted_node_excluded_before_dedupe": "jp-fast-restricted",
            "slow_accessible_node_retained": "jp-slow-accessible",
            "zero_pass_region": "SG",
            "zero_pass_region_reasons": {"gemini_restricted": 2, "gemini_unknown": 1},
            "selected_limit_5": 1,
        },
        "nodes": nodes_b,
        "expected_round": info_b,
    })

    # 01c：同延迟稳定排序、同名节点稳定短后缀
    raw_c = [
        make_ss_node("id-a", "同名东京", "src-01c", "192.0.2.201", 75, port=21201, exit_geo="JP"),
        make_ss_node("id-b", "同名东京", "src-01c", "192.0.2.202", 75, port=21202, exit_geo="JP"),
        make_ss_node("id-c", "大阪 并列", "src-01c", "192.0.2.203", 75, port=21203, exit_geo="JP"),
    ]
    nodes_c, info_c = derive_expectations(raw_c, limits=(1, 3))
    assert [x["node_id"] for x in info_c["ranking"]["JP"]] == ["id-a", "id-b", "id-c"]
    write_yaml_subscription(
        "sources/subscriptions/tie-and-same-name.yaml",
        "验收 01：同延迟稳定排序与同名节点",
        "同延迟与同名样例", f"https://sources.{FIXTURE_DOMAIN}/sub/tie-same-name.yaml",
        [proxy_entry(n) for n in raw_c],
    )
    write_json("datasets/tie-same-name.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "01c-tie-and-same-name",
        "title": "同延迟按稳定节点标识排序；同名节点补稳定短后缀",
        "acceptance_groups": ["01"],
        "credential_policy": CRED_POLICY,
        "source": {
            "source_id": "src-01c", "name": "同延迟与同名样例",
            "url": f"https://sources.{FIXTURE_DOMAIN}/sub/tie-same-name.yaml",
            "clash_subscription": "sources/subscriptions/tie-and-same-name.yaml",
        },
        "fixture_assertions": {
            "stable_tie_order_by_node_id": ["id-a", "id-b", "id-c"],
            "all_latencies_ms": 75,
            "duplicate_display_name_nodes": ["id-a", "id-b"],
            "expected_output_names_unique_and_stable_across_rounds": True,
        },
        "nodes": nodes_c,
        "expected_round": info_c,
    })


# ---------------------------------------------------------------------------
# 通用地区批量节点生成（草图 246、缓存 200、规模 2000）
# ---------------------------------------------------------------------------

def build_region_nodes(
    region: str,
    source_id: str,
    ranked_specs: list[tuple[str, str, int]],
    counts: dict[str, int],
    *,
    node_id_prefix: str,
    region_label: str,
    pool: IpPool,
    port_start: int,
    ranked_latency_offset: int = 0,
    page_variant_every: bool = True,
) -> tuple[list[dict], int]:
    nodes: list[dict] = []
    port = port_start
    ranked_nodes: list[dict] = []
    for idx, (name, ip, latency) in enumerate(ranked_specs, start=1):
        node_id = f"{node_id_prefix}-{region.lower()}-rank-{idx:02d}"
        page_fixture = "pages/accessible.html"
        page_region: object = region
        flags: object = "all_true"
        if page_variant_every:
            if idx % 7 == 0:
                page_fixture, page_region = "pages/accessible-region-kr.html", "KR"
            elif idx % 9 == 0:
                page_fixture, page_region = "pages/accessible-no-region.html", None
            elif idx % 11 == 0:
                page_fixture, flags = "pages/accessible-flags-false.html", "false"
            elif idx % 13 == 0:
                page_fixture, flags = "pages/accessible-flags-missing.html", "missing"
        node = make_ss_node(
            node_id, name, source_id, ip, latency + ranked_latency_offset, port=port,
            exit_geo=region, page_fixture=page_fixture, page_region=page_region, internal_flags=flags,
        )
        nodes.append(node)
        ranked_nodes.append(node)
        port += 1

    for d in range(counts.get("duplicate", 0)):
        target = ranked_nodes[d % len(ranked_nodes)]
        node_id = f"{node_id_prefix}-{region.lower()}-dup-{d + 1:02d}"
        node = make_ss_node(
            node_id, f"{target['name']} 备用{d + 1:02d}", source_id, target["exit_ip"],
            target["latency_ms"] + 25 + d * 2, port=port, exit_geo=region,
        )
        nodes.append(node)
        port += 1

    for r in range(counts.get("restricted", 0)):
        node_id = f"{node_id_prefix}-{region.lower()}-restricted-{r + 1:02d}"
        node = make_ss_node(
            node_id, f"{region_label} 受限 {r + 1:02d}", source_id, pool.next(), 95 + r * 3,
            port=port, exit_geo=region, verdict="restricted",
        )
        nodes.append(node)
        port += 1

    unknown_cycle = ["captcha", "login_intercept", "timeout", "blank", "static_title_only", "unrendered_http200", "page_unrecognized"]
    for u in range(counts.get("unknown", 0)):
        reason = unknown_cycle[u % len(unknown_cycle)]
        node_id = f"{node_id_prefix}-{region.lower()}-unknown-{u + 1:02d}"
        node = make_ss_node(
            node_id, f"{region_label} 无法确认 {u + 1:02d}", source_id, pool.next(), 105 + u * 4,
            port=port, exit_geo=region, verdict="unknown", unknown_reason=reason,
            mock_delay_ms=35000 if reason == "timeout" else None,
        )
        nodes.append(node)
        port += 1

    for c in range(counts.get("changed", 0)):
        before = pool.next()
        after = pool.next()
        node_id = f"{node_id_prefix}-{region.lower()}-changed-{c + 1:02d}"
        node = make_ss_node(
            node_id, f"{region_label} 出口变化 {c + 1:02d}", source_id, after, 115 + c * 6,
            port=port, exit_geo=region, exit_ip_before=before, exit_ip_after=after,
        )
        nodes.append(node)
        port += 1

    for f in range(counts.get("delay_failed", 0)):
        node_id = f"{node_id_prefix}-{region.lower()}-delay-failed-{f + 1:02d}"
        node = make_ss_node(
            node_id, f"{region_label} 延迟失败 {f + 1:02d}", source_id, pool.next(), None,
            port=port, exit_geo=region, latency_error="timeout",
        )
        nodes.append(node)
        port += 1

    for u in range(counts.get("unlocated", 0)):
        node_id = f"{node_id_prefix}-{region.lower()}-unlocated-{u + 1:02d}"
        node = make_ss_node(
            node_id, f"{region_label} 未定位 {u + 1:02d}", source_id, pool.next(), 125 + u * 5,
            port=port, exit_geo=None, page_fixture="pages/accessible.html", page_region=None,
        )
        nodes.append(node)
        port += 1
    return nodes, port


# ---------------------------------------------------------------------------
# 08 草图示例：246 / 154 / 58，上限 1/5/10 => 4/18/28
# ---------------------------------------------------------------------------

SKETCH_TOP = {
    "JP": [
        ("东京 01", "192.0.2.18", 41),
        ("大阪 02", "198.51.100.7", 53),
        ("东京 03", "203.0.113.9", 58),
        ("东京 04", "192.0.2.42", 64),
        ("大阪 05", "203.0.113.16", 79),
    ],
    "SG": [
        ("狮城 01", "203.0.113.68", 62),
        ("狮城 02", "192.0.2.21", 65),
        ("新加坡 03", "198.51.100.12", 72),
        ("狮城 04", "203.0.113.22", 74),
        ("新加坡 05", "192.0.2.134", 87),
    ],
    "US": [
        ("西雅图 01", "198.51.100.6", 135),
        ("圣何塞 02", "203.0.113.59", 149),
        ("洛杉矶 03", "192.0.2.97", 158),
        ("达拉斯 04", "192.0.2.102", 191),
    ],
    "DE": [
        ("法兰克福 01", "192.0.2.19", 178),
        ("柏林 02", "198.51.100.68", 186),
        ("柏林 03", "203.0.113.4", 197),
        ("慕尼黑 04", "203.0.113.116", 215),
    ],
}

SKETCH_SPEC = {
    "JP": {"source_id": "src-sketch-main", "ranked_extra": 20, "duplicate": 12, "restricted": 9, "unknown": 4, "changed": 2, "delay_failed": 1, "unlocated": 0},
    "SG": {"source_id": "src-sketch-main", "ranked_extra": 20, "duplicate": 30, "restricted": 12, "unknown": 10, "changed": 1, "delay_failed": 1, "unlocated": 0},
    "US": {"source_id": "src-sketch-backup", "ranked_extra": 0, "duplicate": 32, "restricted": 26, "unknown": 11, "changed": 2, "delay_failed": 1, "unlocated": 0},
    "DE": {"source_id": "src-sketch-travel", "ranked_extra": 0, "duplicate": 11, "restricted": 12, "unknown": 8, "changed": 1, "delay_failed": 1, "unlocated": 1},
}

SKETCH_SOURCES = {
    "src-sketch-main": {"name": "常用线路", "url": "https://main.example.com/sub?token=fixture-sketch-main", "file": "sources/subscriptions/sketch-main-132.yaml", "expected_count": 132},
    "src-sketch-backup": {"name": "备用线路", "url": "https://backup.example.com/sub?token=fixture-sketch-backup", "file": "sources/subscriptions/sketch-backup-76.yaml", "expected_count": 76},
    "src-sketch-travel": {"name": "旅行线路", "url": "https://travel.example.com/sub?token=fixture-sketch-travel", "file": "sources/subscriptions/sketch-travel-38.yaml", "expected_count": 38},
}


def sketch_ranked_specs(region: str) -> list[tuple[str, str, int]]:
    specs = list(SKETCH_TOP[region])
    if region == "JP":
        for i in range(6, 26):
            specs.append((("东京 " if i % 2 else "大阪 ") + f"{i:02d}", f"192.0.2.{50 + i}", 65 + i * 3))
    elif region == "SG":
        for i in range(6, 26):
            specs.append((f"狮城 {i:02d}", f"198.51.100.{90 + i}", 68 + i * 4))
    return specs


def build_sketch() -> None:
    specs = {region: sketch_ranked_specs(region) for region in ("JP", "SG", "US", "DE")}
    preused = [ip for items in specs.values() for _, ip, _ in items]
    pool = IpPool(preused)
    prefix_map = {"src-sketch-main": "main", "src-sketch-backup": "backup", "src-sketch-travel": "travel"}
    label_map = {"JP": "东京", "SG": "狮城", "US": "西雅图", "DE": "法兰克福"}
    all_nodes: list[dict] = []
    port = 22000
    for region in ("JP", "SG", "US", "DE"):
        cfg = SKETCH_SPEC[region]
        counts = {k: cfg[k] for k in ("duplicate", "restricted", "unknown", "changed", "delay_failed", "unlocated")}
        nodes, port = build_region_nodes(
            region, cfg["source_id"], specs[region], counts,
            node_id_prefix=prefix_map[cfg["source_id"]], region_label=label_map[region],
            pool=pool, port_start=port, page_variant_every=True,
        )
        all_nodes.extend(nodes)

    nodes, info = derive_expectations(all_nodes, limits=(1, 3, 5, 10))
    s = info["summary"]
    assert s["checked"] == 246, s["checked"]
    assert s["accessible"] == 154, s["accessible"]
    assert s["restricted"] == 59, s["restricted"]
    assert s["unknown"] == 33, s["unknown"]
    assert s["accessible_breakdown"] == {
        "exit_ip_unverified": 0,
        "exit_ip_changed": 6,
        "exit_geo_unknown": 1,
        "delay_failed": 4,
        "duplicate_exit": 85,
        "ranked": 58,
    }, s["accessible_breakdown"]
    assert s["region_count"] == 4
    assert {r: len(v) for r, v in info["ranking"].items()} == {"DE": 4, "JP": 25, "SG": 25, "US": 4}
    assert info["at_limits"]["1"]["selected_count"] == 4
    assert info["at_limits"]["5"]["selected_count"] == 18
    assert info["at_limits"]["10"]["selected_count"] == 28
    assert info["at_limits"]["5"]["excess"] == 40
    assert info["at_limits"]["1"]["excess"] == 54
    assert info["at_limits"]["10"]["excess"] == 30
    assert info["at_limits"]["3"]["selected_count"] == 12

    # 检查草图前 5 / 4 名与草图一致
    assert [x["name"] for x in info["ranking"]["JP"][:5]] == [x[0] for x in SKETCH_TOP["JP"]]
    assert [x["latency_ms"] for x in info["ranking"]["JP"][:5]] == [x[2] for x in SKETCH_TOP["JP"]]
    assert [x["name"] for x in info["ranking"]["SG"][:5]] == [x[0] for x in SKETCH_TOP["SG"]]
    assert [x["name"] for x in info["ranking"]["US"]] == [x[0] for x in SKETCH_TOP["US"]]
    assert [x["name"] for x in info["ranking"]["DE"]] == [x[0] for x in SKETCH_TOP["DE"]]

    for src_id, meta in SKETCH_SOURCES.items():
        src_nodes = [n for n in nodes if n["source_id"] == src_id]
        assert len(src_nodes) == meta["expected_count"], (src_id, len(src_nodes))
        write_yaml_subscription(
            meta["file"], f"草图示例来源：{meta['name']}（{meta['expected_count']} 条）",
            meta["name"], meta["url"], [proxy_entry(n) for n in src_nodes],
        )

    write_json("datasets/sketch-round.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "08-sketch-round-246",
        "title": "复现交互草图同一轮示例：246 检测 / 154 可访问 / 58 可排名出口；上限 1/5/10 入选 4/18/28",
        "acceptance_groups": ["08", "01", "04", "06", "07", "10", "12", "13"],
        "credential_policy": CRED_POLICY,
        "source_provenance": "节点名称、IP（保留段替换）、延迟和分项计数取自 docs/designs/proxyhub-v1/sketch.html 的示例数据。",
        "sources": [
            {
                "source_id": sid,
                "name": meta["name"],
                "url": meta["url"],
                "clash_subscription": meta["file"],
                "candidate_count": meta["expected_count"],
                "regions": sorted({n["exit_geo"] for n in nodes if n["source_id"] == sid and n["exit_geo"]}),
            }
            for sid, meta in SKETCH_SOURCES.items()
        ],
        "expected_counts": {
            "checked": 246,
            "accessible": 154,
            "restricted": 59,
            "unknown": 33,
            "unlocated": 1,
            "exit_ip_changed": 6,
            "delay_failed": 4,
            "duplicate_exit": 85,
            "ranked_exits": 58,
            "region_count": 4,
            "selected_by_limit": {"1": 4, "3": 12, "5": 18, "10": 28},
            "excess_by_limit": {"1": 54, "3": 46, "5": 40, "10": 30},
            "regions_ranked": {"JP": 25, "SG": 25, "US": 4, "DE": 4},
            "region_selected_by_limit": {
                "1": {"JP": 1, "SG": 1, "US": 1, "DE": 1},
                "3": {"JP": 3, "SG": 3, "US": 3, "DE": 3},
                "5": {"JP": 5, "SG": 5, "US": 4, "DE": 4},
                "10": {"JP": 10, "SG": 10, "US": 4, "DE": 4},
            },
            "one_reason_per_node": True,
        },
        "nodes": nodes,
        "expected_round": info,
    })

    # 第二轮：各地区的第 1 / 2 名延迟互换，用于设备缓存刷新（验收 12）。
    changes = []
    override_map: dict[str, dict] = {}
    for region in ("JP", "SG", "US", "DE"):
        top = info["ranking"][region][:2]
        if len(top) == 2:
            a, b = top[0], top[1]
            override_map[a["node_id"]] = {"latency_ms": b["latency_ms"]}
            override_map[b["node_id"]] = {"latency_ms": a["latency_ms"]}
            changes.append({"node_id": a["node_id"], "latency_ms": b["latency_ms"]})
            changes.append({"node_id": b["node_id"], "latency_ms": a["latency_ms"]})
    round2_nodes = copy.deepcopy(nodes)
    for n in round2_nodes:
        if n["node_id"] in override_map:
            n.update(override_map[n["node_id"]])
    round2_nodes, round2_info = derive_expectations(round2_nodes, limits=(1, 5, 10))
    assert round2_info["summary"]["accessible"] == 154
    assert round2_info["summary"]["ranked_exits"] == 58
    assert [x["node_id"] for x in round2_info["ranking"]["JP"][:2]] == [
        info["ranking"]["JP"][1]["node_id"], info["ranking"]["JP"][0]["node_id"]
    ]
    write_json("datasets/sketch-round.round2.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "08-sketch-round-round2",
        "title": "草图示例第二轮：各地区前两名延迟互换（设备刷新与缓存对照）",
        "acceptance_groups": ["12"],
        "base_fixture": "datasets/sketch-round.json",
        "credential_policy": CRED_POLICY,
        "changes": changes,
        "expected_round": round2_info,
        "expected_selected_node_changes": {
            "limit_1": {
                "round1": [info["at_limits"]["1"]["per_region"][r]["node_ids"][0] for r in ("DE", "JP", "SG", "US")],
                "round2": [round2_info["at_limits"]["1"]["per_region"][r]["node_ids"][0] for r in ("DE", "JP", "SG", "US")],
            },
            "limit_5_set_same": {
                r: sorted(info["at_limits"]["5"]["per_region"][r]["node_ids"]) == sorted(round2_info["at_limits"]["5"]["per_region"][r]["node_ids"])
                for r in ("DE", "JP", "SG", "US")
            },
        },
    })


# ---------------------------------------------------------------------------
# 04 故障回退：200 条缓存清单
# ---------------------------------------------------------------------------

SOURCE_200_SPEC = {
    "JP": {"ranked": 25, "duplicate": 8, "restricted": 15, "unknown": 10, "changed": 2, "delay_failed": 1, "unlocated": 0},
    "SG": {"ranked": 25, "duplicate": 6, "restricted": 12, "unknown": 6, "changed": 1, "delay_failed": 1, "unlocated": 0},
    "US": {"ranked": 20, "duplicate": 5, "restricted": 15, "unknown": 8, "changed": 1, "delay_failed": 0, "unlocated": 0},
    "DE": {"ranked": 20, "duplicate": 4, "restricted": 8, "unknown": 6, "changed": 0, "delay_failed": 0, "unlocated": 1},
}


def build_source_200() -> None:
    ranked_specs: dict[str, list[tuple[str, str, int]]] = {}
    offsets = {"JP": 0, "SG": 2, "US": 5, "DE": 8}
    for region, cfg in SOURCE_200_SPEC.items():
        specs = []
        for i in range(cfg["ranked"]):
            # 使用文档地址池中的低位地址，确保不同地区不冲突
            block_idx = {"JP": 0, "SG": 1, "US": 2, "DE": 0}[region]
            if block_idx == 0:
                base = 20 + i if region == "JP" else 140 + i
                ip = f"192.0.2.{base}"
            elif block_idx == 1:
                ip = f"198.51.100.{30 + i}"
            else:
                ip = f"203.0.113.{100 + i}"
            specs.append((f"{region} 缓存线路 {i + 1:02d}", ip, 35 + i * 4 + offsets[region]))
        ranked_specs[region] = specs
    # 保证排名 IP 全局唯一（DE 与 JP 共用 192.0.2 段，需检查）
    seen = set()
    for region, specs in ranked_specs.items():
        for _name, ip, _latency in specs:
            if ip in seen:
                raise AssertionError(f"200 条样例排名 IP 冲突: {region} {ip}")
            seen.add(ip)
    pool = IpPool(list(seen))
    label_map = {"JP": "东京", "SG": "狮城", "US": "西雅图", "DE": "法兰克福"}
    all_nodes: list[dict] = []
    port = 23000
    for region in ("JP", "SG", "US", "DE"):
        cfg = SOURCE_200_SPEC[region]
        counts = {k: cfg[k] for k in ("duplicate", "restricted", "unknown", "changed", "delay_failed", "unlocated")}
        nodes, port = build_region_nodes(
            region, "src-cache-200", ranked_specs[region], counts,
            node_id_prefix="cache", region_label=label_map[region], pool=pool, port_start=port,
            page_variant_every=True,
        )
        all_nodes.extend(nodes)
    nodes, info = derive_expectations(all_nodes, limits=(1, 3, 5, 10))
    assert len(nodes) == 200
    assert info["summary"]["accessible"] == 120
    assert info["summary"]["restricted"] == 50
    assert info["summary"]["unknown"] == 30
    assert info["summary"]["accessible_breakdown"]["ranked"] == 90
    assert info["summary"]["accessible_breakdown"]["duplicate_exit"] == 23
    assert info["summary"]["accessible_breakdown"]["exit_ip_changed"] == 4
    assert info["summary"]["accessible_breakdown"]["delay_failed"] == 2
    assert info["summary"]["accessible_breakdown"]["exit_geo_unknown"] == 1
    assert {r: len(v) for r, v in info["ranking"].items()} == {"DE": 20, "JP": 25, "SG": 25, "US": 20}
    assert info["at_limits"]["5"]["selected_count"] == 20
    assert info["at_limits"]["1"]["selected_count"] == 4
    source_meta = {
        "source_id": "src-cache-200", "name": "缓存线路",
        "url": f"https://cache.{FIXTURE_DOMAIN}/sub/200.yaml",
    }
    write_yaml_subscription(
        "sources/subscriptions/normal-200.yaml",
        "验收 04：200 条缓存清单（v1）",
        source_meta["name"], source_meta["url"], [proxy_entry(n) for n in nodes],
    )

    # 过期后缓存复测：原先受限节点 cache-sg-restricted-01 本轮通过并入选
    reprobe_nodes = copy.deepcopy(nodes)
    for n in reprobe_nodes:
        if n["node_id"] == "cache-sg-restricted-01":
            update = make_ss_node(
                "cache-sg-restricted-01", n["name"], n["source_id"], "203.0.113.240", 30,
                port=n["port"], exit_geo="SG", page_fixture="pages/accessible.html",
            )
            n.update(update)
    reprobe_nodes, reprobe_info = derive_expectations(reprobe_nodes, limits=(5,))
    assert reprobe_info["summary"]["accessible"] == 121
    assert reprobe_info["summary"]["restricted"] == 49
    assert reprobe_info["summary"]["ranked_exits"] == 91
    assert any(x["node_id"] == "cache-sg-restricted-01" for x in reprobe_info["ranking"]["SG"])

    write_json("datasets/source-200.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "04-source-200",
        "title": "200 条原始缓存：拉取失败/过期/重启跨 03:00 后仍复测全部 200 条，且原先落选者可重新入选",
        "acceptance_groups": ["04", "06", "13"],
        "credential_policy": CRED_POLICY,
        "source": {**source_meta, "clash_subscription": "sources/subscriptions/normal-200.yaml"},
        "expected_counts": {
            "candidates": 200,
            "accessible": 120,
            "restricted": 50,
            "unknown": 30,
            "unlocated": 1,
            "exit_ip_changed": 4,
            "delay_failed": 2,
            "duplicate_exit": 23,
            "ranked_exits": 90,
            "regions_ranked": {"JP": 25, "SG": 25, "US": 20, "DE": 20},
            "selected_by_limit": {"1": 4, "3": 12, "5": 20, "10": 40},
        },
        "fixture_assertions": {
            "cache_retained_on_expired_empty_incomplete_corrupt_write_failure": True,
            "restart_and_cross_0300_utc8_rechecks_all_200": True,
            "old_rejected_node_can_reenter_after_cache_reprobe": "cache-sg-restricted-01",
            "source_last_success_time_unchanged_while_using_cache": True,
            "publish_time_updates_when_cache_round_publishes": True,
        },
        "nodes": nodes,
        "expected_round": info,
        "cache_reprobe_example": {
            "description": "订阅链接过期但使用缓存复测；原先受限的 cache-sg-restricted-01 本轮通过并进入 SG 排名。",
            "overrides": [
                {
                    "node_id": "cache-sg-restricted-01",
                    "expected_before": {"accessibility": "restricted", "reason": "gemini_restricted"},
                    "override": {"exit_ip": "203.0.113.240", "latency_ms": 30, "gemini": {"verdict": "accessible", "page_fixture": "pages/accessible.html", "page_region": "SG"}},
                }
            ],
            "expected_after": {
                "checked": 200,
                "accessible": 121,
                "restricted": 49,
                "unknown": 30,
                "ranked_exits": 91,
                "sg_ranked_contains": "cache-sg-restricted-01",
                "source_last_success_time": "保持过期前的成功拉取时间",
                "publish_time": "更新为使用缓存完成发布的时间",
            },
            "expected_round": reprobe_info,
        },
    })

    # v2：成功后替换清单，移除 cache-jp-rank-25 与 cache-us-unknown-01，新增 cache-de-rank-21
    removed_ids = {"cache-jp-rank-25", "cache-us-unknown-01"}
    assert any(n["node_id"] == "cache-jp-rank-25" for n in nodes)
    assert any(n["node_id"] == "cache-us-unknown-01" for n in nodes)
    v2_base = [copy.deepcopy(n) for n in nodes if n["node_id"] not in removed_ids]
    used_ips = {n["exit_ip"] for n in v2_base if n["exit_ip"]} | {n["exit_ip_before"] for n in v2_base if n["exit_ip_before"]}
    new_ip_pool = IpPool(list(used_ips))
    new_node = make_ss_node(
        "cache-de-rank-21", "法兰克福 缓存线路 21", "src-cache-200", new_ip_pool.next(), 195,
        port=24999, exit_geo="DE", page_fixture="pages/accessible.html",
    )
    v2_nodes = v2_base + [new_node]
    v2_nodes, v2_info = derive_expectations(v2_nodes, limits=(1, 5, 10))
    assert len(v2_nodes) == 199
    assert v2_info["summary"]["accessible"] == 120
    assert v2_info["summary"]["unknown"] == 29
    assert v2_info["summary"]["ranked_exits"] == 90
    assert {r: len(v) for r, v in v2_info["ranking"].items()} == {"DE": 21, "JP": 24, "SG": 25, "US": 20}
    assert all("cache-jp-rank-25" != n["node_id"] for n in v2_nodes)
    write_yaml_subscription(
        "sources/subscriptions/normal-200-v2.yaml",
        "验收 04：200 条缓存清单的更替版本 v2（199 条）",
        source_meta["name"], source_meta["url"], [proxy_entry(n) for n in v2_nodes],
    )
    write_json("datasets/source-200-v2.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "04-source-200-v2",
        "title": "有效新清单替换：移除消失项并新增节点，合并去重后重新按上限取值",
        "acceptance_groups": ["04"],
        "credential_policy": CRED_POLICY,
        "source": {**source_meta, "clash_subscription": "sources/subscriptions/normal-200-v2.yaml"},
        "changes_from_v1": {
            "removed_node_ids": sorted(removed_ids),
            "removed_exit_ips": [
                {"node_id": "cache-jp-rank-25", "exit_ip": next(n["exit_ip"] for n in nodes if n["node_id"] == "cache-jp-rank-25")}
            ],
            "removed_unknown_node_id": "cache-us-unknown-01",
            "added_node_ids": ["cache-de-rank-21"],
        },
        "expected_counts": {
            "candidates": 199,
            "accessible": 120,
            "restricted": 50,
            "unknown": 29,
            "ranked_exits": 90,
            "regions_ranked": {"JP": 24, "SG": 25, "US": 20, "DE": 21},
            "selected_by_limit": {"1": 4, "5": 20, "10": 40},
        },
        "fixture_assertions": {
            "removed_nodes_withdrawn_from_cache_and_publish": sorted(removed_ids),
            "removed_ranked_node_old_single_link_invalid": "cache-jp-rank-25",
            "added_node_available_after_replace": "cache-de-rank-21",
            "success_time_updated_only_for_replaced_source": True,
        },
        "nodes": v2_nodes,
        "expected_round": v2_info,
    })


# ---------------------------------------------------------------------------
# 04 多来源单源更新
# ---------------------------------------------------------------------------

def build_update_multi() -> None:
    def node(node_id, name, source, ip, geo, latency, **kw):
        return make_ss_node(node_id, name, source, ip, latency, port=kw.pop("port"), exit_geo=geo, **kw)

    a_nodes = [
        node("a-jp-1", "A 东京 01", "src-update-a", "203.0.113.201", "JP", 50, port=24001),
        node("a-jp-2", "A 东京 02", "src-update-a", "203.0.113.202", "JP", 90, port=24002),
        node("a-us-1", "A 西雅图 01", "src-update-a", "198.51.100.201", "US", 160, port=24003),
        node("a-jp-3", "A 东京 受限 01", "src-update-a", "203.0.113.203", "JP", 40, port=24004, verdict="restricted"),
    ]
    b_v1 = [
        node("b-jp-1", "B 东京 01", "src-update-b", "203.0.113.201", "JP", 40, port=24011),
        node("b-us-1", "B 西雅图 01", "src-update-b", "198.51.100.202", "US", 120, port=24012),
        node("b-us-2", "B 西雅图 02", "src-update-b", "198.51.100.203", "US", 130, port=24013),
    ]
    b_v2 = [
        node("b-jp-2", "B 东京 02", "src-update-b", "203.0.113.205", "JP", 60, port=24014),
        node("b-us-1", "B 西雅图 01", "src-update-b", "198.51.100.202", "US", 110, port=24012),
    ]
    c_nodes = [
        node("c-jp-1", "C 东京 01", "src-update-c", "203.0.113.204", "JP", 70, port=24021),
        node("c-us-1", "C 西雅图 01", "src-update-c", "198.51.100.204", "US", 140, port=24022),
    ]
    merged_v1, info_v1 = derive_expectations(a_nodes + b_v1 + c_nodes, limits=(1, 5))
    merged_v2, info_v2 = derive_expectations(a_nodes + b_v2 + c_nodes, limits=(1, 5))
    assert info_v1["at_limits"]["5"]["selected_count"] == 7
    assert info_v1["at_limits"]["1"]["selected_count"] == 2
    assert [x["node_id"] for x in info_v1["ranking"]["JP"]] == ["b-jp-1", "c-jp-1", "a-jp-2"]
    assert [x["node_id"] for x in info_v1["ranking"]["US"]] == ["b-us-1", "b-us-2", "c-us-1", "a-us-1"]
    assert [x["node_id"] for x in info_v2["ranking"]["JP"]] == ["a-jp-1", "b-jp-2", "c-jp-1", "a-jp-2"]
    assert [x["node_id"] for x in info_v2["ranking"]["US"]] == ["b-us-1", "c-us-1", "a-us-1"]
    assert info_v2["at_limits"]["5"]["selected_count"] == 7
    assert info_v2["at_limits"]["1"]["selected_count"] == 2
    assert any(x["node_id"] == "a-jp-1" and x["source_id"] == "src-update-a" for x in info_v2["ranking"]["JP"])

    for filename, title, proxies in [
        ("sources/subscriptions/update-a.yaml", "验收 04：多来源 A（单源更新保持不变）", a_nodes),
        ("sources/subscriptions/update-b.yaml", "验收 04：多来源 B（更新前）", b_v1),
        ("sources/subscriptions/update-b-v2.yaml", "验收 04：多来源 B（单源更新后 v2）", b_v2),
        ("sources/subscriptions/update-c.yaml", "验收 04：多来源 C（单源更新保持不变）", c_nodes),
    ]:
        write_yaml_subscription(filename, title, title.split("：")[-1], f"https://sources.{FIXTURE_DOMAIN}/sub/{Path(filename).stem}.yaml", [proxy_entry(n) for n in proxies])

    t0 = "2026-12-16T03:00:00+08:00"
    t1 = "2026-12-17T03:00:00+08:00"
    write_json("datasets/multi-source-update.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "04-multi-source-update",
        "title": "单源更新：其余来源拉取时间与结果不变，合并去重后按各配置上限取值；删除最后来源清空发布结果",
        "acceptance_groups": ["04"],
        "credential_policy": CRED_POLICY,
        "sources": {
            "A": {
                "source_id": "src-update-a", "name": "多来源 A", "url": f"https://sources.{FIXTURE_DOMAIN}/sub/update-a.yaml",
                "clash_subscription": "sources/subscriptions/update-a.yaml",
            },
            "B": {
                "source_id": "src-update-b", "name": "多来源 B", "url": f"https://sources.{FIXTURE_DOMAIN}/sub/update-b.yaml",
                "clash_subscription": "sources/subscriptions/update-b.yaml",
                "v2_clash_subscription": "sources/subscriptions/update-b-v2.yaml",
            },
            "C": {
                "source_id": "src-update-c", "name": "多来源 C", "url": f"https://sources.{FIXTURE_DOMAIN}/sub/update-c.yaml",
                "clash_subscription": "sources/subscriptions/update-c.yaml",
            },
        },
        "fetch_times": {
            "before_update_b": {"src-update-a": t0, "src-update-b": t0, "src-update-c": t0},
            "after_update_b": {"src-update-a": t0, "src-update-b": t1, "src-update-c": t0},
        },
        "v1": {
            "description": "三来源初始合并状态（B 为 v1）",
            "sources": ["A", "B", "C"],
            "nodes": merged_v1,
            "expected_round": info_v1,
        },
        "v2": {
            "description": "仅更新 B：移除 b-jp-1，新增 b-jp-2，b-us-1 延迟变化；A 的 a-jp-1 重新成为共享出口胜者",
            "sources": ["A", "B_v2", "C"],
            "nodes": merged_v2,
            "expected_round": info_v2,
        },
        "fixture_assertions": {
            "other_source_fetch_times_unchanged": {"A": True, "C": True},
            "only_B_fetch_time_changed": True,
            "other_source_probe_results_unchanged": True,
            "merged_dedupe_winner_changed": {"exit_ip": "203.0.113.201", "v1": "b-jp-1", "v2": "a-jp-1"},
            "removed_node_old_single_link_invalid": "b-jp-1",
            "config_limit_behavior": {
                "limit_1": ["a-jp-1", "b-us-1"],
                "limit_5": ["a-jp-1", "b-jp-2", "c-jp-1", "a-jp-2", "b-us-1", "c-us-1", "a-us-1"],
            },
            "delete_last_source_clears_published_result": True,
            "delete_last_source_ui": "引导添加订阅源，不提供可用订阅复制提示",
        },
    })


# ---------------------------------------------------------------------------
# 05 发布一致性
# ---------------------------------------------------------------------------

def deep_merge(base: dict, override: dict) -> dict:
    result = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def unknown_gemini() -> dict:
    return {
        "verdict": "unknown",
        "page_fixture": "pages/accessible.html",
        "page_region": None,
        "internal_flags": {"alpha": True, "beta": True},
        "unknown_reason": "timeout",
        "mock_delay_ms": 35000,
    }


def restricted_gemini() -> dict:
    return {
        "verdict": "restricted",
        "page_fixture": "pages/restricted.html",
        "page_region": "JP",
        "internal_flags": {"alpha": True, "beta": True},
    }


def build_publish() -> None:
    a_nodes = [
        make_ss_node("a-jp-1", "A 东京 01", "src-pub-a", "203.0.113.101", 40, port=25001, exit_geo="JP"),
        make_ss_node("a-jp-2", "A 东京 02", "src-pub-a", "203.0.113.102", 80, port=25002, exit_geo="JP"),
        make_ss_node("a-us-1", "A 西雅图 01", "src-pub-a", "198.51.100.101", 150, port=25003, exit_geo="US"),
    ]
    b_nodes = [
        make_ss_node("b-jp-1", "B 东京 01", "src-pub-b", "203.0.113.103", 50, port=25011, exit_geo="JP"),
        make_ss_node("b-us-1", "B 西雅图 01", "src-pub-b", "198.51.100.103", 140, port=25012, exit_geo="US"),
        make_ss_node("b-sg-1", "B 狮城 01", "src-pub-b", "198.51.100.104", 120, port=25013, exit_geo="SG"),
    ]
    c_nodes = [
        make_ss_node("c-jp-1", "C 东京 01", "src-pub-c", "203.0.113.105", 60, port=25021, exit_geo="JP"),
        make_ss_node("c-sg-1", "C 狮城 01", "src-pub-c", "198.51.100.105", 130, port=25022, exit_geo="SG"),
    ]
    single_nodes = [
        make_ss_node("only-1", "唯一节点 01", "src-pub-single", "203.0.113.120", 45, port=25031, exit_geo="JP"),
    ]
    defs = {
        "A": ("src-pub-a", "发布 A", "https://a.example.com/sub?token=fixture-publish-a", "sources/subscriptions/publish-a.yaml", a_nodes),
        "B": ("src-pub-b", "发布 B", "https://b.example.com/sub?token=fixture-publish-b", "sources/subscriptions/publish-b.yaml", b_nodes),
        "C": ("src-pub-c", "发布 C", "https://c.example.com/sub?token=fixture-publish-c", "sources/subscriptions/publish-c.yaml", c_nodes),
    }
    for key, (_, name, url, rel, ns) in defs.items():
        write_yaml_subscription(rel, f"验收 05：发布一致性来源 {key}", name, url, [proxy_entry(n) for n in ns])
    write_yaml_subscription(
        "sources/subscriptions/publish-single-a.yaml", "验收 05：唯一节点来源（明确受限 → 空结果）",
        "唯一节点来源", "https://single.example.com/sub?token=fixture-publish-single", [proxy_entry(n) for n in single_nodes],
    )

    old_ab, old_info = derive_expectations(a_nodes + b_nodes, limits=(1, 5))
    assert old_info["at_limits"]["5"]["selected_count"] == 6
    assert [x["node_id"] for x in old_info["ranking"]["JP"]] == ["a-jp-1", "b-jp-1", "a-jp-2"]
    assert [x["node_id"] for x in old_info["ranking"]["US"]] == ["b-us-1", "a-us-1"]
    assert [x["node_id"] for x in old_info["ranking"]["SG"]] == ["b-sg-1"]

    b_only, b_only_info = derive_expectations(b_nodes, limits=(1, 5))
    a_only, a_only_info = derive_expectations(a_nodes, limits=(1, 5))
    single_only, single_info = derive_expectations(single_nodes, limits=(1, 5))
    assert b_only_info["at_limits"]["5"]["selected_count"] == 3
    assert a_only_info["at_limits"]["5"]["selected_count"] == 3

    profiles: dict[str, dict] = {}

    def add_profile(name: str, description: str, overrides: dict[str, dict], base: list[dict] | None = None, limits=(1, 5)) -> None:
        source_nodes = a_nodes + b_nodes if base is None else base
        changed = [deep_merge(n, overrides.get(n["node_id"], {})) for n in source_nodes]
        nodes_out, info_out = derive_expectations(changed, limits=limits)
        profiles[name] = {
            "description": description,
            "overrides": overrides,
            "nodes": nodes_out,
            "expected_round": info_out,
        }

    add_profile("baseline_ab", "基线：A、B 均通过，旧完整排名 A、B 固定", {})
    all_a_unknown = {n["node_id"]: {"gemini": unknown_gemini()} for n in a_nodes}
    add_profile("a_all_unknown_b_pass", "A 全未知、B 正常通过", all_a_unknown)
    add_profile(
        "a_restricted_b_unknown",
        "混合：A 全部明确受限、B 全部未知",
        {**{n["node_id"]: {"gemini": restricted_gemini()} for n in a_nodes},
         **{n["node_id"]: {"gemini": unknown_gemini()} for n in b_nodes}},
    )
    add_profile(
        "all_restricted",
        "A、B 全部明确受限",
        {n["node_id"]: {"gemini": restricted_gemini()} for n in a_nodes + b_nodes},
    )
    add_profile(
        "all_unknown",
        "A、B 全部暂时无法确认",
        {n["node_id"]: {"gemini": unknown_gemini()} for n in a_nodes + b_nodes},
    )
    add_profile(
        "a_exit_rotated",
        "网页可访问但 a-jp-1 前后出口 IP 发生变化，不发布新资格",
        {"a-jp-1": {"exit_ip": "203.0.113.199", "exit_ip_before": "203.0.113.101", "exit_ip_after": "203.0.113.199"}},
    )
    add_profile(
        "a_delay_timeout",
        "网页可访问但 a-jp-1 延迟检测超时，不发布新资格",
        {"a-jp-1": {"latency_ms": None, "latency_error": "timeout"}},
    )
    add_profile(
        "a_page_region_changed",
        "仅改变 a-jp-1 的 Gemini 页面地区为 KR，排名/分组/单节点链接不变",
        {"a-jp-1": {"gemini": {"page_fixture": "pages/accessible-region-kr.html", "page_region": "KR"}}},
    )
    add_profile(
        "a_page_region_removed",
        "仅移除 a-jp-1 的 Gemini 页面地区字段，排名/分组/单节点链接不变",
        {"a-jp-1": {"gemini": {"page_fixture": "pages/accessible-no-region.html", "page_region": None}}},
    )
    add_profile(
        "a_flags_false",
        "仅把 a-jp-1 两个内部功能标记设为 false，排名/分组/单节点链接不变",
        {"a-jp-1": {"gemini": {"page_fixture": "pages/accessible-flags-false.html", "internal_flags": "false"}}},
    )
    def ranking_core(round_info: dict) -> dict:
        return {
            region: [(x["rank"], x["node_id"], x["exit_ip"], x["latency_ms"]) for x in items]
            for region, items in round_info["ranking"].items()
        }

    assert ranking_core(profiles["a_page_region_changed"]["expected_round"]) == ranking_core(old_info)
    assert ranking_core(profiles["a_page_region_removed"]["expected_round"]) == ranking_core(old_info)
    assert ranking_core(profiles["a_flags_false"]["expected_round"]) == ranking_core(old_info)
    assert profiles["a_exit_rotated"]["expected_round"]["at_limits"]["5"]["selected_count"] == 5
    assert profiles["a_delay_timeout"]["expected_round"]["at_limits"]["5"]["selected_count"] == 5
    assert profiles["a_all_unknown_b_pass"]["expected_round"]["at_limits"]["5"]["selected_count"] == 3
    assert profiles["a_all_unknown_b_pass"]["expected_round"]["ranking"] == b_only_info["ranking"]
    assert profiles["all_restricted"]["expected_round"]["at_limits"]["5"]["selected_count"] == 0
    assert profiles["all_unknown"]["expected_round"]["at_limits"]["5"]["selected_count"] == 0

    single_profile_nodes = [deep_merge(n, {"gemini": restricted_gemini()}) for n in single_nodes]
    single_profile_nodes, single_profile_info = derive_expectations(single_profile_nodes, limits=(1, 5))
    assert single_profile_info["summary"]["ranked_exits"] == 0

    write_json("datasets/publish-consistency.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "05-publish-consistency",
        "title": "发布一致性：范围、时间、回退、去重胜者、出口轮换与延迟超时、唯一节点受限空结果",
        "acceptance_groups": ["05"],
        "credential_policy": CRED_POLICY,
        "sources": {
            key: {"source_id": sid, "name": name, "url": url, "clash_subscription": rel}
            for key, (sid, name, url, rel, _) in defs.items()
        },
        "single_source": {
            "source_id": "src-pub-single", "name": "唯一节点来源",
            "url": "https://single.example.com/sub?token=fixture-publish-single",
            "clash_subscription": "sources/subscriptions/publish-single-a.yaml",
            "nodes": single_only,
            "expected_round": single_info,
        },
        "old_ranking": {"sources": ["A", "B"], "nodes": old_ab, "expected_round": old_info},
        "b_only_ranking": {"nodes": b_only, "expected_round": b_only_info},
        "a_only_ranking": {"nodes": a_only, "expected_round": a_only_info},
        "profiles": profiles,
        "single_node_restricted_profile": {
            "description": "上版唯一节点本轮明确受限：发布空结果并使其旧单节点链接失效",
            "overrides": {"only-1": {"gemini": restricted_gemini()}},
            "nodes": single_profile_nodes,
            "expected_round": single_profile_info,
            "expected": {"published_ranked_exits": 0, "old_single_node_link_valid": False},
        },
        "fixture_assertions": {
            "old_ranking_timestamp": "2026-12-16T03:00:00+08:00",
            "full_run_a_unknown_b_pass": {
                "published_only_sources": ["B"],
                "a_old_single_node_links_permanently_invalid": True,
                "a_raw_cache_retained_candidates": len(a_nodes),
            },
            "single_update_a_unknown_b_pass": {
                "scope": ["A"],
                "a_old_qualified_nodes_retained_with_old_time": True,
                "b_not_retested": True,
                "failed_reason_visible": True,
            },
            "interrupted_round": {
                "publish_partial_new_pass": False,
                "withdraw_explicitly_rejected_or_lost_source": True,
                "other_old_qualified_keep_original_time": True,
            },
            "queued_single_source_overridden_by_full_scope": {
                "display": "已并入全量检测",
                "execute_actual_full_scope": True,
            },
            "a_running_b_queued_then_full_overrides_b": {
                "display_actual_scope": True,
                "execute_actual_full_scope_for_b": True,
                "no_duplicate_or_missed_b_work": True,
            },
            "exit_rotate_or_delay_timeout": {
                "publish_new_qualification": False,
                "old_result_can_be_reused_if_still_qualified": True,
                "show_old_time": True,
                "do_not_mark_as_gemini_restricted": True,
            },
            "only_node_restricted": {"publish_empty_result": True, "old_link_invalid": True},
            "all_restricted_vs_all_unknown_distinct": True,
        },
    })

    # 去重胜者 A→B→A：旧单节点地址永久失效
    shared_exit = "203.0.113.110"
    dedupe_a_base = [make_ss_node("wa-1", "共享出口 A 01", "src-pub-dedupe-a", shared_exit, 40, port=25101, exit_geo="JP")]
    dedupe_b_base = [make_ss_node("wb-1", "共享出口 B 01", "src-pub-dedupe-b", shared_exit, 30, port=25102, exit_geo="JP")]
    write_yaml_subscription(
        "sources/subscriptions/publish-dedupe-a.yaml", "验收 05：去重胜者切换 A→B→A（来源 A）",
        "共享出口 A", "https://a.example.com/sub?token=fixture-publish-dedupe-a", [proxy_entry(n) for n in dedupe_a_base],
    )
    write_yaml_subscription(
        "sources/subscriptions/publish-dedupe-b.yaml", "验收 05：去重胜者切换 A→B→A（来源 B）",
        "共享出口 B", "https://b.example.com/sub?token=fixture-publish-dedupe-b", [proxy_entry(n) for n in dedupe_b_base],
    )
    rounds = []
    for idx, (a_lat, b_lat, winner, prev_a_link) in enumerate([
        (20, 50, "wa-1", None),
        (60, 30, "wb-1", "valid_then_invalidated"),
        (10, 40, "wa-1", "permanently_invalid"),
    ], start=1):
        merged = [deep_merge(dedupe_a_base[0], {"latency_ms": a_lat}), deep_merge(dedupe_b_base[0], {"latency_ms": b_lat})]
        _nodes_out, info_out = derive_expectations(merged, limits=(1, 5))
        assert info_out["at_limits"]["5"]["selected_node_ids"] == [winner]
        rounds.append({
            "round": idx,
            "overrides": {"wa-1": {"latency_ms": a_lat}, "wb-1": {"latency_ms": b_lat}},
            "expected_winner": winner,
            "expected_node_ids_at_limit_5": info_out["at_limits"]["5"]["selected_node_ids"],
            "expected_round": info_out,
            "previous_a_single_node_link": prev_a_link,
        })
    write_json("datasets/publish-dedupe-winner-aba.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "05-dedupe-winner-aba",
        "title": "同一出口去重胜者 A→B→A：旧单节点地址永久失效，A 再次胜出须重新生成",
        "acceptance_groups": ["05"],
        "credential_policy": CRED_POLICY,
        "shared_exit_ip": shared_exit,
        "sources": {
            "A": {"source_id": "src-pub-dedupe-a", "clash_subscription": "sources/subscriptions/publish-dedupe-a.yaml", "node_ids": ["wa-1"]},
            "B": {"source_id": "src-pub-dedupe-b", "clash_subscription": "sources/subscriptions/publish-dedupe-b.yaml", "node_ids": ["wb-1"]},
        },
        "rounds": rounds,
        "expected": {
            "winner_sequence": ["wa-1", "wb-1", "wa-1"],
            "round2_invalidates_round1_a_link": True,
            "round3_old_a_link_remains_invalid": True,
            "round3_requires_new_a_link": True,
        },
    })


# ---------------------------------------------------------------------------
# 08 长 IPv6 样例、界面对照
# ---------------------------------------------------------------------------

def build_long_ipv6() -> None:
    ips = [
        ("2001:db8:85a3:0000:0000:8a2e:0370:7334", 66),
        ("2001:db8:0000:0000:0000:0000:0000:0001", 72),
        ("2001:db8:0:1:0:0:0:abcd", 81),
        ("2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff", 94),
        ("2001:0db8:0000:0000:0001:0000:0000:0002", 108),
    ]
    raw = [
        make_ss_node(
            f"ipv6-long-{i + 1:02d}", f"IPv6 长出口 {i + 1:02d}", "src-ipv6",
            ip, latency, port=21301 + i, exit_geo="JP",
        )
        for i, (ip, latency) in enumerate(ips)
    ]
    nodes, info = derive_expectations(raw, limits=(1, 5))
    write_yaml_subscription(
        "sources/subscriptions/long-ipv6.yaml", "验收 08：长 IPv6 出口显示样例",
        "长 IPv6 出口线路", f"https://sources.{FIXTURE_DOMAIN}/sub/long-ipv6.yaml", [proxy_entry(n) for n in raw],
    )
    write_json("datasets/long-ipv6.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "08-long-ipv6",
        "title": "长 IPv6 出口地址：320px、390px 与 200% 字号下不遮挡延迟和操作",
        "acceptance_groups": ["08"],
        "credential_policy": CRED_POLICY,
        "source": {
            "source_id": "src-ipv6", "name": "长 IPv6 出口线路",
            "url": f"https://sources.{FIXTURE_DOMAIN}/sub/long-ipv6.yaml",
            "clash_subscription": "sources/subscriptions/long-ipv6.yaml",
        },
        "expected_ui_rules": {
            "ip_column_monospace": True,
            "latency_numeric_right_aligned": True,
            "no_overlap_with_latency_or_actions": True,
            "allow_row_height_growth_or_expand_detail": True,
            "min_touch_target_px": 44,
            "body_contrast_ratio_min": 4.5,
        },
        "nodes": nodes,
        "expected_round": info,
    })


# ---------------------------------------------------------------------------
# 09 探测归属与协议兼容
# ---------------------------------------------------------------------------

def build_protocol_and_attribution() -> None:
    proxies = [
        {
            "name": "不兼容 Hysteria2 01",
            "type": "hysteria2",
            "server": f"edge-hy2.{FIXTURE_DOMAIN}",
            "port": 8443,
            "password": "fixture-hy2-password-not-real",
            "sni": f"edge-hy2.{FIXTURE_DOMAIN}",
            "skip-cert-verify": True,
        },
        {
            "name": "不兼容 WireGuard 01",
            "type": "wireguard",
            "server": f"edge-wg.{FIXTURE_DOMAIN}",
            "port": 51820,
            "private-key": "fixture-wg-private-key-not-real",
            "public-key": "fixture-wg-public-key-not-real",
            "ip": "172.16.0.2/32",
        },
        {
            "name": "转换异常 VMess 01",
            "type": "vmess",
            "server": f"edge-vmess.{FIXTURE_DOMAIN}",
            "port": 443,
            "uuid": "00000000-0000-4000-8000-000000000001",
            "alterId": 0,
            "cipher": "auto",
            "tls": True,
            "servername": f"edge-vmess.{FIXTURE_DOMAIN}",
        },
    ]
    write_yaml_subscription(
        "sources/subscriptions/protocol-incompat.yaml",
        "验收 09：协议不兼容与转换异常",
        "协议兼容性样例", f"https://sources.{FIXTURE_DOMAIN}/sub/protocol-incompat.yaml", proxies,
    )
    write_json("datasets/protocol-compat.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "09-protocol-compat",
        "title": "全部协议不兼容明确落选；转换器异常归为未知；静态跳过项出口与地区显示未观测",
        "acceptance_groups": ["09", "02"],
        "credential_policy": CRED_POLICY,
        "source": {
            "source_id": "src-protocol", "name": "协议兼容性样例",
            "url": f"https://sources.{FIXTURE_DOMAIN}/sub/protocol-incompat.yaml",
            "clash_subscription": "sources/subscriptions/protocol-incompat.yaml",
        },
        "nodes": [
            {
                "node_id": "incompat-hysteria2",
                "name": "不兼容 Hysteria2 01",
                "protocol": "hysteria2",
                "static_compatible": False,
                "fixture_fault": None,
                "expected": {
                    "outcome": "explicit_reject",
                    "reason": "protocol_incompatible",
                    "observed_exit": "未观测",
                    "observed_geo": "未观测",
                    "gemini_verdict": "not_probed",
                },
            },
            {
                "node_id": "incompat-wireguard",
                "name": "不兼容 WireGuard 01",
                "protocol": "wireguard",
                "static_compatible": False,
                "fixture_fault": None,
                "expected": {
                    "outcome": "explicit_reject",
                    "reason": "protocol_incompatible",
                    "observed_exit": "未观测",
                    "observed_geo": "未观测",
                    "gemini_verdict": "not_probed",
                },
            },
            {
                "node_id": "converter-error-vmess",
                "name": "转换异常 VMess 01",
                "protocol": "vmess",
                "static_compatible": True,
                "fixture_fault": "converter_error",
                "expected": {
                    "outcome": "unknown",
                    "reason": "converter_error",
                    "observed_exit": "未观测",
                    "observed_geo": "未观测",
                    "gemini_verdict": "unknown",
                    "not_restricted": True,
                },
            },
        ],
        "fixture_assertions": {
            "all_incompatible_case_publishes_empty_result": True,
            "converter_exception_is_unknown_never_restricted": True,
            "static_skipped_shows_unobserved_exit_and_geo": True,
        },
    })

    write_json("datasets/probe-attribution.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "09-probe-attribution",
        "title": "隔离环境探测归属：可控出口 A/B、迟到响应、DNS/双栈/策略丢失与控制面隔离",
        "acceptance_groups": ["09", "02"],
        "credential_policy": CRED_POLICY,
        "environment": {
            "classification": ["mock_service", "real_line_optional"],
            "requires": ["isolated network", "Mihomo kernel", "two controlled upstream exits", "controlled target stub", "Chromium"],
            "record": ["内核版本", "平台", "权限", "容器发布端口列表", "实际连接地址"],
        },
        "controlled_exits": [
            {
                "exit_id": "exit-a",
                "internal_peer": "172.31.250.21",
                "fake_public_ip": "203.0.113.210",
                "base_delay_ms": 80,
                "gemini_page": "pages/accessible.html",
                "expected_verdict": "accessible",
            },
            {
                "exit_id": "exit-b",
                "internal_peer": "172.31.250.22",
                "fake_public_ip": "203.0.113.211",
                "base_delay_ms": 220,
                "gemini_page": "pages/restricted-occluded-input.html",
                "expected_verdict": "restricted",
            },
        ],
        "target_stub": {
            "routes": {
                "/stub/ip": "返回真实对端 IP 与 probe_id",
                "/stub/gemini": "按出口返回页面样例并记录 probe_id 对端 IP",
            },
            "ground_truth_log_fields": ["probe_id", "peer_ip", "route", "received_at_ms"],
        },
        "steps": [
            {
                "id": "interleaved-attribution",
                "description": "两个可控出口交错探测并故意延迟，核对同一候选的出口、页面和毫秒数",
                "expected": "每条记录的 probe_id、响应出口、页面判定、延迟与目标日志对端完全一致",
            },
            {
                "id": "serial-aba-long-connection",
                "description": "串行 A→B→A，复用长连接并延迟上次响应",
                "expected": "调用端和内核不串用出口；旧隧道保持旧出口；归属不明一律归未知",
            },
            {
                "id": "dns-ttl-change",
                "description": "DNS TTL 变化后验证新旧连接实际地址",
                "expected": "记录缓存滞后、实际连接地址与失败关闭行为，不把旧地址结果记到新地址",
            },
            {
                "id": "dual-stack-target",
                "description": "A-only/AAAA-only/双栈目标不可达与限制",
                "expected": "IPv4 与 IPv6 目标都受限制；不可达或归属不明归未知，不得直连回退",
            },
            {
                "id": "policy-loss",
                "description": "节点失效、绑定丢失、配置重载或规则变为 DIRECT/空",
                "expected": "按节点绑定失败关闭；不能直连或切换到其他候选；MATCH,REJECT 兜底",
            },
            {
                "id": "control-port-isolation",
                "description": "检查容器控制端口与探测监听器",
                "expected": "仅容器内回环可达，未向宿主机发布；内部控制请求需要鉴权",
            },
            {
                "id": "page-accessible-but-ranking-invalid",
                "description": "页面可访问但出口漂移、地区不足或延迟无效",
                "expected": "仅影响排名资格，保留网页可访问结论，不得误报为访问受限",
            },
            {
                "id": "timing-fields",
                "description": "记录出口查询时长、网页耗时和 Mihomo 延迟",
                "expected": "只有 Mihomo 延迟用于排名；其余仅记录",
            },
        ],
        "existing_reference_only": {
            "docker_probe_report": "既有实验观察到按节点监听器归属一致、共享选择器错配、策略丢失与双栈风险；仅作参考，产品实现仍待验收。",
            "arm_real_nodes_reports": "既有实验含 6 个 AnyTLS 节点与 4 个节点浏览器补测；仅作参考，不勾选第 09 组。",
        },
    })


# ---------------------------------------------------------------------------
# 02 Gemini 页面判定矩阵
# ---------------------------------------------------------------------------

def build_gemini_matrix() -> None:
    entries = [
        {
            "case_id": "accessible",
            "page_file": "pages/accessible.html",
            "http_status": 200,
            "expected": {"verdict": "accessible", "reason": None},
            "notes": "匿名提问界面可见、可编辑、可交互；存在正常登录入口（Sign in）不阻断提问。",
        },
        {
            "case_id": "accessible-region-kr",
            "page_file": "pages/accessible-region-kr.html",
            "http_status": 200,
            "expected": {"verdict": "accessible", "reason": None, "page_region": "KR", "group_uses_exit_geo": True},
            "notes": "页面地区为 KR，与出口地区不同；仍通过，并按出口 GeoIP 分组。",
        },
        {
            "case_id": "accessible-no-region",
            "page_file": "pages/accessible-no-region.html",
            "http_status": 200,
            "expected": {"verdict": "accessible", "reason": None, "page_region": None},
            "notes": "页面缺少 Gemini 地区字段；仍通过。",
        },
        {
            "case_id": "accessible-flags-false",
            "page_file": "pages/accessible-flags-false.html",
            "http_status": 200,
            "expected": {"verdict": "accessible", "reason": None},
            "notes": "两个内部功能标记为 false；仍通过。",
        },
        {
            "case_id": "accessible-flags-missing",
            "page_file": "pages/accessible-flags-missing.html",
            "http_status": 200,
            "expected": {"verdict": "accessible", "reason": None},
            "notes": "两个内部功能标记缺失；仍通过。",
        },
        {
            "case_id": "restricted",
            "page_file": "pages/restricted.html",
            "http_status": 200,
            "expected": {"verdict": "restricted", "reason": "gemini_restricted"},
            "notes": "明确提示地区不支持，阻止进入提问界面；本轮明确落选。",
        },
        {
            "case_id": "restricted-occluded-input",
            "page_file": "pages/restricted-occluded-input.html",
            "http_status": 200,
            "expected": {"verdict": "restricted", "reason": "gemini_restricted"},
            "notes": "HTTP 200 且残留被遮罩遮挡的输入框；仍必须判为明确受限。",
        },
        {
            "case_id": "captcha",
            "page_file": "pages/captcha.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "captcha"},
            "notes": "验证码挑战，未进入提问界面；暂时无法确认，非明确受限。",
        },
        {
            "case_id": "login-wall",
            "page_file": "pages/login-wall.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "login_intercept"},
            "notes": "要求登录才能继续，无可用提问框；与正常页面上的登录入口不同。",
        },
        {
            "case_id": "timeout",
            "page_file": "pages/accessible.html",
            "http_status": 200,
            "mock_delay_ms": 35000,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "timeout"},
            "notes": "模拟服务延迟超过单页 30 秒超时；暂时无法确认。",
        },
        {
            "case_id": "blank",
            "page_file": "pages/blank.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "blank"},
            "notes": "空白页；暂时无法确认。",
        },
        {
            "case_id": "static-title-only",
            "page_file": "pages/static-title-only.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "static_title_only"},
            "notes": "仅有静态标题和文案，没有提问界面；不能凭标题判为可访问。",
        },
        {
            "case_id": "http200-unrendered",
            "page_file": "pages/http200-unrendered.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "unrendered_http200"},
            "notes": "HTTP 200 且源码含 contenteditable 模板，但渲染后没有可见输入框；不能凭 HTTP 200 或静态源码判为可访问。",
        },
        {
            "case_id": "unknown-page",
            "page_file": "pages/unknown-page.html",
            "http_status": 200,
            "expected": {"verdict": "unknown", "reason": "gemini_unknown", "reason_detail": "page_unrecognized"},
            "notes": "无法判明的无关页面；归为暂时无法确认，不是明确受限。",
        },
    ]
    write_json("datasets/gemini-verdict-matrix.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "02-gemini-verdict-matrix",
        "title": "Gemini 提问界面判定：离线模拟页（匿名可编辑、地区变化、功能标记、明确受限、验证码、登录拦截、超时、空白、静态标题、未渲染）",
        "acceptance_groups": ["02"],
        "credential_policy": CRED_POLICY,
        "browser_requirements": {
            "unlogged_independent_context_per_check": True,
            "do_not_submit_question": True,
            "interaction_checks": ["visible", "focusable", "type", "clear", "not_sent"],
            "recommended_selectors": {
                "prompt": "[role=textbox][contenteditable=true]",
                "accessible_page_events": "window.__proxyhubEvents",
                "accessible_page_events_expected_after_type_and_clear": {
                    "focused_gte": 1, "inputEvents_gte": 2, "cleared_gte": 1,
                    "enterPressed": 0, "sendClicked": 0, "submitted": False,
                },
                "sign_in_entry": "#sign-in（仅 accessible 页面；不阻断）",
            },
            "network_rule": "页面样例全部自包含，不加载任何外部资源；测试期间对页面加载的跨域请求应为 0。",
            "page_timeout_ms_baseline": 30000,
        },
        "pages": entries,
        "real_gemini_samples_pending": {
            "status": "待测",
            "note": "真实 Gemini 页面的明确受限、验证码、登录拦截反例仍需真实线路与独立浏览器环境实测；既有实验只证明 4 个真实节点能进入可交互界面，不能作为本组通过依据。",
            "existing_reference_only": ["arm-real-nodes/browser-report.md"],
        },
    })


# ---------------------------------------------------------------------------
# 11 输入边界、08 UI 状态、13 规模与资源
# ---------------------------------------------------------------------------

def build_misc_datasets() -> None:
    write_json("datasets/latency-prefilter.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "latency-prefilter",
        "threshold_ms": 1000,
        "candidates": [
            {"delay_ms": 1000, "error": None, "outcome": "published"},
            {"delay_ms": 1001, "error": None, "outcome": "latency_over_threshold"},
            {"delay_ms": None, "error": "invalid_delay", "outcome": "latency_failed"},
            {"delay_ms": None, "error": "timeout", "outcome": "latency_failed"},
            {"delay_ms": 120, "error": None, "outcome": "published"},
        ],
        "expected_stats": {
            "checkedCount": 5,
            "webAccessibleCount": 2,
            "webRestrictedCount": 0,
            "webUnknownCount": 0,
            "latencyOverThresholdCount": 1,
            "latencyFailedCount": 2,
        },
    })

    write_json("datasets/boundary-inputs.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "11-input-boundaries",
        "title": "登录与模板流程输入边界（单字符、长度、空白、取消/确认作用域）",
        "acceptance_groups": ["11"],
        "credential_policy": "全部输入与密码为虚构占位值。",
        "cases": [
            {"id": "name-single-char", "field": "订阅名称", "input": "a", "expected": "去首尾空格后非空，可保存"},
            {"id": "name-whitespace-only", "field": "订阅名称", "input": "   \t  ", "expected": "拒绝保存并提示名称不能为空"},
            {"id": "name-trim", "field": "订阅名称", "input": "  日常使用  ", "expected": "保存为「日常使用」"},
            {"id": "name-60", "field": "订阅名称", "input": "订" * 60, "expected": "边界值；草图 maxlength=60，按实现文档上限记录边界行为"},
            {"id": "name-61", "field": "订阅名称", "input": "订" * 61, "expected": "若实现上限为 60，应阻止或截断；记录实际行为"},
            {"id": "password-single-char", "field": "管理密码", "input": "x", "expected": "按初始化/登录校验规则返回结果，不崩溃"},
            {"id": "password-show-hide", "field": "管理密码显隐", "input": "fixture-password-001", "expected": "切换 type=password/text，aria-pressed 与图标同步"},
            {"id": "url-http", "field": "订阅链接", "input": "http://sources.proxyhub-fixture.invalid/sub/a.yaml", "expected": "拒绝非 HTTPS"},
            {"id": "url-empty", "field": "订阅链接", "input": "", "expected": "拒绝并提示必填"},
            {"id": "backup-source-hint", "field": "模板备用源提示", "template": "templates/clash/multi-provider.yaml", "expected": "界面显示备用源提示：备用源可能带入未筛选节点，每地区上限仅适用于 ProxyHub 输出"},
            {"id": "keyboard-confirm-cancel", "field": "替换项选择", "template": "templates/qx/multi-remote-same-domain.conf", "expected": "键盘确认和取消只影响当前选中项，不误改其他项"},
        ],
    })

    write_json("datasets/ui-states.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "08-ui-states",
        "title": "页面状态、文案、窄屏与键盘验收输入（配合 sketch-round 与 8c7e 数据）",
        "acceptance_groups": ["08", "06", "04"],
        "credential_policy": CRED_POLICY,
        "states": [
            {"id": "never-added", "condition": "无订阅源", "expected": "引导添加订阅源；不提供可用订阅复制提示；不显示上次节点"},
            {"id": "all-disabled", "condition": "存在来源但全部停用", "expected": "引导启用来源；不提供可用订阅复制提示"},
            {"id": "first-fetch-fail-no-cache", "condition": "首次拉取失败且无缓存", "expected": "提示「暂无可用缓存」，引导更换来源或重试；无可复制结果"},
            {"id": "old-result-reused", "condition": "沿用旧结果", "expected": "复制区上方显示沿用数量、来源、最早确认时间和原因；对应节点显示「上次通过」与时间，不显示当前通过标记；显示旧结果时间"},
            {"id": "new-empty-result", "condition": "本轮全部明确受限，已发布空结果", "expected": "0 个入选；可查看原因；说明设备可能仍显示已导入节点；可重新检测"},
            {"id": "paused", "condition": "无法确保失效项已撤下", "expected": "优先显示暂停分发的范围和原因；不推荐复制受影响链接"},
            {"id": "cached-reprobe-pass", "condition": "原链接失效但缓存复测通过", "expected": "结果显示本次通过；来源行仍显示拉取失败、上次拉取时间及「正在使用缓存」"},
            {"id": "sketch-baseline", "condition": "草图示例一轮完整排名（246/154/58）", "expected": "核对 246、154、58、上限 1/5/10 → 4/18/28；原因各计一次；地区差异不计入未入选原因", "data": "datasets/sketch-round.json"},
            {"id": "empty-reasons", "condition": "全拒时查看原因", "expected": "汇总仍可打开并显示 Gemini 访问受限计数；无可用卡片时原因不丢失", "data": "datasets/05-publish-consistency.json#profiles.all_restricted"},
            {"id": "long-ipv6", "condition": "长 IPv6 出口", "data": "datasets/long-ipv6.json", "expected": "不遮挡延迟与操作；允许换行或展开详情"},
        ],
        "viewports": [
            {"name": "mobile-390x844", "width": 390, "height": 844, "expected": "默认上限 5 时首屏完整可见两个复制按钮与首组 5 个节点"},
            {"name": "narrow-320", "width": 320, "height": 640, "expected": "允许行高增加或展开详情，不遮挡延迟与操作"},
        ],
        "accessibility_checks": [
            "200% 字号缩放",
            "键盘焦点顺序与可见焦点",
            "Esc 逐层关闭并返回入口焦点",
            "触控目标 ≥ 44px",
            "正文对比度 ≥ 4.5:1",
            "状态变化可朗读",
        ],
        "quick-request-states": [
            {"id": "slow-request-close-reopen", "expected": "关闭进度再打开仍显示同一任务"},
            {"id": "offline", "expected": "显示离线与下一步操作"},
            {"id": "http-500", "expected": "显示 500 与下一步操作"},
        ],
    })

    scale_summary = {
        "2000-candidates": {
            "generated_by": "fixtures/tools/build_fixtures.py --scale-out <DIR>",
            "generator_profile": "candidates-2000",
            "expected_counts": {
                "checked": 2000,
                "accessible": 1400,
                "restricted": 400,
                "unknown": 200,
                "duplicate_exit": 100,
                "delay_failed": 100,
                "ranked_exits": 1200,
                "regions_ranked": {"JP": 300, "SG": 300, "US": 300, "DE": 300},
                "selected_limit_5": 20,
                "selected_limit_10": 40,
            },
        },
        "10000-render-rows": {
            "generated_by": "fixtures/tools/build_fixtures.py --scale-out <DIR>",
            "generator_profile": "render-rows-10000",
            "expected": "页面可渲染 10,000 行合成数据，交互不崩溃、无明显卡死；记录耗时与内存",
        },
        "one-early-pass-2000": {
            "description": "2,000 个候选中仅一条早到通过，其余单项超时，但整轮正常结束",
            "expected_normal_completion": {
                "published_node_ids": ["scale-early-1"],
                "rule": "按全量规则发布该条通过节点；其余未测归未知",
            },
            "expected_interrupted": {
                "published_early_pass": False,
                "retain_old_qualified_version": True,
                "retain_original_publish_time": True,
                "withdraw_explicitly_rejected": True,
                "check_restart_and_late_responses": True,
            },
        },
    }
    write_json("datasets/scale-13.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "13-scale-resources",
        "title": "资源退化：200/2,000 候选、慢源、超限、异常压缩、并发读取、10,000 行渲染、并发与订阅数压测",
        "acceptance_groups": ["13"],
        "credential_policy": CRED_POLICY,
        "scales": scale_summary,
        "fault_scenarios": [
            {"id": "slow-source", "injection": "上游延迟超过拉取超时", "expected": "该源失败保留旧缓存；请求不中断；其他来源继续"},
            {"id": "over-limit", "injection": "候选条目数/下载体积超上限（生成器 --scale-out 可加 --oversize）", "expected": "超限整源拒收，旧缓存不丢，不部分接收"},
            {"id": "abnormal-compression", "injection": "Content-Encoding: gzip + 损坏 gzip 响应体", "body_fixture": "sources/responses/bad-gzip.bin", "expected": "解压异常整源拒收，旧缓存不丢"},
            {"id": "concurrent-reads", "injection": "并发读取发布结果与订阅地址", "expected": "读取不阻塞检测；结果一致，不泄露半成品"},
            {"id": "round-deadline", "injection": "整轮截止时间到达", "expected": "当前轮有截止；未测归未知；按中断规则不发布新通过项"},
            {"id": "revoke-visible", "injection": "超限/截止后撤销链接", "expected": "撤销在界面与订阅响应中立即可见"},
            {"id": "late-response", "injection": "超时后迟到响应", "expected": "只接收属于当前任务版本的写回；迟到响应不得污染当前排名"},
        ],
        "performance_matrix": {
            "container_builds": ["arm64 精简单容器", "amd64 精简单容器"],
            "browser_concurrency_baseline": 2,
            "browser_concurrency_compare": [1, 2, 4],
            "light_probe_concurrency_baseline": 12,
            "page_timeout_seconds": 30,
            "subscription_counts": [1, 10, 100],
            "metrics": ["整轮耗时", "内存峰值", "失败率", "排队/撤销延迟"],
            "distinguish": "不同候选数 vs 同一节点重复请求数",
        },
        "existing_reference_only": {
            "arm_browser_report": "既有实验：浏览器并发 1/2/4 耗时约 23.80/11.94/6.56 秒，内存峰值约 0.54/1.00/1.67 GiB；仅作参考，精简单容器构建与长期负载待测。",
        },
    })


# ---------------------------------------------------------------------------
# 模板保真：BOM/CRLF 文件 + 字节范围索引
# ---------------------------------------------------------------------------

CLASH_FIDELITY = """# ProxyHub 脱敏 Clash 模板：BOM + CRLF + 引号/注释/参数/备用源逐字保留（验收 03）
# 全部域名、令牌与参数均为虚构。
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
external-controller: 127.0.0.1:9090
profile:
  store-selected: false
  store-fake-ip: false
proxy-providers:
  primary:
    type: http
    url: 'https://subs.proxyhub-fixture.invalid/clash/fidelity-primary.yaml?token=fixture-fidelity-primary' # 主订阅（单引号）
    interval: 3600
    proxy: DIRECT
    health-check:
      enable: true
      url: "https://health.proxyhub-fixture.invalid/generate_204"
      interval: 300
  backup:
    type: http
    url: "https://subs.proxyhub-fixture.invalid/clash/fidelity-backup.yaml?token=fixture-fidelity-backup"
    interval: 86400
    proxy: DIRECT
proxy-groups:
  - name: PROXY
    type: select
    use:
      - primary
      - backup
rules:
  - DOMAIN-SUFFIX,proxyhub-fixture.invalid,PROXY
  - MATCH,PROXY
"""

QX_FIDELITY = """; ProxyHub 脱敏 Quantumult X 模板：BOM + CRLF + 注释/参数/备用源逐字保留（验收 03）
; 全部域名、标签、参数与令牌均为虚构。
[general]
server_check_url = http://www.gstatic.com/generate_204

[dns]
no-ipv6
no-system
server=223.5.5.5
server=223.6.6.6

[server_remote]
https://subs.proxyhub-fixture.invalid/qx/fidelity-primary.snippet?token=fixture-qx-fidelity-primary&opt=1, tag=主力线路, update-interval=86400, opt-parser=false, enabled=true
; 备用源行保持原样
https://subs.proxyhub-fixture.invalid/qx/fidelity-backup.snippet?token=fixture-qx-fidelity-backup, tag=备用线路, update-interval=86400, enabled=true

[policy]
static=ProxyHub, proxy

[filter_remote]
https://rules.proxyhub-fixture.invalid/filter.list, tag=Rules, force-policy=ProxyHub, update-interval=86400, opt-parser=false, enabled=true

[rewrite_remote]
https://rules.proxyhub-fixture.invalid/rewrite.list, tag=Rewrite, update-interval=86400, opt-parser=false, enabled=true

[server_local]
; 本模板不包含本地节点

[filter_local]
final, ProxyHub

[rewrite_local]
; 本模板不包含本地重写规则

[task_local]
; 本模板不包含定时任务

[http_backend]
; 本模板不包含本地 HTTP 后端

[mitm]
; 本模板不启用 HTTPS 解密
"""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def line_ending_of(data: bytes) -> str:
    has_crlf = b"\r\n" in data
    stripped = data.replace(b"\r\n", b"")
    has_lf = b"\n" in stripped
    has_cr = b"\r" in stripped
    if has_crlf and not has_lf and not has_cr:
        return "crlf"
    if has_lf and not has_crlf and not has_cr:
        return "lf"
    if not has_crlf and not has_lf and not has_cr:
        return "none"
    return "mixed"


def locate_clash_targets(raw: bytes) -> list[dict]:
    text = raw.decode("utf-8-sig")
    lines = text.splitlines()
    targets: list[dict] = []
    in_providers = False
    providers_indent = 0
    current: dict | None = None
    # 计算每行起始字节（含 BOM）
    bom_len = 3 if raw.startswith(b"\xef\xbb\xbf") else 0
    line_offsets = []
    pos = bom_len
    for raw_line in raw[bom_len:].splitlines(keepends=True):
        line_offsets.append(pos)
        pos += len(raw_line)
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent == 0 and stripped == "proxy-providers:":
            in_providers = True
            providers_indent = indent
            continue
        if in_providers and indent == 0 and not stripped.startswith("-"):
            if current is not None:
                targets.append(current)
                current = None
            in_providers = False
            continue
        if not in_providers:
            continue
        if indent == providers_indent + 2 and stripped.endswith(":"):
            if current is not None:
                targets.append(current)
            current = {
                "provider": stripped[:-1].strip().strip('"\''),
                "type": None,
                "url": None,
                "span": None,
                "line": idx + 1,
                "field_indent": indent + 2,
            }
            continue
        if current is None:
            continue
        if indent != current["field_indent"]:
            continue
        if stripped.startswith("type:"):
            current["type"] = stripped.split(":", 1)[1].strip().strip('"\'')
        if stripped.startswith("url:"):
            after_colon = line.split("url:", 1)[1]
            leading = len(after_colon) - len(after_colon.lstrip(" "))
            token_char = line.index("url:") + len("url:") + leading
            rest = line[token_char:]
            quote = rest[0] if rest and rest[0] in "\"'" else ""
            if quote:
                end_char = line.index(quote, token_char + 1)
                url = line[token_char + 1:end_char]
                start_char = token_char + 1
            else:
                end_char = token_char
                while end_char < len(line) and not line[end_char].isspace() and line[end_char] != "#":
                    end_char += 1
                url = line[token_char:end_char]
                start_char = token_char
            url_start = line_offsets[idx] + len(line[:start_char].encode("utf-8"))
            url_len = len(url.encode("utf-8"))
            current["url"] = url
            current["span"] = {"start": url_start, "length": url_len}
    if current is not None:
        targets.append(current)
    result = []
    for t in targets:
        if t["span"] is None:
            continue
        url_bytes = raw[t["span"]["start"]:t["span"]["start"] + t["span"]["length"]]
        assert url_bytes.decode("utf-8") == t["url"], (t["provider"], url_bytes, t["url"])
        parsed = urlsplit(t["url"])
        result.append({
            "target_id": t["provider"],
            "label": t["provider"],
            "provider": t["provider"],
            "url": t["url"],
            "url_host": parsed.hostname,
            "preview_masked_domain": f"{parsed.hostname}/***",
            "line": t["line"],
            "byte_span": t["span"],
        })
    return result


def locate_qx_targets(raw: bytes) -> list[dict]:
    text = raw.decode("utf-8-sig")
    lines = text.splitlines()
    bom_len = 3 if raw.startswith(b"\xef\xbb\xbf") else 0
    line_offsets = []
    pos = bom_len
    for raw_line in raw[bom_len:].splitlines(keepends=True):
        line_offsets.append(pos)
        pos += len(raw_line)
    targets: list[dict] = []
    in_section = False
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_section = stripped.lower() == "[server_remote]"
            continue
        if not in_section or not stripped or stripped.startswith(";") or stripped.startswith("#"):
            continue
        url = line.split(",", 1)[0].strip()
        if not url.startswith("https://") and not url.startswith("http://"):
            continue
        url_start_in_line = line.index(url) if url in line else line.index(url.strip())
        start = line_offsets[idx] + url_start_in_line
        params: dict[str, str] = {}
        duplicate_keys: list[str] = []
        rest = line.split(",", 1)[1] if "," in line else ""
        for part in rest.split(","):
            part = part.strip()
            if not part or "=" not in part:
                continue
            k, v = part.split("=", 1)
            k = k.strip()
            v = v.strip()
            if k in params:
                duplicate_keys.append(k)
            params[k] = v
        parsed = urlsplit(url)
        targets.append({
            "target_id": f"line:{idx + 1}",
            "label": f"{params.get('tag', '（无标签）')} · 第 {idx + 1} 行",
            "tag": params.get("tag"),
            "line": idx + 1,
            "url": url,
            "url_host": parsed.hostname,
            "preview_masked_domain": f"{parsed.hostname}/***",
            "params": params,
            "duplicate_keys": sorted(set(duplicate_keys)),
            "byte_span": {"start": start, "length": len(url.encode("utf-8"))},
        })
    return targets


def build_templates() -> None:
    write_text("templates/clash/fidelity-bom-crlf.yaml", CLASH_FIDELITY, newline="\r\n", bom=True)
    write_text("templates/qx/fidelity-bom-crlf.conf", QX_FIDELITY, newline="\r\n", bom=True)
    write_text("templates/.gitattributes", "* -text\n", newline="\n")

    specs = [
        ("clash/single-provider.yaml", "clash", "auto_select", None, None),
        ("clash/dns-shared-reference.yaml", "clash", "auto_select", None, None),
        ("clash/multi-provider.yaml", "clash", "multi_select", None, None),
        ("clash/fidelity-bom-crlf.yaml", "clash", "multi_select", None, {"expected_selected_provider": "primary"}),
        ("clash/path-explicit.yaml", "clash", "auto_select", None, {"path_expectation": "explicit path 逐字保留，不显示路径冲突提示"}),
        ("clash/path-repeated.yaml", "clash", "multi_select", None, {"path_expectation": "多个集合重复 path 逐字保留，不显示路径冲突提示"}),
        ("clash/path-omitted.yaml", "clash", "auto_select", None, {"path_expectation": "缺省不补写 path"}),
        ("clash/reject-no-target.yaml", "clash", "reject_save", "no_target", None),
        ("clash/reject-duplicate-key.yaml", "clash", "reject_save", "duplicate_key", None),
        ("clash/reject-shared-reference.yaml", "clash", "reject_save", "shared_reference_ambiguity", None),
        ("clash/reject-sensitive-headers.yaml", "clash", "reject_save", "sensitive_headers", None),
        ("qx/single-remote.conf", "qx", "auto_select", None, None),
        ("qx/multi-remote-same-domain.conf", "qx", "multi_select", None, {"same_domain": "subs.proxyhub-fixture.invalid", "selection_identity": "original_line_number"}),
        ("qx/fidelity-bom-crlf.conf", "qx", "multi_select", None, {"expected_selected_line": None}),
        ("qx/reject-no-target.conf", "qx", "reject_save", "no_target", None),
        ("qx/reject-duplicate-key.conf", "qx", "reject_save", "duplicate_key", None),
    ]
    index_entries = []
    for rel, fmt, mode, reject_reason, extra in specs:
        raw = (FIXTURES / "templates" / rel).read_bytes()
        targets = locate_clash_targets(raw) if fmt == "clash" else locate_qx_targets(raw)
        if mode == "reject_save":
            if reject_reason == "duplicate_key":
                assert targets and any(t["duplicate_keys"] for t in targets) if fmt == "qx" else True
            else:
                targets = [] if reject_reason in {"no_target", "shared_reference_ambiguity", "sensitive_headers"} else targets
            if fmt == "clash" and reject_reason == "duplicate_key":
                targets = []
        entry = {
            "file": f"templates/{rel}",
            "format": fmt,
            "mode": mode,
            "reject_reason": reject_reason,
            "bom": raw.startswith(b"\xef\xbb\xbf"),
            "line_endings": line_ending_of(raw),
            "size_bytes": len(raw),
            "sha256": sha256_bytes(raw),
            "target_count": len(targets),
            "targets": targets,
        }
        if extra:
            entry.update(extra)
        if rel == "qx/fidelity-bom-crlf.conf":
            entry["expected_selected_line"] = targets[0]["line"]
        if mode == "auto_select":
            assert len(targets) == 1, (rel, targets)
        elif mode == "multi_select":
            assert len(targets) >= 2, (rel, targets)
        elif reject_reason == "duplicate_key" and fmt == "qx":
            entry["duplicate_key_lines"] = [t["line"] for t in targets if t["duplicate_keys"]]
            entry["targets"] = []
            entry["target_count"] = 0
        index_entries.append(entry)

    write_json("templates/index.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "03-template-index",
        "title": "Clash/QX 模板索引：目标、拒绝类别、BOM/换行与 URL 精确字节范围",
        "acceptance_groups": ["03", "12"],
        "credential_policy": CRED_POLICY,
        "byte_replacement_rule": "生成完整配置时只能替换选中 target 的 byte_span 范围（URL 内容本身，不含引号/逗号/参数）；范围之外所有字节必须逐字不变。",
        "clash_path_rules": {
            "explicit": "path 原样保留",
            "repeated": "重复使用 path 原样保留",
            "omitted": "缺省时不补写 path",
            "ui": "不出现路径冲突检测或提示",
        },
        "qx_rules": {
            "target_scope": "仅 [server_remote] 中未注释的有效远程节点订阅行；[filter_remote]/[rewrite_remote] 不是目标",
            "selection_identity": "按原文件物理行号单选，同域名/无标签/重复标签均可区分",
            "preserved_lines": "选中行只替换 URL 字节；参数与其他行逐字保留",
        },
        "format_specific_rejections": {
            "duplicate_key": "Clash 重复键 + QX 同一 server_remote 行内重复键",
            "no_target": "Clash + QX",
            "shared_reference_ambiguity": "仅 Clash（涉及 proxy-providers 的 YAML 共享引用）",
            "sensitive_headers": "仅 Clash（HTTP provider headers）；QX 当前支持语法无请求头字段",
        },
        "preview_rules": {
            "no_external_access": True,
            "show": ["脱敏域名", "模板版本", "保留来源数量"],
            "hide": ["凭据", "完整 URL", "参数与令牌"],
        },
        "templates": index_entries,
    })


# ---------------------------------------------------------------------------
# 13 大规模合成数据生成（按需）
# ---------------------------------------------------------------------------

REGION_LABELS = {"JP": "东京", "SG": "狮城", "US": "西雅图", "DE": "法兰克福"}


def generate_scale_nodes(n: int) -> list[dict]:
    nodes: list[dict] = []
    ranked_by_region: dict[str, list[dict]] = {r: [] for r in REGION_LABELS}
    unknown_cycle = ["captcha", "login_intercept", "timeout", "blank", "static_title_only", "unrendered_http200", "page_unrecognized"]
    for i in range(n):
        region = ["JP", "SG", "US", "DE"][i % 4]
        rem = i % 20
        ip = f"198.18.{(i + 1) // 256}.{(i + 1) % 256}"
        node_id = f"scale-{i + 1:05d}"
        port = 30000 + (i % 20000)
        if rem <= 11:
            node = make_ss_node(
                node_id, f"{REGION_LABELS[region]} 规模 {i + 1:05d}", "src-scale", ip,
                30 + (i % 50) * 3, port=port, exit_geo=region, page_fixture="pages/accessible.html", page_region=region,
            )
            nodes.append(node)
            ranked_by_region[region].append(node)
        elif rem <= 15:
            node = make_ss_node(
                node_id, f"{REGION_LABELS[region]} 受限 {i + 1:05d}", "src-scale", ip, 90,
                port=port, exit_geo=region, verdict="restricted",
            )
            nodes.append(node)
        elif rem <= 17:
            reason = unknown_cycle[i % len(unknown_cycle)]
            node = make_ss_node(
                node_id, f"{REGION_LABELS[region]} 未知 {i + 1:05d}", "src-scale", ip, 100,
                port=port, exit_geo=region, verdict="unknown", unknown_reason=reason,
                mock_delay_ms=35000 if reason == "timeout" else None,
            )
            nodes.append(node)
        elif rem == 18:
            target = ranked_by_region[region][len(ranked_by_region[region]) // 2]
            node = make_ss_node(
                node_id, f"{REGION_LABELS[region]} 重复 {i + 1:05d}", "src-scale", target["exit_ip"],
                target["latency_ms"] + 400 + i, port=port, exit_geo=region,
            )
            nodes.append(node)
        else:
            node = make_ss_node(
                node_id, f"{REGION_LABELS[region]} 延迟失败 {i + 1:05d}", "src-scale", ip, None,
                port=port, exit_geo=region, latency_error="timeout",
            )
            nodes.append(node)
    return nodes


def write_scale_out(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    nodes = generate_scale_nodes(2000)
    nodes, info = derive_expectations(nodes, limits=(1, 5, 10))
    assert info["summary"]["checked"] == 2000
    assert info["summary"]["accessible"] == 1400
    assert info["summary"]["restricted"] == 400
    assert info["summary"]["unknown"] == 200
    assert info["summary"]["ranked_exits"] == 1200
    assert info["at_limits"]["5"]["selected_count"] == 20
    assert info["at_limits"]["10"]["selected_count"] == 40
    # out_dir 可能位于 fixtures 之外：直接写 YAML/JSON
    yaml_text = "# ProxyHub 合成规模样例：2,000 条候选（验收 13）\n# 全部为虚构数据。\n" + yaml.safe_dump(
        {"proxies": [proxy_entry(n) for n in nodes]}, allow_unicode=True, sort_keys=False
    )
    (out_dir / "scale-2000.yaml").write_text(yaml_text, encoding="utf-8")
    (out_dir / "scale-2000.dataset.json").write_text(
        json.dumps({"fixture_id": "13-scale-2000", "nodes": nodes, "expected_round": info}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    rows = [
        {
            "row": i + 1,
            "node_id": f"row-{i + 1:05d}",
            "name": f"合成节点 {i + 1:05d}",
            "region": ["JP", "SG", "US", "DE"][i % 4],
            "exit_ip": f"2001:db8:{i // 65536:x}:{(i // 256) % 256:x}:{i % 256:x}::{(i % 9999) + 1}",
            "latency_ms": 40 + (i % 300),
            "status": "ranked" if i % 3 else "restricted",
        }
        for i in range(10000)
    ]
    (out_dir / "scale-10000.rows.json").write_text(json.dumps(rows, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"已生成规模样例到 {out_dir}: scale-2000.yaml, scale-2000.dataset.json, scale-10000.rows.json")


# ---------------------------------------------------------------------------
# mock 场景声明
# ---------------------------------------------------------------------------

def build_mock_scenarios() -> None:
    write_json("mock/scenarios.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_id": "mock-scenarios",
        "title": "模拟服务路由与故障注入声明（供后续测试脚手架实现）",
        "credential_policy": CRED_POLICY,
        "base_url_placeholders": {
            "source_base": "https://mock-source.proxyhub-fixture.invalid",
            "page_base": "https://mock-gemini.proxyhub-fixture.invalid",
            "note": "本地模拟服务应监听 127.0.0.1 临时端口并通过 --resolve/代理映射这些主机名；模板与订阅样例中全部使用 *.invalid，避免真实外连。",
        },
        "source_routes": {
            "normal-8c7e": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/normal-8c7e.yaml"},
            "zero-pass-and-pair": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/zero-pass-and-pair.yaml"},
            "tie-same-name": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/tie-and-same-name.yaml"},
            "sketch-main-132": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/sketch-main-132.yaml"},
            "sketch-backup-76": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/sketch-backup-76.yaml"},
            "sketch-travel-38": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/sketch-travel-38.yaml"},
            "normal-200": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/normal-200.yaml"},
            "normal-200-v2": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/normal-200-v2.yaml"},
            "update-a": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/update-a.yaml"},
            "update-b": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/update-b.yaml"},
            "update-b-v2": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/update-b-v2.yaml"},
            "update-c": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/update-c.yaml"},
            "publish-a": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-a.yaml"},
            "publish-b": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-b.yaml"},
            "publish-c": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-c.yaml"},
            "publish-single-a": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-single-a.yaml"},
            "publish-dedupe-a": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-dedupe-a.yaml"},
            "publish-dedupe-b": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/publish-dedupe-b.yaml"},
            "protocol-incompat": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/protocol-incompat.yaml"},
            "long-ipv6": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/long-ipv6.yaml"},
            "empty-list": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/responses/empty.yaml"},
            "corrupt-yaml": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/responses/corrupt.yaml"},
            "incomplete-list": {"status": 200, "content_type": "application/yaml", "body_fixture": "sources/responses/incomplete.yaml"},
            "expired-403": {"status": 403, "content_type": "text/html; charset=utf-8", "body_fixture": "sources/responses/expired-403.html"},
            "switch-fail-404": {"status": 404, "content_type": "text/plain; charset=utf-8", "body_fixture": None, "body_text": "subscription not found (fixture)"},
            "bad-gzip": {"status": 200, "headers": {"Content-Encoding": "gzip"}, "content_type": "application/yaml", "body_fixture": "sources/responses/bad-gzip.bin"},
            "slow-source": {"status": 200, "delay_ms": 35000, "content_type": "application/yaml", "body_fixture": "sources/subscriptions/normal-8c7e.yaml"},
            "http-500": {"status": 500, "content_type": "text/plain; charset=utf-8", "body_fixture": None, "body_text": "mock upstream error"},
            "timeout-no-response": {"status": None, "delay_ms": 35000, "note": "在响应前超时关闭连接"},
            "oversize": {"status": 200, "content_type": "application/yaml", "body_generator": {"profile": "oversize", "entries": 200001}, "note": "由 --scale-out --oversize 生成或按实现上限构造"},
        },
        "page_routes": {
            "accessible": {"status": 200, "body_fixture": "pages/accessible.html", "delay_ms": 0},
            "accessible-region-kr": {"status": 200, "body_fixture": "pages/accessible-region-kr.html", "delay_ms": 0},
            "accessible-no-region": {"status": 200, "body_fixture": "pages/accessible-no-region.html", "delay_ms": 0},
            "accessible-flags-false": {"status": 200, "body_fixture": "pages/accessible-flags-false.html", "delay_ms": 0},
            "accessible-flags-missing": {"status": 200, "body_fixture": "pages/accessible-flags-missing.html", "delay_ms": 0},
            "restricted": {"status": 200, "body_fixture": "pages/restricted.html", "delay_ms": 0},
            "restricted-occluded-input": {"status": 200, "body_fixture": "pages/restricted-occluded-input.html", "delay_ms": 0},
            "captcha": {"status": 200, "body_fixture": "pages/captcha.html", "delay_ms": 0},
            "login-wall": {"status": 200, "body_fixture": "pages/login-wall.html", "delay_ms": 0},
            "blank": {"status": 200, "body_fixture": "pages/blank.html", "delay_ms": 0},
            "static-title-only": {"status": 200, "body_fixture": "pages/static-title-only.html", "delay_ms": 0},
            "http200-unrendered": {"status": 200, "body_fixture": "pages/http200-unrendered.html", "delay_ms": 0},
            "unknown-page": {"status": 200, "body_fixture": "pages/unknown-page.html", "delay_ms": 0},
            "timeout": {"status": 200, "body_fixture": "pages/accessible.html", "delay_ms": 35000, "note": "超过单页 30 秒超时"},
        },
        "fault_injection_controls": {
            "storage_write_failure": {"scope": "清单/发布/撤销写入", "expected": "保留旧数据与旧时间；无法确认撤下结果时暂停受影响资源并提示"},
            "power_loss_points": [
                "写清单前", "写清单后", "发布前", "发布后", "撤销前", "撤销后", "换发中断",
            ],
            "disk_full": {"expected": "保留旧缓存与旧成功时间；不可确认时暂停受影响资源"},
            "clock_virtualization": {
                "timezone": "UTC+8",
                "schedule": "每天 03:00",
                "required_scenarios": ["03:00 前", "03:00 后", "跨日重启", "延迟回包", "连续触发"],
                "virtual_clock_example": {"start": "2026-12-16T02:59:50+08:00", "cross_to": "2026-12-16T03:00:10+08:00"},
            },
            "network_faults": [
                {"id": "save-response-dropped", "expected": "显示正在确认保存结果；同操作标识重试只得到同一记录"},
                {"id": "copy-clipboard-rejected", "expected": "保留已保存订阅并可重试复制，不生成新地址"},
                {"id": "local-storage-disabled", "expected": "提示设置仅在当前页面有效，不崩溃"},
                {"id": "offline", "expected": "断网显示下一步"},
                {"id": "http-500", "expected": "显示 500 与下一步"},
            ],
            "auth_faults": [
                {"id": "login-throttle", "injection": "连续登录失败达到阈值", "expected": "限流并保持旧会话规则"},
                {"id": "session-30d-boundary", "injection": "勾选与不勾选保持登录，时间到达 30 天边界", "expected": "按会话/30 天最长有效期失效"},
                {"id": "cross-site-write", "injection": "跨站 Origin 写入管理接口", "expected": "拒绝"},
                {"id": "late-retry-after-revoke", "injection": "撤销后迟到重试同一操作标识", "expected": "不会重建链接"},
            ],
        },
    })


# ---------------------------------------------------------------------------
# manifest
# ---------------------------------------------------------------------------

KIND_BY_PREFIX = [
    ("templates/", "template"),
    ("pages/", "page_fixture"),
    ("sources/subscriptions/", "source_fixture"),
    ("sources/responses/", "source_response"),
    ("datasets/", "dataset"),
    ("mock/", "mock_spec"),
    ("acceptance/", "acceptance_doc"),
    ("tools/", "tool"),
]


def build_manifest() -> None:
    entries = []
    for path in sorted(FIXTURES.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(FIXTURES).as_posix()
        if rel == "manifest.json" or rel.startswith(".") or path.name == ".DS_Store":
            continue
        raw = path.read_bytes()
        kind = "other"
        for prefix, k in KIND_BY_PREFIX:
            if rel.startswith(prefix):
                kind = k
                break
        if rel == "README.md":
            kind = "readme"
        entry = {
            "path": rel,
            "kind": kind,
            "size_bytes": len(raw),
            "sha256": sha256_bytes(raw),
        }
        if kind == "template" and rel.endswith((".yaml", ".conf")):
            entry["bom"] = raw.startswith(b"\xef\xbb\xbf")
            entry["line_endings"] = line_ending_of(raw)
        entries.append(entry)
    write_json("manifest.json", {
        "schema_version": SCHEMA_VERSION,
        "fixture_set": "proxyhub-v1-ph02",
        "description": "ProxyHub 首版脱敏样例、结果对照表、验收记录模板与 13 组验收用例输入/预期/环境声明",
        "credential_policy": CRED_POLICY,
        "file_count": len(entries),
        "files": entries,
    })


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scale-out", type=Path, help="额外生成 2,000 节点与 10,000 行合成数据的目录")
    args = parser.parse_args()

    build_01()
    build_sketch()
    build_source_200()
    build_update_multi()
    build_publish()
    build_long_ipv6()
    build_protocol_and_attribution()
    build_gemini_matrix()
    build_misc_datasets()
    build_templates()
    build_mock_scenarios()
    if args.scale_out:
        write_scale_out(args.scale_out)
    build_manifest()
    print("已重建 ProxyHub PH02 fixtures。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
