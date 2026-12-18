import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import {
  DEFAULT_SUBSCRIPTION_USER_AGENT,
  fetchAndParseSubscription,
  fetchSubscriptionText,
  resolveSubscriptionUserAgent,
  type SubscriptionRequestFunction,
} from '../src/subscription/index.ts';
import { loadProbeRuntimeConfig } from '../src/runtime/config.ts';
import { SourceService } from '../src/sources/index.ts';
import { openStorage } from '../src/storage/index.ts';
import type { DnsResolver } from '../src/outbound/index.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures');

function readFixtureBuffer(relative: string): Buffer {
  return readFileSync(path.join(FIXTURES, relative));
}

function readFixtureText(relative: string): string {
  return readFixtureBuffer(relative).toString('utf8');
}

interface RecordedRequest {
  url: string;
  headers: IncomingHttpHeaders;
  lookup: RequestOptions['lookup'];
  agent: RequestOptions['agent'];
}

interface LocalServer {
  port: number;
  close: () => Promise<void>;
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LocalServer> {
  const server = http.createServer((req, res) => {
    res.on('error', () => {
      // 客户端提前关闭连接（超限/超时/截断测试）时忽略服务端写入错误
    });
    req.on('error', () => {
      // 忽略请求流错误
    });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.equal(typeof address, 'object');
  if (typeof address !== 'object' || address === null) throw new Error('无法获取本地端口');
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function localTransport(serverPort: number, recorded: RecordedRequest[]): SubscriptionRequestFunction {
  return (url, options) => {
    recorded.push({
      url: url.toString(),
      headers: (options.headers ?? {}) as IncomingHttpHeaders,
      lookup: options.lookup,
      agent: options.agent,
    });
    return http.request({
      host: '127.0.0.1',
      port: serverPort,
      method: options.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      headers: options.headers,
    });
  };
}

function publicResolver(
  calls: string[] = [],
  addresses: Array<{ address: string; family: 4 | 6 }> = [{ address: '93.184.216.34', family: 4 }],
): DnsResolver {
  return async (hostname) => {
    calls.push(hostname);
    return addresses;
  };
}

function callLookup(
  lookup: NonNullable<RequestOptions['lookup']>,
  hostname: string,
): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true, family: 0 }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      if (!Array.isArray(addresses)) {
        reject(new Error('expected address list'));
        return;
      }
      resolve(addresses);
    });
  });
}

test('订阅拉取默认使用 Clash 兼容 User-Agent，并支持覆盖、空白回落与非法值拒绝', async () => {
  const yaml = readFixtureText('sources/subscriptions/normal-8c7e.yaml');
  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/yaml' });
    res.end(yaml);
  });
  try {
    const fetchWith = async (userAgent?: string): Promise<string | undefined> => {
      const recorded: RecordedRequest[] = [];
      const result = await fetchAndParseSubscription('https://sub.example.test/sub', {
        resolve: publicResolver(),
        request: localTransport(server.port, recorded),
        ...(userAgent === undefined ? {} : { userAgent }),
      });
      assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error));
      if (result.ok) assert.equal(result.value.subscription.nodes.length, 8);
      return recorded[0]?.headers['user-agent'];
    };

    assert.equal(DEFAULT_SUBSCRIPTION_USER_AGENT, 'clash.meta/1.19.34');
    assert.equal(await fetchWith(undefined), DEFAULT_SUBSCRIPTION_USER_AGENT);
    assert.equal(await fetchWith('   '), DEFAULT_SUBSCRIPTION_USER_AGENT);
    assert.equal(await fetchWith(' ClashX/1.4.48 '), 'ClashX/1.4.48');

    const invalidAgents = [
      'ClashX\r\nX-Injected: 1',
      'ClashX\n',
      '\t',
      '\0',
      'ClashX/\x7f',
      'ClashX/测试',
      'a'.repeat(257),
    ];
    for (const invalid of invalidAgents) {
      assert.throws(() => resolveSubscriptionUserAgent(invalid), /User-Agent/, JSON.stringify(invalid));
      await assert.rejects(
        () =>
          fetchSubscriptionText('https://sub.example.test/sub', {
            resolve: publicResolver(),
            request: localTransport(server.port, []),
            userAgent: invalid,
          }),
        /User-Agent/,
        JSON.stringify(invalid),
      );
    }

    // 环境变量：未设置/仅空白回落默认，合法值 trim 后生效，非法值在配置加载时报错（fail-closed）。
    assert.equal(
      loadProbeRuntimeConfig({}, '/tmp/proxyhub-data').subscriptionUserAgent,
      DEFAULT_SUBSCRIPTION_USER_AGENT,
    );
    assert.equal(
      loadProbeRuntimeConfig(
        { PROXYHUB_SUBSCRIPTION_USER_AGENT: '   ' },
        '/tmp/proxyhub-data',
      ).subscriptionUserAgent,
      DEFAULT_SUBSCRIPTION_USER_AGENT,
    );
    assert.equal(
      loadProbeRuntimeConfig(
        { PROXYHUB_SUBSCRIPTION_USER_AGENT: ' ClashX/1.4.48 ' },
        '/tmp/proxyhub-data',
      ).subscriptionUserAgent,
      'ClashX/1.4.48',
    );
    for (const invalid of invalidAgents) {
      assert.throws(
        () =>
          loadProbeRuntimeConfig(
            { PROXYHUB_SUBSCRIPTION_USER_AGENT: invalid },
            '/tmp/proxyhub-data',
          ),
        /PROXYHUB_SUBSCRIPTION_USER_AGENT.*无效/,
        JSON.stringify(invalid),
      );
    }
  } finally {
    await server.close();
  }
});

