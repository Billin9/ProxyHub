// ProxyHub 隔离联调专用受控网络模拟服务（仅用于验证，不随应用镜像生产使用）。
// 提供：
// 1. 受控 HTTPS 订阅源、GeoIP 查询与可信 HTTPS 反向代理（测试证书由测试脚本生成并挂载）；
// 2. 每个节点独立的 Shadowsocks（aes-128-gcm）服务端，按节点行为返回出口 IP/Gemini 页面/延迟；
// 3. 控制接口 /stats 供测试脚本核对请求计数、代理日志脱敏与不缓存行为。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const CERT_DIR = process.env.MOCK_CERT_DIR || '/test-certs';
const FIXTURE_DIR = process.env.MOCK_FIXTURE_DIR || '/fixtures';
const APP_HOST = process.env.MOCK_APP_HOST || 'proxyhub-app';
const APP_PORT = Number(process.env.MOCK_APP_PORT || '8080');
const HTTPS_PORT = Number(process.env.MOCK_HTTPS_PORT || '8443');
const CONTROL_PORT = Number(process.env.MOCK_CONTROL_PORT || '18080');

const key = fs.readFileSync(`${CERT_DIR}/server.key`);
const cert = fs.readFileSync(`${CERT_DIR}/server.crt`);

const accessibleHtml = fs.readFileSync(`${FIXTURE_DIR}/pages/accessible.html`, 'utf8');
const restrictedHtml = fs.readFileSync(`${FIXTURE_DIR}/pages/restricted.html`, 'utf8');
const captchaHtml = fs.readFileSync(`${FIXTURE_DIR}/pages/captcha.html`, 'utf8');

/** 受控节点：SS 监听端口 -> 出口/页面/延迟行为。 */
const NODE_BEHAVIORS = {
  24001: { name: 'A 东京', exitIp: '203.0.113.10', region: 'jp', web: 'accessible', delayMs: 600 },
  24002: { name: 'A 大阪', exitIp: '203.0.113.11', region: 'jp', web: 'accessible', delayMs: 300 },
  24003: { name: 'A 受限', exitIp: '203.0.113.12', region: 'jp', web: 'restricted', delayMs: 60 },
  24004: { name: 'B 共享', exitIp: '203.0.113.10', region: 'jp', web: 'accessible', delayMs: 100 },
  24005: { name: 'B 新加坡', exitIp: '203.0.113.20', region: 'sg', web: 'accessible', delayMs: 500 },
};

const REGION_BY_IP = {
  '203.0.113.10': 'jp',
  '203.0.113.11': 'jp',
  '203.0.113.12': 'jp',
  '203.0.113.20': 'sg',
};

function ssYaml(entries) {
  const lines = ['proxies:'];
  for (const entry of entries) {
    const node = NODE_BEHAVIORS[entry.port];
    lines.push(`- name: ${node.name}`);
    lines.push('  type: ss');
    lines.push('  server: node.mock.test');
    lines.push(`  port: ${entry.port}`);
    lines.push('  cipher: aes-128-gcm');
    lines.push(`  password: ${entry.password}`);
  }
  return `${lines.join('\n')}\n`;
}

const SOURCES = {
  '/sub-a.yaml': ssYaml([
    { port: 24001, password: 'fixture-a1' },
    { port: 24002, password: 'fixture-a2' },
    { port: 24003, password: 'fixture-a3' },
  ]),
  '/sub-b.yaml': ssYaml([
    { port: 24004, password: 'fixture-b1' },
    { port: 24005, password: 'fixture-b2' },
  ]),
};

const DEBUG = process.env.MOCK_DEBUG === '1';
function debug(...args) {
  if (DEBUG) console.error('[mock-debug]', ...args);
}

const stats = {
  schemaVersion: 1,
  sourceFetches: {},
  geoipRequests: 0,
  proxyRequests: 0,
  proxyLog: [],
  ssConnections: {},
  ssRequests: {},
  egressRequests: {},
  geminiRequests: {},
  latencyRequests: {},
};

