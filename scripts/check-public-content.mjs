#!/usr/bin/env node
// ProxyHub 公开内容与第三方声明检查（PH29 交付核对 / 许可证材料校验）。
// 扫描全部已跟踪文本文件中的个人信息/密钥/凭据样式、易误提交的凭据文件与未脱敏订阅路径，
// 并核对 THIRD_PARTY_NOTICES.md、licenses/ 下许可证与声明文件、docker/Dockerfile 固定版本、
// 镜像标签和许可证打包指令一致。
// 仅依赖 Node.js 标准库；发现问题时退出码为 1。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOTICE_PATH = path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');
const DOCKERFILE_PATH = path.join(REPO_ROOT, 'docker', 'Dockerfile');
const LICENSE_DIR = path.join(REPO_ROOT, 'licenses');

const REQUIRED_LICENSE_FILES = [
  'licenses/README.md',
  'licenses/Mihomo-COPYING.txt',
  'licenses/Mihomo-NOTICE.md',
  'licenses/Node.js-LICENSE.txt',
  'licenses/Playwright-LICENSE.txt',
  'licenses/Chromium-Headless-Shell-NOTICE.md',
  'licenses/Python-LICENSE.txt',
  'licenses/Python-and-Debian-NOTICE.md',
  'licenses/JavaScript-Dependencies-NOTICE.md',
];

// 上游全文许可证逐字保留，包含公开的版权联系邮箱；这些文件仅跳过邮箱规则，其余敏感模式照常扫描。
const VERBATIM_LICENSE_FILES = new Set([
  'licenses/Mihomo-COPYING.txt',
  'licenses/Node.js-LICENSE.txt',
  'licenses/Playwright-LICENSE.txt',
  'licenses/Python-LICENSE.txt',
  'licenses/JavaScript-Dependencies-NOTICE.md',
]);

// 与上游 tag/commit 官方原件核对的 SHA-256；升级版本或替换文本时必须同步更新。
const LICENSE_SHA256 = {
  'licenses/Mihomo-COPYING.txt': '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986',
  'licenses/Node.js-LICENSE.txt': '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b',
  'licenses/Playwright-LICENSE.txt': '45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb',
  'licenses/Python-LICENSE.txt': '3b2f81fe21d181c499c59a256c8e1968455d6689d269aa85373bfb6af41da3bf',
};

