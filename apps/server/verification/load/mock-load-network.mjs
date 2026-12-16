// ProxyHub PH27 压测专用受控网络模拟服务（仅用于隔离验证，不随应用镜像生产使用）。
// 提供：
// 1. 受控 HTTPS 订阅源（支持按模式切换：正常/慢源/坏压缩/超限/损坏等）、GeoIP 查询与可信 HTTPS 反向代理；
// 2. 按场景文件生成的 N 个 Shadowsocks（aes-128-gcm）节点：每个节点独立端口与密码，
//    经唯一回环目标地址共享同一 TLS/HTTP 目标服务，按节点行为返回出口 IP、Gemini 页面与延迟；
// 3. 控制接口：/health、/stats、/reset-counters、/mode、/source-mode，供验证脚本核对请求计数与故障注入。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const CERT_DIR = process.env.MOCK_CERT_DIR || '/test-certs';
const FIXTURE_DIR = process.env.MOCK_FIXTURE_DIR || '/fixtures';
const SCENARIO_FILE = process.env.MOCK_SCENARIO_FILE || '/scenario/scenario.json';
const APP_HOST = process.env.MOCK_APP_HOST || 'proxyhub-app';
const APP_PORT = Number(process.env.MOCK_APP_PORT || '8080');
const HTTPS_PORT = Number(process.env.MOCK_HTTPS_PORT || '8443');
const CONTROL_PORT = Number(process.env.MOCK_CONTROL_PORT || '18080');

const key = fs.readFileSync(`${CERT_DIR}/server.key`);
const cert = fs.readFileSync(`${CERT_DIR}/server.crt`);

const scenario = JSON.parse(fs.readFileSync(SCENARIO_FILE, 'utf8'));
const baseNodes = scenario.nodes ?? [];
if (!Array.isArray(baseNodes) || baseNodes.length === 0) {
  throw new Error('场景文件缺少 nodes');
}

const fixtureCache = new Map();
function readFixture(relative) {
  const keyPath = String(relative);
  if (!fixtureCache.has(keyPath)) {
    const absolute = keyPath.startsWith('/') ? keyPath : `${FIXTURE_DIR}/${keyPath}`;
    fixtureCache.set(keyPath, fs.readFileSync(absolute));
  }
  return fixtureCache.get(keyPath);
}

function readScenarioFile(relative) {
  const absolute = String(relative).startsWith('/') ? relative : `/scenario/${relative}`;
  return fs.readFileSync(absolute);
}

/** 每个节点唯一回环地址：127.20.<a>.<b>，共享目标服务据此识别节点。 */
function loopbackForIndex(index) {
  const a = Math.floor(index / 254);
  const b = (index % 254) + 1;
  if (a > 255) throw new Error('节点数量超过回环地址映射上限');
  return `127.20.${a}.${b}`;
}

const nodes = baseNodes.map((node, index) => ({
  index,
  id: String(node.id ?? `node-${String(index + 1).padStart(5, '0')}`),
  name: String(node.name ?? `节点 ${index + 1}`),
  port: Number(node.port ?? 31000 + index),
  password: String(node.password ?? `fixture-ss-${index + 1}`),
  cipher: String(node.cipher ?? 'aes-128-gcm'),
  loopback: loopbackForIndex(index),
  behavior: {
    exitIp: String(node.exitIp ?? `198.18.${Math.floor((index + 1) / 256)}.${(index + 1) % 256}`),
    region: String(node.region ?? 'jp').toLowerCase(),
    latencyMs: Number(node.latencyMs ?? 30 + (index % 50)),
    latencyFail: node.latencyFail === true,
    web: String(node.web ?? 'accessible'),
    pageFixture: String(node.pageFixture ?? (node.web === 'restricted' ? 'pages/restricted.html' : node.web === 'unknown' ? 'pages/captcha.html' : 'pages/accessible.html')),
    pageDelayMs: Number(node.pageDelayMs ?? 0),
    pageStatus: Number(node.pageStatus ?? 200),
    exitDelayMs: Number(node.exitDelayMs ?? 0),
  },
}));