test('SourceService 默认拉取链路透传 userAgent 覆盖', async () => {
  const yaml = readFixtureText('sources/subscriptions/normal-8c7e.yaml');
  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/yaml' });
    res.end(yaml);
  });
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-source-ua-'));
  const storage = openStorage(path.join(root, 'data'));
  try {
    const recorded: RecordedRequest[] = [];
    const service = new SourceService({
      storage,
      fetchOptions: {
        userAgent: 'ClashX/1.4.48',
        resolve: publicResolver(),
        request: localTransport(server.port, recorded),
      },
    });
    const result = await service.addSource({
      name: 'UA 测试',
      url: 'https://sub.example.test/sub',
    });
    assert.equal(result.fetched, true);
    assert.equal(result.cachedNodeCount, 8);
    assert.equal(recorded[0]?.headers['user-agent'], 'ClashX/1.4.48');
  } finally {
    storage.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTPS 拉取并解析 8 条样例，连接仅使用已校验地址快照', async () => {
  const yaml = readFixtureText('sources/subscriptions/normal-8c7e.yaml');
  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/yaml' });
    res.end(yaml);
  });
  try {
    const recorded: RecordedRequest[] = [];
    const resolverCalls: string[] = [];
    const resolver: DnsResolver = async (hostname) => {
      resolverCalls.push(hostname);
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ];
    };
    const result = await fetchAndParseSubscription(
      'https://Sub.Example.TEST:8443/sub?token=fixture-secret-token',
      {
        resolve: resolver,
        request: localTransport(server.port, recorded),
      },
    );
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error));
    if (!result.ok) return;
    assert.equal(result.value.subscription.nodes.length, 8);
    assert.equal(result.value.subscription.compatibleCount, 8);
    assert.equal(result.value.fetch.contentEncoding, 'identity');
    assert.equal(result.value.fetch.rawBytes, Buffer.byteLength(yaml, 'utf8'));
    assert.equal(result.value.fetch.decodedBytes, Buffer.byteLength(yaml, 'utf8'));
    assert.deepEqual(resolverCalls, ['sub.example.test']);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]?.agent, false);
    assert.equal(recorded[0]?.headers['user-agent'], DEFAULT_SUBSCRIPTION_USER_AGENT);
    assert.equal(String(recorded[0]?.headers['accept-encoding']).includes('gzip'), true);
    assert.equal(recorded[0]?.url.startsWith('https://'), true);

    // 连接阶段的 pinned lookup 不重新查询 DNS；即使后续 DNS 变为内网地址也不影响已校验快照
    assert.ok(recorded[0]?.lookup);
    const pinned = await callLookup(recorded[0]!.lookup!, 'sub.example.test');
    assert.deepEqual(pinned, [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    assert.equal(resolverCalls.length, 1);
  } finally {
    await server.close();
  }
});

