#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml>=6.0"]
# ///
"""校验 ProxyHub PH02 fixtures 的数量、预期、字节范围、虚构凭据与自包含页面。

用法：
  uv run fixtures/tools/validate_fixtures.py
  uv run fixtures/tools/validate_fixtures.py --with-scale   # 额外验证 2,000/10,000 生成器
"""
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

import yaml

FIXTURES = Path(__file__).resolve().parents[1]
ERRORS: list[str] = []
CHECKS = 0


def check(condition: bool, message: str) -> None:
    global CHECKS
    CHECKS += 1
    if not condition:
        ERRORS.append(message)


def load_json(rel: str) -> dict:
    return json.loads((FIXTURES / rel).read_text(encoding="utf-8"))


def load_yaml(rel: str):
    return yaml.safe_load((FIXTURES / rel).read_text(encoding="utf-8"))


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_allowed_exit_ip(value: str) -> bool:
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv4Address):
        return any(ip in ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "172.31.250.0/24"))
    return ip in ipaddress.ip_network("2001:db8::/32")


def validate_manifest() -> None:
    manifest = load_json("manifest.json")
    listed = {entry["path"]: entry for entry in manifest["files"]}
    actual = set()
    for path in FIXTURES.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(FIXTURES).as_posix()
        if rel == "manifest.json" or path.name == ".DS_Store" or rel.startswith("."):
            continue
        actual.add(rel)
        check(rel in listed, f"manifest 缺少文件: {rel}")
        if rel in listed:
            raw = path.read_bytes()
            check(listed[rel]["size_bytes"] == len(raw), f"manifest 大小不一致: {rel}")
            check(listed[rel]["sha256"] == sha256(raw), f"manifest 校验和不一致: {rel}")
    for rel in listed:
        check(rel in actual, f"manifest 列出的文件不存在: {rel}")


def validate_ranking_01() -> None:
    data = load_json("datasets/ranking-8c7e.json")
    nodes = data["nodes"]
    check(len(nodes) == 8, "01: 应有 8 条候选")
    check(len({n["exit_ip"] for n in nodes}) == 7, "01: 去重后应有 7 个不同出口")
    check(max(n["expected"]["rank"] or 0 for n in nodes) == 7, "01: 应有 7 个排名出口")
    expected_order = ["jp-01", "jp-02", "jp-03", "jp-04", "jp-05", "jp-06", "jp-07"]
    check([x["node_id"] for x in data["expected_round"]["ranking"]["JP"]] == expected_order, "01: 排名顺序不符")
    limits = data["expected_round"]["at_limits"]
    for limit, selected in {"1": 1, "2": 2, "3": 3, "5": 5, "10": 7}.items():
        check(limits[limit]["selected_count"] == selected, f"01: 上限 {limit} 入选数不符")
    dup = [n for n in nodes if n["expected"]["reason"] == "duplicate_exit"]
    check(len(dup) == 1 and dup[0]["node_id"] == "jp-08" and dup[0]["expected"]["duplicate_of"] == "jp-01", "01: 共用出口保留规则不符")
    jp02 = next(n for n in nodes if n["node_id"] == "jp-02")
    check(jp02["exit_geo"] == "JP" and jp02["gemini"]["page_region"] == "KR", "01: 网页地区不同样例配置不符")
    check(jp02["expected"]["group"] == "JP" and jp02["expected"]["reason"] is None, "01: 网页地区不同不应改变出口分组或产生原因")
    tie = [n["node_id"] for n in nodes if n["latency_ms"] == 60 and n["expected"]["ranked"]]
    check(tie == ["jp-03", "jp-04"], "01: 同延迟稳定排序不符")
    check([n["expected"]["reason"] for n in nodes if n["node_id"] == "jp-08"] == ["duplicate_exit"], "01: 重复节点原因不符")
    for node in nodes:
        expect = node["expected"]
        check(expect["reason"] is not None or expect["ranked"], f"01: 节点 {node['node_id']} 无最终原因")
        check(not (expect["reason"] is not None and expect["ranked"]), f"01: 节点 {node['node_id']} 原因与排名互斥")
    check(load_yaml("sources/subscriptions/normal-8c7e.yaml")["proxies"].__len__() == 8, "01: YAML 候选数不是 8")

    z = load_json("datasets/zero-pass-restricted-pair.json")
    names = [n["node_id"] for n in z["expected_round"]["ranking"]["JP"]]
    check(names == ["jp-slow-accessible"], "01b: 快节点受限不应淘汰慢节点")
    check(z["expected_round"]["summary"]["zero_pass_regions"]["SG"]["reasons"] == {"gemini_restricted": 2, "gemini_unknown": 1}, "01b: 零通过地区原因不符")
    fast = next(n for n in z["nodes"] if n["node_id"] == "jp-fast-restricted")
    check(fast["expected"]["reason"] == "gemini_restricted", "01b: 快节点应为明确受限")
    check(fast["expected"].get("duplicate_of") is None, "01b: 受限节点不应参与去重")

    t = load_json("datasets/tie-same-name.json")
    check([x["node_id"] for x in t["expected_round"]["ranking"]["JP"]] == ["id-a", "id-b", "id-c"], "01c: 同延迟稳定顺序不符")
    names_seen = [n["name"] for n in t["nodes"]]
    check(names_seen.count("同名东京") == 2, "01c: 同名字节点数量不符")


