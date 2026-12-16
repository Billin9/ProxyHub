import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { DEFAULT_DATA_DIR, ENV_KEYS } from '@proxyhub/contracts';
import { hashPassword, passwordPolicyError, verifyPassword } from '../auth/password.ts';
import { openStorage, type ProxyHubStorage } from '../storage/index.ts';
import { RecoveryService } from './service.ts';
import {
  RecoveryError,
  type RecoveryImpact,
  type TrustedVerificationResult,
} from './types.ts';

type TtyReadStream = NodeJS.ReadStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

export interface RecoveryCliIO {
  stdin: TtyReadStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface RecoveryCliOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  io?: RecoveryCliIO;
}

const MAX_TRUSTED_RECORD_BYTES = 64 * 1024 * 1024;

export const RECOVERY_CLI_USAGE = [
  '用法：',
  '  node apps/server/dist/recovery-cli.js status',
  '  node apps/server/dist/recovery-cli.js isolate',
  '  node apps/server/dist/recovery-cli.js export-trust [--output <文件>]',
  '  node apps/server/dist/recovery-cli.js recover [--trusted-record <文件>]',
  '',
  '说明：',
  '  isolate        在挂载历史备份卷后先置为隔离；隔离期间服务拒绝一切对外请求。',
  '  export-trust   在健康实例上导出外部可信状态记录（含敏感信息，请仅保存到宿主机可信位置）。',
  '  recover        宿主机交互恢复入口：可核实时按可信记录恢复；无法核实时列明影响并要求确认后换发。',
  '',
].join('\n');

class CliCancelledError extends Error {
  constructor() {
    super('已取消');
    this.name = 'CliCancelledError';
  }
}

