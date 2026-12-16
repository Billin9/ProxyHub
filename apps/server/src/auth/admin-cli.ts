import path from 'node:path';
import readline from 'node:readline';
import { DEFAULT_DATA_DIR, ENV_KEYS } from '@proxyhub/contracts';
import { openStorage } from '../storage/index.ts';
import { hashPassword, passwordPolicyError } from './password.ts';

type TtyReadStream = NodeJS.ReadStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

export interface AdminCliIO {
  stdin: TtyReadStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface AdminCliOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  io?: AdminCliIO;
}

export type AdminCliMode = 'init' | 'reset';

export const ADMIN_CLI_USAGE = [
  '用法：',
  '  node apps/server/dist/admin-cli.js init    首次设置管理密码',
  '  node apps/server/dist/admin-cli.js reset   重置管理密码并清除全部管理会话',
  '',
  '交互式终端中密码输入不会回显；非交互运行时可从标准输入提供一行密码，或两行（密码与确认）。',
  '',
].join('\n');

class CliCancelledError extends Error {
  constructor() {
    super('已取消');
    this.name = 'CliCancelledError';
  }
}

export function parseAdminCliMode(raw: string | undefined): AdminCliMode | null {
  if (raw === 'init' || raw === 'init-password') return 'init';
  if (raw === 'reset' || raw === 'reset-password') return 'reset';
  return null;
}

function defaultIo(): AdminCliIO {
  return {
    stdin: process.stdin as TtyReadStream,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

function readHiddenLine(
  promptText: string,
  input: TtyReadStream,
  output: NodeJS.WritableStream,
): Promise<string> {
  const canRaw = input.isTTY === true && typeof input.setRawMode === 'function';
  return new Promise((resolve, reject) => {
    let value = '';
    let finished = false;
    const previousRaw = input.isRaw === true;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      input.off('keypress', onKeypress);
      if (canRaw && typeof input.setRawMode === 'function') {
        try {
          input.setRawMode(previousRaw);
        } catch {
          // 恢复终端模式为尽力而为。
        }
      }
      input.pause();
    };

    const onKeypress = (str: string, key: readline.Key | undefined) => {
      if (key?.ctrl && (key.name === 'c' || key.name === 'd')) {
        cleanup();
        output.write('\n');
        reject(new CliCancelledError());
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        cleanup();
        output.write('\n');
        resolve(value);
        return;
      }
      if (key?.name === 'backspace') {
        value = Array.from(value).slice(0, -1).join('');
        return;
      }
      if (key?.ctrl || key?.meta) return;
      if (typeof str === 'string' && str.length > 0 && !str.includes('\n') && !str.includes('\r')) {
        value += str;
      }
    };

    if (canRaw && typeof input.setRawMode === 'function') {
      try {
        input.setRawMode(true);
      } catch {
        // 若终端不支持原始模式，仍按一次一行读取输入（不回显由终端设置决定）。
      }
    }
    readline.emitKeypressEvents(input);
    input.resume();
    input.on('keypress', onKeypress);
    // 先关闭终端回显并挂好监听，再输出提示，避免粘贴或自动化输入在切换前被回显。
    output.write(promptText);
  });
}

async function readPipedLines(input: NodeJS.ReadStream): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const lines = text.split(/\r?\n/u);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

async function readConfirmedPassword(io: AdminCliIO): Promise<string> {
  const interactive = io.stdin.isTTY === true && typeof io.stdin.setRawMode === 'function';
  if (interactive) {
    const first = await readHiddenLine(
      '请输入管理密码（至少 8 个字符，输入不回显）：',
      io.stdin,
      io.stdout,
    );
    const second = await readHiddenLine('请再次输入管理密码：', io.stdin, io.stdout);
    if (first !== second) throw new Error('两次输入的密码不一致');
    return first;
  }
  const lines = await readPipedLines(io.stdin);
  if (lines.length === 0) {
    throw new Error('未读取到管理密码（请在交互式终端运行，或通过标准输入提供密码）');
  }
  if (lines.length > 2) {
    throw new Error('标准输入格式无效：请只提供密码和确认两行');
  }
  if (lines.length === 2 && lines[1] !== lines[0]) {
    throw new Error('两次输入的密码不一致');
  }
  return lines[0] ?? '';
}

/**
 * 宿主机管理密码初始化/重置入口（Docker 交互式命令调用同一 CLI）：
 * - init：仅在尚未设置管理密码时写入 Argon2id 哈希；已设置时拒绝且不改动原密码；
 * - reset：覆盖管理密码并清除全部管理会话，不改动订阅链接、模板、缓存或调度状态。
 * 输出不包含密码、哈希或会话令牌。
 */
export async function runAdminCli(
  args: readonly string[],
  options: AdminCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo();
  const env = options.env ?? process.env;
  const mode = parseAdminCliMode(args[0]);
  if (mode === null || args.length > 1) {
    io.stderr.write(ADMIN_CLI_USAGE);
    return 2;
  }

  const dataDir = path.resolve(
    options.dataDir ?? (env[ENV_KEYS.dataDir]?.trim() || DEFAULT_DATA_DIR),
  );
  let storage;
  try {
    storage = openStorage(dataDir);
  } catch (error) {
    io.stderr.write(
      `无法打开数据目录：${error instanceof Error ? error.message : '未知错误'}\n`,
    );
    return 1;
  }

  try {
    const existing = storage.auth.getAdminCredential();
    if (mode === 'init' && existing !== null) {
      io.stderr.write('管理密码已设置；如需重置，请使用 reset 子命令。\n');
      return 1;
    }
    if (mode === 'reset' && existing === null) {
      io.stderr.write('尚未初始化管理密码；请使用 init 子命令。\n');
      return 1;
    }

    let password: string;
    try {
      password = await readConfirmedPassword(io);
    } catch (error) {
      if (error instanceof CliCancelledError) {
        io.stderr.write('已取消。\n');
        return 130;
      }
      io.stderr.write(`${error instanceof Error ? error.message : '读取密码失败'}\n`);
      return 1;
    }

    const policyError = passwordPolicyError(password, '管理密码');
    if (policyError !== null) {
      io.stderr.write(`${policyError}\n`);
      return 1;
    }

    const passwordHash = await hashPassword(password);
    if (mode === 'init') {
      const created = storage.transaction((tx) => {
        if (tx.auth.getAdminCredential() !== null) return null;
        return tx.auth.setAdminCredential({ passwordHash });
      });
      if (created === null) {
        io.stderr.write('管理密码已设置；如需重置，请使用 reset 子命令。\n');
        return 1;
      }
      io.stdout.write('管理密码已初始化。\n');
    } else {
      const result = storage.auth.setAdminCredential({ passwordHash });
      io.stdout.write(`管理密码已重置，已清除 ${result.revokedSessionCount} 个管理会话。\n`);
    }
    return 0;
  } finally {
    storage.close();
  }
}