const nodeByLoopback = new Map(nodes.map((node) => [node.loopback, node]));
const nodeByPort = new Map(nodes.map((node) => [node.port, node]));
const nodeById = new Map(nodes.map((node) => [node.id, node]));

/** 节点行为覆盖（按模式切换时更新）；默认值来自节点配置。 */
const behaviorOverrides = new Map();

function currentBehavior(node) {
  return { ...node.behavior, ...(behaviorOverrides.get(node.id) ?? {}) };
}

const stats = {
  schemaVersion: 1,
  sourceFetches: {},
  geoipRequests: 0,
  proxyRequests: 0,
  proxyLog: [],
  ssConnectionsTotal: 0,
  egressRequests: 0,
  geminiRequests: 0,
  geminiDocumentRequests: 0,
  latencyRequests: 0,
  egressRequestsByNode: {},
  geminiRequestsByNode: {},
  geminiDocumentRequestsByNode: {},
  latencyRequestsByNode: {},
  geminiActive: 0,
  geminiMaxActiveObserved: 0,
  latencyActive: 0,
  latencyMaxActiveObserved: 0,
  sourceMode: {},
};

function increment(map, keyValue) {
  const keyText = String(keyValue);
  map[keyText] = (map[keyText] ?? 0) + 1;
}

function sanitizeUrlForLog(raw) {
  let result = String(raw);
  result = result.replace(/(\/sub\/[A-Za-z0-9_-]+\/)[^\s?#]*/g, '$1[REDACTED]');
  result = result.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s]*/gi,
    '$1[REDACTED]',
  );
  return result;
}

/* ---------------- Shadowsocks AEAD (aes-128-gcm) 服务端 ---------------- */

function evpBytesToKey(password, keyLen) {
  const chunks = [];
  let previous = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen) {
    const hash = crypto.createHash('md5');
    if (total > 0) hash.update(previous);
    hash.update(password);
    previous = hash.digest();
    chunks.push(previous);
    total += previous.length;
  }
  return Buffer.concat(chunks).subarray(0, keyLen);
}

function deriveSubkey(masterKey, salt) {
  return Buffer.from(
    crypto.hkdfSync('sha1', masterKey, salt, Buffer.from('ss-subkey'), masterKey.length),
  );
}

function incrementNonce(nonce) {
  for (let i = 0; i < nonce.length; i += 1) {
    nonce[i] = (nonce[i] + 1) & 0xff;
    if (nonce[i] !== 0) break;
  }
}

function parseSocksTarget(buffer) {
  if (buffer.length < 1) return { incomplete: true };
  const atyp = buffer[0];
  let offset = 1;
  let host;
  if (atyp === 1) {
    if (buffer.length < offset + 4 + 2) return { incomplete: true };
    host = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
    offset += 4;
  } else if (atyp === 4) {
    if (buffer.length < offset + 16 + 2) return { incomplete: true };
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(offset + i).toString(16));
    host = parts.join(':');
    offset += 16;
  } else if (atyp === 3) {
    if (buffer.length < offset + 1) return { incomplete: true };
    const length = buffer[offset];
    offset += 1;
    if (buffer.length < offset + length + 2) return { incomplete: true };
    host = buffer.subarray(offset, offset + length).toString('utf8');
    offset += length;
  } else {
    return { invalid: true };
  }
  const port = buffer.readUInt16BE(offset);
  offset += 2;
  return { host, port, rest: buffer.subarray(offset) };
}

let sharedTlsPort = 0;
let sharedHttpPort = 0;

