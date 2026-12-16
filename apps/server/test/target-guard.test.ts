import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import {
  TargetGuardDnsServer,
  validateNodeServerTarget,
  type GuardDnsEvent,
} from '../src/probe/target-guard.ts';
import {
  OutboundValidationError,
  type DnsResolver,
  type LookupAddressRecord,
} from '../src/outbound/index.ts';

function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.split('.')) {
    if (!label) continue;
    const bytes = Buffer.from(label, 'ascii');
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function buildQuery(name: string, type: number, id = 0x1234): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header, encodeName(name), tail]);
}

interface ParsedAnswer {
  type: number;
  ttl: number;
  ip: string;
}

function parseResponse(message: Buffer): {
  id: number;
  rcode: number;
  flags: number;
  answers: ParsedAnswer[];
} {
  const id = message.readUInt16BE(0);
  const flags = message.readUInt16BE(2);
  const ancount = message.readUInt16BE(6);
  let offset = 12;
  while (message[offset] !== 0) {
    if (message[offset] === undefined) throw new Error('bad response');
    offset += 1 + (message[offset] ?? 0);
  }
  offset += 5; // 0 + qtype + qclass
  const answers: ParsedAnswer[] = [];
  for (let i = 0; i < ancount; i += 1) {
    if (message.readUInt16BE(offset) === 0xc00c) {
      offset += 2;
    } else {
      while (message[offset] !== 0) offset += 1 + (message[offset] ?? 0);
      offset += 1;
    }
    const type = message.readUInt16BE(offset);
    offset += 2;
    const klass = message.readUInt16BE(offset);
    assert.equal(klass, 1);
    offset += 2;
    const ttl = message.readUInt32BE(offset);
    offset += 4;
    const rdlength = message.readUInt16BE(offset);
    offset += 2;
    const rdata = message.subarray(offset, offset + rdlength);
    offset += rdlength;
    let ip: string;
    if (type === 1) {
      ip = [...rdata].join('.');
    } else if (type === 28) {
      const groups: string[] = [];
      for (let g = 0; g < 8; g += 1) {
        groups.push(rdata.readUInt16BE(g * 2).toString(16));
      }
      ip = groups.join(':');
    } else {
      ip = rdata.toString('hex');
    }
    answers.push({ type, ttl, ip });
  }
  return { id, rcode: flags & 0x0f, flags, answers };
}

function queryUdp(port: number, packet: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('UDP 查询超时'));
    }, 2000);
    socket.once('message', (message) => {
      clearTimeout(timer);
      socket.close();
      resolve(message);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      socket.close();
      reject(error);
    });
    socket.send(packet, port, '127.0.0.1');
  });
}

