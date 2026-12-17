// ProxyHub 真实线路验证专用本地侧车（仅验证使用，不随应用镜像生产使用）。
// 提供：
// 1. HTTPS 反向代理（hub.real.test -> 应用容器 8080），用于管理 API；
// 2. HTTPS 本地订阅源（sources.real.test/provider.yaml），从容器内临时 0600 文件
//    只读返回真实 provider YAML；不解析、不记录节点内容；
// 3. 回环控制接口（/health、/stats）供验证脚本读取拉取计数。
// 不记录 provider 内容或订阅令牌；代理日志仅保留请求计数与状态摘要。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const CERT_DIR = process.env.REAL_LINE_CERT_DIR || '/test-certs';
const HTTPS_PORT = Number(process.env.REAL_LINE_HTTPS_PORT || '8443');
const CONTROL_PORT = Number(process.env.REAL_LINE_CONTROL_PORT || '18080');
const APP_HOST = process.env.REAL_LINE_APP_HOST || 'proxyhub-app';
const APP_PORT = Number(process.env.REAL_LINE_APP_PORT || '8080');
const PROVIDER_PATH = process.env.REAL_LINE_PROVIDER_PATH || '/tmp/provider.yaml';

const key = fs.readFileSync(`${CERT_DIR}/server.key`);
const cert = fs.readFileSync(`${CERT_DIR}/server.crt`);

const stats = {
  providerFetchCount: 0,
  providerBytesServed: 0,
  proxyRequestCount: 0,
  proxyResponses: {},
};

function hostOf(rawHost) {
  const value = typeof rawHost === 'string' ? rawHost : '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return (end > 0 ? value.slice(1, end) : value).toLowerCase();
  }
  return value.split(':')[0].toLowerCase();
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

const httpsServer = https.createServer({ key, cert }, (req, res) => {
  const host = hostOf(req.headers.host);
  if (host === 'sources.real.test') {
    if (req.method === 'GET' && (req.url === '/provider.yaml' || req.url?.startsWith('/provider.yaml?'))) {
      let body;
      try {
        body = fs.readFileSync(PROVIDER_PATH);
      } catch {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('provider unavailable');
        return;
      }
      stats.providerFetchCount += 1;
      stats.providerBytesServed += body.length;
      res.writeHead(200, {
        'content-type': 'application/yaml; charset=utf-8',
        'content-length': body.length,
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }

  if (host === 'hub.real.test') {
    stats.proxyRequestCount += 1;
    const targetPath = req.url || '/';
    const headers = { ...req.headers, host: `${APP_HOST}:${APP_PORT}` };
    const proxyReq = http.request(
      { host: APP_HOST, port: APP_PORT, method: req.method, path: targetPath, headers },
      (proxyRes) => {
        const statusKey = String(proxyRes.statusCode || 502);
        stats.proxyResponses[statusKey] = (stats.proxyResponses[statusKey] || 0) + 1;
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      stats.proxyResponses['502'] = (stats.proxyResponses['502'] || 0) + 1;
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad gateway');
    });
    req.pipe(proxyReq);
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

httpsServer.listen(HTTPS_PORT, '0.0.0.0');

const controlServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === 'GET' && req.url === '/stats') {
    sendJson(res, 200, stats);
    return;
  }
  sendJson(res, 404, { ok: false });
});

controlServer.listen(CONTROL_PORT, '127.0.0.1');
