/** 模板格式：与配置订阅的客户端类型一致。 */
export type TemplateFormat = 'clash' | 'qx';

export type TemplateLineEndings = 'lf' | 'crlf' | 'mixed' | 'none';

/** 单项自动选；多项必须由调用方按 targetId 指定。 */
export type TemplateSelectionMode = 'auto_select' | 'multi_select';

/** 原文件中的半开字节范围 `[start, start + length)`，含 BOM 偏移。 */
export interface TemplateByteSpan {
  start: number;
  length: number;
}

/** Clash 的 url 标量样式；QX 不使用 YAML 引号，为 null。 */
export type TemplateScalarQuote = 'plain' | 'single' | 'double';

export interface TemplateTarget {
  /** Clash 为集合名；QX 为 `line:<原文件物理行号>`。 */
  targetId: string;
  /** 展示标签：Clash 为集合名；QX 为「标签或无标签 · 第 N 行」。 */
  label: string;
  /** Clash 集合名；QX 为 null。 */
  provider: string | null;
  /** QX 的 tag 参数；Clash 或 QX 无标签时为 null。 */
  tag: string | null;
  /** Clash 为集合定义所在行；QX 为订阅行所在原文件物理行号（从 1 开始）。 */
  line: number;
  /** 脱敏域名预览，如 `subs.example.com/***`；不包含协议、路径、参数、令牌或用户信息。 */
  maskedDomain: string;
  /** URL 内容自身的字节范围，不含引号、逗号、参数与注释。 */
  byteSpan: TemplateByteSpan;
}

export interface TemplatePreviewTarget {
  targetId: string;
  label: string;
  provider: string | null;
  tag: string | null;
  line: number;
  maskedDomain: string;
}

export interface TemplateVersionInfo {
  /** 模板原始字节的 SHA-256（十六进制小写）。 */
  sha256: string;
  /** 已保存模板版本的标识；未传入时为 null。 */
  templateVersionId: string | null;
  /** 模板文件名；未传入时为 null。 */
  filename: string | null;
}

export interface ParsedTemplateInfo {
  format: TemplateFormat;
  sha256: string;
  sizeBytes: number;
  bom: boolean;
  lineEndings: TemplateLineEndings;
  selectionMode: TemplateSelectionMode;
  /** 仅一个目标时为该 targetId；多个目标时为 null，表示需由用户单选。 */
  autoSelectedTargetId: string | null;
  targetCount: number;
  targets: TemplateTarget[];
  /** 模板中远程来源总数（Clash：proxy-providers 条目数；QX：server_remote/filter_remote/rewrite_remote 有效行数）。 */
  sourceCount: number;
}

/** 脱敏预览：只包含脱敏域名、模板版本、目标标签与数量，不含完整 URL、参数、凭据或令牌。 */
export interface TemplatePreview {
  format: TemplateFormat;
  version: TemplateVersionInfo;
  sizeBytes: number;
  bom: boolean;
  lineEndings: TemplateLineEndings;
  selectionMode: TemplateSelectionMode;
  selectedTargetId: string;
  selectedTarget: TemplatePreviewTarget;
  targets: TemplatePreviewTarget[];
  sourceCount: number;
  /** 除选中项外仍保留原地址的来源数量。 */
  preservedSourceCount: number;
  targetCount: number;
  /** 除选中项外仍保留原地址的可替换目标数量。 */
  preservedTargetCount: number;
}

export interface TemplateReplacementVerification {
  reparsed: true;
  otherBytesUnchanged: true;
  selectedTargetUpdated: true;
  otherTargetsPreserved: true;
}

export interface TemplateReplacementReport {
  format: TemplateFormat;
  targetId: string;
  /** 原文件中被替换的 URL 字节范围。 */
  originalByteSpan: TemplateByteSpan;
  replacementByteLength: number;
  originalByteLength: number;
  outputByteLength: number;
  outputSha256: string;
  verification: TemplateReplacementVerification;
}

export interface TemplateReplacementResult {
  /** 替换后的完整模板字节；除选中 URL 字节范围外与原文件逐字节一致。 */
  bytes: Buffer;
  report: TemplateReplacementReport;
}

/**
 * 内部解析结果：包含完整 URL 与引号样式，仅供本模块替换/校验使用，
 * 不通过 parseTemplate / previewTemplate 对外暴露。
 */
export interface InternalTemplateTarget extends TemplateTarget {
  url: string;
  hostname: string;
  /** Clash url 标量样式；QX 为 null。 */
  quote: TemplateScalarQuote | null;
}

export interface InternalParsedTemplate {
  format: TemplateFormat;
  sha256: string;
  sizeBytes: number;
  bom: boolean;
  lineEndings: TemplateLineEndings;
  targets: InternalTemplateTarget[];
  sourceCount: number;
}