test('支持 gzip、deflate 与 br 压缩响应并执行解压体积限制', async () => {
  const yaml = readFixtureText('sources/subscriptions/normal-8c7e.yaml');
  let mode: 'gzip' | 'deflate' | 'br' = 'gzip';
  const server = await startLocalServer((_req, res) => {
    if (mode === 'gzip') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(gzipSync(yaml));
    } else if (mode === 'deflate') {
      res.writeHead(200, { 'content-encoding': 'deflate' });
      res.end(deflateSync(yaml));
    } else {
      res.writeHead(200, { 'content-encoding': 'br' });
      res.end(brotliCompressSync(yaml));
    }
  });
  try {
    for (const current of ['gzip', 'deflate', 'br'] as const) {
      mode = current;
      const recorded: RecordedRequest[] = [];
      const result = await fetchSubscriptionText('https://sub.example.test/sub', {
        resolve: publicResolver(),
        request: localTransport(server.port, recorded),
      });
      assert.equal(result.ok, true, current);
      if (!result.ok) continue;
      assert.equal(result.value.contentEncoding, current);
      assert.equal(result.value.text, yaml);
      assert.equal(result.value.decodedBytes, Buffer.byteLength(yaml, 'utf8'));
      assert.ok(result.value.rawBytes < result.value.decodedBytes);
    }

    // 异常压缩体整源拒收
    const bad = readFixtureBuffer('sources/responses/bad-gzip.bin');
    const badServer = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(bad);
    });
    try {
      const badResult = await fetchAndParseSubscription('https://sub.example.test/bad', {
        resolve: publicResolver(),
        request: localTransport(badServer.port, []),
      });
      assert.equal(badResult.ok, false);
      if (!badResult.ok) assert.equal(badResult.error.code, 'decompression_failed');
    } finally {
      await badServer.close();
    }
  } finally {
    await server.close();
  }
});


test('解压后体积超限整源拒收', async () => {
  const bomb = gzipSync(Buffer.alloc(64 * 1024, 0x61));
  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(bomb);
  });
  try {
    const result = await fetchSubscriptionText('https://sub.example.test/bomb', {
      limits: { maxDownloadBytes: 32 * 1024, maxDecompressedBytes: 4096 },
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'decompressed_too_large');
      assert.deepEqual(result.error.details, { limit: 4096 });
    }
  } finally {
    await server.close();
  }
});

test('拒绝重定向且不发起第二次请求', async () => {
  const hits: string[] = [];
  const server = await startLocalServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url?.startsWith('/redirect')) {
      res.writeHead(302, { location: '/final.yaml' });
      res.end('redirecting');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/yaml' });
    res.end('proxies: []\n');
  });
  try {
    const recorded: RecordedRequest[] = [];
    const result = await fetchAndParseSubscription('https://sub.example.test/redirect', {
      resolve: publicResolver(),
      request: localTransport(server.port, recorded),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'redirect_rejected');
      assert.deepEqual(result.error.details, { status: 302 });
    }
    assert.deepEqual(hits, ['/redirect']);
    assert.equal(recorded.length, 1);
  } finally {
    await server.close();
  }
});

test('HTTP 错误状态分类且错误信息脱敏', async () => {
  let status = 403;
  const server = await startLocalServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'text/html' });
    res.end('<html>expired</html>');
  });
  try {
    for (const value of [403, 404, 500]) {
      status = value;
      const result = await fetchSubscriptionText(
        'https://user:super-secret-password@sub.example.test/private/path?token=secret-token-123',
        {
          resolve: publicResolver(),
          request: localTransport(server.port, []),
        },
      );
      assert.equal(result.ok, false);
      if (result.ok) continue;
      assert.equal(result.error.code, 'http_error');
      assert.deepEqual(result.error.details, { status: value });
      const serialized = JSON.stringify(result.error);
      for (const secret of [
        'super-secret-password',
        'secret-token-123',
        '/private/path',
        'sub.example.test',
        'user:',
      ]) {
        assert.equal(serialized.includes(secret), false, secret);
      }
    }
  } finally {
    await server.close();
  }
});

