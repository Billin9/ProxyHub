#!/usr/bin/env python3
"""受控上游代理（隔离验证用，不用于生产）。

每个容器代表一个候选节点出口：接收 Mihomo HTTP 入站经上游节点转发的请求
（HTTP 绝对 URI 或 CONNECT 隧道），转发到目标 stub 并在响应前注入固定延迟。
同时监听 IPv4 与 IPv6，便于验证双栈实际连接地址。所有请求写入 JSONL 日志。
"""
from __future__ import annotations

import asyncio
import json
import os
import socket
import sys
import time
import urllib.parse

NODE_ID = os.environ.get("NODE_ID", "unknown")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "3128"))
BASE_DELAY_MS = int(os.environ.get("BASE_DELAY_MS", "0"))
LOG_PATH = os.environ.get("LOG_PATH", f"/logs/up-{NODE_ID}.jsonl")
LISTEN_IPV6 = os.environ.get("LISTEN_IPV6", "1") == "1"
os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)


def now_ms() -> int:
    return int(time.time() * 1000)


def log_event(event: dict) -> None:
    event["ts_ms"] = now_ms()
    event["node"] = NODE_ID
    with open(LOG_PATH, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(event, ensure_ascii=False) + "\n")


async def read_head(reader: asyncio.StreamReader):
    try:
        raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=30)
    except Exception:
        return None
    head, _, rest = raw.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    request_line = lines[0].decode("latin-1", "replace") if lines else ""
    headers: list[tuple[str, str]] = []
    for line in lines[1:]:
        if b":" in line:
            key, value = line.split(b":", 1)
            headers.append((key.decode("latin-1").strip(), value.decode("latin-1").strip()))
    return request_line, headers, rest


def header_value(headers: list[tuple[str, str]], name: str) -> str | None:
    for key, value in headers:
        if key.lower() == name.lower():
            return value
    return None