function createSsServer(node) {
  const masterKey = evpBytesToKey(Buffer.from(node.password), 16);
  const server = net.createServer((socket) => {
    stats.ssConnectionsTotal += 1;
    socket.on('error', () => undefined);
    let phase = 'salt';
    let reqSubkey = null;
    let reqNonce = Buffer.alloc(12);
    let pendingLength = 0;
    let encryptedBuffer = Buffer.alloc(0);
    let firstPayload = true;
    let firstBuffer = Buffer.alloc(0);
    let local = null;
    let localReady = false;
    let initialPlain = Buffer.alloc(0);
    let respStarted = false;
    let respSubkey = null;
    let respNonce = Buffer.alloc(12);

    const safeDestroy = () => {
      try { socket.destroy(); } catch { /* ignore */ }
      try { local?.destroy(); } catch { /* ignore */ }
    };

    const sendEncrypted = (data) => {
      if (data.length === 0) return;
      if (!respStarted) {
        respStarted = true;
        const salt = crypto.randomBytes(16);
        respSubkey = deriveSubkey(masterKey, salt);
        socket.write(salt);
      }
      let offset = 0;
      while (offset < data.length) {
        const chunk = data.subarray(offset, offset + Math.min(0x3fff, data.length - offset));
        offset += chunk.length;
        const lengthBytes = Buffer.alloc(2);
        lengthBytes.writeUInt16BE(chunk.length, 0);
        const c1 = crypto.createCipheriv('aes-128-gcm', respSubkey, respNonce);
        const encLen = Buffer.concat([c1.update(lengthBytes), c1.final()]);
        const t1 = c1.getAuthTag();
        incrementNonce(respNonce);
        const c2 = crypto.createCipheriv('aes-128-gcm', respSubkey, respNonce);
        const encData = Buffer.concat([c2.update(chunk), c2.final()]);
        const t2 = c2.getAuthTag();
        incrementNonce(respNonce);
        socket.write(Buffer.concat([encLen, t1, encData, t2]));
      }
    };

    const connectLocal = (target) => {
      const useHttp = Number(target.port) === 80 || Number(target.port) === sharedHttpPort;
      const targetPort = useHttp ? sharedHttpPort : sharedTlsPort;
      local = net.connect({ host: node.loopback, port: targetPort }, () => {
        localReady = true;
        if (initialPlain.length > 0) {
          local.write(initialPlain);
          initialPlain = Buffer.alloc(0);
        }
      });
      local.on('data', (data) => sendEncrypted(data));
      local.on('end', () => { try { socket.end(); } catch { /* ignore */ } });
      local.on('error', () => safeDestroy());
    };

    const handlePlaintext = (payload) => {
      if (firstPayload) {
        firstBuffer = Buffer.concat([firstBuffer, payload]);
        const parsed = parseSocksTarget(firstBuffer);
        if (parsed.incomplete) return;
        if (parsed.invalid) {
          safeDestroy();
          return;
        }
        firstPayload = false;
        initialPlain = parsed.rest;
        firstBuffer = Buffer.alloc(0);
        connectLocal(parsed);
        if (localReady && initialPlain.length > 0) {
          local.write(initialPlain);
          initialPlain = Buffer.alloc(0);
        }
        return;
      }
      if (localReady && local) local.write(payload);
      else initialPlain = Buffer.concat([initialPlain, payload]);
    };

    const pump = () => {
      for (;;) {
        if (phase === 'salt') {
          if (encryptedBuffer.length < 16) return;
          const salt = encryptedBuffer.subarray(0, 16);
          encryptedBuffer = encryptedBuffer.subarray(16);
          reqSubkey = deriveSubkey(masterKey, salt);
          reqNonce = Buffer.alloc(12);
          phase = 'length';
        }
        if (phase === 'length') {
          if (encryptedBuffer.length < 18) return;
          const data = encryptedBuffer.subarray(0, 2);
          const tag = encryptedBuffer.subarray(2, 18);
          try {
            const dec = crypto.createDecipheriv('aes-128-gcm', reqSubkey, reqNonce);
            dec.setAuthTag(tag);
            const plain = Buffer.concat([dec.update(data), dec.final()]);
            incrementNonce(reqNonce);
            pendingLength = plain.readUInt16BE(0);
          } catch {
            safeDestroy();
            return;
          }
          encryptedBuffer = encryptedBuffer.subarray(18);
          phase = 'payload';
        }
        if (phase === 'payload') {
          if (encryptedBuffer.length < pendingLength + 16) return;
          const data = encryptedBuffer.subarray(0, pendingLength);
          const tag = encryptedBuffer.subarray(pendingLength, pendingLength + 16);
          let plain;
          try {
            const dec = crypto.createDecipheriv('aes-128-gcm', reqSubkey, reqNonce);
            dec.setAuthTag(tag);
            plain = Buffer.concat([dec.update(data), dec.final()]);
            incrementNonce(reqNonce);
          } catch {
            safeDestroy();
            return;
          }
          encryptedBuffer = encryptedBuffer.subarray(pendingLength + 16);
          phase = 'length';
          handlePlaintext(plain);
        }
      }
    };

    socket.on('data', (chunk) => {
      encryptedBuffer = Buffer.concat([encryptedBuffer, chunk]);
      pump();
    });
    socket.on('close', () => { try { local?.end(); } catch { /* ignore */ } });
    socket.on('end', () => { try { local?.end(); } catch { /* ignore */ } });
  });
  server.listen(node.port, '0.0.0.0');
  return server;
}

