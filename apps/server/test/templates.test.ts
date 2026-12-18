import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isSensitiveHeaderName,
  parseTemplate,
  previewTemplate,
  replaceTemplateTarget,
  type TemplateError,
  type TemplateErrorCode,
  type TemplateFormat,
  type TemplateResult,
} from '../src/templates/index.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures');
const TEMPLATES = path.join(FIXTURES, 'templates');

interface FixtureSpan {
  start: number;
  length: number;
}

interface FixtureTarget {
  target_id: string;
  label: string;
  provider?: string;
  tag?: string | null;
  line: number;
  url?: string;
  preview_masked_domain: string;
  byte_span: FixtureSpan;
  duplicate_keys?: string[];
}

interface FixtureTemplate {
  file: string;
  format: TemplateFormat;
  mode: 'auto_select' | 'multi_select' | 'reject_save';
  reject_reason: TemplateErrorCode | null;
  bom: boolean;
  line_endings: string;
  size_bytes: number;
  sha256: string;
  target_count: number;
  targets: FixtureTarget[];
  expected_selected_provider?: string;
  expected_selected_line?: number;
  duplicate_key_lines?: number[];
}

interface FixtureIndex {
  templates: FixtureTemplate[];
}

function loadIndex(): FixtureIndex {
  const json = readFileSync(path.join(TEMPLATES, 'index.json'), 'utf8');
  return JSON.parse(json) as FixtureIndex;
}

function readTemplate(entry: FixtureTemplate): Buffer {
  return readFileSync(path.join(FIXTURES, entry.file));
}

function expectOk<T>(result: TemplateResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error));
  if (!result.ok) throw new Error('unreachable');
  return result.value;
}

