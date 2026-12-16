#!/usr/bin/env python3
"""容器内无头 Chromium 可用性检查（仅访问本地内存内容，不访问网络）。"""
from __future__ import annotations

import json
import time


def main() -> None:
    from playwright.sync_api import sync_playwright

    started = time.monotonic()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = browser.new_context(viewport={"width": 800, "height": 600})
        page = context.new_page()
        page.set_content(
            "<!doctype html><title>ProxyHub PH27 Browser Check</title>"
            "<div id=\"editor\" contenteditable=\"true\" style=\"width:240px;height:40px\"></div>"
        )
        editor = page.locator("#editor")
        editor.click()
        page.keyboard.type("ProxyHub check 123")
        typed = editor.evaluate("el => el.textContent || ''")
        page.keyboard.press("Control+A")
        page.keyboard.press("Backspace")
        cleared = editor.evaluate("el => el.textContent || ''")
        if cleared.strip() != "":
            page.keyboard.press("Meta+A")
            page.keyboard.press("Backspace")
            cleared = editor.evaluate("el => el.textContent || ''")
        version = browser.version
        browser.close()
    print(
        json.dumps(
            {
                "ok": typed == "ProxyHub check 123" and cleared.strip() == "",
                "browserVersion": version,
                "durationMs": round((time.monotonic() - started) * 1000, 1),
                "typedOk": typed == "ProxyHub check 123",
                "clearedOk": cleared.strip() == "",
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
