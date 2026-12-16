import { randomBytes } from 'node:crypto';
import { cpSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { IssuedLinkRecord, ProxyHubStorage } from '../src/storage/index.ts';
import {
  createSourceWithNodes,
  makeRawNode,
  publishRegions,
} from './links-test-helpers.ts';

/** 使用早于测试运行时刻的历史时间，便于宿主机 CLI 以真实时钟采集可信记录。 */
export const RECOVERY_T0 = '2026-12-15T00:00:00.000Z';
export const RECOVERY_T1 = '2026-12-15T01:00:00.000Z';
export const RECOVERY_T2 = '2026-12-15T02:00:00.000Z';
export const RECOVERY_T3 = '2026-12-15T03:00:00.000Z';
export const RECOVERY_T4 = '2026-12-15T04:00:00.000Z';

export const RECOVERY_BASE_URL = 'https://proxyhub.example.com';
export const RECOVERY_OLD_PASSWORD = 'recovery-old-password';
export const RECOVERY_TEMPLATE_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'fixtures',
  'templates',
  'clash',
  'single-provider.yaml',
);

export function recoveryTemplateBytes(): Buffer {
  return readFileSync(RECOVERY_TEMPLATE_PATH);
}

export function recoveryToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface SeededRecoveryVolume {
  tokens: {
    quickClash: string;
    quickQx: string;
    configSubscription: string;
    configProvider: string;
    shadowrocketJp1: string;
    shadowrocketJp3: string;
    deletedSubscription: string;
    deletedProvider: string;
  };
  links: {
    quickClash: IssuedLinkRecord;
    quickQx: IssuedLinkRecord;
    configSubscription: IssuedLinkRecord;
    configProvider: IssuedLinkRecord;
    shadowrocketJp1: IssuedLinkRecord;
    shadowrocketJp3: IssuedLinkRecord;
  };
}

/**
 * 构造一个含来源原始清单、已发布排名、活跃与已删除配置、快捷地址、
 * 完整配置及专属节点地址、有资格与已无资格小火箭链接的测试数据卷。
 */
