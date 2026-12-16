#!/usr/bin/env node
// ProxyHub 公开内容与第三方声明检查（PH29 交付核对）。
// 扫描全部已跟踪文本文件中的个人信息/密钥/凭据样式、易误提交的凭据文件与未脱敏订阅路径，
// 并核对 THIRD_PARTY_NOTICES.md 与 docker/Dockerfile 的固定版本及 Mihomo 许可声明一致。
// 仅依赖 Node.js 标准库；发现问题时退出码为 1。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOTICE_PATH = path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');
const DOCKERFILE_PATH = path.join(REPO_ROOT, 'docker', 'Dockerfile');

const findings = [];
function report(kind, file, line, message) {
  findings.push({ kind, file, line, message });
}

function listTrackedFiles() {
  try {
    const output = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.split('\0').filter(Boolean);
  } catch {
    // 非 git 归档场景：回退到目录遍历，忽略构建与依赖目录。
    const skip = new Set(['.git', 'node_modules', 'dist', 'data']);
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const full = path.join(dir, name);
        const stat = statSync(full);
        if (stat.isDirectory()) walk(full);
        else if (stat.isFile()) files.push(path.relative(REPO_ROOT, full));
      }
    };
    walk(REPO_ROOT);
    return files;
  }
}

function isLikelyBinary(buffer) {
  const sample = buffer.subarray(0, 8192);
  if (sample.includes(0)) return true;
  return false;
}

const ABSOLUTE_PATH_PATTERN = /(?:^|[\s"'`(=])(\/(?:Users|home)\/[A-Za-z0-9._-]+)/g;
const WINDOWS_USER_PATH_PATTERN = /[A-Za-z]:\\Users\\[^\\\s]+/g;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const CLOUD_TOKEN_PATTERN =
  /(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})/;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const RAW_SUBSCRIPTION_TOKEN_PATTERN = /\/sub\/(?:clash|qx|config|provider|rocket)\/[A-Za-z0-9_-]{24,}/;
const ALLOWED_EMAIL_DOMAIN_SUFFIXES = ['.invalid', '.test', '.example', 'example.com', 'example.org', 'example.net'];
const FORBIDDEN_FILE_PATTERNS = [
  /(^|\/)\.env(?:\.|$)/,
  /\.(?:pem|key|p12|pfx|jks|mobileprovision)$/i,
  /(^|\/)(?:id_rsa|id_ed25519|credentials\.json)$/i,
];

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  return ALLOWED_EMAIL_DOMAIN_SUFFIXES.some((suffix) => lower === suffix.replace(/^\./, '') || lower.endsWith(suffix));
}

function checkFile(file) {
  if (FORBIDDEN_FILE_PATTERNS.some((pattern) => pattern.test(file))) {
    report('credential-file', file, 0, '疑似凭据/密钥文件被纳入版本跟踪');
    return { scanned: false };
  }
  const full = path.join(REPO_ROOT, file);
  if (!existsSync(full)) return { scanned: false };
  const buffer = readFileSync(full);
  if (isLikelyBinary(buffer)) return { scanned: false };
  let text;
  try {
    text = buffer.toString('utf8');
  } catch {
    return { scanned: false };
  }
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;
    for (const match of line.matchAll(ABSOLUTE_PATH_PATTERN)) {
      if (match[1] !== '/home/proxyhub') {
        report('absolute-path', file, lineNumber, `包含本机绝对路径样式：${match[1]}`);
      }
    }
    if (WINDOWS_USER_PATH_PATTERN.test(line)) {
      report('absolute-path', file, lineNumber, '包含 Windows 用户目录绝对路径样式');
    }
    if (PRIVATE_KEY_PATTERN.test(line)) {
      report('private-key', file, lineNumber, '包含私钥 PEM 标记');
    }
    if (CLOUD_TOKEN_PATTERN.test(line)) {
      report('token-pattern', file, lineNumber, '包含疑似云服务/平台访问令牌样式');
    }
    for (const match of line.matchAll(EMAIL_PATTERN)) {
      if (!isAllowedEmailDomain(match[1])) {
        report('email', file, lineNumber, `包含非保留域邮箱：${match[0]}`);
      }
    }
    if (RAW_SUBSCRIPTION_TOKEN_PATTERN.test(line)) {
      report('raw-subscription-token', file, lineNumber, '包含疑似未脱敏的订阅路径令牌');
    }
  }
  return { scanned: true };
}