def validate_sketch() -> None:
    data = load_json("datasets/sketch-round.json")
    nodes = data["nodes"]
    s = data["expected_round"]["summary"]
    check(len(nodes) == 246, "草图: 节点总数不是 246")
    check(s["checked"] == 246, "草图: checked 不是 246")
    check(s["accessible"] == 154, "草图: accessible 不是 154")
    check(s["restricted"] == 59, "草图: restricted 不是 59")
    check(s["unknown"] == 33, "草图: unknown 不是 33")
    check(s["accessible_breakdown"] == {
        "exit_ip_unverified": 0, "exit_ip_changed": 6, "exit_geo_unknown": 1,
        "delay_failed": 4, "duplicate_exit": 85, "ranked": 58,
    }, "草图: accessible 原因分解不符")
    check(s["ranked_exits"] == 58, "草图: 可排名出口不是 58")
    check(s["region_count"] == 4, "草图: 地区数不是 4")
    check({r: len(v) for r, v in data["expected_round"]["ranking"].items()} == {"DE": 4, "JP": 25, "SG": 25, "US": 4}, "草图: 地区排名数不符")
    for limit, count in [("1", 4), ("5", 18), ("10", 28)]:
        check(data["expected_round"]["at_limits"][limit]["selected_count"] == count, f"草图: 上限 {limit} 入选不是 {count}")
    check(data["expected_round"]["at_limits"]["5"]["excess"] == 40, "草图: 上限 5 超出不是 40")
    check(len({n["exit_ip"] for n in nodes if n["expected"]["ranked"]}) == 58, "草图: 排名出口 IP 不唯一或数量不符")
    second_reasons = {}
    for n in nodes:
        reasons = []
        if n["expected"]["reason"] is not None:
            reasons.append(n["expected"]["reason"])
        if n["expected"]["ranked"]:
            reasons.append("ranked")
        check(len(reasons) == 1, f"草图: 节点 {n['node_id']} 最终原因不唯一: {reasons}")
        second_reasons[n["expected"]["reason"] or "ranked"] = second_reasons.get(n["expected"]["reason"] or "ranked", 0) + 1
    check(second_reasons.get("duplicate_exit", 0) == 85, "草图: 重复出口计数不是 85")
    check(second_reasons.get("exit_ip_changed", 0) == 6, "草图: 出口变化计数不是 6")
    check(second_reasons.get("delay_failed", 0) == 4, "草图: 延迟失败计数不是 4")
    for sid, count, file in [
        ("src-sketch-main", 132, "sources/subscriptions/sketch-main-132.yaml"),
        ("src-sketch-backup", 76, "sources/subscriptions/sketch-backup-76.yaml"),
        ("src-sketch-travel", 38, "sources/subscriptions/sketch-travel-38.yaml"),
    ]:
        check(sum(1 for n in nodes if n["source_id"] == sid) == count, f"草图: {sid} 节点数不是 {count}")
        proxies = load_yaml(file)["proxies"]
        check(len(proxies) == count, f"草图: {file} 代理数不是 {count}")
        source_names = [n["name"] for n in nodes if n["source_id"] == sid]
        check([p["name"] for p in proxies] == source_names, f"草图: {file} 节点名与数据集不一致")
    # 页面变体不影响分组
    diff_region_ranked = [n for n in nodes if n["expected"]["ranked"] and n["gemini"]["page_region"] not in (None, n["exit_geo"])]
    check(len(diff_region_ranked) > 0, "草图: 缺少网页地区与出口不同的排名节点样例")
    for n in diff_region_ranked:
        check(n["expected"]["group"] == n["exit_geo"] and n["expected"]["reason"] is None, "草图: 网页地区差异不应影响分组或原因")
    r2 = load_json("datasets/sketch-round.round2.json")
    check(r2["expected_round"]["summary"]["accessible"] == 154, "草图第二轮: 可访问数变化")
    check(r2["expected_round"]["summary"]["ranked_exits"] == 58, "草图第二轮: 排名出口数变化")
    for region, same in r2["expected_selected_node_changes"]["limit_5_set_same"].items():
        check(same, f"草图第二轮: {region} 上限 5 集合不应变化")
    check(len(r2["changes"]) == 8, "草图第二轮: 应交换 4 个地区前两名延迟")


def validate_source_200() -> None:
    data = load_json("datasets/source-200.json")
    nodes = data["nodes"]
    s = data["expected_round"]["summary"]
    check(len(nodes) == 200, "200: 节点数不是 200")
    check(len(load_yaml("sources/subscriptions/normal-200.yaml")["proxies"]) == 200, "200: YAML 不是 200 条")
    check((s["accessible"], s["restricted"], s["unknown"]) == (120, 50, 30), "200: 访问判定汇总不符")
    check(s["accessible_breakdown"]["ranked"] == 90, "200: 排名出口不是 90")
    check(s["accessible_breakdown"]["duplicate_exit"] == 23, "200: 重复出口不是 23")
    check(data["expected_round"]["at_limits"]["5"]["selected_count"] == 20, "200: 上限 5 入选不是 20")
    reprobe = data["cache_reprobe_example"]
    rs = reprobe["expected_round"]["summary"]
    check(rs["accessible"] == 121 and rs["restricted"] == 49 and rs["ranked_exits"] == 91, "200: 缓存复测示例预期不符")
    check(any(x["node_id"] == "cache-sg-restricted-01" for x in reprobe["expected_round"]["ranking"]["SG"]), "200: 缓存复测落选节点未重新入选")
    v2 = load_json("datasets/source-200-v2.json")
    check(len(v2["nodes"]) == 199, "200 v2: 节点数不是 199")
    check(len(load_yaml("sources/subscriptions/normal-200-v2.yaml")["proxies"]) == 199, "200 v2: YAML 不是 199 条")
    ids_v2 = {n["node_id"] for n in v2["nodes"]}
    check("cache-jp-rank-25" not in ids_v2 and "cache-us-unknown-01" not in ids_v2, "200 v2: 消失项未移除")
    check("cache-de-rank-21" in ids_v2, "200 v2: 新增项不存在")
    check(v2["expected_round"]["summary"]["ranked_exits"] == 90, "200 v2: 排名出口不是 90")
    check(v2["expected_round"]["summary"]["regions"]["JP"]["ranked"] == 24, "200 v2: JP 排名数不是 24")
    check(v2["expected_round"]["summary"]["regions"]["DE"]["ranked"] == 21, "200 v2: DE 排名数不是 21")