function queryTcp(port: number, packet: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('TCP 查询超时'));
    }, 2000);
    let buffer = Buffer.alloc(0);
    socket.on('connect', () => {
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(packet.length, 0);
      socket.write(Buffer.concat([prefix, packet]));
    });
    socket.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
      buffer = Buffer.concat([buffer, bytes]);
      if (buffer.length >= 2) {
        const length = buffer.readUInt16BE(0);
        if (buffer.length >= 2 + length) {
          clearTimeout(timer);
          socket.destroy();
          resolve(buffer.subarray(2, 2 + length));
        }
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

interface ResolverTable {
  records: Map<string, LookupAddressRecord[]>;
  failNext: boolean;
  calls: string[];
}

function createResolverTable(initial: Record<string, LookupAddressRecord[]>): {
  table: ResolverTable;
  resolve: DnsResolver;
} {
  const table: ResolverTable = {
    records: new Map(Object.entries(initial).map(([key, value]) => [key.toLowerCase(), value])),
    failNext: false,
    calls: [],
  };
  const resolve: DnsResolver = async (hostname) => {
    table.calls.push(hostname);
    if (table.failNext) throw new Error('DNS 解析失败');
    return table.records.get(hostname.toLowerCase()) ?? [];
  };
  return { table, resolve };
}

test('DNS 守卫校验 A/AAAA：公网通过、私网/混合双栈整体拒绝、TTL 为 0', async () => {
  const events: GuardDnsEvent[] = [];
  const { table, resolve } = createResolverTable({
    'node-a.test': [{ address: '93.184.216.34', family: 4 }],
    'node-dual.test': [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ],
    'node-aaaa.test': [{ address: '2606:4700:4700::1111', family: 6 }],
    'node-private.test': [{ address: '10.0.0.5', family: 4 }],
    'node-mixed-private.test': [
      { address: '93.184.216.34', family: 4 },
      { address: 'fd00::1', family: 6 },
    ],
    'node-metadata.test': [{ address: '169.254.169.254', family: 4 }],
    'node-loopback.test': [{ address: '127.0.0.1', family: 4 }],
  });
  const server = new TargetGuardDnsServer({ resolve, onEvent: (event) => events.push(event) });
  await server.start();
  try {
    const a = parseResponse(await queryUdp(server.port, buildQuery('node-a.test', 1)));
    assert.equal(a.rcode, 0);
    assert.deepEqual(a.answers, [{ type: 1, ttl: 0, ip: '93.184.216.34' }]);

    const aaaa = parseResponse(await queryUdp(server.port, buildQuery('node-dual.test', 28)));
    assert.equal(aaaa.rcode, 0);
    assert.equal(aaaa.answers.length, 1);
    assert.equal(aaaa.answers[0]?.type, 28);
    assert.equal(aaaa.answers[0]?.ttl, 0);

    const dualA = parseResponse(await queryUdp(server.port, buildQuery('node-dual.test', 1)));
    assert.equal(dualA.rcode, 0);
    assert.equal(dualA.answers[0]?.ip, '93.184.216.34');

    // AAAA-only 域名：A 查询成功但无答案，AAAA 返回地址。
    const emptyA = parseResponse(await queryUdp(server.port, buildQuery('node-aaaa.test', 1)));
    assert.equal(emptyA.rcode, 0);
    assert.equal(emptyA.answers.length, 0);
    const aaaaOnly = parseResponse(await queryUdp(server.port, buildQuery('node-aaaa.test', 28)));
    assert.equal(aaaaOnly.rcode, 0);
    assert.equal(aaaaOnly.answers.length, 1);

    // 私网、元数据、回环、混合双栈（任一地址非公网）全部失败关闭。
    for (const host of [
      'node-private.test',
      'node-metadata.test',
      'node-loopback.test',
      'node-mixed-private.test',
    ]) {
      const response = parseResponse(await queryUdp(server.port, buildQuery(host, 1)));
      assert.equal(response.rcode, 5, host);
      assert.equal(response.answers.length, 0, host);
    }
    const mixedAaaa = parseResponse(await queryUdp(server.port, buildQuery('node-mixed-private.test', 28)));
    assert.equal(mixedAaaa.rcode, 5);
    assert.equal(mixedAaaa.answers.length, 0);

    const rejected = events.find((event) => event.qname === 'node-mixed-private.test');
    assert.equal(rejected?.decision, 'rejected');
    assert.equal(rejected?.addressCount, 0);
    assert.deepEqual(rejected?.addresses, []);
    const allowed = events.find((event) => event.qname === 'node-a.test');
    assert.equal(allowed?.decision, 'allowed');
    assert.equal(allowed?.qtype, 'A');

    // DNS 变化后下一次查询立即返回新地址（守卫本身不缓存）。
    table.records.set('node-a.test', [{ address: '93.184.216.35', family: 4 }]);
    const changed = parseResponse(await queryUdp(server.port, buildQuery('node-a.test', 1)));
    assert.equal(changed.answers[0]?.ip, '93.184.216.35');
    assert.ok(table.calls.filter((call) => call === 'node-a.test').length >= 2);

    // 解析失败返回 SERVFAIL 且无答案。
    table.failNext = true;
    const failed = parseResponse(await queryUdp(server.port, buildQuery('node-a.test', 1)));
    assert.equal(failed.rcode, 2);
    assert.equal(failed.answers.length, 0);
    table.failNext = false;

    // TCP 查询同样可用。
    const tcp = parseResponse(await queryTcp(server.port, buildQuery('node-dual.test', 1)));
    assert.equal(tcp.rcode, 0);
    assert.equal(tcp.answers[0]?.ip, '93.184.216.34');

    // 未知查询类型不返回任何地址。
    const other = parseResponse(await queryUdp(server.port, buildQuery('node-a.test', 65)));
    assert.equal(other.rcode, 0);
    assert.equal(other.answers.length, 0);
  } finally {
    await server.close();
  }
});

test('DNS 守卫默认拒绝非公网；隔离验证可精确放行受控实验地址', async () => {
  const { resolve } = createResolverTable({
    'exit-a.lab.test': [{ address: '172.31.250.21', family: 4 }],
    'other.lab.test': [{ address: '172.31.250.22', family: 4 }],
  });

  const strict = new TargetGuardDnsServer({ resolve });
  await strict.start();
  try {
    const rejected = parseResponse(await queryUdp(strict.port, buildQuery('exit-a.lab.test', 1)));
    assert.equal(rejected.rcode, 5);
    assert.equal(rejected.answers.length, 0);
  } finally {
    await strict.close();
  }

  const allowlab = new TargetGuardDnsServer({
    resolve,
    allowedAddresses: ['172.31.250.21'],
    blockedAddresses: ['172.31.250.21'],
  });
  await allowlab.start();
  try {
    // blockedAddresses 优先于 allowedAddresses。
    const blocked = parseResponse(await queryUdp(allowlab.port, buildQuery('exit-a.lab.test', 1)));
    assert.equal(blocked.rcode, 5);
  } finally {
    await allowlab.close();
  }

  const allowed = new TargetGuardDnsServer({ resolve, allowedAddresses: ['172.31.250.21'] });
  await allowed.start();
  try {
    const ok = parseResponse(await queryUdp(allowed.port, buildQuery('exit-a.lab.test', 1)));
    assert.equal(ok.rcode, 0);
    assert.equal(ok.answers[0]?.ip, '172.31.250.21');
    const other = parseResponse(await queryUdp(allowed.port, buildQuery('other.lab.test', 1)));
    assert.equal(other.rcode, 5);
  } finally {
    await allowed.close();
  }
});

test('validateNodeServerTarget 绑定前校验公网/双栈/DNS 失败', async () => {
  const target = await validateNodeServerTarget('93.184.216.34');
  assert.equal(target.addresses[0]?.address, '93.184.216.34');
  const v6 = await validateNodeServerTarget('[2606:4700:4700::1111]');
  assert.equal(v6.addresses[0]?.family, 6);

  for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1']) {
    await assert.rejects(
      () => validateNodeServerTarget(host),
      (error: unknown) => error instanceof OutboundValidationError && error.kind === 'blocked',
      host,
    );
  }

  const mixed = async (): Promise<LookupAddressRecord[]> => [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 6 },
  ];
  await assert.rejects(
    () => validateNodeServerTarget('dual.example.com', { resolve: mixed }),
    (error: unknown) => error instanceof OutboundValidationError && error.reason === 'loopback',
  );

  await assert.rejects(
    () =>
      validateNodeServerTarget('empty.example.com', {
        resolve: async () => [],
      }),
    (error: unknown) => error instanceof OutboundValidationError && error.kind === 'no_addresses',
  );

  await assert.rejects(
    () =>
      validateNodeServerTarget('fail.example.com', {
        resolve: async () => {
          throw new Error('fail');
        },
      }),
    (error: unknown) => error instanceof OutboundValidationError && error.kind === 'dns_failed',
  );
});