function sanitizeUrlForLog(raw) {
  let result = String(raw);
  result = result.replace(/(\/sub\/[A-Za-z0-9_-]+\/)[^\s?#]*/g, '$1[REDACTED]');
  result = result.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s]*/gi,
    '$1[REDACTED]',
  );
  return result;
}

function increment(map, keyValue) {
  const keyText = String(keyValue);
  map[keyText] = (map[keyText] ?? 0) + 1;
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

function createSsServer(nodePort, localTlsPort, localHttpPort) {
  // 订阅里的密码必须与服务端一致；从 SOURCES 解析对应密码。
  const allYaml = Object.values(SOURCES).join('\n');
  const pattern = new RegExp(`port: ${nodePort}\\n  cipher: aes-128-gcm\\n  password: ([^\\n]+)`);
  const match = pattern.exec(allYaml);
  const password = match ? match[1].trim() : 'fixture-unknown';
  const realMasterKey = evpBytesToKey(Buffer.from(password), 16);
  const server = net.createServer((socket) => {
    increment(stats.ssConnections, nodePort);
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
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      try {
        local?.destroy();
      } catch {
        // ignore
      }
    };

    const sendEncrypted = (data) => {
      if (data.length === 0) return;
      if (!respStarted) {
        respStarted = true;
        const salt = crypto.randomBytes(16);
        respSubkey = deriveSubkey(realMasterKey, salt);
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
      const useHttp = target.port === 80 || target.port === localHttpPort;
      const targetPort = useHttp ? localHttpPort : localTlsPort;
      increment(stats.ssRequests, `${nodePort}:${target.host}:${target.port}`);
      local = net.connect(targetPort, '127.0.0.1', () => {
        localReady = true;
        if (initialPlain.length > 0) {
          local.write(initialPlain);
          initialPlain = Buffer.alloc(0);
        }
      });
      local.on('connect', () => debug('local connected', nodePort, targetPort));
      local.on('data', (data) => {
        debug('local data', nodePort, data.length);
        sendEncrypted(data);
      });
      local.on('end', () => {
        try {
          socket.end();
        } catch {
          // ignore
        }
      });
      local.on('error', (error) => {
        debug('local error', nodePort, error.message);
        safeDestroy();
      });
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
        debug('ss target', nodePort, parsed.host, parsed.port, 'initial', initialPlain.length);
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
          reqSubkey = deriveSubkey(realMasterKey, salt);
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
          } catch (error) {
            debug('decrypt length failed', nodePort, error.message);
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
          } catch (error) {
            debug('decrypt payload failed', nodePort, error.message);
            safeDestroy();
            return;
          }
          encryptedBuffer = encryptedBuffer.subarray(pendingLength + 16);
          phase = 'length';
          debug('plaintext', nodePort, plain.length, firstPayload);
          handlePlaintext(plain);
        }
      }
    };

    socket.on('data', (chunk) => {
      encryptedBuffer = Buffer.concat([encryptedBuffer, chunk]);
      pump();
    });
    socket.on('close', () => {
      try {
        local?.end();
      } catch {
        // ignore
      }
    });
    socket.on('end', () => {
      try {
        local?.end();
      } catch {
        // ignore
      }
    });
  });
  server.listen(nodePort, '0.0.0.0');
  return server;
}

/* ---------------- 每节点本地目标服务（出口/Gemini/延迟） ---------------- */