export function seedRecoveryVolume(
  storage: ProxyHubStorage,
  passwordHash: string,
): SeededRecoveryVolume {
  storage.auth.setAdminCredential({ passwordHash, updatedAt: RECOVERY_T0 });
  storage.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: RECOVERY_T0 });

  createSourceWithNodes(
    storage,
    'src-jp',
    '日本线路',
    [
      makeRawNode('jp-1', '东京 01'),
      makeRawNode('jp-2', '东京 02'),
      makeRawNode('jp-3', '东京 03'),
    ],
    { createdAt: RECOVERY_T0, fetchedAt: RECOVERY_T0 },
  );
  publishRegions(
    storage,
    'batch-1',
    [
      {
        regionCode: 'jp',
        nodes: [
          {
            sourceId: 'src-jp',
            nodeKey: 'jp-1',
            name: '东京 01',
            egressIp: '203.0.113.11',
            latencyMs: 20,
          },
          {
            sourceId: 'src-jp',
            nodeKey: 'jp-2',
            name: '东京 02',
            egressIp: '203.0.113.12',
            latencyMs: 30,
          },
        ],
      },
    ],
    { generatedAt: RECOVERY_T0, publishedAt: RECOVERY_T0 },
  );

  storage.templates.createTemplateVersion({
    id: 'tpl-clash',
    client: 'clash',
    filename: 'single-provider.yaml',
    content: recoveryTemplateBytes(),
    createdAt: RECOVERY_T0,
  });
  storage.configs.createConfigSubscription({
    id: 'cfg-active',
    name: '日常配置',
    client: 'clash',
    templateVersionId: 'tpl-clash',
    replacements: { targetId: 'main' },
    regionLimit: 1,
    shortId: 'CFG234',
    createdAt: RECOVERY_T0,
  });
  storage.configs.createConfigSubscription({
    id: 'cfg-deleted',
    name: '已删除配置',
    client: 'clash',
    templateVersionId: 'tpl-clash',
    replacements: { targetId: 'main' },
    regionLimit: 3,
    shortId: 'DEL234',
    createdAt: RECOVERY_T0,
  });

  const tokens = {
    quickClash: recoveryToken(),
    quickQx: recoveryToken(),
    configSubscription: recoveryToken(),
    configProvider: recoveryToken(),
    shadowrocketJp1: recoveryToken(),
    shadowrocketJp3: recoveryToken(),
    deletedSubscription: recoveryToken(),
    deletedProvider: recoveryToken(),
  };

  const quickClash = storage.links.issueIssuedLink({
    id: 'link-quick-clash',
    kind: 'quick_provider',
    client: 'clash',
    token: tokens.quickClash,
    shortId: 'QKCL23',
    regionLimit: 5,
    createdAt: RECOVERY_T0,
  });
  const quickQx = storage.links.issueIssuedLink({
    id: 'link-quick-qx',
    kind: 'quick_server_remote',
    client: 'qx',
    token: tokens.quickQx,
    shortId: 'QKQX23',
    regionLimit: 3,
    createdAt: RECOVERY_T0,
  });
  const configSubscription = storage.links.issueIssuedLink({
    id: 'link-cfg-sub',
    kind: 'config_subscription',
    client: 'clash',
    token: tokens.configSubscription,
    shortId: 'CFGSUB',
    regionLimit: 1,
    configSubscriptionId: 'cfg-active',
    createdAt: RECOVERY_T0,
  });
  const configProvider = storage.links.issueIssuedLink({
    id: 'link-cfg-prv',
    kind: 'config_provider',
    client: 'clash',
    token: tokens.configProvider,
    shortId: 'CFGPRV',
    regionLimit: 1,
    configSubscriptionId: 'cfg-active',
    createdAt: RECOVERY_T0,
  });
  const shadowrocketJp1 = storage.links.issueIssuedLink({
    id: 'link-rocket-jp1',
    kind: 'shadowrocket_node',
    client: 'shadowrocket',
    token: tokens.shadowrocketJp1,
    shortId: 'RKTJ23',
    sourceId: 'src-jp',
    nodeKey: 'jp-1',
    metadata: { nodeName: '东京 01' },
    createdAt: RECOVERY_T0,
  });
  const shadowrocketJp3 = storage.links.issueIssuedLink({
    id: 'link-rocket-jp3',
    kind: 'shadowrocket_node',
    client: 'shadowrocket',
    token: tokens.shadowrocketJp3,
    shortId: 'RKTJ33',
    sourceId: 'src-jp',
    nodeKey: 'jp-3',
    metadata: { nodeName: '东京 03' },
    createdAt: RECOVERY_T0,
  });

  // 已删除配置及其两条已撤销链接，用于确认恢复不会复活已删除配置的地址。
  storage.links.issueIssuedLink({
    id: 'link-del-sub',
    kind: 'config_subscription',
    client: 'clash',
    token: tokens.deletedSubscription,
    shortId: 'DELSUB',
    regionLimit: 3,
    configSubscriptionId: 'cfg-deleted',
    createdAt: RECOVERY_T0,
  });
  storage.links.issueIssuedLink({
    id: 'link-del-prv',
    kind: 'config_provider',
    client: 'clash',
    token: tokens.deletedProvider,
    shortId: 'DELPRV',
    regionLimit: 3,
    configSubscriptionId: 'cfg-deleted',
    createdAt: RECOVERY_T0,
  });
  storage.configs.deleteConfigSubscription({
    id: 'cfg-deleted',
    reason: 'user_deleted',
    revokedAt: RECOVERY_T1,
  });

  return {
    tokens,
    links: {
      quickClash,
      quickQx,
      configSubscription,
      configProvider,
      shadowrocketJp1,
      shadowrocketJp3,
    },
  };
}

/** 复制整个数据卷目录（含 SQLite WAL 文件），模拟宿主机备份/挂载旧卷。 */
export function copyVolume(dataDir: string, destination: string): void {
  cpSync(dataDir, destination, { recursive: true });
}

export function removeVolume(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}
