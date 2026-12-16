import type { ShortId } from '@proxyhub/contracts';
import type {
  IssuedLinkRecord,
  RecoveryStateRecord,
  RecoveryTrustedCredential,
  RecoveryTrustedPayload,
} from '../storage/index.ts';

export const TRUSTED_RECORD_SCHEMA_VERSION = 1 as const;
export const TRUSTED_RECORD_KIND = 'proxyhub-trusted-state' as const;

/** 换发时写入撤销原因与链接元数据的固定标识。 */
export const RECOVERY_REISSUE_REASON = 'backup_recovery_reissue';
export const DEFAULT_ISOLATION_REASON = 'host_isolation';

export type RecoveryErrorCode =
  | 'INVALID_REQUEST'
  | 'STATE_CONFLICT'
  | 'ALREADY_EXISTS'
  | 'INVALID_TRUSTED_RECORD'
  | 'TRUSTED_RECORD_UNVERIFIED'
  | 'VERIFY_FAILED'
  | 'NOT_FOUND';

export class RecoveryError extends Error {
  readonly code: RecoveryErrorCode;

  constructor(code: RecoveryErrorCode, message: string) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

export interface TrustedStateRecord extends Omit<RecoveryTrustedPayload, 'credential'> {
  schemaVersion: typeof TRUSTED_RECORD_SCHEMA_VERSION;
  kind: typeof TRUSTED_RECORD_KIND;
  instanceId: string;
  capturedAt: string;
  credential: RecoveryTrustedCredential;
  /** 对除 digest 以外全部字段的规范化 JSON 计算的 SHA-256 摘要。 */
  digest: string;
}

export interface TrustedVerificationSummary {
  capturedAt: string;
  backupActiveLinks: number;
  /** 备份中仍有效、但可信记录已撤销（若按备份自动恢复会复活）的地址数量。 */
  backupActiveLinksRevokedByTrust: number;
  backupActiveSessions: number;
  /** 备份中未撤销、但可信记录已撤销的会话数量。 */
  backupActiveSessionsRevokedByTrust: number;
  restoredLinks: number;
  restoredActiveLinks: number;
  restoredSessions: number;
  restoredActiveSessions: number;
  credentialReplaced: boolean;
  deletedConfigs: number;
  revocationRecords: number;
}

export type TrustedVerificationResult =
  | {
      verifiable: true;
      record: TrustedStateRecord;
      summary: TrustedVerificationSummary;
    }
  | {
      verifiable: false;
      /** 机器可读原因；不包含任何敏感内容。 */
      reason:
        | 'invalid_record'
        | 'instance_mismatch'
        | 'stale_record'
        | 'backup_incomplete'
        | 'resource_mismatch';
      message: string;
    };

export interface RecoveryStatusView {
  state: RecoveryStateRecord;
  /** 服务进程是否还受宿主机环境变量强制隔离（仅用于显示，不影响数据卷状态）。 */
  externallyIsolated?: boolean;
}

export interface RecoveryImpact {
  activeSessions: number;
  credentialInitialized: boolean;
  oldLinks: {
    total: number;
    quickClash: number;
    quickQx: number;
    fullConfig: number;
    configProvider: number;
    shadowrocket: number;
  };
  reissue: {
    configSubscriptions: number;
    configSubscriptionLinks: number;
    configProviderLinks: number;
    quickClashLinks: number;
    quickQxLinks: number;
    shadowrocketLinks: number;
  };
  skippedShadowrocketLinks: number;
  configSubscriptions: Array<{
    id: string;
    name: string;
    shortId: ShortId;
    client: 'clash' | 'qx';
    regionLimit: number;
  }>;
  preserved: {
    sources: number;
    templates: number;
    configSubscriptions: number;
    publishedBatchId: string | null;
  };
}

export interface RecoveryRestoreResult {
  action: 'restored';
  releasedAt: string;
  trustedCapturedAt: string;
  summary: TrustedVerificationSummary;
  invalidated: {
    backupActiveLinksRevoked: number;
    backupActiveSessionsRevoked: number;
    credentialReplaced: boolean;
  };
}

export interface RecoveryReissueResult {
  action: 'reissued';
  releasedAt: string;
  revokedOldActiveLinks: number;
  previouslyRevokedLinks: number;
  skippedShadowrocketLinks: number;
  issued: {
    total: number;
    configSubscriptions: number;
    configSubscriptionLinks: number;
    configProviderLinks: number;
    quickProviderLinks: number;
    quickServerRemoteLinks: number;
    shadowrocketLinks: number;
  };
  /** 仅用于调用方与测试核对；CLI 与日志不得输出其中的令牌。 */
  issuedLinks: IssuedLinkRecord[];
}

export interface RecoveryServiceOptions {
  now?: () => string;
  /** 仅测试或扩展使用：覆盖新的链接标识、令牌与短编号生成器。 */
  ids?: Partial<{
    token: () => string;
    shortId: () => ShortId;
    id: () => string;
  }>;
}

export interface TrustedStateExportOptions {
  capturedAt?: string;
}