function defaultIo(): RecoveryCliIO {
  return {
    stdin: process.stdin as TtyReadStream,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function readPipedLines(input: NodeJS.ReadStream): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    };
    const onEnd = (): void => {
      cleanup();
      const text = Buffer.concat(chunks).toString('utf8');
      const lines = text.split(/\r?\n/u);
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      resolve(lines);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
    };
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

function readTtyLine(
  promptText: string,
  input: TtyReadStream,
  output: NodeJS.WritableStream,
  hidden: boolean,
): Promise<string> {
  const canRaw = input.isTTY === true && typeof input.setRawMode === 'function';
  return new Promise((resolve, reject) => {
    let value = '';
    let finished = false;
    const previousRaw = input.isRaw === true;

    const cleanup = (): void => {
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

    const onKeypress = (str: string, key: readline.Key | undefined): void => {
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
        const chars = Array.from(value);
        if (chars.length > 0) {
          chars.pop();
          value = chars.join('');
          if (!hidden) output.write('\b \b');
        }
        return;
      }
      if (key?.ctrl || key?.meta) return;
      if (
        typeof str === 'string' &&
        str.length > 0 &&
        !str.includes('\n') &&
        !str.includes('\r')
      ) {
        value += str;
        if (!hidden) output.write(str);
      }
    };

    if (canRaw && typeof input.setRawMode === 'function') {
      try {
        input.setRawMode(true);
      } catch {
        // 若终端不支持原始模式，仍继续监听按键。
      }
    }
    readline.emitKeypressEvents(input);
    input.resume();
    input.on('keypress', onKeypress);
    output.write(promptText);
  });
}

class CliLineReader {
  private readonly io: RecoveryCliIO;
  private readonly interactive: boolean;
  private pipedLines: string[] | null = null;
  private pipedIndex = 0;

  constructor(io: RecoveryCliIO) {
    this.io = io;
    this.interactive = io.stdin.isTTY === true && typeof io.stdin.setRawMode === 'function';
  }

  async readLine(promptText: string, hidden: boolean): Promise<string> {
    if (this.interactive) {
      return readTtyLine(promptText, this.io.stdin, this.io.stdout, hidden);
    }
    if (this.pipedLines === null) {
      this.pipedLines = await readPipedLines(this.io.stdin);
    }
    const line = this.pipedLines[this.pipedIndex];
    if (line === undefined) {
      throw new Error('未读取到所需输入（请在交互式终端运行，或通过标准输入提供）');
    }
    this.pipedIndex += 1;
    return line;
  }

  async readNewPassword(): Promise<string> {
    if (this.interactive) {
      const first = await this.readLine(
        '请输入新的管理密码（至少 8 个字符，输入不回显）：',
        true,
      );
      const second = await this.readLine('请再次输入新的管理密码：', true);
      if (first !== second) throw new Error('两次输入的新管理密码不一致');
      return first;
    }
    if (this.pipedLines === null) {
      this.pipedLines = await readPipedLines(this.io.stdin);
    }
    const remaining = this.pipedLines.slice(this.pipedIndex);
    if (remaining.length === 0) {
      throw new Error('未读取到新的管理密码（请在交互式终端运行，或通过标准输入提供）');
    }
    if (remaining.length > 2) {
      throw new Error('标准输入格式无效：请只提供确认、密码与确认行');
    }
    if (remaining.length === 2) {
      if (remaining[0] !== remaining[1]) throw new Error('两次输入的新管理密码不一致');
      return remaining[0] ?? '';
    }
    return remaining[0] ?? '';
  }
}

function confirmAccepted(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === '确认' || normalized === 'y' || normalized === 'yes';
}

function formatState(io: RecoveryCliIO, service: RecoveryService, externallyIsolated: boolean): void {
  const status = service.getStatus();
  const state = status.state;
  io.stdout.write(`数据卷恢复隔离状态：${state.isolated ? '已隔离' : '正常'}\n`);
  if (state.isolated) {
    io.stdout.write(`隔离时间：${state.isolatedAt ?? '未知'}\n`);
    io.stdout.write(`隔离原因：${state.isolatedReason ?? '未知'}\n`);
  }
  if (state.lastAction !== null) {
    const label = state.lastAction === 'reissued' ? '确认后换发全部链接' : '按可信记录还原权限';
    io.stdout.write(`最近恢复：${label}（${state.lastActionAt ?? '未知'}）\n`);
  }
  if (externallyIsolated) {
    io.stdout.write(
      `宿主机环境变量 ${ENV_KEYS.recoveryIsolated} 已启用：服务进程将持续拒绝外部请求，直到移除该变量并重启。\n`,
    );
  }
  if (state.isolated) {
    const impact = service.inspectImpact();
    io.stdout.write(
      `待确认影响：未撤销管理会话 ${impact.activeSessions} 个；活动旧地址 ${impact.oldLinks.total} 条` +
        `（Clash 快捷 ${impact.oldLinks.quickClash}、QX 快捷 ${impact.oldLinks.quickQx}、` +
        `完整配置 ${impact.oldLinks.fullConfig}、配置专属节点 ${impact.oldLinks.configProvider}、` +
        `小火箭 ${impact.oldLinks.shadowrocket}）；完整配置订阅 ${impact.reissue.configSubscriptions} 份。\n`,
    );
  }
}

function printImpact(io: RecoveryCliIO, impact: RecoveryImpact): void {
  io.stdout.write('无法核实撤销记录，换发链接的影响范围如下：\n');
  io.stdout.write(
    `- 管理密码：${impact.credentialInitialized ? '将重设为新的管理密码' : '将设置新的管理密码'}，` +
      `并清除全部 ${impact.activeSessions} 个未撤销的管理会话；旧管理密码与旧会话立即失效。\n`,
  );
  io.stdout.write(
    `- 快捷地址：旧 Clash Provider ${impact.oldLinks.quickClash} 条、旧 QX Server Remote ${impact.oldLinks.quickQx} 条全部失效；` +
      `将换发 Clash ${impact.reissue.quickClashLinks} 条、QX ${impact.reissue.quickQxLinks} 条。\n`,
  );
  if (impact.configSubscriptions.length === 0) {
    io.stdout.write('- 完整配置订阅：无。\n');
  } else {
    const names = impact.configSubscriptions
      .map((item) => `${item.name}（${item.client.toUpperCase()} / ${item.shortId} / 每地区 ${item.regionLimit} 个）`)
      .join('、');
    io.stdout.write(
      `- 完整配置订阅：共 ${impact.configSubscriptions.length} 份：${names}。` +
        `旧完整配置地址 ${impact.oldLinks.fullConfig} 条、旧配置专属节点地址 ${impact.oldLinks.configProvider} 条全部失效；` +
        `每份换发新的完整配置地址与专属节点地址，并更新完整配置内的引用。\n`,
    );
  }
  io.stdout.write(
    `- 小火箭单节点链接：旧 ${impact.oldLinks.shadowrocket} 条全部失效；` +
      `${impact.reissue.shadowrocketLinks} 个仍有资格的节点换发新地址，` +
      `${impact.skippedShadowrocketLinks} 条因节点或来源已无资格不再换发。\n`,
  );
  io.stdout.write(
    `- 保留内容：原始节点清单（${impact.preserved.sources} 个来源）、模板（${impact.preserved.templates} 份）、` +
      `配置记录、首页偏好与已发布结果保持不变。\n`,
  );
  io.stdout.write('- 所有设备上的旧地址将无法使用，必须重新导入新地址。\n');
}

function parseRecoverArgs(args: readonly string[]): { trustedRecord?: string } {
  let trustedRecord: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--trusted-record') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0 || trustedRecord !== undefined) {
        throw new Error('参数 --trusted-record 需要提供一个文件路径');
      }
      trustedRecord = value;
      index += 1;
      continue;
    }
    if (arg !== undefined && arg.startsWith('--trusted-record=')) {
      const value = arg.slice('--trusted-record='.length);
      if (value.length === 0 || trustedRecord !== undefined) {
        throw new Error('参数 --trusted-record 需要提供一个文件路径');
      }
      trustedRecord = value;
      continue;
    }
    throw new Error('未知参数');
  }
  return trustedRecord === undefined ? {} : { trustedRecord };
}