function expectError<T>(result: TemplateResult<T>, code: TemplateErrorCode | string): TemplateError {
  assert.equal(result.ok, false, `预期失败（${code}）`);
  if (result.ok) throw new Error('unreachable');
  assert.equal(result.error.code, code);
  assert.ok(result.error.message.length > 0);
  return result.error;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

const index = loadIndex();
const validTemplates = index.templates.filter((entry) => entry.mode !== 'reject_save');
const rejectedTemplates = index.templates.filter((entry) => entry.mode === 'reject_save');

test('两格式模板解析与夹具索引逐项一致（目标、标签、行号、字节范围、哈希）', () => {
  for (const entry of index.templates) {
    const raw = readTemplate(entry);
    const result = parseTemplate(entry.format, raw);
    if (entry.mode === 'reject_save') {
      assert.equal(result.ok, false, entry.file);
      if (result.ok) continue;
      assert.equal(result.error.code, entry.reject_reason, entry.file);
      continue;
    }
    const parsed = expectOk(result);
    assert.equal(parsed.format, entry.format, entry.file);
    assert.equal(parsed.sha256, entry.sha256, entry.file);
    assert.equal(parsed.sizeBytes, entry.size_bytes, entry.file);
    assert.equal(parsed.bom, entry.bom, entry.file);
    assert.equal(parsed.lineEndings, entry.line_endings, entry.file);
    assert.equal(parsed.selectionMode, entry.mode, entry.file);
    assert.equal(parsed.targetCount, entry.target_count, entry.file);
    assert.equal(
      parsed.autoSelectedTargetId,
      entry.mode === 'auto_select' ? entry.targets[0]?.target_id : null,
      entry.file,
    );
    assert.equal(parsed.targets.length, entry.targets.length, entry.file);
    assert.ok(parsed.sourceCount >= parsed.targetCount, entry.file);

    for (let i = 0; i < entry.targets.length; i += 1) {
      const expected = entry.targets[i]!;
      const actual = parsed.targets[i]!;
      assert.equal(actual.targetId, expected.target_id, `${entry.file} 目标 ${i}`);
      assert.equal(actual.label, expected.label, `${entry.file} 标签 ${i}`);
      assert.equal(actual.line, expected.line, `${entry.file} 行号 ${i}`);
      assert.equal(actual.maskedDomain, expected.preview_masked_domain, entry.file);
      assert.deepEqual(actual.byteSpan, expected.byte_span, `${entry.file} 字节范围 ${i}`);
      if (entry.format === 'clash') {
        assert.equal(actual.provider, expected.provider, entry.file);
        assert.equal(actual.tag, null, entry.file);
      } else {
        assert.equal(actual.provider, null, entry.file);
        assert.equal(actual.tag, expected.tag ?? null, entry.file);
      }
      // 字节范围只覆盖 URL 内容本身，不含引号、逗号、参数或注释；并验证含 BOM 偏移。
      const slice = raw
        .subarray(expected.byte_span.start, expected.byte_span.start + expected.byte_span.length)
        .toString('utf8');
      assert.equal(slice, expected.url, `${entry.file} 字节切片 ${i}`);
    }

    // 解析结果不暴露完整 URL、路径、令牌或参数。
    const serialized = JSON.stringify(parsed);
    assert.equal(serialized.includes('https://'), false, entry.file);
    assert.equal(serialized.includes('token='), false, entry.file);
  }
});

test('Clash 仅拒绝涉及集合或其祖先的锚点、别名，并检查其他区域的别名有效性', () => {
  const validProvider = '    type: http\n    url: https://subs.proxyhub-fixture.invalid/fixture.yaml\n';
  const providers = `proxy-providers:\n  main:\n${validProvider}`;
  const cases = {
    '整个集合由别名定义': `defaults: &shared\n  main:\n${validProvider}proxy-providers: *shared\n`,
    '单个集合由别名定义': `defaults: &shared\n${validProvider}proxy-providers:\n  main: *shared\n`,
    '外部区域引用集合': `proxy-providers:\n  main: &shared\n${validProvider}other: [*shared]\n`,
    '外部区域引用 URL': `${providers.replace('url: ', 'url: &shared ')}other: *shared\n`,
    '外部区域引用 URL 的祖先': `${providers.replace('proxy-providers:', 'proxy-providers: &shared')}other: *shared\n`,
    '根映射被引用': `&shared\n${providers}other: *shared\n`,
    '集合子树内引用外部值': `other: &shared 3600\n${providers}    interval: *shared\n`,
    '集合子树内未被引用的锚点': `${providers}    interval: &shared 3600\n`,
  };
  for (const [label, yaml] of Object.entries(cases)) {
    const result = parseTemplate('clash', yaml);
    assert.equal(result.ok, false, label);
    expectError(result, 'shared_reference_ambiguity');
  }

  const unreferenced = providers.replace('proxy-providers:', 'proxy-providers: &shared');
  expectOk(parseTemplate('clash', unreferenced));
  expectOk(parseTemplate('clash', `${unreferenced}dns: { fallback: &shared [], policy: *shared }\n`));
  expectError(parseTemplate('clash', `${providers}dns: { fallback: *missing }\n`), 'invalid_template');
  expectError(
    parseTemplate('clash', `${providers}dns: { fallback: &shared [], policy: [*shared, [[deep]]] }\n`, {
      limits: { maxParseDepth: 5 },
    }),
    'parse_depth_exceeded',
  );
});

test('阻止保存的四类原因与夹具一致，错误信息不泄露模板内容', () => {
  const expectedByFile: Record<string, string> = {
    'templates/clash/reject-no-target.yaml': 'no_target',
    'templates/clash/reject-duplicate-key.yaml': 'duplicate_key',
    'templates/clash/reject-shared-reference.yaml': 'shared_reference_ambiguity',
    'templates/clash/reject-sensitive-headers.yaml': 'sensitive_headers',
    'templates/qx/reject-no-target.conf': 'no_target',
    'templates/qx/reject-duplicate-key.conf': 'duplicate_key',
  };
  assert.equal(rejectedTemplates.length, 6);
  for (const entry of rejectedTemplates) {
    const raw = readTemplate(entry);
    const result = parseTemplate(entry.format, raw);
    const error = expectError(result, expectedByFile[entry.file]!);
    assert.equal(entry.reject_reason, expectedByFile[entry.file]);
    const serialized = JSON.stringify(result);
    for (const secret of [
      'fixture-fake-secret-token-do-not-use',
      'fixture-fake-cookie-do-not-use',
      'Bearer',
      'https://',
      'token=',
      'shared-primary',
      'duplicate-first',
      'duplicate-second',
    ]) {
      assert.equal(serialized.includes(secret), false, `${entry.file} 泄露 ${secret}`);
    }
    if (entry.file.endsWith('reject-duplicate-key.conf')) {
      assert.equal(error.details?.line, 14);
      assert.equal(error.details?.key, 'tag');
    }
  }
});

test('单项自动选、多项必须单选，脱敏预览隐藏 URL、参数与凭据', () => {
  const single = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/single-provider.yaml'))!,
  );
  const singlePreview = expectOk(
    previewTemplate('clash', single, {
      templateVersionId: 'tv-single-001',
      filename: 'single-provider.yaml',
    }),
  );
  assert.equal(singlePreview.format, 'clash');
  assert.equal(singlePreview.selectionMode, 'auto_select');
  assert.equal(singlePreview.selectedTargetId, 'main');
  assert.equal(singlePreview.selectedTarget.maskedDomain, 'subs.proxyhub-fixture.invalid/***');
  assert.equal(singlePreview.version.sha256, sha256(single));
  assert.equal(singlePreview.version.templateVersionId, 'tv-single-001');
  assert.equal(singlePreview.version.filename, 'single-provider.yaml');
  assert.equal(singlePreview.preservedSourceCount, 0);
  assert.equal(singlePreview.preservedTargetCount, 0);
  const singleJson = JSON.stringify(singlePreview);
  for (const forbidden of [
    'https://',
    'token=',
    'fixture-single-token-001',
    'health.proxyhub-fixture.invalid',
    'generate_204',
    'interval',
    '3600',
    'mixed-port',
  ]) {
    assert.equal(singleJson.includes(forbidden), false, `预览泄露 ${forbidden}`);
  }

  const multi = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/multi-provider.yaml'))!,
  );
  expectError(previewTemplate('clash', multi), 'target_required');
  const dailyPreview = expectOk(previewTemplate('clash', multi, { targetId: 'daily' }));
  assert.equal(dailyPreview.selectionMode, 'multi_select');
  assert.equal(dailyPreview.selectedTargetId, 'daily');
  assert.deepEqual(
    dailyPreview.targets.map((target) => target.targetId),
    ['daily', 'backup'],
  );
  assert.deepEqual(
    dailyPreview.targets.map((target) => target.label),
    ['daily', 'backup'],
  );
  // 3 个 proxy-providers（daily/backup/local-file）中选中 1 个，保留 2 个来源；可替换目标保留 1 个。
  assert.equal(dailyPreview.sourceCount, 3);
  assert.equal(dailyPreview.preservedSourceCount, 2);
  assert.equal(dailyPreview.preservedTargetCount, 1);
  const multiJson = JSON.stringify(dailyPreview);
  for (const forbidden of [
    'https://',
    'token=',
    'local-file',
    '3600',
    '86400',
    'health-check',
    'generate_204',
  ]) {
    assert.equal(multiJson.includes(forbidden), false, `预览泄露 ${forbidden}`);
  }
  expectError(previewTemplate('clash', multi, { targetId: 'local-file' }), 'unknown_target');

  const qxMulti = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('qx/multi-remote-same-domain.conf'))!,
  );
  expectError(previewTemplate('qx', qxMulti), 'target_required');
  const line17 = expectOk(previewTemplate('qx', qxMulti, { targetId: 'line:17' }));
  assert.equal(line17.selectionMode, 'multi_select');
  assert.equal(line17.selectedTargetId, 'line:17');
  assert.equal(line17.selectedTarget.label, '主力线路 · 第 17 行');
  assert.equal(line17.selectedTarget.maskedDomain, 'subs.proxyhub-fixture.invalid/***');
  assert.deepEqual(
    line17.targets.map((target) => [target.targetId, target.label, target.line]),
    [
      ['line:15', '主力线路 · 第 15 行', 15],
      ['line:16', '（无标签） · 第 16 行', 16],
      ['line:17', '主力线路 · 第 17 行', 17],
      ['line:18', '备用线路 · 第 18 行', 18],
    ],
  );
  // 4 行 server_remote + 1 行 filter_remote 共 5 个来源，选中 1 个后保留 4 个；可替换目标保留 3 个。
  assert.equal(line17.sourceCount, 5);
  assert.equal(line17.preservedSourceCount, 4);
  assert.equal(line17.preservedTargetCount, 3);
  const qxPreviewJson = JSON.stringify(line17);
  for (const forbidden of [
    'https://',
    'token=',
    'update-interval',
    'opt-parser',
    '86400',
    'multi-a.snippet',
    'multiple',
  ]) {
    assert.equal(qxPreviewJson.includes(forbidden), false, `QX 预览泄露 ${forbidden}`);
  }

  const qxSingle = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('qx/single-remote.conf'))!,
  );
  const qxSinglePreview = expectOk(previewTemplate('qx', qxSingle));
  assert.equal(qxSinglePreview.selectionMode, 'auto_select');
  assert.equal(qxSinglePreview.selectedTargetId, 'line:15');
  assert.equal(qxSinglePreview.selectedTarget.label, '主力线路 · 第 15 行');
  assert.equal(qxSinglePreview.sourceCount, 3);
  assert.equal(qxSinglePreview.preservedSourceCount, 2);

  const fidelity = validTemplates.find((entry) => entry.file.endsWith('clash/fidelity-bom-crlf.yaml'))!;
  const fidelityPreview = expectOk(
    previewTemplate('clash', readTemplate(fidelity), {
      targetId: fidelity.expected_selected_provider,
    }),
  );
  assert.equal(fidelityPreview.selectedTargetId, fidelity.expected_selected_provider);
  assert.equal(fidelityPreview.bom, true);
  assert.equal(fidelityPreview.lineEndings, 'crlf');
  assert.equal(fidelityPreview.preservedSourceCount, 1);

  const qxFidelity = validTemplates.find((entry) =>
    entry.file.endsWith('qx/fidelity-bom-crlf.conf'),
  )!;
  const qxFidelityPreview = expectOk(
    previewTemplate('qx', readTemplate(qxFidelity), {
      targetId: `line:${qxFidelity.expected_selected_line}`,
    }),
  );
  assert.equal(qxFidelityPreview.selectedTargetId, `line:${qxFidelity.expected_selected_line}`);
  assert.equal(qxFidelityPreview.bom, true);
  assert.equal(qxFidelityPreview.lineEndings, 'crlf');
  assert.equal(qxFidelityPreview.preservedSourceCount, 3);
});

