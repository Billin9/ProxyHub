import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ConfigSubscriptionService } from '../src/configs/index.ts';
import { LinkError, LinkService } from '../src/links/index.ts';
import { createLinkService } from './links-test-helpers.ts';
import {
  createNodeStorageFs,
  type StorageFs,
} from '../src/storage/index.ts';
import { createTempStorage } from './storage-test-helpers.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'templates');
const TEMPLATE_CONTENT = readFileSync(
  path.join(FIXTURES, 'clash', 'multi-provider.yaml'),
  'utf8',
);
const REQUEST_ONE = randomUUID();

function uploadInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '原子测试',
    client: 'clash',
    template: {
      kind: 'upload',
      filename: 'multi-provider.yaml',
      content: TEMPLATE_CONTENT,
    },
    targetId: 'daily',
    regionLimit: 1,
    ...overrides,
  };
}

test('事务内任一步失败时模板文件、配置、链接与幂等记录整体回滚', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    // 短编号生成器始终返回同一值：配置写入后签发两个链接时必然失败，触发整事务回滚。
    const linkService = createLinkService(storage, {
      ids: { shortId: () => 'AAAAAA' },
    });
    const service = new ConfigSubscriptionService({ storage, linkService });
    assert.throws(
      () => service.createSubscription(uploadInput(), { requestId: REQUEST_ONE }),
      (error: unknown) => error instanceof LinkError && error.code === 'ALREADY_EXISTS',
    );
    assert.equal(storage.templates.listTemplateVersions().length, 0);
    assert.equal(storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 0);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 0);
    assert.equal(
      storage.idempotency.getIdempotencyRecord({
        requestId: REQUEST_ONE,
        method: 'POST',
        path: '/api/config-subscriptions',
      }),
      null,
    );
    assert.deepEqual(readdirSync(path.join(temp.dataDir, 'templates')), []);

    // 使用正常生成器后同一请求标识未被占用，可成功保存一份记录与两个独立令牌。
    const normalService = new ConfigSubscriptionService({
      storage,
      linkService: createLinkService(storage),
    });
    const created = normalService.createSubscription(uploadInput(), {
      requestId: REQUEST_ONE,
    });
    assert.equal(created.replayed, false);
    assert.equal(storage.templates.listTemplateVersions().length, 1);
    assert.equal(storage.configs.listConfigSubscriptions().length, 1);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 2);
    assert.equal(readdirSync(path.join(temp.dataDir, 'templates')).length, 1);
  } finally {
    temp.dispose();
  }
});

test('模板文件写入失败时保存整体失败且不留下部分记录', () => {
  const baseFs = createNodeStorageFs();
  const failingFs: StorageFs = {
    ...baseFs,
    writeAtomic(filePath, data) {
      if (filePath.includes(`${path.sep}templates${path.sep}`)) {
        throw new Error('模拟磁盘写满');
      }
      baseFs.writeAtomic(filePath, data);
    },
  };
  const temp = createTempStorage({ fs: failingFs });
  try {
    const { storage } = temp;
    const service = new ConfigSubscriptionService({
      storage,
      linkService: createLinkService(storage),
    });
    assert.throws(
      () => service.createSubscription(uploadInput(), { requestId: randomUUID() }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'STORAGE_WRITE_FAILED',
    );
    assert.equal(storage.templates.listTemplateVersions().length, 0);
    assert.equal(storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 0);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 0);
  } finally {
    temp.dispose();
  }
});

test('相同创建时间下新订阅仍排在最前，模板目录同样最近上传在前', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const linkService = new LinkService(storage, {
      baseUrl: 'https://proxyhub.example.com',
      now: () => '2026-12-17T00:00:00.000Z',
    });
    const service = new ConfigSubscriptionService({
      storage,
      linkService,
      now: () => '2026-12-17T00:00:00.000Z',
    });
    const first = service.createSubscription(
      uploadInput({
        template: {
          kind: 'upload',
          filename: 'first.yaml',
          content: readFileSync(path.join(FIXTURES, 'clash', 'single-provider.yaml'), 'utf8'),
        },
        targetId: 'main',
      }),
      { requestId: randomUUID(), createdAt: '2026-12-17T00:00:00.000Z' },
    );
    const second = service.createSubscription(
      uploadInput({
        template: {
          kind: 'upload',
          filename: 'second.yaml',
          content: readFileSync(path.join(FIXTURES, 'clash', 'path-omitted.yaml'), 'utf8'),
        },
        targetId: 'main',
      }),
      { requestId: randomUUID(), createdAt: '2026-12-17T00:00:00.000Z' },
    );
    assert.equal(first.config.createdAt, second.config.createdAt);
    assert.deepEqual(
      service.listSubscriptions().map((item) => item.id),
      [second.config.id, first.config.id],
    );
    const catalog = service.listTemplateCatalog();
    assert.deepEqual(
      catalog.clash.templates.map((item) => item.filename),
      ['second.yaml', 'first.yaml'],
    );
  } finally {
    temp.dispose();
  }
});