def validate_update_multi() -> None:
    data = load_json("datasets/multi-source-update.json")
    v1, v2 = data["v1"]["expected_round"], data["v2"]["expected_round"]
    check([x["node_id"] for x in v1["ranking"]["JP"]] == ["b-jp-1", "c-jp-1", "a-jp-2"], "04 多源 v1 JP 排名不符")
    check([x["node_id"] for x in v1["ranking"]["US"]] == ["b-us-1", "b-us-2", "c-us-1", "a-us-1"], "04 多源 v1 US 排名不符")
    check([x["node_id"] for x in v2["ranking"]["JP"]] == ["a-jp-1", "b-jp-2", "c-jp-1", "a-jp-2"], "04 多源 v2 JP 排名不符")
    check([x["node_id"] for x in v2["ranking"]["US"]] == ["b-us-1", "c-us-1", "a-us-1"], "04 多源 v2 US 排名不符")
    check(v1["at_limits"]["5"]["selected_count"] == 7 and v2["at_limits"]["5"]["selected_count"] == 7, "04 多源: 上限 5 入选不是 7")
    check(v1["at_limits"]["1"]["selected_count"] == 2 and v2["at_limits"]["1"]["selected_count"] == 2, "04 多源: 上限 1 入选不是 2")
    times = data["fetch_times"]
    check(times["before_update_b"]["src-update-a"] == times["after_update_b"]["src-update-a"], "04 多源: A 拉取时间不应变化")
    check(times["before_update_b"]["src-update-c"] == times["after_update_b"]["src-update-c"], "04 多源: C 拉取时间不应变化")
    check(times["before_update_b"]["src-update-b"] != times["after_update_b"]["src-update-b"], "04 多源: B 拉取时间应更新")
    for file in ("update-a.yaml", "update-b.yaml", "update-b-v2.yaml", "update-c.yaml"):
        payload = load_yaml(f"sources/subscriptions/{file}")
        check(isinstance(payload.get("proxies"), list) and len(payload["proxies"]) > 0, f"04 多源: {file} 解析为空")


def validate_publish() -> None:
    data = load_json("datasets/publish-consistency.json")
    old = data["old_ranking"]["expected_round"]
    check(old["at_limits"]["5"]["selected_count"] == 6, "05: 旧排名应有 6 个入选")
    check([x["node_id"] for x in old["ranking"]["JP"]] == ["a-jp-1", "b-jp-1", "a-jp-2"], "05: 旧排名 JP 不符")
    profiles = data["profiles"]
    check(profiles["all_restricted"]["expected_round"]["at_limits"]["5"]["selected_count"] == 0, "05: 全拒应发布空结果")
    check(profiles["all_unknown"]["expected_round"]["at_limits"]["5"]["selected_count"] == 0, "05: 全未知不应产生新资格")
    check(profiles["a_all_unknown_b_pass"]["expected_round"]["at_limits"]["5"]["selected_count"] == 3, "05: A 全未知 B 通过时应仅有 B")
    check(data["single_node_restricted_profile"]["expected_round"]["summary"]["ranked_exits"] == 0, "05: 唯一节点受限应发布空结果")
    for name in ("a_page_region_changed", "a_page_region_removed", "a_flags_false"):
        core = {
            r: [(x["rank"], x["node_id"], x["exit_ip"], x["latency_ms"]) for x in items]
            for r, items in profiles[name]["expected_round"]["ranking"].items()
        }
        base = {
            r: [(x["rank"], x["node_id"], x["exit_ip"], x["latency_ms"]) for x in items]
            for r, items in old["ranking"].items()
        }
        check(core == base, f"05: {name} 不应改变排名/分组")
    for name in ("a_exit_rotated", "a_delay_timeout"):
        node = next(n for n in profiles[name]["nodes"] if n["node_id"] == "a-jp-1")
        check(node["expected"]["accessibility"] == "accessible", f"05: {name} 网页可访问结论应保留")
        check(node["expected"]["reason"] in {"exit_ip_changed", "delay_failed"}, f"05: {name} 原因不符")
        check(node["expected"]["reason"] != "gemini_restricted", f"05: {name} 不得误报受限")
    dedupe = load_json("datasets/publish-dedupe-winner-aba.json")
    check([r["expected_winner"] for r in dedupe["rounds"]] == ["wa-1", "wb-1", "wa-1"], "05: A→B→A 胜者序列不符")
    check(dedupe["expected"]["round3_old_a_link_remains_invalid"] is True, "05: 旧 A 链接永久失效预期缺失")