test('预览与解析期间不请求任何外部资源', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    (globalThis as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      throw new Error('预览不应访问外部资源');
    }) as typeof fetch;
    for (const entry of validTemplates) {
      const raw = readTemplate(entry);
      const parsed = expectOk(parseTemplate(entry.format, raw));
      const targetId = parsed.targets[0]!.targetId;
      expectOk(previewTemplate(entry.format, raw, { targetId }));
      expectOk(replaceTemplateTarget(entry.format, raw, targetId, 'https://nodes.proxyhub.invalid/x'));
    }
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});

test('逐字节替换全部模板目标：仅改选中 URL 字节，BOM/CRLF/引号/注释/参数/备用源原样保留', () => {
  for (const entry of validTemplates) {
    const raw = readTemplate(entry);
    for (let i = 0; i < entry.targets.length; i += 1) {
      const fixtureTarget = entry.targets[i]!;
      const newUrl = `https://nodes.proxyhub-fixture.invalid/replaced/${entry.format}/${encodeURIComponent(fixtureTarget.target_id)}?token=replaced-${i + 1}`;
      const replacement = expectOk(
        replaceTemplateTarget(entry.format, raw, fixtureTarget.target_id, newUrl),
      );
      const out = replacement.bytes;
      const { start, length } = fixtureTarget.byte_span;
      const newLength = Buffer.byteLength(newUrl, 'utf8');

      assert.equal(replacement.report.format, entry.format);
      assert.equal(replacement.report.targetId, fixtureTarget.target_id);
      assert.deepEqual(replacement.report.originalByteSpan, fixtureTarget.byte_span);
      assert.equal(replacement.report.replacementByteLength, newLength);
      assert.equal(replacement.report.originalByteLength, raw.length);
      assert.equal(replacement.report.outputByteLength, raw.length - length + newLength);
      assert.equal(out.length, replacement.report.outputByteLength);
      assert.equal(replacement.report.outputSha256, sha256(out));
      assert.deepEqual(replacement.report.verification, {
        reparsed: true,
        otherBytesUnchanged: true,
        selectedTargetUpdated: true,
        otherTargetsPreserved: true,
      });

      // 逐字节对照：范围内换成新 URL，范围外所有字节与原始模板一致。
      assert.equal(out.subarray(0, start).equals(raw.subarray(0, start)), true);
      assert.equal(
        out.subarray(start + newLength).equals(raw.subarray(start + length)),
        true,
        `${entry.file} 后缀字节应完全一致`,
      );
      assert.equal(out.subarray(start, start + newLength).toString('utf8'), newUrl);

      // BOM 与换行保持不变。
      assert.equal(out.subarray(0, 3).equals(raw.subarray(0, 3)), true);
      assert.equal(
        countOccurrences(out.toString('latin1'), '\r\n'),
        countOccurrences(raw.toString('latin1'), '\r\n'),
        `${entry.file} CRLF 数量不变`,
      );

      // 引号样式保留：Clash 的引号字符仍在 URL 范围两侧。
      if (entry.format === 'clash') {
        if (raw[start - 1] === 0x27) {
          assert.equal(out[start - 1], 0x27);
          assert.equal(out[start + newLength], 0x27);
        } else if (raw[start - 1] === 0x22) {
          assert.equal(out[start - 1], 0x22);
          assert.equal(out[start + newLength], 0x22);
        }
      }

      // 重新解析替换结果：目标数量、标签、行号不变，选中项 URL 与范围更新，其他目标 URL 不变。
      const reparsed = expectOk(parseTemplate(entry.format, out));
      assert.equal(reparsed.sha256, sha256(out));
      assert.equal(reparsed.targetCount, entry.target_count);
      assert.equal(reparsed.targets.length, entry.targets.length);
      const expectedHost = 'nodes.proxyhub-fixture.invalid';
      for (let j = 0; j < entry.targets.length; j += 1) {
        const expectedTarget = entry.targets[j]!;
        const actualTarget = reparsed.targets[j]!;
        assert.equal(actualTarget.targetId, expectedTarget.target_id);
        assert.equal(actualTarget.label, expectedTarget.label);
        assert.equal(actualTarget.line, expectedTarget.line);
        if (expectedTarget.target_id === fixtureTarget.target_id) {
          assert.equal(actualTarget.maskedDomain, `${expectedHost}/***`);
          assert.deepEqual(actualTarget.byteSpan, { start, length: newLength });
          assert.equal(
            out
              .subarray(
                actualTarget.byteSpan.start,
                actualTarget.byteSpan.start + actualTarget.byteSpan.length,
              )
              .toString('utf8'),
            newUrl,
          );
        } else {
          assert.equal(actualTarget.maskedDomain, expectedTarget.preview_masked_domain);
          const expectedStart =
            expectedTarget.byte_span.start > start
              ? expectedTarget.byte_span.start + (newLength - length)
              : expectedTarget.byte_span.start;
          assert.deepEqual(actualTarget.byteSpan, {
            start: expectedStart,
            length: expectedTarget.byte_span.length,
          });
          assert.equal(
            out
              .subarray(
                actualTarget.byteSpan.start,
                actualTarget.byteSpan.start + actualTarget.byteSpan.length,
              )
              .toString('utf8'),
            expectedTarget.url,
          );
        }
      }
    }
  }
});

