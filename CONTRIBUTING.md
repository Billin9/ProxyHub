# 参与 ProxyHub

欢迎通过 [Issues](https://github.com/Billin9/ProxyHub/issues) 反馈问题或建议。请先查阅 [README](README.md)、[部署与恢复](delivery/deployment-and-recovery.md) 和已有讨论。涉及漏洞请按[安全政策](SECURITY.md)私下报告。

请使用合成数据。提交、Issue、PR、日志和截图中都不要包含真实订阅链接、节点、服务器 IP、密码、Cookie、令牌、密钥、二维码、数据卷或备份。示例见[脱敏说明](delivery/sanitized-examples.md)。

## 本地开发

使用 Node.js ≥ 24、pnpm 10.32.1，在仓库根目录执行下列命令。Linux 上安装浏览器系统依赖可能需要额外权限。

```sh
pnpm install --frozen-lockfile
pnpm --filter @proxyhub/web exec playwright install --with-deps chromium
pnpm build
```

本地启动见 [README](README.md#本地开发)。界面演示可使用 [mock 模式](apps/web/README.md)。真实探测还需要 Mihomo 和匹配的无头 Chromium，详见 [Docker 说明](docker/README.md)。

## 提交变更

1. 从最新 `master` 创建短期分支。较大改动建议先通过 Issue 讨论范围。
2. 每个 PR 聚焦一个问题。修复缺陷时补充能复现问题的回归用例，行为或配置变化时同步更新文档和示例。
3. 按影响范围执行下列检查。新文件纳入 Git 跟踪后再运行公开内容检查，并人工检查截图和二进制文件。
4. 使用 Conventional Commits（如 `fix: 修复订阅缓存回退`），向 `master` 提交 PR，说明改动、验证结果和未验证项。

| 场景 | 命令 |
| --- | --- |
| 筛选、模板和导入核心测试 | `pnpm test:core` |
| 构建和测试 | `pnpm test` |
| 类型检查及上述构建和测试 | `pnpm check` |
| 公开内容和许可一致性 | `pnpm check:public` |
| 脱敏样例校验（需要 uv） | `uv run fixtures/tools/validate_fixtures.py` |
| 浏览器端到端测试 | `pnpm --filter @proxyhub/web run test:e2e` |