function parseExportArgs(args: readonly string[]): { output?: string } {
  let output: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--output') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0 || output !== undefined) {
        throw new Error('参数 --output 需要提供一个文件路径');
      }
      output = value;
      index += 1;
      continue;
    }
    if (arg !== undefined && arg.startsWith('--output=')) {
      const value = arg.slice('--output='.length);
      if (value.length === 0 || output !== undefined) {
        throw new Error('参数 --output 需要提供一个文件路径');
      }
      output = value;
      continue;
    }
    throw new Error('未知参数');
  }
  return output === undefined ? {} : { output };
}

function writePrivateFile(filePath: string, content: string): void {
  const target = path.resolve(filePath);
  const tempPath = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // 清理临时文件为尽力而为。
    }
    throw error;
  }
}

function loadTrustedRecordFile(trustedPath: string): { raw: unknown; error?: string } {
  let text: string;
  try {
    const stat = statSync(trustedPath);
    if (!stat.isFile()) {
      return { raw: null, error: '可信状态记录路径不是文件，无法核实当前有效状态' };
    }
    if (stat.size <= 0 || stat.size > MAX_TRUSTED_RECORD_BYTES) {
      return { raw: null, error: '可信状态记录文件大小无效，无法核实当前有效状态' };
    }
    text = readFileSync(trustedPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取文件';
    return { raw: null, error: `无法读取可信状态记录：${message}` };
  }
  try {
    return { raw: JSON.parse(text) };
  } catch {
    return { raw: null, error: '可信状态记录文件不是有效的 JSON，无法核实当前有效状态' };
  }
}

async function runRecover(
  io: RecoveryCliIO,
  storage: ProxyHubStorage,
  args: readonly string[],
): Promise<number> {
  let trustedRecordPath: string | undefined;
  try {
    trustedRecordPath = parseRecoverArgs(args).trustedRecord;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : '参数无效'}\n${RECOVERY_CLI_USAGE}`);
    return 2;
  }

  const service = new RecoveryService(storage);
  const before = service.getStatus();
  if (!before.state.isolated) {
    service.isolate({ reason: 'host_recovery' });
    io.stdout.write('数据卷已置为恢复隔离状态。\n');
  }

  let rawTrusted: unknown = undefined;
  let verification: TrustedVerificationResult | null = null;
  if (trustedRecordPath !== undefined) {
    const loaded = loadTrustedRecordFile(trustedRecordPath);
    if (loaded.error !== undefined) {
      verification = {
        verifiable: false,
        reason: 'invalid_record',
        message: loaded.error,
      };
    } else {
      rawTrusted = loaded.raw;
      try {
        verification = service.verifyTrustedRecord(rawTrusted);
      } catch (error) {
        const message = error instanceof Error ? error.message : '核对失败';
        verification = {
          verifiable: false,
          reason: 'invalid_record',
          message: `无法核对可信状态记录：${message}`,
        };
      }
    }
  }

  const reader = new CliLineReader(io);

  if (verification !== null && verification.verifiable) {
    const summary = verification.summary;
    io.stdout.write(
      `已核对备份以外的可信状态记录（采集时间 ${summary.capturedAt}）：可确认当前有效状态。\n`,
    );
    io.stdout.write(
      `将按可信记录恢复管理密码与 ${summary.restoredSessions} 个管理会话（其中未撤销 ${summary.restoredActiveSessions} 个）；` +
        `备份中未撤销的地址里，${summary.backupActiveLinksRevokedByTrust} 条已按可信记录保持撤销，` +
        `${summary.restoredActiveLinks} 条可信有效地址继续有效。\n`,
    );
    io.stdout.write('原始节点清单、模板、配置记录与发布结果保持不变。\n');
    let answer: string;
    try {
      answer = await reader.readLine(
        '是否按可信状态记录恢复权限并解除隔离？输入 确认 继续：',
        false,
      );
    } catch (error) {
      if (error instanceof CliCancelledError) {
        io.stderr.write('\n已取消恢复，数据卷保持隔离。\n');
        return 130;
      }
      io.stderr.write(`${error instanceof Error ? error.message : '读取输入失败'}\n数据卷保持隔离。\n`);
      return 1;
    }
    if (!confirmAccepted(answer)) {
      io.stdout.write('已取消恢复，数据卷保持隔离。\n');
      return 1;
    }
    try {
      const result = service.restoreTrustedRecord(rawTrusted);
      io.stdout.write('已按可信状态记录恢复权限并完成校验，隔离已解除。\n');
      io.stdout.write(
        `已保持失效：备份中已撤销的 ${result.invalidated.backupActiveLinksRevoked} 条旧地址、` +
          `${result.invalidated.backupActiveSessionsRevoked} 个旧管理会话` +
          `${result.invalidated.credentialReplaced ? '与原管理密码' : ''}。\n`,
      );
      io.stdout.write(
        `当前有效地址 ${result.summary.restoredActiveLinks} 条，未撤销管理会话 ${result.summary.restoredActiveSessions} 个。\n`,
      );
      io.stdout.write(
        '请重启服务后使用可信记录对应的管理密码登录；地址已变化的设备需要重新导入。\n',
      );
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误';
      io.stderr.write(`恢复失败：${message}\n数据卷保持隔离。\n`);
      return 1;
    }
  }

  if (trustedRecordPath !== undefined && verification !== null && !verification.verifiable) {
    io.stdout.write(`无法依据可信状态记录核实当前状态：${verification.message}\n`);
  }
  const impact = service.inspectImpact();
  printImpact(io, impact);

  let answer: string;
  try {
    answer = await reader.readLine(
      '以上旧凭据与旧地址将全部失效，所有设备都需要重新导入。输入 确认 继续：',
      false,
    );
  } catch (error) {
    if (error instanceof CliCancelledError) {
      io.stderr.write('\n已取消恢复，数据卷保持隔离。\n');
      return 130;
    }
    io.stderr.write(`${error instanceof Error ? error.message : '读取输入失败'}\n数据卷保持隔离。\n`);
    return 1;
  }
  if (!confirmAccepted(answer)) {
    io.stdout.write('已取消恢复，数据卷保持隔离。\n');
    return 1;
  }

  let newPassword: string;
  try {
    newPassword = await reader.readNewPassword();
  } catch (error) {
    if (error instanceof CliCancelledError) {
      io.stderr.write('\n已取消恢复，数据卷保持隔离。\n');
      return 130;
    }
    io.stderr.write(`${error instanceof Error ? error.message : '读取密码失败'}\n数据卷保持隔离。\n`);
    return 1;
  }
  const policyError = passwordPolicyError(newPassword, '新的管理密码');
  if (policyError !== null) {
    io.stderr.write(`${policyError}\n数据卷保持隔离。\n`);
    return 1;
  }
  const currentCredential = storage.auth.getAdminCredential();
  if (currentCredential !== null) {
    let sameAsCurrent = false;
    try {
      sameAsCurrent = await verifyPassword(newPassword, currentCredential.passwordHash);
    } catch {
      sameAsCurrent = false;
    }
    if (sameAsCurrent) {
      io.stderr.write('新的管理密码不能与当前管理密码相同；请重新运行恢复命令并设置不同的新密码。\n数据卷保持隔离。\n');
      return 1;
    }
  }
  let newPasswordHash: string;
  try {
    newPasswordHash = await hashPassword(newPassword);
  } catch {
    io.stderr.write('无法生成新的管理密码哈希\n数据卷保持隔离。\n');
    return 1;
  }

  try {
    const result = service.reissueAfterConfirm({ newPasswordHash });
    io.stdout.write('换发完成并已校验旧凭据与旧地址全部失效，隔离已解除。\n');
    io.stdout.write(
      `已撤销旧有效地址 ${result.revokedOldActiveLinks} 条（另有此前已撤销记录 ${result.previouslyRevokedLinks} 条保持失效）。\n`,
    );
    io.stdout.write(
      `已换发：完整配置 ${result.issued.configSubscriptions} 份（完整配置地址 ${result.issued.configSubscriptionLinks} 条、` +
        `专属节点地址 ${result.issued.configProviderLinks} 条）、Clash 快捷地址 ${result.issued.quickProviderLinks} 条、` +
        `QX 快捷地址 ${result.issued.quickServerRemoteLinks} 条、小火箭单节点 ${result.issued.shadowrocketLinks} 条。\n`,
    );
    io.stdout.write(
      `未换发的小火箭链接：${result.skippedShadowrocketLinks} 条（节点或来源已无资格）。\n`,
    );
    io.stdout.write('已保留原始节点清单、模板、配置记录与发布结果。\n');
    io.stdout.write(
      '请重启服务后使用新管理密码登录，并在「管理链接」和「配置订阅」领取新地址；所有设备需要重新导入。\n',
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误';
    io.stderr.write(`换发失败：${message}\n数据卷保持隔离，旧数据已回滚。请排查后重新运行恢复命令。\n`);
    return 1;
  }
}

export async function runRecoveryCli(
  args: readonly string[],
  options: RecoveryCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo();
  const env = options.env ?? process.env;
  const mode = args[0];
  if (
    mode !== 'status' &&
    mode !== 'isolate' &&
    mode !== 'export-trust' &&
    mode !== 'recover'
  ) {
    io.stderr.write(RECOVERY_CLI_USAGE);
    return 2;
  }
  const rest = args.slice(1);

  let exportOutput: string | undefined;
  if (mode === 'export-trust') {
    try {
      exportOutput = parseExportArgs(rest).output;
    } catch (error) {
      io.stderr.write(`${error instanceof Error ? error.message : '参数无效'}\n${RECOVERY_CLI_USAGE}`);
      return 2;
    }
  } else if (mode === 'recover') {
    try {
      parseRecoverArgs(rest);
    } catch (error) {
      io.stderr.write(`${error instanceof Error ? error.message : '参数无效'}\n${RECOVERY_CLI_USAGE}`);
      return 2;
    }
  } else if (rest.length > 0) {
    io.stderr.write(RECOVERY_CLI_USAGE);
    return 2;
  }

  const dataDir = path.resolve(
    options.dataDir ?? (env[ENV_KEYS.dataDir]?.trim() || DEFAULT_DATA_DIR),
  );
  let storage: ProxyHubStorage;
  try {
    storage = openStorage(dataDir);
  } catch (error) {
    io.stderr.write(`无法打开数据目录：${error instanceof Error ? error.message : '未知错误'}\n`);
    return 1;
  }

  try {
    const externallyIsolated = isTruthyEnv(env[ENV_KEYS.recoveryIsolated]);
    if (mode === 'status') {
      const service = new RecoveryService(storage);
      formatState(io, service, externallyIsolated);
      return 0;
    }
    if (mode === 'isolate') {
      const service = new RecoveryService(storage);
      const before = service.getStatus();
      service.isolate();
      if (before.state.isolated) {
        io.stdout.write('数据卷已处于恢复隔离状态，保持原隔离记录。\n');
      } else {
        io.stdout.write(
          '数据卷已进入恢复隔离状态：宿主机确认完成前，服务将拒绝一切对外请求。\n',
        );
      }
      return 0;
    }
    if (mode === 'export-trust') {
      const service = new RecoveryService(storage);
      let record;
      try {
        record = service.exportTrustedRecord();
      } catch (error) {
        if (error instanceof RecoveryError) {
          io.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      }
      const serialized = service.serializeTrustedRecord(record);
      if (exportOutput !== undefined) {
        try {
          writePrivateFile(exportOutput, serialized);
        } catch (error) {
          io.stderr.write(
            `无法写入可信状态记录文件：${error instanceof Error ? error.message : '未知错误'}\n`,
          );
          return 1;
        }
        io.stdout.write(
          `可信状态记录已导出：${exportOutput}（权限 0600；含凭据哈希与链接令牌，请仅保存在宿主机可信位置，不要与备份卷放在一起）。\n`,
        );
        return 0;
      }
      io.stderr.write(
        '提示：以下可信状态记录包含敏感信息，请仅保存到宿主机可信位置（权限 0600）。\n',
      );
      io.stdout.write(serialized);
      return 0;
    }
    return await runRecover(io, storage, rest);
  } finally {
    storage.close();
  }
}