test('同一模板用不同地址生成两份配置时，差异只出现在所选 URL 字节范围', () => {
  for (const entry of validTemplates) {
    const raw = readTemplate(entry);
    for (const fixtureTarget of entry.targets) {
      const urlA = `https://a.proxyhub.invalid/cfg/${fixtureTarget.target_id}?t=short`;
      const urlB = `https://b.proxyhub.invalid/cfg/${fixtureTarget.target_id}?t=a-much-longer-token-value`;
      const outA = expectOk(
        replaceTemplateTarget(entry.format, raw, fixtureTarget.target_id, urlA),
      ).bytes;
      const outB = expectOk(
        replaceTemplateTarget(entry.format, raw, fixtureTarget.target_id, urlB),
      ).bytes;
      const start = fixtureTarget.byte_span.start;
      const lengthA = Buffer.byteLength(urlA, 'utf8');
      const lengthB = Buffer.byteLength(urlB, 'utf8');
      assert.equal(outA.subarray(0, start).equals(outB.subarray(0, start)), true);
      assert.equal(
        outA.subarray(start + lengthA).equals(outB.subarray(start + lengthB)),
        true,
      );
      assert.equal(outA.subarray(start, start + lengthA).toString('utf8'), urlA);
      assert.equal(outB.subarray(start, start + lengthB).toString('utf8'), urlB);
    }
  }
});