/* ---------------- 共享目标服务（按连接本地回环地址识别节点） ---------------- */

function nodeForSocket(socket) {
  return nodeByLoopback.get(String(socket.localAddress ?? '').replace(/^::ffff:/, '')) ?? null;
}

const tlsTarget = https.createServer({ key, cert }, (req, res) => {
  const node = nodeForSocket(req.socket);
  if (node === null) {
    res.writeHead(404);
    res.end();
    return;
  }
  const behavior = currentBehavior(node);
  const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
  if (host === 'egress.mock.test') {
    stats.egressRequests += 1;
    increment(stats.egressRequestsByNode, node.id);
    const send = () => {
      if (res.destroyed) return;
      const payload = JSON.stringify({
        exit_ip: behavior.exitIp,
        region_code: behavior.region,
        probe_id: req.headers['x-probe-id'] ?? null,
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(payload),
      });
      res.end(payload);
    };
    if (behavior.exitDelayMs > 0) {
      const timer = setTimeout(send, behavior.exitDelayMs);
      req.on('close', () => clearTimeout(timer));
    } else {
      send();
    }
    return;
  }
  if (host === 'gemini.mock.test') {
    stats.geminiRequests += 1;
    increment(stats.geminiRequestsByNode, node.id);
    const requestPath = String(req.url ?? '/').split('?')[0];
    if (requestPath === '/' || requestPath === '') {
      stats.geminiDocumentRequests += 1;
      increment(stats.geminiDocumentRequestsByNode, node.id);
    }
    stats.geminiActive += 1;
    if (stats.geminiActive > stats.geminiMaxActiveObserved) {
      stats.geminiMaxActiveObserved = stats.geminiActive;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      stats.geminiActive -= 1;
    };
    res.on('close', release);
    const respond = () => {
      if (res.destroyed || res.writableEnded) {
        release();
        return;
      }
      try {
        const html = readFixture(behavior.pageFixture);
        res.writeHead(behavior.pageStatus, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': html.length,
        });
        res.end(html);
      } catch {
        res.writeHead(500);
        res.end();
      }
    };
    if (behavior.pageDelayMs > 0) {
      const timer = setTimeout(respond, behavior.pageDelayMs);
      res.on('close', () => clearTimeout(timer));
    } else {
      respond();
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});
tlsTarget.on('tlsClientError', () => undefined);

const httpTarget = http.createServer((req, res) => {
  const node = nodeForSocket(req.socket);
  if (node === null) {
    res.writeHead(404);
    res.end();
    return;
  }
  const behavior = currentBehavior(node);
  const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
  if (host === 'latency.mock.test') {
    stats.latencyRequests += 1;
    increment(stats.latencyRequestsByNode, node.id);
    stats.latencyActive += 1;
    if (stats.latencyActive > stats.latencyMaxActiveObserved) {
      stats.latencyMaxActiveObserved = stats.latencyActive;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      stats.latencyActive -= 1;
    };
    res.on('close', release);
    const delayMs = behavior.latencyFail ? 12_000 : behavior.latencyMs;
    const timer = setTimeout(() => {
      if (res.destroyed || res.writableEnded) {
        release();
        return;
      }
      try {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      } catch { /* client aborted */ }
    }, delayMs);
    timer.unref?.();
    res.on('close', () => clearTimeout(timer));
    return;
  }
  res.writeHead(404);
  res.end();
});

/* ---------------- 节点服务启动 ---------------- */

// 共享目标端口固定在节点端口段（31000–32999）之外，避免与 SS 节点监听端口冲突。
sharedTlsPort = Number(process.env.MOCK_TARGET_TLS_PORT || '18100');
sharedHttpPort = Number(process.env.MOCK_TARGET_HTTP_PORT || '18101');
await new Promise((resolve) => tlsTarget.listen(sharedTlsPort, '0.0.0.0', resolve));
await new Promise((resolve) => httpTarget.listen(sharedHttpPort, '0.0.0.0', resolve));

for (const node of nodes) {
  createSsServer(node);
}

/* ---------------- 主 HTTPS 入口（订阅、GeoIP、反向代理） ---------------- */

const proxyAgent = new http.Agent({ keepAlive: false });

const sourceModes = { ...(scenario.initialSourceModes ?? {}) };
for (const pathname of Object.keys(scenario.sources ?? {})) {
  if (!(pathname in sourceModes)) {
    sourceModes[pathname] = scenario.sources[pathname].default ?? 'normal';
  }
}

function resolveSourceDef(pathname) {
  const spec = scenario.sources?.[pathname];
  if (!spec) return null;
  if (spec.modes) {
    const mode = sourceModes[pathname] ?? spec.default ?? Object.keys(spec.modes)[0];
    const resolved = spec.modes[mode];
    if (!resolved) return null;
    return { ...resolved, mode };
  }
  return { ...spec, mode: 'default' };
}

function regionByIp() {
  const map = {};
  for (const node of nodes) {
    const behavior = currentBehavior(node);
    if (!(behavior.exitIp in map)) map[behavior.exitIp] = behavior.region;
  }
  return map;
}

const mainServer = https.createServer({ key, cert }, (req, res) => {
  const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
  const url = req.url ?? '/';
  const pathname = url.split('?')[0];
  if (host === 'sources.mock.test') {
    const spec = resolveSourceDef(pathname);
    if (!spec) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    increment(stats.sourceFetches, pathname);
    const send = () => {
      if (res.destroyed || res.writableEnded) return;
      try {
        const body = spec.bodyText !== undefined
          ? Buffer.from(String(spec.bodyText), 'utf8')
          : readScenarioFile(spec.file);
        const headers = {
          'content-type': 'application/yaml; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': body.length,
        };
        if (spec.encoding === 'gzip') headers['content-encoding'] = 'gzip';
        res.writeHead(spec.status ?? 200, headers);
        res.end(body);
      } catch {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('source fixture error');
      }
    };
    if (spec.delayMs > 0) {
      const timer = setTimeout(send, spec.delayMs);
      timer.unref?.();
      res.on('close', () => clearTimeout(timer));
    } else {
      send();
    }
    return;
  }
  if (host === 'geoip.mock.test') {
    stats.geoipRequests += 1;
    const match = /^\/geoip\/(.+)$/.exec(pathname);
    const ip = match ? decodeURIComponent(match[1]) : '';
    const region = regionByIp()[ip] ?? null;
    if (region === null) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(region),
    });
    res.end(region);
    return;
  }
  if (host === 'hub.mock.test') {
    stats.proxyRequests += 1;
    const logEntry = { method: req.method, url: sanitizeUrlForLog(url), status: null };
    stats.proxyLog.push(logEntry);
    if (stats.proxyLog.length > 2000) stats.proxyLog.shift();
    const headers = { ...req.headers };
    headers.host = `${APP_HOST}:${APP_PORT}`;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = req.headers.host ?? 'hub.mock.test';
    const upstream = http.request(
      { host: APP_HOST, port: APP_PORT, method: req.method, path: url, headers, agent: proxyAgent },
      (upstreamRes) => {
        logEntry.status = upstreamRes.statusCode ?? null;
        const responseHeaders = { ...upstreamRes.headers, 'x-proxy-cache': 'BYPASS' };
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      logEntry.status = 502;
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad gateway');
    });
    req.pipe(upstream);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('unknown host');
});