def validate_long_ipv6_and_protocol() -> None:
    data = load_json("datasets/long-ipv6.json")
    check(len(data["nodes"]) == 5, "08 IPv6: 节点数不是 5")
    for n in data["nodes"]:
        check(is_allowed_exit_ip(n["exit_ip"]) and ":" in n["exit_ip"], f"08 IPv6: 出口不是文档 IPv6 地址: {n['exit_ip']}")
    check(len(load_yaml("sources/subscriptions/long-ipv6.yaml")["proxies"]) == 5, "08 IPv6: YAML 数量不符")

    proto = load_json("datasets/protocol-compat.json")
    outcomes = {n["node_id"]: n["expected"] for n in proto["nodes"]}
    check(outcomes["incompat-hysteria2"]["outcome"] == "explicit_reject", "09: hysteria2 应明确落选")
    check(outcomes["incompat-wireguard"]["outcome"] == "explicit_reject", "09: wireguard 应明确落选")
    check(outcomes["converter-error-vmess"]["outcome"] == "unknown", "09: 转换异常应为未知")
    check(outcomes["converter-error-vmess"]["not_restricted"] is True, "09: 转换异常不得判为受限")
    for nid in ("incompat-hysteria2", "incompat-wireguard"):
        check(outcomes[nid]["observed_exit"] == "未观测" and outcomes[nid]["observed_geo"] == "未观测", "09: 静态跳过应显示未观测")
    proxies = load_yaml("sources/subscriptions/protocol-incompat.yaml")["proxies"]
    check({p["name"] for p in proxies} == {n["name"] for n in proto["nodes"]}, "09: 协议样例 YAML 名称不符")
    attribution = load_json("datasets/probe-attribution.json")
    check(len(attribution["controlled_exits"]) == 2, "09: 应有两个可控出口")
    check(len(attribution["steps"]) >= 8, "09: 探测归属步骤不足")
    for exit_info in attribution["controlled_exits"]:
        check(exit_info["fake_public_ip"].startswith("203.0.113."), "09: 可控出口 IP 非文档保留地址")


QX_REQUIRED_SECTIONS = (
    "general",
    "dns",
    "policy",
    "server_remote",
    "filter_remote",
    "rewrite_remote",
    "server_local",
    "filter_local",
    "rewrite_local",
    "task_local",
    "http_backend",
    "mitm",
)