test('Clash path 显式、重复与省略三种情况均原样保留且无路径冲突提示', () => {
  const explicit = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('path-explicit.yaml'))!,
  );
  const explicitOut = expectOk(
    replaceTemplateTarget('clash', explicit, 'main', 'https://nodes.proxyhub.invalid/main?t=1'),
  );
  const explicitText = explicitOut.bytes.toString('utf8');
  assert.equal(
    countOccurrences(explicitText, 'path: provider/shared-provider.yaml'),
    countOccurrences(explicit.toString('utf8'), 'path: provider/shared-provider.yaml'),
  );
  assert.equal(explicitText.includes('path: provider/shared-provider.yaml'), true);
  assert.equal(JSON.stringify(explicitOut.report).includes('path'), false);
  assert.equal(JSON.stringify(explicitOut.report).includes('conflict'), false);

  const repeated = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('path-repeated.yaml'))!,
  );
  for (const targetId of ['first', 'second']) {
    const repeatedOut = expectOk(
      replaceTemplateTarget('clash', repeated, targetId, `https://nodes.proxyhub.invalid/${targetId}`),
    );
    const repeatedText = repeatedOut.bytes.toString('utf8');
    assert.equal(countOccurrences(repeatedText, 'path: provider/shared-provider.yaml'), 2);
  }
  const preview = expectOk(previewTemplate('clash', repeated, { targetId: 'first' }));
  assert.equal(JSON.stringify(preview).includes('path'), false);
  assert.equal(JSON.stringify(preview).includes('冲突'), false);

  const omitted = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('path-omitted.yaml'))!,
  );
  const omittedOut = expectOk(
    replaceTemplateTarget('clash', omitted, 'main', 'https://nodes.proxyhub.invalid/main?t=1'),
  );
  assert.equal(omittedOut.bytes.toString('utf8').includes('path:'), false);
  assert.equal(omittedOut.bytes.length, omitted.length - 92 + Buffer.byteLength('https://nodes.proxyhub.invalid/main?t=1'));
});

test('QX 同域名/无标签/重复标签按原行号单选，选中行之外逐字不变', () => {
  const entry = validTemplates.find((item) =>
    item.file.endsWith('qx/multi-remote-same-domain.conf'),
  )!;
  const raw = readTemplate(entry);
  const newUrl = 'https://nodes.proxyhub.invalid/qx/line-17?t=replaced';
  const result = expectOk(replaceTemplateTarget('qx', raw, 'line:17', newUrl));
  const out = result.bytes;
  const rawLines = raw.toString('utf8').split('\n');
  const outLines = out.toString('utf8').split('\n');
  assert.equal(outLines.length, rawLines.length);
  for (let i = 0; i < rawLines.length; i += 1) {
    if (i !== 16) {
      assert.equal(outLines[i], rawLines[i], `第 ${i + 1} 行应逐字不变`);
      assert.equal(
        sha256(Buffer.from(outLines[i] ?? '', 'utf8')),
        sha256(Buffer.from(rawLines[i] ?? '', 'utf8')),
      );
    }
  }
  const rawLine17 = rawLines[16]!;
  const outLine17 = outLines[16]!;
  const rawUrl = rawLine17.split(',', 1)[0]!;
  assert.equal(
    outLine17,
    rawLine17.replace(rawUrl, newUrl),
    '仅第 17 行 URL 字节变化，参数逐字保留',
  );
  assert.equal(outLine17.includes('tag=主力线路, update-interval=86400, enabled=true'), true);
  // 第 15、16、18 行的 URL 与标签保持原样。
  assert.equal(outLines[14], rawLines[14]);
  assert.equal(outLines[15], rawLines[15]);
  assert.equal(outLines[17], rawLines[17]);
  assert.equal(outLines[18], rawLines[18]);
});

test('保真模板（BOM+CRLF）替换后十六进制核对 BOM 与 CRLF 不变', () => {
  for (const suffix of ['clash/fidelity-bom-crlf.yaml', 'qx/fidelity-bom-crlf.conf']) {
    const entry = validTemplates.find((item) => item.file.endsWith(suffix))!;
    const raw = readTemplate(entry);
    assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf');
    const firstTarget = entry.targets[0]!;
    const newUrl = `https://nodes.proxyhub-fixture.invalid/${entry.format}/fidelity-replaced?token=new`;
    const out = expectOk(
      replaceTemplateTarget(entry.format, raw, firstTarget.target_id, newUrl),
    ).bytes;
    assert.equal(out.subarray(0, 3).toString('hex'), 'efbbbf');
    const rawText = raw.toString('latin1');
    const outText = out.toString('latin1');
    assert.equal(countOccurrences(outText, '\r\n'), countOccurrences(rawText, '\r\n'));
    assert.equal(countOccurrences(outText, '\n'), countOccurrences(rawText, '\n'));
    assert.equal(outText.replaceAll('\r\n', '').includes('\r'), false);
    assert.equal(outText.replaceAll('\r\n', '').includes('\n'), false);
    assert.equal(
      out.subarray(0, firstTarget.byte_span.start).toString('hex'),
      raw.subarray(0, firstTarget.byte_span.start).toString('hex'),
    );
    // 注释与备用源行原样保留。
    const rawLines = raw.toString('utf8').split('\r\n');
    const outLines = out.toString('utf8').split('\r\n');
    for (const line of rawLines) {
      if (line.includes(firstTarget.url!)) continue;
      assert.equal(outLines.includes(line), true, `保留行缺失：${line.slice(0, 30)}`);
    }
  }
});