await new Promise((resolve) => mainServer.listen(HTTPS_PORT, '0.0.0.0', resolve));

/* ---------------- 控制接口 ---------------- */

function applyMode(name) {
  const modeSpec = scenario.modes?.[name];
  if (!modeSpec) return false;
  behaviorOverrides.clear();
  for (const [nodeId, override] of Object.entries(modeSpec.nodeOverrides ?? {})) {
    if (nodeById.has(nodeId)) behaviorOverrides.set(nodeId, { ...override });
  }
  if (modeSpec.sourceModes) {
    for (const [pathname, mode] of Object.entries(modeSpec.sourceModes)) {
      sourceModes[pathname] = mode;
    }
  }
  stats.sourceMode = { ...sourceModes };
  return true;
}

const controlServer = http.createServer((req, res) => {
  const pathname = (req.url ?? '/').split('?')[0];
  if (pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', nodes: nodes.length }));
    return;
  }
  if (pathname === '/stats') {
    const body = JSON.stringify({
      ...stats,
      nodeCount: nodes.length,
      nodeBehaviors: Object.fromEntries(
        nodes.map((node) => [node.id, { name: node.name, port: node.port, ...currentBehavior(node) }]),
      ),
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
    return;
  }
  if (pathname === '/reset-counters' && req.method === 'POST') {
    stats.sourceFetches = {};
    stats.geoipRequests = 0;
    stats.proxyRequests = 0;
    stats.proxyLog = [];
    stats.ssConnectionsTotal = 0;
    stats.egressRequests = 0;
    stats.geminiRequests = 0;
    stats.geminiDocumentRequests = 0;
    stats.latencyRequests = 0;
    stats.egressRequestsByNode = {};
    stats.geminiRequestsByNode = {};
    stats.geminiDocumentRequestsByNode = {};
    stats.latencyRequestsByNode = {};
    stats.geminiActive = 0;
    stats.geminiMaxActiveObserved = 0;
    stats.latencyActive = 0;
    stats.latencyMaxActiveObserved = 0;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (pathname === '/mode' && req.method === 'POST') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let name = '';
      try { name = JSON.parse(raw).name; } catch { name = ''; }
      const ok = applyMode(String(name));
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok, mode: name, sourceMode: stats.sourceMode }));
    });
    return;
  }
  if (pathname === '/source-mode' && req.method === 'POST') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(raw); } catch { payload = {}; }
      if (typeof payload.path !== 'string' || typeof payload.mode !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }
      sourceModes[payload.path] = payload.mode;
      stats.sourceMode = { ...sourceModes };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sourceMode: stats.sourceMode }));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not_found"}');
});

controlServer.listen(CONTROL_PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({
    service: 'proxyhub-mock-load-network',
    httpsPort: HTTPS_PORT,
    controlPort: CONTROL_PORT,
    nodes: nodes.length,
  }));
});