const files = listTrackedFiles();
let scanned = 0;
let skippedBinary = 0;
for (const file of files) {
  const result = checkFile(file);
  if (result.scanned) scanned += 1;
  else if (!FORBIDDEN_FILE_PATTERNS.some((pattern) => pattern.test(file))) skippedBinary += 1;
}

// 第三方许可声明与 Dockerfile 固定版本一致性
let licenseChecked = false;
if (!existsSync(NOTICE_PATH)) {
  report('license-notice', 'THIRD_PARTY_NOTICES.md', 0, '缺少第三方组件与分发许可说明文件');
} else if (!existsSync(DOCKERFILE_PATH)) {
  report('license-notice', 'docker/Dockerfile', 0, '缺少 docker/Dockerfile，无法核对固定版本');
} else {
  const notice = readFileSync(NOTICE_PATH, 'utf8');
  const dockerfile = readFileSync(DOCKERFILE_PATH, 'utf8');
  const expected = {
    mihomoVersion: dockerfile.match(/^ARG MIHOMO_VERSION=([^\s]+)$/m)?.[1],
    playwrightVersion: dockerfile.match(/^ARG PLAYWRIGHT_VERSION=([^\s]+)$/m)?.[1],
    nodeVersion: dockerfile.match(/^ARG NODE_VERSION=([^\s]+)$/m)?.[1],
    mihomoDigest: dockerfile.match(/^ARG MIHOMO_IMAGE=metacubex\/mihomo:[^@]+@sha256:([0-9a-f]+)$/m)?.[1],
  };
  for (const [key, value] of Object.entries(expected)) {
    if (!value) {
      report('license-notice', 'docker/Dockerfile', 0, `未找到预期的固定版本参数：${key}`);
      continue;
    }
    if (!notice.includes(value)) {
      report('license-notice', 'THIRD_PARTY_NOTICES.md', 0, `未包含 Dockerfile 中的固定值 ${key}=${value}`);
    }
  }
  if (!/GPL-3\.0/.test(notice) || !/mihomo/i.test(notice)) {
    report('license-notice', 'THIRD_PARTY_NOTICES.md', 0, '缺少 Mihomo GPL-3.0 许可说明');
  }
  if (!/org\.opencontainers\.image\.licenses/.test(notice)) {
    report('license-notice', 'THIRD_PARTY_NOTICES.md', 0, '未记录 Mihomo 镜像许可标签不一致的核对结果');
  }
  licenseChecked = true;
}

console.log('[check-public-content] 扫描已跟踪文本文件：%d（跳过二进制 %d），第三方声明核对：%s', scanned, skippedBinary, licenseChecked ? '已完成' : '未完成');
if (findings.length === 0) {
  console.log('[check-public-content] 通过：未发现个人信息、疑似密钥/未脱敏令牌或凭据文件；第三方声明版本与 Dockerfile 一致。');
  process.exit(0);
}
for (const item of findings.slice(0, 100)) {
  const location = item.line > 0 ? `${item.file}:${item.line}` : item.file;
  console.log(`[FAIL] ${item.kind} ${location}：${item.message}`);
}
if (findings.length > 100) {
  console.log(`[FAIL] 另有 ${findings.length - 100} 项未列出`);
}
console.log(`[check-public-content] 发现 ${findings.length} 项问题。`);
process.exit(1);
