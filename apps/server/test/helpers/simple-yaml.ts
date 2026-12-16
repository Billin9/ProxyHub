/** 测试专用：解析 fixtures 与 Clash Provider 输出使用的 YAML 子集（块映射、块序列、标量、JSON 流式数组）。 */

interface Token {
  indent: number;
  text: string;
  line: number;
}

interface ParserState {
  index: number;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const lines = source.replace(/^﻿/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    tokens.push({ indent, text: raw.trim(), line: i + 1 });
  }
  return tokens;
}

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === '[]') return [];
  if (text === '{}') return {};
  if (text.startsWith('"')) {
    return JSON.parse(text) as unknown;
  }
  if (text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('[') || text.startsWith('{')) {
    return JSON.parse(text) as unknown;
  }
  const withoutComment = text.replace(/\s+#.*$/, '').trim();
  if (/^(?:true|false)$/i.test(withoutComment)) {
    return withoutComment.toLowerCase() === 'true';
  }
  if (/^(?:null|~)$/.test(withoutComment)) return null;
  if (/^[+-]?\d+$/.test(withoutComment)) return Number(withoutComment);
  if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(withoutComment)) return Number(withoutComment);
  return withoutComment;
}

function parseBlock(tokens: Token[], state: ParserState, indent: number): unknown {
  const token = tokens[state.index];
  if (!token) throw new Error('YAML 解析意外结束');
  if (token.text.startsWith('-')) return parseSequence(tokens, state, indent);
  return parseMapping(tokens, state, indent);
}

function parseMapping(
  tokens: Token[],
  state: ParserState,
  indent: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  while (state.index < tokens.length) {
    const token = tokens[state.index];
    if (!token) break;
    if (token.indent < indent) break;
    if (token.indent > indent) {
      throw new Error(`第 ${token.line} 行缩进意外增加`);
    }
    if (token.text.startsWith('-')) break;
    const colon = token.text.indexOf(':');
    if (colon < 0) throw new Error(`第 ${token.line} 行缺少冒号`);
    const key = token.text.slice(0, colon).trim();
    const rest = token.text.slice(colon + 1).trim();
    state.index += 1;
    if (rest === '') {
      const next = tokens[state.index];
      if (
        next &&
        (next.indent > indent || (next.indent === indent && next.text.startsWith('-')))
      ) {
        result[key] = parseBlock(tokens, state, next.indent);
      } else {
        result[key] = null;
      }
    } else {
      result[key] = parseScalar(rest);
    }
  }
  return result;
}

function parseSequence(tokens: Token[], state: ParserState, indent: number): unknown[] {
  const result: unknown[] = [];
  while (state.index < tokens.length) {
    const token = tokens[state.index];
    if (!token) break;
    if (token.indent !== indent || !token.text.startsWith('-')) break;
    const rest = token.text.slice(1).trim();
    state.index += 1;
    if (rest === '') {
      const next = tokens[state.index];
      if (next && next.indent > indent) {
        result.push(parseBlock(tokens, state, next.indent));
      } else {
        result.push(null);
      }
      continue;
    }
    const colon = rest.indexOf(':');
    const isInlineMap =
      colon > 0 &&
      (colon === rest.length - 1 ||
        rest[colon + 1] === ' ' ||
        rest[colon + 1] === '\t');
    if (!isInlineMap) {
      result.push(parseScalar(rest));
      continue;
    }
    const item: Record<string, unknown> = {};
    const key = rest.slice(0, colon).trim();
    const valuePart = rest.slice(colon + 1).trim();
    if (valuePart === '') {
      const next = tokens[state.index];
      if (next && next.indent > indent) {
        item[key] = parseBlock(tokens, state, next.indent);
      } else {
        item[key] = null;
      }
    } else {
      item[key] = parseScalar(valuePart);
    }
    const next = tokens[state.index];
    if (next && next.indent > indent && !next.text.startsWith('-')) {
      const continuation = parseMapping(tokens, state, next.indent);
      Object.assign(item, continuation);
    }
    result.push(item);
  }
  return result;
}

export function parseSimpleYaml(source: string): unknown {
  const tokens = tokenize(source);
  if (tokens.length === 0) return null;
  const state: ParserState = { index: 0 };
  const first = tokens[0];
  if (!first) return null;
  const value = parseBlock(tokens, state, first.indent);
  if (state.index < tokens.length) {
    const remaining = tokens[state.index];
    throw new Error(`YAML 解析未消费完第 ${remaining?.line ?? '?'} 行`);
  }
  return value;
}