test('QX 行号、注释、enabled=false、前置空白与未引用节处理', () => {
  const qx = [
    '; 注释中的 URL 不是目标',
    '[general]',
    'server_check_url = http://www.gstatic.com/generate_204',
    '',
    '[server_remote]',
    '; https://commented.example.invalid/a, tag=注释',
    'https://one.example.invalid/a?token=secret-one, tag=主力, enabled=true',
    '   https://two.example.invalid/b, enabled=false   ',
    'not-a-url-line, tag=其他',
    '[filter_remote]',
    'https://rules.example.invalid/list, tag=Rules, enabled=true',
    '[rewrite_remote]',
    '; https://commented-rules.example.invalid/x',
    'https://rules.example.invalid/rewrite, tag=Rewrite, enabled=true',
  ].join('\r\n');
  const parsed = expectOk(parseTemplate('qx', qx));
  assert.equal(parsed.bom, false);
  assert.equal(parsed.lineEndings, 'crlf');
  assert.deepEqual(
    parsed.targets.map((target) => [target.targetId, target.label, target.line]),
    [
      ['line:7', '主力 · 第 7 行', 7],
      ['line:8', '（无标签） · 第 8 行', 8],
    ],
  );
  assert.equal(parsed.sourceCount, 4); // 2 行 server_remote + filter_remote + rewrite_remote
  assert.equal(parsed.targets[0]!.maskedDomain, 'one.example.invalid/***');
  assert.equal(parsed.targets[1]!.maskedDomain, 'two.example.invalid/***');

  const raw = Buffer.from(qx, 'utf8');
  for (const target of parsed.targets) {
    assert.equal(
      raw
        .subarray(target.byteSpan.start, target.byteSpan.start + target.byteSpan.length)
        .toString('utf8'),
      target.targetId === 'line:7'
        ? 'https://one.example.invalid/a?token=secret-one'
        : 'https://two.example.invalid/b',
    );
  }
  const replacedSecond = expectOk(
    replaceTemplateTarget('qx', raw, 'line:8', 'https://nodes.proxyhub.invalid/two?t=new'),
  ).bytes.toString('utf8');
  assert.equal(
    replacedSecond.includes('   https://nodes.proxyhub.invalid/two?t=new, enabled=false   '),
    true,
  );
  assert.equal(replacedSecond.includes('not-a-url-line, tag=其他'), true);
  assert.equal(replacedSecond.includes('https://one.example.invalid/a?token=secret-one'), true);

  // 单行重复键阻止保存；不同行重复标签允许。
  const duplicate = [
    '[server_remote]',
    'https://a.example.invalid/x, tag=一, tag=二, enabled=true',
  ].join('\n');
  expectError(parseTemplate('qx', duplicate), 'duplicate_key');
  const repeatedTag = [
    '[server_remote]',
    'https://a.example.invalid/x, tag=同名, enabled=true',
    'https://b.example.invalid/y, tag=同名, enabled=true',
  ].join('\n');
  const repeatedParsed = expectOk(parseTemplate('qx', repeatedTag));
  assert.equal(repeatedParsed.targets.length, 2);
});

test('Clash 引号样式、裸标量与流式写法按字节范围替换', () => {
  const template = [
    '# 注释保留',
    'proxy-providers:',
    '  single:',
    '    type: HTTP',
    '    url: \'https://single.example.invalid/a?x=1\' # 单引号',
    '  double:',
    '    type: http',
    '    url: "https://double.example.invalid/b?x=1"',
    '  plain:',
    '    type: http',
    '    url: https://plain.example.invalid/c?x=1',
    '  local:',
    '    type: file',
    '    path: ./local.yaml',
    '  with-headers:',
    '    type: http',
    '    url: https://headers.example.invalid/d',
    '    headers:',
    '      X-Request-Id: safe-value',
    '      User-Agent: ProxyHub-Test',
    '',
  ].join('\n');
  const parsed = expectOk(parseTemplate('clash', template));
  assert.deepEqual(
    parsed.targets.map((target) => target.targetId),
    ['single', 'double', 'plain', 'with-headers'],
  );
  assert.equal(parsed.sourceCount, 5);

  const raw = Buffer.from(template, 'utf8');
  const replacements: Array<[string, string]> = [
    ['single', 'https://nodes.proxyhub.invalid/s?token=abc'],
    ['double', 'https://nodes.proxyhub.invalid/d?token=abc'],
    ['plain', 'https://nodes.proxyhub.invalid/p?token=abc'],
    ['with-headers', 'https://nodes.proxyhub.invalid/h?token=abc'],
  ];
  for (const [targetId, newUrl] of replacements) {
    const out = expectOk(replaceTemplateTarget('clash', raw, targetId, newUrl)).bytes.toString(
      'utf8',
    );
    const target = parsed.targets.find((item) => item.targetId === targetId)!;
    const prefix = raw
      .subarray(0, target.byteSpan.start)
      .toString('utf8');
    const suffix = raw
      .subarray(target.byteSpan.start + target.byteSpan.length)
      .toString('utf8');
    assert.equal(out, `${prefix}${newUrl}${suffix}`);
    if (targetId === 'single') {
      assert.equal(out.includes(`url: '${newUrl}' # 单引号`), true);
    }
    if (targetId === 'double') {
      assert.equal(out.includes(`url: "${newUrl}"`), true);
    }
    if (targetId === 'plain') {
      assert.equal(out.includes(`url: ${newUrl}`), true);
    }
    assert.equal(out.includes('X-Request-Id: safe-value'), true);
    assert.equal(out.includes('User-Agent: ProxyHub-Test'), true);
    assert.equal(out.includes('type: HTTP'), true);
    assert.equal(out.includes('path: ./local.yaml'), true);
    assert.equal(out.includes('# 注释保留'), true);
  }

  // 流式映射中的裸标量同样按字节范围替换。
  const flow = [
    'proxy-providers: { main: { type: http, url: https://flow.example.invalid/a?t=1, path: x.yaml } }',
    '',
  ].join('\n');
  expectOk(parseTemplate('clash', flow));
  const flowOut = expectOk(
    replaceTemplateTarget('clash', flow, 'main', 'https://nodes.proxyhub.invalid/f?token=2'),
  ).bytes.toString('utf8');
  assert.equal(
    flowOut,
    'proxy-providers: { main: { type: http, url: https://nodes.proxyhub.invalid/f?token=2, path: x.yaml } }\n',
  );
});

