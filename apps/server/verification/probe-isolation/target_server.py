#!/usr/bin/env python3
"""受控目标站点（隔离验证用，不是真实 Gemini）。

提供：
- /stub/ip      返回真实对端 IP 与 probe_id（模拟出口查询接口）
- /stub/gemini  按对端 IP 返回模拟可访问/受限页面（明确带 SIMULATED 标记）
- /stub/delay   延迟测量目标
所有请求写入 JSONL 真值日志，记录 probe_id、对端 IP、路径、查询与到达时间。
支持查询参数 __sim_reply_delay_ms 注入响应延迟，用于迟到响应测试。
"""
from __future__ import annotations

import asyncio
import json
import os
import time
import urllib.parse

LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "8080"))
LOG_PATH = os.environ.get("LOG_PATH", "/logs/target.jsonl")
RESTRICTED_IPS = {
    item.strip()
    for item in os.environ.get("RESTRICTED_IPS", "172.31.240.22").split(",")
    if item.strip()
}
os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)


def now_ms() -> int:
    return int(time.time() * 1000)


def log_event(event: dict) -> None:
    event["ts_ms"] = now_ms()
    with open(LOG_PATH, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(event, ensure_ascii=False) + "\n")


def build_response(status: str, content_type: str, body: bytes, keep_alive: bool, head_only: bool) -> bytes:
    head = (
        f"HTTP/1.1 {status}\r\n"
        f"Content-Type: {content_type}\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Cache-Control: no-store\r\n"
        f"Connection: {'keep-alive' if keep_alive else 'close'}\r\n\r\n"
    ).encode("latin-1")
    return head + (b"" if head_only else body)


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    peer = writer.get_extra_info("peername")
    peer_ip = peer[0] if peer else "?"
    try:
        while True:
            try:
                raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=30)
            except Exception:
                break
            head, _, rest = raw.partition(b"\r\n\r\n")
            lines = head.split(b"\r\n")
            if not lines:
                break
            request_line = lines[0].decode("latin-1", "replace")
            headers: dict[str, str] = {}
            for line in lines[1:]:
                if b":" in line:
                    key, value = line.split(b":", 1)
                    headers[key.decode("latin-1").strip().lower()] = value.decode("latin-1").strip()
            parts = request_line.split(" ")
            if len(parts) < 2:
                break
            method = parts[0]
            target = parts[1]
            parsed = urllib.parse.urlsplit(target)
            path = parsed.path
            query = parsed.query
            qs = urllib.parse.parse_qs(query, keep_blank_values=True)
            probe_id = headers.get("x-probe-id") or (qs.get("probe_id") or [None])[0]
            content_length = int(headers.get("content-length", "0") or "0")
            body = rest
            if content_length > len(body):
                try:
                    body += await asyncio.wait_for(
                        reader.readexactly(content_length - len(body)), timeout=30
                    )
                except Exception:
                    break
            connection_header = (headers.get("connection") or "").lower()
            keep_alive = "keep-alive" in connection_header and "close" not in connection_header
            log_event(
                {
                    "event": "target_request",
                    "peer_ip": peer_ip,
                    "method": method,
                    "path": path,
                    "query": query,
                    "probe_id": probe_id,
                    "keep_alive": keep_alive,
                }
            )
            delay_ms = 0
            try:
                delay_ms = int((qs.get("__sim_reply_delay_ms") or ["0"])[0])
            except ValueError:
                delay_ms = 0
            if delay_ms > 0:
                await asyncio.sleep(min(delay_ms, 10_000) / 1000.0)

            head_only = method.upper() == "HEAD"
            if path == "/stub/ip":
                payload = json.dumps(
                    {
                        "simulated": True,
                        "exit_ip": peer_ip,
                        "probe_id": probe_id,
                        "server": "ph11-target-stub",
                        "ts_ms": now_ms(),
                    },
                    ensure_ascii=False,
                ).encode("utf-8")
                response = build_response("200 OK", "application/json; charset=utf-8", payload, keep_alive, head_only)
            elif path == "/stub/gemini":
                restricted = peer_ip in RESTRICTED_IPS
                if restricted:
                    html = (
                        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
                        "<title>Gemini - SIMULATED RESTRICTED</title></head>"
                        "<body><main><h1>Gemini isn't available in your country</h1>"
                        "<p>SIMULATED_RESTRICTED</p></main></body></html>"
                    )
                else:
                    html = (
                        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
                        "<title>Google Gemini - SIMULATED ACCESSIBLE</title></head>"
                        "<body><main><h1>Google Gemini</h1>"
                        "<div class='ql-editor' contenteditable='true' role='textbox'></div>"
                        "<p>SIMULATED_ACCESSIBLE</p></main></body></html>"
                    )
                response = build_response(
                    "200 OK", "text/html; charset=utf-8", html.encode("utf-8"), keep_alive, head_only
                )
            elif path == "/stub/delay":
                payload = json.dumps(
                    {"simulated": True, "exit_ip": peer_ip, "probe_id": probe_id},
                    ensure_ascii=False,
                ).encode("utf-8")
                response = build_response("200 OK", "application/json; charset=utf-8", payload, keep_alive, head_only)
            else:
                response = build_response("404 Not Found", "text/plain; charset=utf-8", b"not found", keep_alive, head_only)
            writer.write(response)
            await writer.drain()
            if not keep_alive:
                break
    except Exception:
        pass
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def main() -> None:
    server = await asyncio.start_server(handle_client, host="0.0.0.0", port=LISTEN_PORT)
    print(f"target listening on :{LISTEN_PORT} restricted={sorted(RESTRICTED_IPS)}", flush=True)
    await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