def validate_templates() -> None:
    index = load_json("templates/index.json")
    by_file = {t["file"]: t for t in index["templates"]}
    check(len(by_file) == 16, "03: 模板索引条目数不是 16")
    for entry in index["templates"]:
        path = FIXTURES / entry["file"]
        raw = path.read_bytes()
        check(sha256(raw) == entry["sha256"], f"03: {entry['file']} 校验和不符")
        check(raw.startswith(b"\xef\xbb\xbf") == entry["bom"], f"03: {entry['file']} BOM 标记不符")
        if entry["format"] == "clash":
            parsed = yaml.safe_load(raw.decode("utf-8-sig"))
            check(isinstance(parsed, dict) and isinstance(parsed.get("proxy-providers"), dict), f"03: {entry['file']} 不是合法 YAML/proxy-providers")
        else:
            decoded = raw.decode("utf-8-sig")
            check("[server_remote]" in decoded, f"03: {entry['file']} 缺少 [server_remote]")
        if "bom" in entry["file"] or "fidelity" in entry["file"]:
            check(entry["bom"] is True and entry["line_endings"] == "crlf", f"03: {entry['file']} 应为 BOM+CRLF")
            check(b"\r\n" in raw and b"\n" not in raw.replace(b"\r\n", b""), f"03: {entry['file']} 换行不纯")
        for target in entry["targets"]:
            span = target["byte_span"]
            actual = raw[span["start"]:span["start"] + span["length"]]
            check(actual.decode("utf-8") == target["url"], f"03: {entry['file']} {target['target_id']} 字节范围不匹配")
            # 只替换 URL 范围：其余字节必须保持不变
            replacement = b"https://proxyhub.example/feeds/fixture-token"
            patched = raw[:span["start"]] + replacement + raw[span["start"] + span["length"]:]
            check(patched.startswith(raw[:span["start"]]) and patched.endswith(raw[span["start"] + span["length"]:]), f"03: {entry['file']} 字节替换越界")
            check(len(patched) == len(raw) - span["length"] + len(replacement), f"03: {entry['file']} 替换后长度异常")
            host = urlsplit(target["url"]).hostname or ""
            check(host.endswith(".invalid") or host == "example.com", f"03: {entry['file']} 非虚构域名: {host}")
            check("fixture" in target["url"], f"03: {entry['file']} URL 未包含虚构标记")
            check(target["url"] not in target["preview_masked_domain"], f"03: {entry['file']} 预览遮罩应隐藏路径与令牌")
        if entry["mode"] == "auto_select":
            check(entry["target_count"] == 1, f"03: {entry['file']} 单项应自动选")
        elif entry["mode"] == "multi_select":
            check(entry["target_count"] >= 2, f"03: {entry['file']} 多项应人工单选")
        elif entry["mode"] == "reject_save":
            check(entry["reject_reason"] in {"no_target", "duplicate_key", "shared_reference_ambiguity", "sensitive_headers"}, f"03: {entry['file']} 拒绝原因不明")
    # 关键模板拒绝标记与 path 规则
    check(by_file["templates/clash/reject-no-target.yaml"]["reject_reason"] == "no_target", "03: Clash 无目标模板")
    check(by_file["templates/clash/reject-duplicate-key.yaml"]["reject_reason"] == "duplicate_key", "03: Clash 重复键模板")
    check(by_file["templates/clash/reject-shared-reference.yaml"]["reject_reason"] == "shared_reference_ambiguity", "03: Clash 共享引用模板")
    dns_shared = by_file["templates/clash/dns-shared-reference.yaml"]
    check(dns_shared["mode"] == "auto_select" and dns_shared["targets"][0]["target_id"] == "main", "03: Clash DNS 共享引用应允许替换 HTTP 集合")
    check(by_file["templates/clash/reject-sensitive-headers.yaml"]["reject_reason"] == "sensitive_headers", "03: Clash 敏感请求头模板")
    check("path:" in (FIXTURES / "templates/clash/path-explicit.yaml").read_text(encoding="utf-8"), "03: 显式 path 模板缺少 path")
    check("path: provider/shared-provider.yaml" in (FIXTURES / "templates/clash/path-repeated.yaml").read_text(encoding="utf-8"), "03: 重复 path 模板缺少共享 path")
    check("path:" not in (FIXTURES / "templates/clash/path-omitted.yaml").read_text(encoding="utf-8").replace("# 期望：只替换 main.url 的字节范围；生成内容不得新增 path 字段，也不显示路径冲突提示。", ""), "03: 省略 path 模板正文不应含 path:")
    qx_multi = by_file["templates/qx/multi-remote-same-domain.conf"]
    check(qx_multi["target_count"] == 4, "03: QX 多行模板应有 4 个目标")
    check([t["line"] for t in qx_multi["targets"]] == [15, 16, 17, 18], "03: QX 多行模板行号不符")
    check(all(t["url_host"] == "subs.proxyhub-fixture.invalid" for t in qx_multi["targets"]), "03: QX 多行模板应同域名")
    tags = [t["tag"] for t in qx_multi["targets"]]
    check(tags.count(None) == 1 and tags.count("主力线路") == 2, "03: QX 多行模板应含无标签与重复标签")
    # 拒绝模板中不出现目标
    for rel in (
        "templates/qx/reject-no-target.conf",
        "templates/qx/reject-duplicate-key.conf",
    ):
        check(by_file[rel]["mode"] == "reject_save" and by_file[rel]["target_count"] == 0, f"03: {rel} 应阻止保存且无目标")
    check("tag=主力线路, tag=备用线路" in (FIXTURES / "templates/qx/reject-duplicate-key.conf").read_text(encoding="utf-8"), "03: QX 重复键样例内容不符")
    # QX 注释行与 filter_remote 不应成为目标；除标准 204 检测地址外，模板中所有 URL 主机均为虚构
    for entry in index["templates"]:
        text = (FIXTURES / entry["file"]).read_text(encoding="utf-8")
        if entry["format"] == "qx":
            check(
                "server_check_url = http://www.gstatic.com/generate_204" in text,
                f"03: {entry['file']} 缺少合法的 QX server_check_url",
            )
            sections = re.findall(r"(?m)^\[([^\]]+)\]$", text)
            for section in QX_REQUIRED_SECTIONS:
                check(section in sections, f"03: {entry['file']} 缺少 QX 模块 [{section}]")
            dns_match = re.search(r"(?ms)^\[dns\]\n(.*?)(?=^\[|\Z)", text)
            dns_lines = [
                line.strip()
                for line in (dns_match.group(1).splitlines() if dns_match else [])
                if line.strip() and not line.strip().startswith((";", "#"))
            ]
            check("no-ipv6" in dns_lines, f"03: {entry['file']} [dns] 缺少 no-ipv6")
            check("no-system" in dns_lines, f"03: {entry['file']} [dns] 缺少 no-system")
            check(
                any(line.startswith("server=") for line in dns_lines),
                f"03: {entry['file']} [dns] 缺少 server=",
            )
            check(
                re.search(r"(?m)^final,\s*ProxyHub$", text) is not None,
                f"03: {entry['file']} [filter_local] 缺少 final, ProxyHub",
            )
            in_policy = False
            for line in text.splitlines():
                stripped = line.strip()
                if stripped.startswith("[") and stripped.endswith("]"):
                    in_policy = stripped.lower() == "[policy]"
                    continue
                if not in_policy or not stripped or stripped.startswith((";", "#")):
                    continue
                check(
                    re.match(r"^[^\s=]+=\S", stripped) is not None,
                    f"03: {entry['file']} [policy] 行等号两侧不能有空格",
                )
                if stripped.startswith("static="):
                    check(
                        re.match(r"^static=[^,\s]+,\s*\S+", stripped) is not None,
                        f"03: {entry['file']} [policy] static 行应为 static=策略名, 成员",
                    )
                    check(
                        "resource-tag-regex" not in stripped and "server-tag-regex" not in stripped,
                        f"03: {entry['file']} [policy] static 不应使用正则匹配字段",
                    )
            policy_names = set(re.findall(r"(?m)^static=([^,\s]+)", text))
            for forced in re.findall(r"force-policy=([^,\s]+)", text):
                check(
                    forced in policy_names or forced in {"direct", "reject", "proxy"},
                    f"03: {entry['file']} force-policy 引用了未定义策略 {forced}",
                )
            check("update-interval=-1" not in text, f"03: {entry['file']} 不应使用 update-interval=-1")
        for url in re.findall(r"https?://[^\s,\"'`]+", text):
            host = urlsplit(url).hostname or ""
            check(
                host.endswith(".invalid")
                or host == "example.com"
                or url == "http://www.gstatic.com/generate_204",
                f"03: {entry['file']} 出现非虚构外部主机 {host}",
            )