test('敏感请求头识别覆盖常见凭据头，普通头不阻止保存', () => {
  for (const name of [
    'Authorization',
    'Proxy-Authorization',
    'Cookie',
    'Set-Cookie',
    'X-API-Key',
    'x-goog-api-key',
    'X-Auth-Token',
    'X-Custom-Token',
    'X-Secret',
    'X-Session-Id',
    'X-Password',
  ]) {
    assert.equal(isSensitiveHeaderName(name), true, name);
  }
  for (const name of ['X-Request-Id', 'User-Agent', 'Accept', 'Referer', 'X-Author', 'X-Trace']) {
    assert.equal(isSensitiveHeaderName(name), false, name);
  }

  const base = (headers: string[]) =>
    [
      'proxy-providers:',
      '  main:',
      '    type: http',
      '    url: https://main.example.invalid/a',
      ...(headers.length > 0 ? ['    headers:', ...headers.map((line) => `      ${line}`)] : []),
      '',
    ].join('\n');

  expectError(
    parseTemplate('clash', base(['Authorization: Bearer top-secret-value'])),
    'sensitive_headers',
  );
  expectError(
    parseTemplate('clash', base(['AUTHORIZATION: bearer lowercase-name'])),
    'sensitive_headers',
  );
  const valueError = expectError(
    parseTemplate('clash', base(['X-Custom: Bearer opaque-token-value'])),
    'sensitive_headers',
  );
  assert.equal(JSON.stringify(valueError).includes('opaque-token-value'), false);
  expectError(parseTemplate('clash', base(['Cookie: session=abc'])), 'sensitive_headers');

  const safe = expectOk(parseTemplate('clash', base(['X-Request-Id: req-1', 'Accept: application/json'])));
  assert.equal(safe.targets.length, 1);

  const fileHeaders = [
    'proxy-providers:',
    '  main:',
    '    type: http',
    '    url: https://main.example.invalid/a',
    '  local:',
    '    type: file',
    '    path: ./x.yaml',
    '    headers:',
    '      Authorization: irrelevant',
    '',
  ].join('\n');
  const fileHeadersParsed = expectOk(parseTemplate('clash', fileHeaders));
  assert.equal(fileHeadersParsed.targets.length, 1);
  assert.equal(fileHeadersParsed.sourceCount, 2);
});

