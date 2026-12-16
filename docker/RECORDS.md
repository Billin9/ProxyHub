# PH03 单容器验证记录（arm64 / amd64 分项）

- 验证时间：2026-12-17 01:23（Asia/Shanghai，UTC 2026-12-16T17:23Z）
- 验证入口：`python3 docker/verify.py --platform linux/<arch> --output docker/records/linux-<arch>.json`
- 原始记录：`records/linux-arm64.json`、`records/linux-amd64.json`（由 `verify.py` 自动生成）
- 结论：**arm64 原生运行与 amd64 模拟运行均通过全部检查；真实 amd64 原生硬件运行待测。**

## 1. 验证环境

| 项目 | 值 |
| --- | --- |
| 宿主机 | macOS 27.0.1，Apple Silicon（arm64） |
| Docker 引擎 | OrbStack，Docker 29.8.2（client/server），引擎架构 `aarch64`，Linux 内核 `7.2.12-orbstack-00394-gbecdd6130068`，overlay2，cgroup v2 |
| 引擎资源 | 14 CPU，12015.2 MiB 内存 |
| 容器运行限制 | `--memory=1g --memory-swap=1g`（1024 MiB），`--security-opt no-new-privileges:true`，仅发布 `127.0.0.1::8080`，挂载报告目录 |
| 容器内系统 | Debian GNU/Linux 12 (bookworm)，Python 3.12.16，非 root 用户 `proxyhub`（uid/gid 10001），CapEff `0000000000000000`，NoNewPrivs=1，Seccomp=2 |

说明：宿主机 Docker 引擎运行在 OrbStack 的虚拟化 Linux 环境中，因此 arm64 记录是“原生指令集执行”，但不是裸机 Linux 主机；amd64 记录由 arm64 引擎模拟执行。

## 2. 分架构结果

| 项目 | linux/arm64 | linux/amd64 |
| --- | --- | --- |
| 运行模式 | `native`（原生运行，OrbStack Linux arm64 引擎） | `emulated`（模拟运行，arm64 引擎模拟 amd64） |
| 镜像架构 / 大小（未压缩） | arm64 / **676.4 MiB**（709,236,995 B） | amd64 / **655.5 MiB**（687,343,480 B） |
| 镜像层数 / 本地镜像 ID | 10 层 / `sha256:2df7a6b2dfa6bcb9d7108d7d001d04ae71f3dd8771490a6c1faa1e37fd43e4c6` | 10 层 / `sha256:6189bef870cf0176f7f38911dfa4c4ff56e6cdd2d8c34bb296a1717341675d00` |
| 镜像内浏览器包 | 仅 `chromium_headless_shell-1259`，301,856,177 B（287.9 MiB） | 仅 `chromium_headless_shell-1259`，303,480,206 B（289.4 MiB） |
| Mihomo | `Mihomo Meta v1.19.34 linux arm64 with go1.26.11`（API `v1.19.34`） | `Mihomo Meta v1.19.34 linux amd64 with go1.26.11`（API `v1.19.34`） |
| Playwright / Chromium | 1.66.0 / 160.0.8195.19（`chrome-headless-shell-linux-arm64/chrome-headless-shell`） | 1.66.0 / 160.0.8195.19（`chrome-headless-shell-linux64/chrome-headless-shell`） |
| 仅发布的端口 | 仅 `127.0.0.1:32773 -> 8080/tcp`（动态宿主端口） | 仅 `127.0.0.1:32774 -> 8080/tcp`（动态宿主端口） |
| 容器启动→就绪（宿主计时） | **2080.7 ms**（`docker run` 调用→就绪标记） | **4545.7 ms**（模拟环境） |
| 容器内自检完成耗时 | **1775.1 ms**（含全部 29 项与负向探测等待） | **3939.7 ms** |
| ├ Mihomo 启动到 API 就绪 | 22.9 ms | 135.8 ms |
| ├ 浏览器启动（`chromium.launch`） | 243.7 ms | 390.9 ms |
| ├ 打开本地测试页到输入框可见 | 24.5 ms | 453.0 ms |
| ├ 聚焦/输入/清空交互 | 39.0 ms | 161.7 ms |
| ├ 浏览器进程关闭与驱动停止 | 14.4 ms | 103.4 ms |
| └ 收到 SIGTERM 后清理 | 31.6 ms | 14.5 ms |
| cgroup v2 内存峰值（1 GiB 限制下） | **522.6 MiB**（548,032,512 B） | **652.7 MiB**（684,449,792 B） |
| ├ 浏览器阶段采样峰值 | 521.3 MiB | 652.7 MiB |
| ├ Mihomo 阶段采样峰值 | 55.6 MiB | 179.4 MiB |
| └ `oom_kill` / OOM 事件 | 0 / 0 | 0 / 0 |
| 容器优雅停止（`docker stop`） | 158.4 ms，退出码 0，`OOMKilled=false` | 168.5 ms，退出码 0，`OOMKilled=false` |
| 容器内自检 | **29/29 通过** | **29/29 通过** |
| 宿主侧检查 | **14/14 通过** | **14/14 通过** |

