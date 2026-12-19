# 安全政策

## 私下报告漏洞

请勿在公开 Issue、PR、讨论或截图中披露尚未修复的漏洞、利用步骤或真实数据。

1. 打开仓库的 [Security](https://github.com/Billin9/ProxyHub/security) 页面。如有 **Report a vulnerability** 按钮，请通过 [GitHub 私密漏洞报告](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately) 提交，由维护者在私密安全公告中跟进。
2. 如果看不到按钮，请在 [Issues](https://github.com/Billin9/ProxyHub/issues) 中选「功能建议」，标题写「请求私密安全报告渠道」，必填项只填「请求开通」即可。请等待维护者提供渠道后再私下提交详情。
3. 私密报告请附提交 SHA、部署方式、影响范围、最小复现步骤和预期行为。请在自己有权测试的隔离环境中使用虚构数据，移除真实地址、订阅、节点凭据、Cookie、令牌和二维码。

个人项目优先处理 `master` 最新提交中可复现的问题，不保证旧提交的安全修复或回移。维护者通过 GitHub 通知接收报告，尽力确认影响并协调修复和披露时间，无法承诺固定响应期限。

## 自托管注意事项

默认 HTTP 会明文传输密码、会话 Cookie 和订阅令牌，仅建议在本机或可信私网使用。公网或不可信网络请启用 HTTPS，限制管理入口，不要公开 Mihomo 控制端口。订阅链接持有者可以读取相应内容，改管理密码不会撤销这些链接。泄露后请撤销链接、重新签发，并视情况轮换上游凭据。设备已保存的副本须另行清理。

请保护数据卷和备份，恢复旧卷前先隔离服务。详见[部署与恢复](delivery/deployment-and-recovery.md)。

## Reporting in English

Use **Security → Report a vulnerability** if available. Otherwise, open an issue requesting a private channel without giving any details. Report privately with the commit, impact and a minimal reproduction using synthetic data. Maintenance focuses on the latest `master` commit, with no guaranteed response time.