test('下载体积超限、截断、非法编码与不支持的压缩编码', async () => {
  const yaml = readFixtureText('sources/subscriptions/normal-8c7e.yaml');
  const server = await startLocalServer((req, res) => {
    if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      res.end(yaml);
      return;
    }
    if (req.url === '/truncated') {
      res.writeHead(200, { 'content-type': 'application/yaml', 'content-length': '1000' });
      res.write(Buffer.from('proxies:\n  - name: "截'));
      setTimeout(() => {
        res.socket?.destroy();
      }, 10);
      return;
    }
    if (req.url === '/invalid-utf8') {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      res.end(Buffer.from([0xff, 0xfe, 0x00, 0x01]));
      return;
    }
    if (req.url === '/zstd') {
      res.writeHead(200, { 'content-encoding': 'zstd' });
      res.end('irrelevant');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const large = await fetchAndParseSubscription('https://sub.example.test/large', {
      limits: { maxDownloadBytes: 100, maxDecompressedBytes: 1024 * 1024 },
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(large.ok, false);
    if (!large.ok) {
      assert.equal(large.error.code, 'download_too_large');
      assert.deepEqual(large.error.details, { limit: 100 });
    }

    const truncated = await fetchAndParseSubscription('https://sub.example.test/truncated', {
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(truncated.ok, false);
    if (!truncated.ok) assert.equal(truncated.error.code, 'truncated_response');

    const invalidUtf8 = await fetchAndParseSubscription('https://sub.example.test/invalid-utf8', {
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(invalidUtf8.ok, false);
    if (!invalidUtf8.ok) assert.equal(invalidUtf8.error.code, 'invalid_encoding');

    const unsupported = await fetchAndParseSubscription('https://sub.example.test/zstd', {
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) assert.equal(unsupported.error.code, 'unsupported_encoding');
  } finally {
    await server.close();
  }
});

test('超时终止请求并返回 timeout', async () => {
  const server = await startLocalServer((_req, res) => {
    const timer = setTimeout(() => {
      try {
        res.writeHead(200);
        res.end('proxies: []\n');
      } catch {
        // 忽略超时后连接已关闭
      }
    }, 300);
    timer.unref();
  });
  try {
    const started = Date.now();
    const result = await fetchAndParseSubscription('https://sub.example.test/slow', {
      limits: { timeoutMs: 80 },
      resolve: publicResolver(),
      request: localTransport(server.port, []),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'timeout');
      assert.deepEqual(result.error.details, { timeoutMs: 80 });
    }
    assert.ok(Date.now() - started < 250, '应在超时后尽快返回');
  } finally {
    await server.close();
  }
});

test('非 HTTPS、非法链接和出站校验失败时不发起外连', async () => {
  let connections = 0;
  const listener = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.equal(typeof address, 'object');
  if (typeof address !== 'object' || address === null) return;

  try {
    let requestCalls = 0;
    const request: SubscriptionRequestFunction = () => {
      requestCalls += 1;
      throw new Error('不应发起请求');
    };
    const resolve = publicResolver([], [{ address: '10.9.8.7', family: 4 }]);

    const insecure = await fetchSubscriptionText('http://sub.example.test/sub', { resolve, request });
    assert.equal(insecure.ok, false);
    if (!insecure.ok) assert.equal(insecure.error.code, 'insecure_scheme');

    const invalid = await fetchSubscriptionText('not a url', { resolve, request });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.error.code, 'invalid_url');

    const blocked = await fetchSubscriptionText('https://sub.example.test/sub', { resolve, request });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.error.code, 'outbound_target_blocked');
      assert.deepEqual(blocked.error.details, { reason: 'private' });
      assert.equal(JSON.stringify(blocked.error).includes('10.9.8.7'), false);
    }

    const dual = await fetchSubscriptionText('https://sub.example.test/sub', {
      resolve: publicResolver([], [
        { address: '93.184.216.34', family: 4 },
        { address: '::1', family: 6 },
      ]),
      request,
    });
    assert.equal(dual.ok, false);
    if (!dual.ok) {
      assert.equal(dual.error.code, 'outbound_target_blocked');
      assert.deepEqual(dual.error.details, { reason: 'loopback' });
    }

    const metadata = await fetchSubscriptionText('https://metadata.google.internal/latest', {
      resolve: publicResolver(),
      request,
    });
    assert.equal(metadata.ok, false);
    if (!metadata.ok) {
      assert.equal(metadata.error.code, 'outbound_target_blocked');
      assert.deepEqual(metadata.error.details, { reason: 'metadata' });
    }

    const literal = await fetchSubscriptionText(`https://127.0.0.1:${address.port}/sub`, { request });
    assert.equal(literal.ok, false);
    if (!literal.ok) assert.equal(literal.error.code, 'outbound_target_blocked');

    const mapped = await fetchSubscriptionText('https://[::ffff:169.254.169.254]/latest', { request });
    assert.equal(mapped.ok, false);
    if (!mapped.ok) {
      assert.equal(mapped.error.code, 'outbound_target_blocked');
      assert.deepEqual(mapped.error.details, { reason: 'metadata' });
    }

    assert.equal(requestCalls, 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 0, '校验失败时不得产生任何网络连接');

    // 默认传输不得连接本机回环地址
    const localDoor = await fetchSubscriptionText(`https://127.0.0.1:${address.port}/sub`);
    assert.equal(localDoor.ok, false);
    if (!localDoor.ok) assert.equal(localDoor.error.code, 'outbound_target_blocked');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 0);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

test('DNS 解析失败与网络/TLS 错误分类', async () => {
  let requestCalls = 0;
  const request: SubscriptionRequestFunction = () => {
    requestCalls += 1;
    throw new Error('不应发起请求');
  };
  const dnsFailed = await fetchSubscriptionText('https://sub.example.test/sub', {
    resolve: async () => {
      throw new Error('ENOTFOUND');
    },
    request,
  });
  assert.equal(dnsFailed.ok, false);
  if (!dnsFailed.ok) assert.equal(dnsFailed.error.code, 'dns_resolution_failed');

  const noAddress = await fetchSubscriptionText('https://sub.example.test/sub', {
    resolve: publicResolver([], []),
    request,
  });
  assert.equal(noAddress.ok, false);
  if (!noAddress.ok) assert.equal(noAddress.error.code, 'dns_resolution_failed');
  assert.equal(requestCalls, 0);

  // 真实连接的端口拒绝归为网络错误
  const closedServer = await startLocalServer((_req, res) => {
    res.end();
  });
  const closedPort = closedServer.port;
  await closedServer.close();
  const connectionRefused = await fetchAndParseSubscription('https://sub.example.test/sub', {
    resolve: publicResolver(),
    request: localTransport(closedPort, []),
  });
  assert.equal(connectionRefused.ok, false);
  if (!connectionRefused.ok) assert.equal(connectionRefused.error.code, 'network_error');

  // 证书校验错误归为 TLS 错误
  const tlsRequest: SubscriptionRequestFunction = () => {
    const fake = new EventEmitter() as unknown as ClientRequest;
    (fake as unknown as { destroy: () => void }).destroy = () => {};
    (fake as unknown as { end: () => void }).end = () => {};
    process.nextTick(() => {
      const error = new Error('self signed certificate') as NodeJS.ErrnoException;
      error.code = 'DEPTH_ZERO_SELF_SIGNED_CERT';
      fake.emit('error', error);
    });
    return fake;
  };
  const tlsResult = await fetchAndParseSubscription('https://sub.example.test/sub', {
    resolve: publicResolver(),
    request: tlsRequest,
  });
  assert.equal(tlsResult.ok, false);
  if (!tlsResult.ok) {
    assert.equal(tlsResult.error.code, 'tls_error');
    assert.equal(JSON.stringify(tlsResult.error).includes('sub.example.test'), false);
  }
});

test('故障样例整源拒收：空列表、损坏、不完整与协议不兼容', async () => {
  let body = readFixtureBuffer('sources/responses/empty.yaml');
  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/yaml' });
    res.end(body);
  });
  try {
    const fetchRoute = (url: string, options: { limits?: { maxEntries?: number } } = {}) =>
      fetchAndParseSubscription(url, {
        limits: options.limits,
        resolve: publicResolver(),
        request: localTransport(server.port, []),
      });

    body = readFixtureBuffer('sources/responses/empty.yaml');
    let result = await fetchRoute('https://sub.example.test/empty');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'empty_list');

    body = readFixtureBuffer('sources/responses/corrupt.yaml');
    result = await fetchRoute('https://sub.example.test/corrupt');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'invalid_yaml');

    body = readFixtureBuffer('sources/responses/incomplete.yaml');
    result = await fetchRoute('https://sub.example.test/incomplete');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'incomplete_node');
      assert.deepEqual(result.error.details, { index: 1, field: 'server' });
      assert.equal('value' in result, false);
    }

    body = readFixtureBuffer('sources/subscriptions/normal-8c7e.yaml');
    result = await fetchRoute('https://sub.example.test/eight', { limits: { maxEntries: 7 } });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'too_many_entries');

    body = readFixtureBuffer('sources/subscriptions/normal-200.yaml');
    result = await fetchRoute('https://sub.example.test/200');
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.subscription.nodes.length, 200);

    body = readFixtureBuffer('sources/subscriptions/protocol-incompat.yaml');
    result = await fetchRoute('https://sub.example.test/protocol');
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.subscription.nodes.length, 3);
      assert.equal(result.value.subscription.compatibleCount, 1);
      assert.equal(result.value.subscription.incompatibleCount, 2);
    }
  } finally {
    await server.close();
  }
});
