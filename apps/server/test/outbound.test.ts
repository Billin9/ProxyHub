import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  OutboundValidationError,
  classifyIpAddress,
  createGuardedLookup,
  createPinnedLookup,
  isPublicIpAddress,
  validateOutboundHost,
  type DnsResolver,
  type LookupAddressRecord,
} from '../src/outbound/index.ts';

test('IPv4 公网与保留/内网/元数据地址分类', () => {
  for (const address of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '169.254.169.254',
    '169.254.170.2',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.192',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
  ]) {
    assert.equal(isPublicIpAddress(address), false, address);
    assert.notEqual(classifyIpAddress(address).reason, null, address);
  }

  for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '104.18.32.7', '172.32.0.1']) {
    assert.equal(isPublicIpAddress(address), true, address);
  }
  assert.equal(classifyIpAddress('169.254.169.254').reason, 'metadata');
  assert.equal(classifyIpAddress('100.100.100.200').reason, 'metadata');
  assert.equal(classifyIpAddress('127.0.0.1').reason, 'loopback');
  assert.equal(classifyIpAddress('10.1.2.3').reason, 'private');
  assert.equal(classifyIpAddress('198.51.100.10').reason, 'documentation');
  assert.equal(classifyIpAddress('not-an-ip').reason, 'invalid_address');
});

test('IPv6 公网、映射地址、链路本地与元数据地址分类', () => {
  for (const address of [
    '::',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    'ff02::1',
    '2001:db8::1',
    '64:ff9b::a00:1',
    '2002:7f00:1::',
    'fec0::1',
    '100::1',
    '2001::1',
  ]) {
    assert.equal(isPublicIpAddress(address), false, address);
  }

  for (const address of [
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2400:3200::1',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isPublicIpAddress(address), true, address);
  }
  assert.equal(classifyIpAddress('::ffff:127.0.0.1').reason, 'loopback');
  assert.equal(classifyIpAddress('fd00:ec2::254').reason, 'metadata');
  assert.equal(classifyIpAddress('fe80::1').reason, 'link_local');
  assert.equal(classifyIpAddress('2001:db8::1').reason, 'documentation');
  assert.equal(classifyIpAddress('fe80::1%eth0').reason, 'invalid_address');
});

test('校验主机名：公网、双栈与混合解析结果', async () => {
  const calls: string[] = [];
  const resolver: DnsResolver = async (hostname) => {
    calls.push(hostname);
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ];
  };
  const target = await validateOutboundHost('Sub.Example.COM.', { resolve: resolver });
  assert.equal(target.hostname, 'sub.example.com');
  assert.equal(target.addresses.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'sub.example.com');

  const mixedCalls: string[] = [];
  const mixedResolver: DnsResolver = async () => {
    mixedCalls.push('called');
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '::1', family: 6 },
    ];
  };
  await assert.rejects(
    () => validateOutboundHost('dual.example.com', { resolve: mixedResolver }),
    (error: unknown) =>
      error instanceof OutboundValidationError &&
      error.kind === 'blocked' &&
      error.reason === 'loopback',
  );
  assert.equal(mixedCalls.length, 1);

  await assert.rejects(
    () =>
      validateOutboundHost('private.example.com', {
        resolve: async () => [{ address: '10.9.8.7', family: 4 }],
      }),
    (error: unknown) =>
      error instanceof OutboundValidationError &&
      error.kind === 'blocked' &&
      error.reason === 'private',
  );

  await assert.rejects(
    () =>
      validateOutboundHost('empty.example.com', {
        resolve: async () => [],
      }),
    (error: unknown) => error instanceof OutboundValidationError && error.kind === 'no_addresses',
  );

  await assert.rejects(
    () =>
      validateOutboundHost('dns.example.com', {
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    (error: unknown) => error instanceof OutboundValidationError && error.kind === 'dns_failed',
  );
});

