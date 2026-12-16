import type { RegionLimit } from '@proxyhub/contracts';

export type SubscriptionClient = 'clash' | 'qx';

/** 模板只有一个目标时自动选中；多个目标必须由用户单选。 */
export type TemplateSelectionMode = 'auto_select' | 'multi_select';

/**
 * 脱敏后的可替换目标：只含展示标签、原文件行号与脱敏域名，
 * 不包含完整 URL、查询参数、令牌或凭据。
 */
export interface TemplateTargetPreview {
  /** Clash 为集合名；QX 为 `line:<原文件物理行号>`。 */
  targetId: string;
  /** Clash 为集合名；QX 为「标签或无标签 · 第 N 行」。 */
  label: string;
  provider: string | null;
  tag: string | null;
  line: number;
  /** 脱敏域名，例如 `subs.example.com/***`。 */
  maskedDomain: string;
}

export interface TemplatePreview {
  format: SubscriptionClient;
  version: {
    sha256: string;
    templateVersionId: string | null;
    filename: string | null;
  };
  sizeBytes: number;
  bom: boolean;
  lineEndings: 'lf' | 'crlf' | 'mixed' | 'none';
  selectionMode: TemplateSelectionMode;
  /** 仅一个目标时的自动选中项；多个目标为 null。 */
  autoSelectedTargetId: string | null;
  /** 本次预览选中的目标；未选择或尚未单选时为 null。 */
  selectedTargetId: string | null;
  selectedTarget: TemplateTargetPreview | null;
  targets: TemplateTargetPreview[];
  sourceCount: number;
  /** 除选中项外仍保留原地址的来源数量。 */
  preservedSourceCount: number;
  targetCount: number;
  /** 除选中项外仍保留原地址的可替换目标数量。 */
  preservedTargetCount: number;
}

export interface StoredTemplate {
  templateVersionId: string;
  filename: string;
  sha256: string;
  createdAt: string;
  preview: TemplatePreview;
}

export interface TemplateCatalogEntry {
  /** 该客户端已保存的模板版本，最近创建的在前。 */
  templates: StoredTemplate[];
}

export interface TemplateCatalog {
  clash: TemplateCatalogEntry;
  qx: TemplateCatalogEntry;
}

export interface ConfigSubscription {
  id: string;
  shortId: string;
  name: string;
  client: SubscriptionClient;
  templateVersionId: string;
  /** 模板文件名。 */
  file: string;
  /** 替换项目标标识（Clash 集合名或 QX `line:<行号>`）。 */
  targetId: string;
  /** 替换项展示标签（Clash 集合名或 QX 标签与行号）。 */
  targetLabel: string;
  targetLine: number;
  /** 该替换项的脱敏域名。 */
  maskedDomain: string;
  limit: RegionLimit;
  /** 完整配置订阅地址；重命名只改显示名称，不改变该地址。 */
  link: string;
  createdAt: string;
}

/** 新建订阅时使用的模板：复用已保存版本，或随本次新订阅上传新文件。 */
export type ConfigTemplateInput =
  | { kind: 'stored'; templateVersionId: string }
  | { kind: 'upload'; filename: string; content: string };

export interface ConfigSubscriptionInput {
  name: string;
  client: SubscriptionClient;
  template: ConfigTemplateInput;
  targetId: string;
  limit: RegionLimit;
}

export type TemplatePreviewInput =
  | {
      kind: 'stored';
      client: SubscriptionClient;
      templateVersionId: string;
      /** 多项模板可指定一个目标获取对应脱敏预览；不传时多项不自动选中。 */
      targetId?: string;
    }
  | {
      kind: 'upload';
      client: SubscriptionClient;
      filename: string;
      content: string;
      targetId?: string;
    };

/**
 * 配置订阅业务区域接口边界。
 * - 模板预览只返回脱敏域名、模板版本、保留来源数量与目标标签/行号；
 * - 写操作携带幂等请求标识（requestId），相同标识与内容的重试返回同一记录；
 * - 模板与配置按独立标识管理，同名或同模板不会覆盖旧记录。
 * 模拟实现见 `mock.ts`；接入后端时以同一接口替换 `createMockSubscriptionsApi`。
 */
export interface SubscriptionsApi {
  getTemplateCatalog(): Promise<TemplateCatalog>;
  previewTemplate(input: TemplatePreviewInput): Promise<TemplatePreview>;
  list(): Promise<ConfigSubscription[]>;
  create(input: ConfigSubscriptionInput, requestId: string): Promise<ConfigSubscription>;
  rename(id: string, name: string): Promise<ConfigSubscription>;
  remove(id: string): Promise<void>;
}