function createNodeTargets(nodePort) {
  const behavior = NODE_BEHAVIORS[nodePort];
  const httpsServer = https.createServer({ key, cert }, (req, res) => {
    debug('https request', nodePort, req.method, req.url, req.headers.host);
    const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
    if (host === 'egress.mock.test') {
      increment(stats.egressRequests, nodePort);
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
      return;
    }
    if (host === 'gemini.mock.test') {
      increment(stats.geminiRequests, nodePort);
      let html = accessibleHtml;
      if (behavior.web === 'restricted') html = restrictedHtml;
      else if (behavior.web === 'captcha') html = captchaHtml;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(html),
      });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  httpsServer.on('tlsClientError', (error) => debug('tlsClientError', nodePort, error.message));
  httpsServer.on('secureConnection', (socket) => {
    debug('tls secure', nodePort);
    socket.on('error', (error) => debug('tls socket error', nodePort, error.message));
  });
  const httpServer = http.createServer((req, res) => {
    debug('http request', nodePort, req.method, req.url, req.headers.host);
    const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
    if (host === 'latency.mock.test') {
      increment(stats.latencyRequests, nodePort);
      setTimeout(() => {
        try {
          res.writeHead(204, { 'cache-control': 'no-store' });
          res.end();
        } catch {
          // client aborted
        }
      }, behavior.delayMs);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { httpsServer, httpServer };
}

const targetServers = [];
for (const portText of Object.keys(NODE_BEHAVIORS)) {
  const nodePort = Number(portText);
  const { httpsServer, httpServer } = createNodeTargets(nodePort);
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  targetServers.push(httpsServer, httpServer);
  createSsServer(
    nodePort,
    httpsServer.address().port,
    httpServer.address().port,
  );
}

/* ---------------- 主 HTTPS 入口（订阅、GeoIP、反向代理） ---------------- */

const proxyAgent = new http.Agent({ keepAlive: false });

const mainServer = https.createServer({ key, cert }, (req, res) => {
  const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
  const url = req.url ?? '/';
  const pathname = url.split('?')[0];
  if (host === 'sources.mock.test') {
    const body = SOURCES[pathname];
    if (body === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    increment(stats.sourceFetches, pathname);
    res.writeHead(200, {
      'content-type': 'application/yaml; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }
  if (host === 'geoip.mock.test') {
    stats.geoipRequests += 1;
    const match = /^\/geoip\/(.+)$/.exec(pathname);
    const ip = match ? decodeURIComponent(match[1]) : '';
    const region = REGION_BY_IP[ip] ?? null;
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
    const logEntry = {
      method: req.method,
      url: sanitizeUrlForLog(url),
      status: null,
    };
    stats.proxyLog.push(logEntry);
    if (stats.proxyLog.length > 2000) stats.proxyLog.shift();
    const headers = { ...req.headers };
    headers.host = `${APP_HOST}:${APP_PORT}`;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = req.headers.host ?? 'hub.mock.test';
    const upstream = http.request(
      {
        host: APP_HOST,
        port: APP_PORT,
        method: req.method,
        path: url,
        headers,
        agent: proxyAgent,
      },
      (upstreamRes) => {
        logEntry.status = upstreamRes.statusCode ?? null;
        // 明确禁用代理缓存；响应头原样透传（含 no-store）。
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

const controlServer = http.createServer((req, res) => {
  const pathname = (req.url ?? '/').split('?')[0];
  if (pathname === '/health') {
    const body = JSON.stringify({ status: 'ok' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
    return;
  }
  if (pathname === '/stats') {
    const body = JSON.stringify({ ...stats, nodeBehaviors: NODE_BEHAVIORS }, null, 2);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
    return;
  }
  if (pathname === '/reset-counters' && req.method === 'POST') {
    stats.proxyRequests = 0;
    stats.proxyLog = [];
    resetCounters();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not_found"}');
});

function resetCounters() {
  for (const keyName of [
    'sourceFetches',
    'ssConnections',
    'ssRequests',
    'egressRequests',
    'geminiRequests',
    'latencyRequests',
  ]) {
    stats[keyName] = {};
  }
  stats.geoipRequests = 0;
}

controlServer.listen(CONTROL_PORT, '0.0.0.0', () => {
  console.log(
    JSON.stringify({
      service: 'proxyhub-mock-network',
      httpsPort: HTTPS_PORT,
      controlPort: CONTROL_PORT,
      nodes: Object.keys(NODE_BEHAVIORS).length,
    }),
  );
});
