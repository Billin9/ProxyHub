import {
  templateError,
  templateFailure,
  templateSuccess,
  type TemplateResult,
} from './errors.ts';
import type { TemplateParseOptions } from './limits.ts';
import { parseTemplateBytes, prepareTemplateSource } from './parse.ts';
import type { TemplateSource } from './bytes.ts';
import type {
  InternalTemplateTarget,
  TemplateFormat,
  TemplatePreview,
  TemplatePreviewTarget,
} from './types.ts';

export interface TemplatePreviewOptions extends TemplateParseOptions {
  /** 选中的替换项。仅一个目标时可省略（自动选中）；多个目标时必须提供。 */
  targetId?: string;
  /** 已保存的模板版本标识（可选，用于预览显示）。 */
  templateVersionId?: string;
  /** 模板文件名（可选，用于预览显示）。 */
  filename?: string;
}

function toPreviewTarget(target: InternalTemplateTarget): TemplatePreviewTarget {
  return {
    targetId: target.targetId,
    label: target.label,
    provider: target.provider,
    tag: target.tag,
    line: target.line,
    maskedDomain: target.maskedDomain,
  };
}

/**
 * 生成脱敏预览：只暴露脱敏域名、模板版本、目标标签/行号与保留来源数量。
 * 不包含完整 URL、查询参数、令牌、凭据或请求头；不执行脚本、不访问外部资源。
 */
export function previewTemplate(
  format: TemplateFormat,
  source: TemplateSource,
  options: TemplatePreviewOptions = {},
): TemplateResult<TemplatePreview> {
  const prepared = prepareTemplateSource(source, options);
  if (!prepared.ok) return prepared;
  const parsed = parseTemplateBytes(format, prepared.value.bytes, prepared.value.limits);
  if (!parsed.ok) return parsed;
  const internal = parsed.value;

  let selected: InternalTemplateTarget | undefined;
  if (options.targetId !== undefined) {
    selected = internal.targets.find((target) => target.targetId === options.targetId);
    if (!selected) {
      return templateFailure(templateError('unknown_target'));
    }
  } else if (internal.targets.length === 1) {
    selected = internal.targets[0];
  } else {
    return templateFailure(templateError('target_required'));
  }
  if (!selected) {
    return templateFailure(templateError('no_target'));
  }

  const targets = internal.targets.map(toPreviewTarget);
  const selectedTarget = toPreviewTarget(selected);
  const single = internal.targets.length === 1;
  return templateSuccess({
    format: internal.format,
    version: {
      sha256: internal.sha256,
      templateVersionId: options.templateVersionId ?? null,
      filename: options.filename ?? null,
    },
    sizeBytes: internal.sizeBytes,
    bom: internal.bom,
    lineEndings: internal.lineEndings,
    selectionMode: single ? 'auto_select' : 'multi_select',
    selectedTargetId: selected.targetId,
    selectedTarget,
    targets,
    sourceCount: internal.sourceCount,
    preservedSourceCount: Math.max(0, internal.sourceCount - 1),
    targetCount: internal.targets.length,
    preservedTargetCount: Math.max(0, internal.targets.length - 1),
  });
}