补充说明：

- 启动耗时包含 `docker run` CLI、容器引导、Python/自检启动与全部自检项目；其中 `probe_listener_no_direct_fallback` 为负向检查，客户端等待约 0.8 s 且有 Mihomo 占位节点重试日志。表中已拆出 Mihomo 与浏览器自身启动耗时；就绪后容器在保持阶段等待宿主检查，因此宿主计时包含就绪标记轮询开销。
- 内存来自容器内 cgroup v2 `memory.current`（50 ms 采样）与 `memory.peak`；包含文件页缓存、Python 与浏览器进程，以及 amd64 模拟层开销（如 Rosetta 翻译）。amd64 数值不代表真实 amd64 原生硬件。
- 最终两次运行的镜像构建耗时（arm64 0.96 s、amd64 2.13 s）受本机 BuildKit 缓存影响；首次无缓存 amd64 构建约 40 s。该指标非任务必需项，仅记录在原始 JSON。
- Mihomo 日志：arm64 17 行、amd64 18 行，error/fatal 均为 0；各 9/10 条 warning 来自负向检查中占位节点 `127.0.0.1:9` 的连接拒绝重试，属预期。

## 3. 完成标准逐项核对

| 要求 | 证据（arm64 / amd64） | 结果 |
| --- | --- | --- |
| 仅打包无头 Chromium、Playwright 驱动和必要运行库 | `/ms-playwright` 仅含 `chromium_headless_shell-1259`，无完整 Chromium/Firefox/WebKit/ffmpeg；Playwright 1.66.0 驱动；apt 仅最小运行库；实际启动进程路径为 `chrome-headless-shell` | 通过 |
| 内核启动 | Mihomo v1.19.34 启动；控制接口 `/version` 就绪（22.9 ms / 135.8 ms）；日志无 error/fatal；规则 `MATCH,REJECT` 且无 `DIRECT` | 通过 |
| 浏览器聚焦输入并清空本地测试页 | 本地测试页输入框可见且命中测试通过；真实点击聚焦；键入 `ProxyHub check 123` 读取一致；`Ctrl+A`+`Backspace` 清空为空；未提交（计数 0、事件空、URL 不变）；新上下文 cookies=0/localStorage=0；无外部请求 | 通过 |
| 进程退出和清理 | 浏览器与 Playwright 驱动进程残留 `[]`；浏览器临时目录残留 `[]`；Mihomo SIGTERM 退出码 0；8080/18101/19090 端口关闭；容器内残留进程 `[]`；运行目录已删除；`docker stop` 退出码 0、`OOMKilled=false`、映射端口关闭 | 通过 |
| 只开放应用入口 | 镜像 `ExposedPorts=["8080/tcp"]`；映射仅 `127.0.0.1:<随机>->8080/tcp`；容器内非回环监听仅 `0.0.0.0:8080`；宿主经映射访问健康检查 200；宿主回环与容器 IP 访问 19090/18101 均连接被拒；容器内独立 `docker exec` 复核监听表一致 | 通过 |
| 内核控制接口独立密钥 | 每次运行随机生成 256 bit 密钥，模板占位符 `${CONTROLLER_SECRET}`，运行时配置权限 `0600`；无密钥 401、错误密钥 401、正确密钥 200；宿主 `docker exec` 独立确认无/错密钥 401 | 通过 |
| 探测监听器仅绑定容器内回环 | 配置 `listeners[].listen: 127.0.0.1`；`/proc/net/tcp` 显示 `127.0.0.1:18101`；Mihomo 日志确认监听地址；经监听器请求本地目标未直连命中 200（Mihomo 日志记录占位节点拨号）；容器 IP 连接 :18101 被拒 | 通过 |
| 记录架构、版本、镜像体积、启动耗时及内存 | 见第 2 节及原始 JSON；版本、架构、镜像体积、启动分解、cgroup 内存峰值与限制均已记录 | 通过 |

