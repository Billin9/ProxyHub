# PH29 干净环境 Docker 生命周期复验

本目录提供 PH29 交付核对所需的**干净环境 Docker 复验**脚本与脱敏记录，覆盖任务卡第 2 项：

- 从全新命名卷/网络/容器启动单容器应用镜像，核对健康检查、数据卷挂载与自动建库、端口暴露面、非 root 用户；
- 使用测试 CA 严格校验 HTTPS 反向代理访问基址（该复验路径仍受支持；2026-12-18 起默认部署为 HTTP，可选内置 HTTPS），核对跨站管理写入拒绝（403 `CSRF_REJECTED`）；
- 通过宿主机 `docker/admin-password.sh init` 初始化管理员密码并核对会话 Cookie 属性；
- 经受控 HTTPS 订阅源导入两份订阅、完成全量检测与首版发布、签发快捷订阅地址并核对内容与禁缓存响应；
- 同容器重启与原数据卷重建容器：核对密码、会话、来源缓存、发布结果与既有地址保持可用（不隔离、不换发）；
- 复制备份数据卷并模拟当前实例改密/撤销/新建后，分别验证两条旧备份恢复路径：
  1. 按宿主机可信状态记录还原权限（旧备份密码、旧会话与已撤销地址不得复活；可信有效地址恢复）；
  2. 无法核实时宿主机确认换发（重设密码、清除会话、旧地址全部失效、仍有资格的资源换发新地址、原始清单与发布结果保留）；
- 两条恢复路径均核对隔离期间全部 HTTP 请求 503 `RECOVERY_ISOLATED`、禁缓存、不设 Cookie；核对恢复命令输出与容器日志不含密码/令牌/哈希。

## 证据分类

- **受控模拟环境**：复用 `../e2e/mock-network.mjs` 提供受控 HTTPS 反向代理/订阅源、受控 Shadowsocks 出口、模拟 Gemini 页面与 GeoIP；测试 CA 自签。
- **真实组件**：单容器镜像内的 Node.js 应用、Mihomo v1.19.34、Playwright 1.66.0 / Chrome Headless Shell、SQLite 数据卷、真实 HTTPS 代理链路、`docker/admin-password.sh` 与 `docker/recovery.sh`/`recovery-cli.js`。
- **不是**真实第三方代理线路、真实 Gemini 页面或真实设备验收；不用于生产部署（脚本使用测试专用环境变量）。

## 运行

前置：Docker CLI/引擎、`uv`、`openssl`、已安装 pnpm 依赖（构建镜像需要仓库源码；无需先手动 `pnpm build`，Docker 构建阶段会构建应用）。脚本从仓库根目录执行：

```sh
# 构建镜像（可加 --no-cache 复建）并运行全部检查，默认写入同目录 record.json
uv run apps/server/verification/delivery/run.py --no-cache

# 复用已有镜像，输出到临时文件
uv run apps/server/verification/delivery/run.py --no-build --image proxyhub/app:ph29-e2e --output /tmp/ph29.json
```

可选参数：`--platform linux/arm64|linux/amd64`、`--output <path>`、`--remove-image`。脚本结束后自动清理本次创建的容器、命名卷、网络与临时目录（含测试证书、备份归档与可信状态记录）；不触碰其他容器/镜像/数据卷。

## 文件

| 文件 | 说明 |
| --- | --- |
| `run.py` | 复验入口（PEP 723；仅标准库，复用 `../e2e/run.py` 的测试证书、HTTPS 客户端与受控网络辅助函数） |
| `record.json` | 本次实际运行生成的脱敏结构化记录（检查项 expected/actual、版本、输入摘要、恢复阶段可见状态） |
| `RECORD.md` | 实际执行命令、环境与结果摘要、覆盖项与未覆盖项 |
