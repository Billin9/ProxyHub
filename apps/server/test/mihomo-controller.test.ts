import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  MihomoController,
  MihomoControllerError,
  getConnectionInboundPort,
} from '../src/probe/mihomo-controller.ts';

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface MockController {
  baseUrl: string;
  requests: { method: string; url: string; auth: string | undefined; body: string }[];
  setHandler: (
    handler: (
      request: http.IncomingMessage,
      body: string,
      response: http.ServerResponse,
    ) => void,
  ) => void;
  close: () => Promise<void>;
}

async function startMockController(): Promise<MockController> {
  let handler: (
    request: http.IncomingMessage,
    body: string,
    response: http.ServerResponse,
  ) => void = (_request, _body, response) => {
    response.writeHead(404).end();
  };
  const requests: MockController['requests'] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        auth: request.headers.authorization,
        body,
      });
      handler(request, body, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler: (next) => {
      handler = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function json(response: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(body);
}

test('控制客户端约束：仅回环地址、独立密钥与鉴权校验', async () => {
  for (const baseUrl of [
    'http://example.com:9090',
    'http://10.0.0.1:9090',
    'https://127.0.0.1:9090',
    'http://127.0.0.1',
    'http://user:pass@127.0.0.1:9090',
    'http://127.0.0.1:9090/prefix',
  ]) {
    assert.throws(
      () => new MihomoController({ baseUrl, secret: SECRET }),
      (error: unknown) => error instanceof MihomoControllerError && error.code === 'invalid_options',
      baseUrl,
    );
  }
  assert.throws(
    () => new MihomoController({ baseUrl: 'http://127.0.0.1:9090', secret: 'short' }),
    (error: unknown) => error instanceof MihomoControllerError && error.code === 'invalid_options',
  );

  const mock = await startMockController();
  try {
    mock.setHandler((request, _body, response) => {
      if (request.headers.authorization !== `Bearer ${SECRET}`) {
        response.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized');
        return;
      }
      json(response, 200, { meta: true, version: 'v1.19.34' });
    });
    const controller = new MihomoController({ baseUrl: mock.baseUrl, secret: SECRET });
    await controller.verifyAuth();
    const version = await controller.getVersion();
    assert.equal(version.version, 'v1.19.34');
    assert.equal(version.meta, true);
    assert.equal(mock.requests.every((item) => item.auth === `Bearer ${SECRET}`), false);
    assert.equal(mock.requests[0]?.auth, undefined);
    assert.equal(mock.requests[1]?.auth, `Bearer ${SECRET}`);

    mock.setHandler((_request, _body, response) => {
      json(response, 200, { version: 'v1.19.34' });
    });
    await assert.rejects(
      () => controller.verifyAuth(),
      (error: unknown) => error instanceof MihomoControllerError && error.code === 'auth_not_enforced',
    );
  } finally {
    await mock.close();
  }
});

test('读取配置、规则与代理：解析 Match 规则、节点 404 返回 null', async () => {
  const mock = await startMockController();
  try {
    mock.setHandler((request, _body, response) => {
      if (request.url === '/configs') {
        json(response, 200, { 'allow-lan': false, 'bind-address': '127.0.0.1', mode: 'rule' });
      } else if (request.url === '/rules') {
        json(response, 200, {
          rules: [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT', size: -1 }],
        });
      } else if (request.url === '/proxies') {
        json(response, 200, {
          proxies: {
            'phprobe_node_1': { name: 'phprobe_node_1', type: 'Shadowsocks', alive: true },
            GLOBAL: { name: 'GLOBAL', type: 'Selector', all: ['DIRECT', 'phprobe_node_1'], now: 'DIRECT' },
          },
        });
      } else if (request.url === '/proxies/phprobe_node_1') {
        json(response, 200, { name: 'phprobe_node_1', type: 'Shadowsocks' });
      } else if (request.url === '/proxies/missing') {
        response.writeHead(404).end();
      } else {
        response.writeHead(500).end('boom');
      }
    });
    const controller = new MihomoController({ baseUrl: mock.baseUrl, secret: SECRET });
    const configs = await controller.getConfigs();
    assert.equal(configs['allow-lan'], false);
    const rules = await controller.getRules();
    assert.deepEqual(rules, [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT' }]);
    const proxies = await controller.getProxies();
    assert.equal(proxies['phprobe_node_1']?.type, 'Shadowsocks');
    const found = await controller.getProxy('phprobe_node_1');
    assert.equal(found?.name, 'phprobe_node_1');
    assert.equal(await controller.getProxy('missing'), null);
    await assert.rejects(
      () => controller.getProxy('other'),
      (error: unknown) => error instanceof MihomoControllerError && error.code === 'http_error',
    );
  } finally {
    await mock.close();
  }
});

test('延迟接口显式指定节点：成功、超时与失败映射', async () => {
  const mock = await startMockController();
  try {
    mock.setHandler((request, _body, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/proxies/phprobe_node_1/delay') {
        assert.equal(url.searchParams.get('url'), 'http://203.0.113.10/stub/ip');
        assert.equal(url.searchParams.get('timeout'), '1234');
        assert.equal(url.searchParams.get('expected'), '200-299');
        json(response, 200, { delay: 87 });
      } else if (url.pathname === '/proxies/slow/delay') {
        response.writeHead(504, { 'Content-Type': 'application/json' }).end('{"message":"Timeout"}');
      } else if (url.pathname === '/proxies/dead/delay') {
        response.writeHead(503, { 'Content-Type': 'application/json' }).end('{"message":"An error occurred"}');
      } else if (url.pathname === '/proxies/missing/delay') {
        response.writeHead(404).end();
      } else if (url.pathname === '/proxies/weird/delay') {
        json(response, 200, { delay: 0 });
      } else {
        response.writeHead(401).end();
      }
    });
    const controller = new MihomoController({ baseUrl: mock.baseUrl, secret: SECRET });
    const ok = await controller.measureDelay('phprobe_node_1', {
      url: 'http://203.0.113.10/stub/ip',
      timeoutMs: 1234,
      expected: '200-299',
    });
    assert.deepEqual(ok, { state: 'measured', ms: 87 });
    assert.deepEqual(
      await controller.measureDelay('slow', { url: 'http://203.0.113.10/', timeoutMs: 100 }),
      { state: 'failed', httpStatus: 504, reason: 'timeout' },
    );
    assert.deepEqual(
      await controller.measureDelay('dead', { url: 'http://203.0.113.10/', timeoutMs: 100 }),
      { state: 'failed', httpStatus: 503, reason: 'proxy_error' },
    );
    assert.deepEqual(
      await controller.measureDelay('missing', { url: 'http://203.0.113.10/', timeoutMs: 100 }),
      { state: 'failed', httpStatus: 404, reason: 'proxy_missing' },
    );
    assert.deepEqual(
      await controller.measureDelay('weird', { url: 'http://203.0.113.10/', timeoutMs: 100 }),
      { state: 'failed', httpStatus: 200, reason: 'invalid_delay' },
    );
  } finally {
    await mock.close();
  }
});

test('显式节点延迟请求取消后关闭在途控制接口连接', async () => {
  const mock = await startMockController();
  const abort = new AbortController();
  const received = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  try {
    mock.setHandler((_request, _body, response) => {
      response.on('close', () => closed.resolve());
      received.resolve();
    });
    const controller = new MihomoController({ baseUrl: mock.baseUrl, secret: SECRET });
    const result = controller.measureDelay('phprobe_node_1', {
      url: 'http://203.0.113.10/', timeoutMs: 1000, signal: abort.signal,
    });
    await received.promise;
    abort.abort();
    assert.deepEqual(await result, { state: 'failed', httpStatus: null, reason: 'aborted' });
    await closed.promise;
    const url = new URL(mock.requests[0]!.url, mock.baseUrl);
    assert.equal(url.pathname, '/proxies/phprobe_node_1/delay');
    assert.equal(url.searchParams.get('timeout'), '1000');
  } finally {
    await mock.close();
  }
});

test('重载配置、连接列表与关闭连接：不泄露密钥', async () => {
  const mock = await startMockController();
  try {
    let reloadMode: 'ok' | 'fail' = 'ok';
    mock.setHandler((request, body, response) => {
      if (request.method === 'PUT' && (request.url ?? '').startsWith('/configs')) {
        if (reloadMode === 'fail') {
          response.writeHead(400).end(`bad config ${SECRET}`);
          return;
        }
        const parsed = JSON.parse(body) as { path?: string };
        assert.match(parsed.path ?? '', /probe-config/);
        response.writeHead(204).end();
      } else if (request.method === 'GET' && request.url === '/connections') {
        json(response, 200, {
          connections: [
            {
              id: 'conn-1',
              metadata: { inboundIP: '127.0.0.1', inboundPort: '20001', inboundName: 'phprobe_in_1' },
              chains: ['phprobe_node_1'],
            },
            {
              id: 'conn-2',
              metadata: { inboundPort: 20002, inboundName: 'phprobe_in_2' },
              chains: ['phprobe_node_2'],
            },
          ],
          downloadTotal: 0,
          uploadTotal: 0,
        });
      } else if (request.method === 'GET' && request.url === '/connections-empty') {
        json(response, 200, { connections: null });
      } else if (request.method === 'DELETE' && request.url === '/connections/conn-1') {
        response.writeHead(204).end();
      } else if (request.method === 'DELETE' && request.url === '/connections/missing') {
        response.writeHead(404).end();
      } else if (request.method === 'DELETE' && request.url === '/connections/err') {
        response.writeHead(500).end();
      } else {
        response.writeHead(404).end();
      }
    });
    const controller = new MihomoController({ baseUrl: mock.baseUrl, secret: SECRET });
    await controller.reloadConfig('/tmp/probe-config-0001.yaml');
    const reloadRequest = mock.requests[0];
    assert.equal(reloadRequest?.method, 'PUT');
    assert.equal(reloadRequest?.url, '/configs?force=true');
    assert.equal(reloadRequest?.auth, `Bearer ${SECRET}`);

    const connections = await controller.getConnections();
    assert.equal(connections.length, 2);
    assert.equal(getConnectionInboundPort(connections[0]!), '20001');
    assert.equal(getConnectionInboundPort(connections[1]!), '20002');
    assert.deepEqual(connections[0]?.chains, ['phprobe_node_1']);
    await controller.closeConnection('conn-1');
    await controller.closeConnection('missing');
    await assert.rejects(
      () => controller.closeConnection('err'),
      (error: unknown) => error instanceof MihomoControllerError && error.code === 'http_error',
    );

    reloadMode = 'fail';
    await assert.rejects(
      () => controller.reloadConfig('/tmp/probe-config-0002.yaml'),
      (error: unknown) =>
        error instanceof MihomoControllerError &&
        error.code === 'reload_failed' &&
        !error.message.includes(SECRET),
    );
  } finally {
    await mock.close();
  }
});