async def read_body(reader: asyncio.StreamReader, headers, rest: bytes) -> bytes:
    length_text = header_value(headers, "content-length")
    if not length_text:
        return rest
    try:
        length = int(length_text)
    except ValueError:
        return rest
    body = rest
    if len(body) < length:
        try:
            body += await asyncio.wait_for(reader.readexactly(length - len(body)), timeout=30)
        except Exception:
            pass
    return body[:length]


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    peer = writer.get_extra_info("peername")
    client_ip = peer[0] if peer else "?"
    client_port = peer[1] if peer and len(peer) > 1 else 0
    try:
        parsed = await read_head(reader)
        if parsed is None:
            return
        request_line, headers, rest = parsed
        parts = request_line.split(" ")
        if len(parts) < 2:
            return
        method, target = parts[0], parts[1]
        if method.upper() == "CONNECT":
            await handle_connect(reader, writer, client_ip, client_port, target)
            return
        await handle_http(reader, writer, client_ip, client_port, method, target, headers, rest)
    except Exception:
        pass
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def handle_http(
    reader, writer, client_ip, client_port, method, target, headers, rest
) -> None:
    if target.startswith("http://") or target.startswith("https://"):
        parsed_url = urllib.parse.urlsplit(target)
        host = parsed_url.hostname
        port = parsed_url.port or (443 if parsed_url.scheme == "https" else 80)
        path = parsed_url.path or "/"
        if parsed_url.query:
            path += "?" + parsed_url.query
        log_url = target
        query = parsed_url.query
    else:
        host_header = header_value(headers, "host") or ""
        if ":" in host_header:
            host, port_text = host_header.rsplit(":", 1)
            port = int(port_text)
        else:
            host, port = host_header, 80
        path = target
        log_url = f"http://{host_header}{target}"
        query = urllib.parse.urlsplit(target).query
    if not host:
        writer.write(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        await writer.drain()
        return
    body = await read_body(reader, headers, rest)
    try:
        parsed_qs = urllib.parse.parse_qs(query, keep_blank_values=True)
    except Exception:
        parsed_qs = {}
    probe_id = header_value(headers, "x-probe-id") or (parsed_qs.get("probe_id") or [None])[0]
    log_event(
        {
            "event": "upstream_request",
            "client_ip": client_ip,
            "client_port": client_port,
            "method": method,
            "target": log_url,
            "path": path.split("?")[0],
            "probe_id": probe_id,
        }
    )

    if BASE_DELAY_MS > 0:
        await asyncio.sleep(BASE_DELAY_MS / 1000.0)

    try:
        up_reader, up_writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=10
        )
    except Exception as exc:
        payload = f"upstream connect failed: {exc}".encode()
        writer.write(
            b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n"
            + f"Content-Length: {len(payload)}\r\n\r\n".encode()
            + payload
        )
        await writer.drain()
        return

    try:
        header_lines = [f"{method} {path} HTTP/1.1", f"Host: {host}:{port}"]
        for key, value in headers:
            lower = key.lower()
            if lower in ("proxy-connection", "connection", "host", "content-length"):
                continue
            header_lines.append(f"{key}: {value}")
        header_lines.append("Connection: close")
        if body:
            header_lines.append(f"Content-Length: {len(body)}")
        request_bytes = ("\r\n".join(header_lines) + "\r\n\r\n").encode("latin-1") + body
        up_writer.write(request_bytes)
        await up_writer.drain()

        raw = await asyncio.wait_for(up_reader.read(), timeout=20)
        if not raw:
            raw = b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        writer.write(raw)
        await writer.drain()
    except Exception:
        try:
            writer.write(
                b"HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            )
            await writer.drain()
        except Exception:
            pass
    finally:
        try:
            up_writer.close()
            await up_writer.wait_closed()
        except Exception:
            pass


async def handle_connect(reader, writer, client_ip, client_port, authority: str) -> None:
    host = authority
    port = 443
    if authority.startswith("["):
        end = authority.find("]")
        host = authority[1:end]
        port = int(authority[end + 2 :]) if len(authority) > end + 2 else 443
    elif ":" in authority:
        host, port_text = authority.rsplit(":", 1)
        port = int(port_text)
    log_event(
        {
            "event": "upstream_connect",
            "client_ip": client_ip,
            "client_port": client_port,
            "target": authority,
        }
    )
    if BASE_DELAY_MS > 0:
        await asyncio.sleep(BASE_DELAY_MS / 1000.0)
    try:
        up_reader, up_writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=10
        )
    except Exception:
        writer.write(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        await writer.drain()
        return
    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
    await writer.drain()

    async def pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter, sniff=None) -> None:
        try:
            while True:
                data = await src.read(65536)
                if not data:
                    break
                if sniff is not None:
                    sniff(data)
                dst.write(data)
                await dst.drain()
        except Exception:
            pass
        finally:
            try:
                dst.write_eof()
            except Exception:
                pass

    sniff_state = {"buffer": b"", "done": False}

    def sniff_client(data: bytes) -> None:
        if sniff_state["done"]:
            return
        sniff_state["buffer"] += data
        if len(sniff_state["buffer"]) > 16384:
            sniff_state["buffer"] = sniff_state["buffer"][:16384]
        if b"\r\n\r\n" not in sniff_state["buffer"]:
            return
        sniff_state["done"] = True
        head = sniff_state["buffer"].split(b"\r\n\r\n", 1)[0]
        lines = head.split(b"\r\n")
        first = lines[0].decode("latin-1", "replace").split(" ")
        if len(first) < 3 or not first[2].startswith("HTTP/"):
            return
        method, target = first[0], first[1]
        headers = {}
        for line in lines[1:]:
            if b":" in line:
                key, value = line.split(b":", 1)
                headers[key.decode("latin-1").strip().lower()] = value.decode("latin-1").strip()
        query = urllib.parse.urlsplit(target).query
        try:
            parsed_qs = urllib.parse.parse_qs(query, keep_blank_values=True)
        except Exception:
            parsed_qs = {}
        probe_id = headers.get("x-probe-id") or (parsed_qs.get("probe_id") or [None])[0]
        log_event(
            {
                "event": "upstream_request",
                "client_ip": client_ip,
                "client_port": client_port,
                "method": method,
                "target": authority,
                "path": urllib.parse.urlsplit(target).path or "/",
                "probe_id": probe_id,
            }
        )

    try:
        await asyncio.gather(
            pipe(reader, up_writer, sniff_client), pipe(up_reader, writer)
        )
    finally:
        for stream_writer in (up_writer, writer):
            try:
                stream_writer.close()
            except Exception:
                pass


async def main() -> None:
    servers = []
    server4 = await asyncio.start_server(handle_client, host="0.0.0.0", port=LISTEN_PORT)
    servers.append(server4)
    if LISTEN_IPV6:
        try:
            sock6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            sock6.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            sock6.bind(("::", LISTEN_PORT))
            sock6.listen(128)
            server6 = await asyncio.start_server(handle_client, sock=sock6)
            servers.append(server6)
        except Exception as exc:
            print(f"IPv6 listen failed: {exc}", file=sys.stderr, flush=True)
    print(f"upstream {NODE_ID} listening on :{LISTEN_PORT} delay={BASE_DELAY_MS}ms", flush=True)
    await asyncio.gather(*(server.serve_forever() for server in servers))


if __name__ == "__main__":
    asyncio.run(main())