def validate_pages() -> None:
    matrix = load_json("datasets/gemini-verdict-matrix.json")
    pages = matrix["pages"]
    check(len(pages) == 14, "02: 页面矩阵应有 14 项")
    seen_files = set()
    verdicts = {}
    for item in pages:
        page_file = FIXTURES / item["page_file"]
        check(page_file.is_file(), f"02: 页面不存在 {item['page_file']}")
        text = page_file.read_text(encoding="utf-8")
        seen_files.add(item["page_file"])
        # 离线自包含：不得有外部资源引用、外链或网络 API 调用
        check(not re.search(r"https?://", text), f"02: {item['page_file']} 含外部 URL")
        check(not re.search(r"<(img|script|link|iframe)[^>]+\b(src|href)\s*=", text, re.I), f"02: {item['page_file']} 引用外部资源")
        check(not re.search(r"\b(fetch|XMLHttpRequest|WebSocket|sendBeacon)\s*\(", text), f"02: {item['page_file']} 含网络调用")
        check(not re.search(r"<form\b", text, re.I), f"02: {item['page_file']} 含可提交表单")
        verdict = item["expected"]["verdict"]
        verdicts[verdict] = verdicts.get(verdict, 0) + 1
        if verdict == "accessible":
            check('contenteditable="true"' in text and 'role="textbox"' in text, f"02: {item['case_id']} 缺少可编辑输入框")
            check("window.__proxyhubEvents" in text and "enterPressed" in text and "sendClicked" in text, f"02: {item['case_id']} 缺少交互事件记录")
            check("event.preventDefault()" in text, f"02: {item['case_id']} 未阻止回车/发送默认行为")
        if item["case_id"] in {"restricted", "restricted-occluded-input"}:
            check("isn't available in your country" in text, f"02: {item['case_id']} 缺少明确受限文案")
            check('role="textbox"' not in text or item["case_id"] == "restricted-occluded-input", f"02: {item['case_id']} 受限页不应提供可用输入框")
            check("window.__proxyhubEvents" not in text, f"02: {item['case_id']} 不应记录可用交互")
        if item["case_id"] == "restricted-occluded-input":
            check('role="textbox"' in text and "inert" in text and "blocker" in text, "02: 被遮挡输入框样例结构不符")
        if item["case_id"] == "captcha":
            check("Verify you are human" in text, "02: 验证码样例文案不符")
        if item["case_id"] == "login-wall":
            check("Sign in to continue" in text and 'role="textbox"' not in text, "02: 登录拦截样例结构不符")
        if item["case_id"] == "blank":
            check("<body>" in text and bool(re.search(r"<body>\s*<!--.*?-->\s*</body>", text, re.S)), "02: 空白页应为空 body")
        if item["case_id"] == "static-title-only":
            check("Google Gemini" in text and 'role="textbox"' not in text, "02: 静态标题样例结构不符")
        if item["case_id"] == "http200-unrendered":
            check("<template" in text and 'contenteditable="true"' in text and 'role="textbox"' in text, "02: 未渲染样例应含 template 中的输入框源码")
            check("dataset.renderState = 'not-rendered'" in text, "02: 未渲染样例状态标记缺失")
        if item["case_id"] == "unknown-page":
            check("Google Gemini" not in text and 'role="textbox"' not in text, "02: 无法判明页面不应含 Gemini 界面")
    check("pages/accessible-region-kr.html" in seen_files, "02: 缺少地区不同样例")
    check("pages/accessible-no-region.html" in seen_files, "02: 缺少无地区样例")
    check("pages/accessible-flags-false.html" in seen_files, "02: 缺少功能标记为假样例")
    check("pages/accessible-flags-missing.html" in seen_files, "02: 缺少功能标记缺失样例")
    check(verdicts.get("accessible") == 5, "02: 可访问页面样例数不是 5")
    check(verdicts.get("restricted") == 2, "02: 明确受限页面样例数不是 2")
    check(verdicts.get("unknown") == 7, "02: 暂时无法确认页面样例数不是 7")
    timeout_entry = next(x for x in pages if x["case_id"] == "timeout")
    check(timeout_entry.get("mock_delay_ms", 0) > 30000, "02: 超时样例应超过 30 秒")
    # 登录入口可用性：accessible 页面含正常 Sign in 入口
    check('id="sign-in"' in (FIXTURES / "pages/accessible.html").read_text(encoding="utf-8"), "02: 正常页面应含登录入口")