test('IP 字面量与本地/元数据主机名在解析前拦截', async () => {
  let resolverCalls = 0;
  const resolver: DnsResolver = async () => {
    resolverCalls += 1;
    return [{ address: '93.184.216.34', family: 4 }];
  };

  for (const host of [
    '127.0.0.1',
    '10.0.0.5',
    '169.254.169.254',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    'localhost',
    'metadata.google.internal',
    'foo.localhost',
    '0x7f000001',
    '2130706433',
  ]) {
    await assert.rejects(
      () => validateOutboundHost(host, { resolve: resolver }),
      (error: unknown) => error instanceof OutboundValidationError && error.kind === 'blocked',
      host,
    );
  }
  assert.equal(resolverCalls, 0);

  const pub = await validateOutboundHost('8.8.8.8', { resolve: resolver });
  assert.equal(pub.addresses[0]?.address, '8.8.8.8');
  assert.equal(pub.addresses[0]?.family, 4);
  const pub6 = await validateOutboundHost('[2606:4700:4700::1111]', { resolve: resolver });
  assert.equal(pub6.addresses[0]?.family, 6);
  assert.equal(resolverCalls, 0);

  await assert.rejects(
    () =>
      validateOutboundHost('93.184.216.34', {
        resolve: resolver,
        blockedAddresses: ['93.184.216.34'],
      }),
    (error: unknown) =>
      error instanceof OutboundValidationError && error.reason === 'blocked_address',
  );
});

function lookupAll(
  lookup: ReturnType<typeof createGuardedLookup>,
  hostname: string,
): Promise<LookupAddressRecord[]> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true, family: 0 }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      if (!Array.isArray(addresses)) {
        reject(new Error('expected address array'));
        return;
      }
      resolve(
        addresses.map((item) => ({
          address: item.address,
          family: item.family === 6 ? 6 : 4,
        })),
      );
    });
  });
}

test('连接阶段 lookup 重新校验 DNS 变化并拒绝非公网地址', async () => {
  let mode: 'public' | 'private' = 'public';
  const resolver: DnsResolver = async () =>
    mode === 'public'
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '192.168.1.10', family: 4 }];

  const lookup = createGuardedLookup({ resolve: resolver });
  const first = await lookupAll(lookup, 'sub.example.com');
  assert.deepEqual(first, [{ address: '93.184.216.34', family: 4 }]);

  mode = 'private';
  await assert.rejects(
    () => lookupAll(lookup, 'sub.example.com'),
    (error: NodeJS.ErrnoException) => error.code === 'ERR_OUTBOUND_BLOCKED',
  );

  mode = 'public';
  const familyLookup = createGuardedLookup({ resolve: resolver });
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        familyLookup('sub.example.com', { family: 6 }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    (error: NodeJS.ErrnoException) => error.code === 'ENOTFOUND',
  );
});

test('pinned lookup 只返回已校验地址且再次核验', async () => {
  let resolverCalls = 0;
  const validator: DnsResolver = async () => {
    resolverCalls += 1;
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const target = await validateOutboundHost('sub.example.com', { resolve: validator });
  assert.equal(resolverCalls, 1);

  const pinned = createPinnedLookup(target.addresses);
  const result = await lookupAll(pinned, 'sub.example.com');
  assert.deepEqual(result, [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(resolverCalls, 1, 'pinned lookup 不应重新查询 DNS');

  const tampered = createPinnedLookup([
    { address: '127.0.0.1', family: 4, key: '4:127.0.0.1' },
  ]);
  await assert.rejects(
    () => lookupAll(tampered, 'sub.example.com'),
    (error: NodeJS.ErrnoException) => error.code === 'ERR_OUTBOUND_BLOCKED',
  );
});

test('被拦截目标不会产生任何外连', async () => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.equal(typeof address, 'object');
    if (typeof address !== 'object' || address === null) return;
    for (const host of ['127.0.0.1', 'localhost']) {
      await assert.rejects(
        () => validateOutboundHost(host),
        (error: unknown) => error instanceof OutboundValidationError && error.kind === 'blocked',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