test('替换地址校验：仅允许可安全写入当前上下文的 HTTPS 地址', () => {
  const clashDouble = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/single-provider.yaml'))!,
  );
  const clashSingle = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/fidelity-bom-crlf.yaml'))!,
  );
  const qx = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('qx/single-remote.conf'))!,
  );

  const reject = (
    format: TemplateFormat,
    raw: Buffer,
    targetId: string,
    newUrl: string,
    reason: string,
  ) => {
    const result = replaceTemplateTarget(format, raw, targetId, newUrl);
    const error = expectError(result, 'invalid_replacement_url');
    assert.equal(error.details?.reason, reason, newUrl);
    if (newUrl.length > 0) assert.equal(JSON.stringify(result).includes(newUrl), false);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  };

  reject('clash', clashDouble, 'main', 'http://nodes.proxyhub.invalid/x', 'insecure_scheme');
  reject(
    'clash',
    clashDouble,
    'main',
    'https://user:secret@nodes.proxyhub.invalid/x',
    'credentials_in_url',
  );
  reject('clash', clashDouble, 'main', 'not a url', 'whitespace_or_control');
  reject('clash', clashDouble, 'main', 'https://nodes.proxyhub.invalid/a b', 'whitespace_or_control');
  reject('clash', clashDouble, 'main', 'https://nodes.proxyhub.invalid/a\nb', 'whitespace_or_control');
  reject(
    'clash',
    clashDouble,
    'main',
    'https://nodes.proxyhub.invalid/a"b',
    'incompatible_quotes',
  );
  reject(
    'clash',
    clashSingle,
    'primary',
    "https://nodes.proxyhub.invalid/a'b",
    'incompatible_quotes',
  );
  reject(
    'clash',
    clashDouble,
    'main',
    'https://nodes.proxyhub.invalid/a\\b',
    'invalid_character',
  );
  reject('clash', clashDouble, 'main', '', 'empty');
  reject('qx', qx, 'line:15', 'https://nodes.proxyhub.invalid/a,b', 'comma_not_allowed');
  reject('qx', qx, 'line:15', 'http://nodes.proxyhub.invalid/a', 'insecure_scheme');

  const clashPlain = Buffer.from(
    ['proxy-providers:', '  main:', '    type: http', '    url: https://plain.example.invalid/a', ''].join(
      '\n',
    ),
    'utf8',
  );
  reject(
    'clash',
    clashPlain,
    'main',
    'https://nodes.proxyhub.invalid/a#frag',
    'incompatible_plain_scalar',
  );
  reject(
    'clash',
    clashPlain,
    'main',
    'https://nodes.proxyhub.invalid/a,b',
    'incompatible_plain_scalar',
  );

  // 未知目标与解析失败在替换/预览时原样返回。
  expectError(replaceTemplateTarget('clash', clashDouble, 'missing', 'https://x.invalid/a'), 'unknown_target');
  const noTarget = readTemplate(
    rejectedTemplates.find((entry) => entry.file.endsWith('clash/reject-no-target.yaml'))!,
  );
  expectError(previewTemplate('clash', noTarget), 'no_target');
  expectError(
    replaceTemplateTarget('clash', noTarget, 'main', 'https://x.invalid/a'),
    'no_target',
  );
  const sensitive = readTemplate(
    rejectedTemplates.find((entry) => entry.file.endsWith('clash/reject-sensitive-headers.yaml'))!,
  );
  expectError(previewTemplate('clash', sensitive), 'sensitive_headers');
  expectError(
    replaceTemplateTarget('clash', sensitive, 'main', 'https://x.invalid/a'),
    'sensitive_headers',
  );
});

test('解析边界、拒绝分类与字符串输入保持字节一致', () => {
  for (const format of ['clash', 'qx'] as const) {
    expectError(parseTemplate(format, Buffer.from([0xff, 0xfe, 0x00, 0x80])), 'invalid_encoding');
  }

  const single = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/single-provider.yaml'))!,
  );
  expectError(parseTemplate('clash', single, { limits: { maxBytes: 10 } }), 'too_large');

  const multi = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/multi-provider.yaml'))!,
  );
  expectError(parseTemplate('clash', multi, { limits: { maxTargets: 1 } }), 'too_many_targets');

  const deepLines = [
    'proxy-providers:',
    '  main:',
    '    type: http',
    '    url: https://a.example.invalid/x',
    '    extra:',
  ];
  for (let i = 0; i < 40; i += 1) deepLines.push(`${' '.repeat(6 + i * 2)}k${i}:`);
  deepLines.push(`${' '.repeat(6 + 40 * 2)}value`);
  const deep = Buffer.from(deepLines.join('\n'), 'utf8');
  expectError(parseTemplate('clash', deep, { limits: { maxParseDepth: 5 } }), 'parse_depth_exceeded');

  // Clash 重复键（不限位置）与 QX 单行重复键。
  const dupOtherSection = [
    'proxy-providers:',
    '  main:',
    '    type: http',
    '    url: https://a.example.invalid/x',
    'dns:',
    '  enable: true',
    '  enable: false',
  ].join('\n');
  expectError(parseTemplate('clash', dupOtherSection), 'duplicate_key');

  // Clash YAML 锚点/别名共享引用。
  const alias = [
    'proxy-providers:',
    '  main: &base',
    '    type: http',
    '    url: https://a.example.invalid/x',
    '  backup: *base',
  ].join('\n');
  expectError(parseTemplate('clash', alias), 'shared_reference_ambiguity');

  // Clash HTTP 集合缺少 url、URL 非法、块标量 url 均视为结构无效。
  expectError(
    parseTemplate('clash', 'proxy-providers:\n  main:\n    type: http\n'),
    'invalid_template',
  );
  expectError(
    parseTemplate(
      'clash',
      'proxy-providers:\n  main:\n    type: http\n    url: ftp://a.example.invalid/x\n',
    ),
    'invalid_template',
  );
  expectError(
    parseTemplate(
      'clash',
      'proxy-providers:\n  main:\n    type: http\n    url: >-\n      https://a.example.invalid/x\n',
    ),
    'invalid_template',
  );
  expectError(parseTemplate('clash', 'mixed-port: 7890\n'), 'no_target');
  expectError(parseTemplate('qx', '; 只有注释\n[general]\n'), 'no_target');

  // 字符串输入按 UTF-8 编码后与原始字节完全一致（BOM+CRLF）。
  const fidelity = readTemplate(
    validTemplates.find((entry) => entry.file.endsWith('clash/fidelity-bom-crlf.yaml'))!,
  );
  const fromString = expectOk(parseTemplate('clash', fidelity.toString('utf8')));
  const fromBytes = expectOk(parseTemplate('clash', fidelity));
  assert.equal(fromString.sha256, fromBytes.sha256);
  assert.equal(fromString.sha256, sha256(fidelity));
  assert.deepEqual(fromString.targets, fromBytes.targets);

  // 无效上限配置抛出 RangeError（调用方配置错误）。
  assert.throws(() => parseTemplate('clash', single, { limits: { maxBytes: -1 } }), RangeError);
});