def validate_misc() -> None:
    for rel in (
        "datasets/boundary-inputs.json",
        "datasets/ui-states.json",
        "datasets/scale-13.json",
        "datasets/gemini-verdict-matrix.json",
        "datasets/latency-prefilter.json",
    ):
        data = load_json(rel)
        check(data.get("schema_version") == 1, f"{rel}: schema_version 不符")
    prefilter = load_json("datasets/latency-prefilter.json")
    threshold = prefilter["threshold_ms"]
    rows = prefilter["candidates"]
    stats = prefilter["expected_stats"]
    check(threshold == 1000, "延迟预筛 fixture 默认阈值不符")
    check({threshold, threshold + 1} <= {row["delay_ms"] for row in rows}, "延迟预筛 fixture 缺少阈值边界")
    for row in rows:
        ms = row["delay_ms"]
        outcome = "latency_failed" if ms is None else "latency_over_threshold" if ms > threshold else "published"
        check(row["outcome"] == outcome, "延迟预筛 fixture 候选结果不符")
    check(stats == {
        "checkedCount": len(rows),
        "webAccessibleCount": sum(row["outcome"] == "published" for row in rows),
        "webRestrictedCount": 0,
        "webUnknownCount": 0,
        "latencyOverThresholdCount": sum(row["outcome"] == "latency_over_threshold" for row in rows),
        "latencyFailedCount": sum(row["outcome"] == "latency_failed" for row in rows),
    }, "延迟预筛 fixture 统计不符")
    scale = load_json("datasets/scale-13.json")
    check(scale["scales"]["2000-candidates"]["expected_counts"]["checked"] == 2000, "13: 2,000 规模预期缺失")
    check(scale["scales"]["2000-candidates"]["expected_counts"]["ranked_exits"] == 1200, "13: 2,000 规模排名预期不符")
    check(scale["scales"]["2000-candidates"]["expected_counts"]["selected_limit_5"] == 20, "13: 2,000 规模上限 5 预期不符")
    check("abnormal-compression" in {x["id"] for x in scale["fault_scenarios"]}, "13: 缺少异常压缩场景")

    mock = load_json("mock/scenarios.json")
    for name, route in mock["source_routes"].items():
        if route.get("body_fixture"):
            check((FIXTURES / route["body_fixture"]).is_file(), f"mock: 来源路由 {name} 响应体不存在")
    for name, route in mock["page_routes"].items():
        check((FIXTURES / route["body_fixture"]).is_file(), f"mock: 页面路由 {name} 响应体不存在")

    # 虚构凭据与保留地址检查（节点数据集）
    for rel in (
        "datasets/ranking-8c7e.json",
        "datasets/zero-pass-restricted-pair.json",
        "datasets/tie-same-name.json",
        "datasets/sketch-round.json",
        "datasets/source-200.json",
        "datasets/source-200-v2.json",
        "datasets/long-ipv6.json",
        "datasets/multi-source-update.json",
        "datasets/publish-consistency.json",
    ):
        data = load_json(rel)
        nodes: list[dict] = []
        if "nodes" in data:
            nodes.extend(data["nodes"])
        for key in ("v1", "v2"):
            if key in data and "nodes" in data[key]:
                nodes.extend(data[key]["nodes"])
        if "profiles" in data:
            for p in data["profiles"].values():
                nodes.extend(p.get("nodes", []))
        if "old_ranking" in data:
            nodes.extend(data["old_ranking"]["nodes"])
        if "cache_reprobe_example" in data:
            nodes.extend(data["cache_reprobe_example"].get("nodes", []))
        for n in nodes:
            for field in ("exit_ip", "exit_ip_before", "exit_ip_after"):
                value = n.get(field)
                if value:
                    check(is_allowed_exit_ip(value), f"{rel}: {n.get('node_id')} 的 {field} 非保留地址: {value}")
            password = n.get("password", "")
            check("fixture" in password and "not-real" in password, f"{rel}: {n.get('node_id')} 密码不是虚构占位值")
            host = n.get("server", "")
            check(host.endswith(".proxyhub-fixture.invalid"), f"{rel}: {n.get('node_id')} 服务器域名非 .invalid: {host}")

    # 所有 YAML 订阅解析与服务器域名/凭据虚构检查
    for path in sorted((FIXTURES / "sources/subscriptions").glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        check(isinstance(data, dict) and isinstance(data.get("proxies"), list), f"{path.name}: 根结构应为 proxies 列表")
        for proxy in data.get("proxies", []):
            check(proxy.get("server", "").endswith(".proxyhub-fixture.invalid"), f"{path.name}: 非虚构服务器域名 {proxy.get('server')}")
            for key in ("password", "private-key", "public-key", "uuid"):
                if key in proxy:
                    value = str(proxy[key])
                    check("fixture" in value or value.startswith("00000000-0000-4000-8000-"), f"{path.name}: {key} 不是虚构值")
            check("name" in proxy and "type" in proxy, f"{path.name}: 代理缺少 name/type")
    # 损坏/不完整/空响应
    empty = load_yaml("sources/responses/empty.yaml")
    check(empty == {"proxies": []}, "empty.yaml 应为 proxies: []")
    corrupt_failed = False
    try:
        yaml.safe_load((FIXTURES / "sources/responses/corrupt.yaml").read_text(encoding="utf-8"))
    except yaml.YAMLError:
        corrupt_failed = True
    check(corrupt_failed, "corrupt.yaml 应解析失败")
    incomplete = load_yaml("sources/responses/incomplete.yaml")
    check(len(incomplete["proxies"]) == 2 and "server" not in incomplete["proxies"][1], "incomplete.yaml 应缺少必填 server")
    check("订阅链接已过期" in (FIXTURES / "sources/responses/expired-403.html").read_text(encoding="utf-8"), "expired-403.html 缺少过期提示")
    check((FIXTURES / "sources/responses/bad-gzip.bin").read_bytes()[:2] == b"\x1f\x8b", "bad-gzip.bin 应以 gzip 魔数开头")


def validate_acceptance_docs() -> None:
    cases = load_json("acceptance/cases.json")
    groups = cases["groups"]
    check(len(groups) == 13, "acceptance: 应有 13 组")
    check([g["id"] for g in groups] == [f"{i:02d}" for i in range(1, 14)], "acceptance: 组编号应为 01–13")
    for g in groups:
        check(g["status"] == "pending", f"acceptance: 第 {g['id']} 组状态应为 pending（未实测）")
        check(bool(g.get("verification_environment", {}).get("classification")), f"acceptance: 第 {g['id']} 组缺少环境分类")
        check(len(g.get("inputs", [])) > 0, f"acceptance: 第 {g['id']} 组缺少输入")
        check(len(g.get("cases", [])) > 0, f"acceptance: 第 {g['id']} 组缺少用例")
        check(len(g.get("evidence_requirements", [])) > 0, f"acceptance: 第 {g['id']} 组缺少证据要求")
        for case in g["cases"]:
            check(case.get("id") and case.get("name"), f"acceptance: 第 {g['id']} 组用例缺少 id/name")
            check(len(case.get("input", "")) > 0 and len(case.get("expected", [])) > 0, f"acceptance: 用例 {case.get('id')} 缺少输入或预期")
            check(len(case.get("evidence", [])) > 0, f"acceptance: 用例 {case.get('id')} 缺少证据要求")
            check(case["name"] and case["input"] and case["expected"], f"acceptance: 用例 {case.get('id')} 内容为空")
        envs = g["verification_environment"]["classification"]
        check(all(e in {"offline_fixture", "mock_service", "real_line", "device"} for e in envs), f"acceptance: 第 {g['id']} 组环境分类非法")
    case_ids = [c["id"] for g in groups for c in g["cases"]]
    check(len(case_ids) == len(set(case_ids)), "acceptance: 用例 ID 重复")
    for rel in ("acceptance/results-table.md", "acceptance/environments.md", "acceptance/record-template.md", "README.md", "pages/README.md", "mock/README.md"):
        check((FIXTURES / rel).is_file() and (FIXTURES / rel).stat().st_size > 200, f"acceptance: 缺少文档 {rel}")
    results = (FIXTURES / "acceptance/results-table.md").read_text(encoding="utf-8")
    for must in ("246", "154", "58", "4/18/28", "8→7", "待测"):
        check(must in results, f"results-table: 缺少关键对照 {must}")
    env_doc = (FIXTURES / "acceptance/environments.md").read_text(encoding="utf-8")
    for must in ("离线样例", "模拟服务", "真实线路", "设备"):
        check(must in env_doc, f"environments: 缺少分类 {must}")
    record = (FIXTURES / "acceptance/record-template.md").read_text(encoding="utf-8")
    for i in range(1, 14):
        check(f"第 {i:02d} 组" in record, f"record-template: 缺少第 {i:02d} 组")


def validate_scale(with_scale: bool) -> None:
    if not with_scale:
        return
    with tempfile.TemporaryDirectory(prefix="proxyhub-ph02-scale-") as tmp:
        out = Path(tmp)
        subprocess.run(
            [sys.executable, str(FIXTURES / "tools/build_fixtures.py"), "--scale-out", str(out)],
            check=True,
            capture_output=True,
            text=True,
        )
        dataset = json.loads((out / "scale-2000.dataset.json").read_text(encoding="utf-8"))
        s = dataset["expected_round"]["summary"]
        check(s["checked"] == 2000, "13 生成器: 节点数不是 2000")
        check(s["accessible"] == 1400, "13 生成器: accessible 不是 1400")
        check(s["restricted"] == 400, "13 生成器: restricted 不是 400")
        check(s["unknown"] == 200, "13 生成器: unknown 不是 200")
        check(s["accessible_breakdown"]["duplicate_exit"] == 100, "13 生成器: 重复出口不是 100")
        check(s["accessible_breakdown"]["delay_failed"] == 100, "13 生成器: 延迟失败不是 100")
        check(s["ranked_exits"] == 1200, "13 生成器: 排名出口不是 1200")
        check(dataset["expected_round"]["at_limits"]["5"]["selected_count"] == 20, "13 生成器: 上限 5 不是 20")
        check(dataset["expected_round"]["at_limits"]["10"]["selected_count"] == 40, "13 生成器: 上限 10 不是 40")
        proxies = yaml.safe_load((out / "scale-2000.yaml").read_text(encoding="utf-8"))["proxies"]
        check(len(proxies) == 2000, "13 生成器: YAML 不是 2000 条")
        rows = json.loads((out / "scale-10000.rows.json").read_text(encoding="utf-8"))
        check(len(rows) == 10000, "13 生成器: 行数不是 10000")
        check(rows[0]["row"] == 1 and rows[-1]["row"] == 10000, "13 生成器: 行号不连续")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--with-scale", action="store_true", help="额外验证大规模合成数据生成器")
    args = parser.parse_args()
    validate_manifest()
    validate_ranking_01()
    validate_sketch()
    validate_source_200()
    validate_update_multi()
    validate_publish()
    validate_long_ipv6_and_protocol()
    validate_templates()
    validate_pages()
    validate_misc()
    validate_acceptance_docs()
    validate_scale(args.with_scale)
    if ERRORS:
        print(f"校验失败：{len(ERRORS)} 项错误（共 {CHECKS} 项检查）", file=sys.stderr)
        for error in ERRORS:
            print(f"  - {error}", file=sys.stderr)
        return 1
    print(f"校验通过：{CHECKS} 项检查全部通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