## 4. 原生 / 模拟 / 只构建与待测说明

1. **arm64（native）**：目标 `linux/arm64` 与宿主 arm64、Docker 引擎 `aarch64` 一致，按 arm64 指令原生执行；环境为 OrbStack 虚拟化 Linux 引擎（macOS arm64 宿主），不是裸机 Linux 服务器。
2. **amd64（emulated）**：目标 `linux/amd64` 与引擎 `aarch64` 不同，由 Docker 引擎模拟执行。功能检查全部通过，但启动耗时、浏览器耗时与内存包含模拟开销，**不能代替真实 amd64 主机原生运行结果**；真实 amd64 原生环境（含实际硬件启动耗时、内存与并发压测）待测。
3. **只构建（build-only）**：`verify.py --build-only` 已实现并单独试运行通过（状态 `built-only`，退出码 0），仅记录镜像架构/大小/暴露端口并列出待运行项，不计为运行验证通过。本次两条记录均为实际运行结果。
4. **既有双容器 ARM 实验**：仅作为背景参考，未作为本次单容器验证的任何一项证据；本次数据全部来自单容器镜像与单容器内运行。
5. **其他待测/未覆盖**：
   - 真实 amd64 原生主机；物理裸机 Linux arm64。
   - PH23 应用接入后的真实应用入口、调度、探测归属与并发压测（验收第 09、13 组中依赖应用/真实节点的部分：受控双出口交错、DNS/双栈限制、策略丢失停外连、并发 12/浏览器 2、并发 1/4、30 秒超时、200/2000 候选、1/10/100 份订阅、长期负载）。
   - 真实 Gemini 页面与受限页/验证码/登录拦截负样本；本任务仅验证本地测试页。
   - 低于 1 GiB 的内存限制与其他小内存规格；镜像发布前的许可证/分发合规核对（Mihomo 已确认为 GPL-3.0）。


## PH23 首轮联调验证记录（单容器应用镜像）

- 验证入口：`uv run apps/server/verification/e2e/run.py`（默认构建镜像并输出 `apps/server/verification/e2e/record.json`）
- 环境分类：受控环境（受控 HTTPS 反向代理/订阅源、受控 Shadowsocks 出口、模拟 Gemini 页面与 GeoIP）；**不是**真实第三方线路或真实设备验收。
- 覆盖：空数据卷初始化管理员、页面添加两份受控订阅、关闭重开任务进度、逐节点真实 Mihomo + 无头 Chromium 检测、去重排名与首版发布、快捷地址、命名配置（上限 1/5 与首页上限 10 独立）、专属节点刷新、小火箭链接与二维码、复制/订阅读取不新增探测、可信 HTTPS 基址与日志脱敏、敏感响应禁缓存、仅暴露应用服务端口，以及 PH24 恢复 CLI / `docker/recovery.sh` 入口与隔离守卫（隔离期间全部 HTTP 请求 503 `RECOVERY_ISOLATED`、不启动 Mihomo）。
- 结果与版本见 `apps/server/verification/e2e/RECORD.md` 与 `record.json`；PH03 自检记录仍保留在本文件前部，作为运行环境基线。