const LICENSE_MARKERS = {
  'licenses/Mihomo-COPYING.txt': ['GNU GENERAL PUBLIC LICENSE', 'Version 3, 29 June 2007'],
  'licenses/Node.js-LICENSE.txt': ['Node.js is licensed for use as follows'],
  'licenses/Playwright-LICENSE.txt': ['Apache License', 'Version 2.0, January 2004'],
  'licenses/Python-LICENSE.txt': ['PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2'],
};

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
      if (!VERBATIM_LICENSE_FILES.has(file) && !isAllowedEmailDomain(match[1])) {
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

// 第三方许可声明、许可证文件与 Dockerfile 固定版本/标签/打包一致性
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
    mihomoCommit: dockerfile.match(/^ARG MIHOMO_COMMIT=([0-9a-f]+)$/m)?.[1],
    playwrightVersion: dockerfile.match(/^ARG PLAYWRIGHT_VERSION=([^\s]+)$/m)?.[1],
    nodeVersion: dockerfile.match(/^ARG NODE_VERSION=([^\s]+)$/m)?.[1],
    pythonVersion: dockerfile.match(/^ARG PYTHON_VERSION=([^\s]+)$/m)?.[1],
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

  // 许可证/声明文件存在性、上游 SHA-256 与文本标记
  if (!existsSync(LICENSE_DIR)) {
    report('license-file', 'licenses', 0, '缺少随镜像分发的 licenses/ 目录');
  }
  const licenseTexts = {};
  for (const file of REQUIRED_LICENSE_FILES) {
    const full = path.join(REPO_ROOT, file);
    if (!existsSync(full)) {
      report('license-file', file, 0, '缺少随镜像分发的许可证/声明文件');
      continue;
    }
    const buffer = readFileSync(full);
    if (LICENSE_SHA256[file]) {
      const actual = createHash('sha256').update(buffer).digest('hex');
      if (actual !== LICENSE_SHA256[file]) {
        report('license-file', file, 0, `许可证文本 SHA-256 与上游核对值不一致：${actual}`);
      }
    }
    licenseTexts[file] = buffer.toString('utf8');
  }
  for (const [file, markers] of Object.entries(LICENSE_MARKERS)) {
    const text = licenseTexts[file];
    if (text === undefined) continue;
    for (const marker of markers) {
      if (!text.includes(marker)) {
        report('license-file', file, 0, `许可证文本缺少预期标记：${marker}`);
      }
    }
  }

  // 声明文件与 Dockerfile 固定版本/提交一致
  const licenseReadme = licenseTexts['licenses/README.md'] ?? '';
  for (const [key, value] of Object.entries(expected)) {
    if (value && licenseReadme && !licenseReadme.includes(value)) {
      report('license-file', 'licenses/README.md', 0, `未包含 Dockerfile 中的固定值 ${key}=${value}`);
    }
  }
  const mihomoNotice = licenseTexts['licenses/Mihomo-NOTICE.md'] ?? '';
  if (mihomoNotice) {
    if (expected.mihomoVersion && !mihomoNotice.includes(expected.mihomoVersion)) {
      report('license-file', 'licenses/Mihomo-NOTICE.md', 0, `未包含 Dockerfile 中的 Mihomo 版本 ${expected.mihomoVersion}`);
    }
    if (expected.mihomoCommit && !mihomoNotice.includes(expected.mihomoCommit)) {
      report('license-file', 'licenses/Mihomo-NOTICE.md', 0, `未包含 Dockerfile 中的 Mihomo commit ${expected.mihomoCommit}`);
    }
    if (expected.mihomoDigest && !mihomoNotice.includes(expected.mihomoDigest)) {
      report('license-file', 'licenses/Mihomo-NOTICE.md', 0, `未包含 Dockerfile 中的 Mihomo 镜像摘要 ${expected.mihomoDigest}`);
    }
    if (
      !/GPL-3\.0/.test(mihomoNotice) ||
      !/github\.com\/MetaCubeX\/mihomo/.test(mihomoNotice) ||
      !/书面要约/.test(mihomoNotice)
    ) {
      report('license-file', 'licenses/Mihomo-NOTICE.md', 0, '缺少 GPL-3.0、上游源码获取途径或书面要约说明');
    }
  }
  const chromiumNotice = licenseTexts['licenses/Chromium-Headless-Shell-NOTICE.md'] ?? '';
  if (chromiumNotice && (!chromiumNotice.includes('LICENSE.headless_shell') || !chromiumNotice.includes('chromium_headless_shell-1259'))) {
    report('license-file', 'licenses/Chromium-Headless-Shell-NOTICE.md', 0, '缺少 LICENSE.headless_shell 路径或 chromium_headless_shell-1259 版本说明');
  }
  const pythonNotice = licenseTexts['licenses/Python-and-Debian-NOTICE.md'] ?? '';
  if (pythonNotice) {
    if (expected.pythonVersion && !pythonNotice.includes(expected.pythonVersion)) {
      report('license-file', 'licenses/Python-and-Debian-NOTICE.md', 0, `未包含 Dockerfile 中的 Python 版本 ${expected.pythonVersion}`);
    }
    if (!pythonNotice.includes('/usr/share/doc/')) {
      report('license-file', 'licenses/Python-and-Debian-NOTICE.md', 0, '缺少 Debian 运行库版权声明位置说明');
    }
  }
  const jsNotice = licenseTexts['licenses/JavaScript-Dependencies-NOTICE.md'] ?? '';
  if (jsNotice) {
    if (!jsNotice.includes('依赖清单') || !jsNotice.includes('abstract-logging@2.0.1')) {
      report('license-file', 'licenses/JavaScript-Dependencies-NOTICE.md', 0, '生产 JS 依赖声明缺少清单或已知例外说明');
    }
    for (const dep of ['fastify@', 'playwright-core@', 'yaml@', 'react@', 'react-dom@', 'scheduler@']) {
      if (!jsNotice.includes(dep)) {
        report('license-file', 'licenses/JavaScript-Dependencies-NOTICE.md', 0, `生产 JS 依赖声明缺少关键依赖：${dep}`);
      }
    }
  }

  // Dockerfile 打包与标签：如实标注 GPL-3.0 组件、保留 Chromium 许可、项目许可证未定时标注待定
  if (!/^COPY\s+--chown=proxyhub:proxyhub\s+licenses\/\s+\/licenses\/?$/m.test(dockerfile)) {
    report('license-dockerfile', 'docker/Dockerfile', 0, '缺少将 licenses/ 复制到镜像 /licenses 的 COPY 指令');
  }
  if (!/LICENSE\.headless_shell/.test(dockerfile)) {
    report('license-dockerfile', 'docker/Dockerfile', 0, '未校验或保留 Chromium Headless Shell 的 LICENSE.headless_shell');
  }
  const imageLicenses = dockerfile.match(/org\.opencontainers\.image\.licenses="([^"]+)"/)?.[1];
  if (!imageLicenses) {
    report('license-dockerfile', 'docker/Dockerfile', 0, '未设置 org.opencontainers.image.licenses 标签');
  } else {
    if (!imageLicenses.includes('GPL-3.0-only')) {
      report('license-dockerfile', 'docker/Dockerfile', 0, '镜像 org.opencontainers.image.licenses 未标注 GPL-3.0-only 的 Mihomo 组件');
    }
    if (/^(MIT|Apache-2\.0)$/i.test(imageLicenses.trim())) {
      report('license-dockerfile', 'docker/Dockerfile', 0, '镜像整体许可标签不能单独标为宽松许可');
    }
  }
  const mihomoLicenseLabel = dockerfile.match(/proxyhub\.mihomo\.license="([^"]+)"/)?.[1];
  if (mihomoLicenseLabel !== 'GPL-3.0-only') {
    report('license-dockerfile', 'docker/Dockerfile', 0, '缺少 proxyhub.mihomo.license="GPL-3.0-only" 标签');
  }
  const projectLicenseLabel = dockerfile.match(/proxyhub\.project\.license="([^"]+)"/)?.[1];
  if (!projectLicenseLabel) {
    report('license-dockerfile', 'docker/Dockerfile', 0, '缺少 proxyhub.project.license 标签');
  }
  const projectLicenseArg = dockerfile.match(/^ARG PROJECT_LICENSE=([^\s]+)$/m)?.[1];
  if (!projectLicenseArg) {
    report('license-dockerfile', 'docker/Dockerfile', 0, '缺少 PROJECT_LICENSE 构建参数');
  } else {
    const hasRootLicense = ['LICENSE', 'LICENSE.md', 'COPYING'].some((name) => existsSync(path.join(REPO_ROOT, name)));
    if (!hasRootLicense && !/pending/i.test(projectLicenseArg)) {
      report('license-dockerfile', 'docker/Dockerfile', 0, '仓库尚无根 LICENSE，PROJECT_LICENSE 应明确标注待定');
    }
  }
  const noticesLabel = dockerfile.match(/proxyhub\.third-party-notices="([^"]+)"/)?.[1];
  if (noticesLabel !== '/licenses/README.md') {
    report('license-dockerfile', 'docker/Dockerfile', 0, '缺少指向 /licenses/README.md 的 proxyhub.third-party-notices 标签');
  }
  licenseChecked = true;
}

console.log('[check-public-content] 扫描已跟踪文本文件：%d（跳过二进制 %d），第三方声明与许可证核对：%s', scanned, skippedBinary, licenseChecked ? '已完成' : '未完成');
if (findings.length === 0) {
  console.log('[check-public-content] 通过：未发现个人信息、疑似密钥/未脱敏令牌或凭据文件；许可证文件、第三方声明与 Dockerfile 一致。');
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
