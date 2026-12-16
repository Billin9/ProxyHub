import { randomBytes, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { OutboundValidationOptions } from '../outbound/index.ts';
import { LoopbackPortAllocator } from './loopback-port.ts';
import {
  buildMihomoProbeConfig,
  renderMihomoProbeConfigYaml,
  validateMihomoProbeConfig,
  verifyRuntimePolicy,
  type MihomoProbeBindingSpec,
  type MihomoProbeConfig,
} from './mihomo-config.ts';
import {
  MihomoController,
  MihomoControllerError,
  type MihomoControllerApi,
  type MihomoVersionInfo,
} from './mihomo-controller.ts';
import { TargetGuardDnsServer, type GuardDnsEvent } from './target-guard.ts';

/**
 * Mihomo 内核适配器：管理探测配置的原子写入与重载、控制接口独立密钥、
 * DNS 守卫和（可选）Mihomo 子进程生命周期。
 *
 * 配置中包含控制接口密钥，文件权限固定为 0600 并只写入数据卷的 mihomo 目录；
 * 日志与错误信息不包含密钥。
 */

export type MihomoKernelErrorCode =
  | 'invalid_options'
  | 'startup_failed'
  | 'not_started'
  | 'stopped'
  | 'kernel_failed'
  | 'config_write_failed'
  | 'reload_failed';

export class MihomoKernelError extends Error {
  readonly code: MihomoKernelErrorCode;

  constructor(code: MihomoKernelErrorCode, message: string) {
    super(message);
    this.name = 'MihomoKernelError';
    this.code = code;
  }
}

export interface MihomoKernelOptions extends OutboundValidationOptions {
  /** Mihomo 可执行文件路径（容器内通常为 /usr/local/bin/mihomo）。 */
  binaryPath: string;
  /** 运行时工作目录（数据卷内 mihomo 子目录），配置与运行时缓存写在这里。 */
  workDir: string;
  /** 是否允许 Mihomo 解析/拨号 IPv6；默认 false，测试可开启以覆盖双栈。 */
  ipv6?: boolean;
  logLevel?: 'silent' | 'error' | 'warning' | 'info' | 'debug';
  /** DNS 守卫 TTL，默认 0（不缓存）。 */
  dnsTtlSeconds?: number;
  /** 与节点绑定管理器共享的回环端口分配器。 */
  portAllocator?: LoopbackPortAllocator;
  /** 启动等待控制接口就绪的超时，默认 8000ms。 */
  startupTimeoutMs?: number;
  /** 停止时等待进程退出的超时，默认 3000ms。 */
  stopTimeoutMs?: number;
  /** 控制请求超时，默认 5000ms。 */
  requestTimeoutMs?: number;
  spawnImpl?: typeof nodeSpawn;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** 收到 Mihomo 日志行（已脱敏、不含密钥）；默认丢弃。 */
  onLog?: (line: string) => void;
  /** DNS 守卫查询事件（仅观测用）。 */
  onDnsEvent?: (event: GuardDnsEvent) => void;
  /** 内核在运行期间意外退出时回调。 */
  onUnexpectedExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
}

/** 绑定管理器依赖的最小内核接口，便于单元测试注入假实现。 */
export interface ProbeKernel {
  readonly controller: MihomoControllerApi;
  readonly started: boolean;
  readonly failed: boolean;
  readonly version: string | null;
  readonly configVersion: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  applyConfig(bindings: readonly MihomoProbeBindingSpec[]): Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 8_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_LOG_BUFFER = 16_384;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeLogText(text: string, secret: string): string {
  let output = text;
  if (secret.length > 0) {
    output = output.split(secret).join('[redacted]');
  }
  return output;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    child.once('exit', onExit);
  });
}

export class MihomoKernel implements ProbeKernel {
  readonly portAllocator: LoopbackPortAllocator;
  private readonly options: MihomoKernelOptions;
  private readonly binaryPath: string;
  private readonly workDir: string;
  private readonly ipv6: boolean;
  private readonly logLevel: 'silent' | 'error' | 'warning' | 'info' | 'debug';
  private readonly startupTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly spawnImpl: typeof nodeSpawn;
  private readonly fetchImpl: typeof fetch;

  private guardDns: TargetGuardDnsServer | null = null;
  private guardDnsPort: number | null = null;
  private controllerPort: number | null = null;
  private controllerImpl: MihomoController | null = null;
  private secret = '';
  private child: ChildProcess | null = null;
  private childExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private configCounter = 0;
  private currentConfigPath: string | null = null;
  private readonly configFiles = new Set<string>();
  private logBuffer = '';
  private versionInfo: MihomoVersionInfo | null = null;
  private state: 'idle' | 'starting' | 'started' | 'stopping' | 'stopped' = 'idle';
  private failedFlag = false;
  private stopping = false;

  constructor(options: MihomoKernelOptions) {
    if (typeof options.binaryPath !== 'string' || options.binaryPath.trim().length === 0) {
      throw new MihomoKernelError('invalid_options', 'Mihomo 可执行文件路径不能为空');
    }
    if (typeof options.workDir !== 'string' || options.workDir.trim().length === 0) {
      throw new MihomoKernelError('invalid_options', 'Mihomo 工作目录不能为空');
    }
    this.options = options;
    this.binaryPath = options.binaryPath;
    this.workDir = path.resolve(options.workDir);
    this.ipv6 = options.ipv6 ?? false;
    this.logLevel = options.logLevel ?? 'warning';
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.portAllocator = options.portAllocator ?? new LoopbackPortAllocator();
  }

  get controller(): MihomoControllerApi {
    if (!this.controllerImpl) {
      throw new MihomoKernelError('not_started', 'Mihomo 内核尚未启动');
    }
    return this.controllerImpl;
  }

  get started(): boolean {
    return this.state === 'started';
  }

  get failed(): boolean {
    return this.failedFlag;
  }

  get version(): string | null {
    return this.versionInfo?.version ?? null;
  }

  get configVersion(): number {
    return this.configCounter;
  }

  get controllerAddress(): string | null {
    return this.controllerPort === null ? null : `127.0.0.1:${this.controllerPort}`;
  }

  get dnsGuardAddress(): string | null {
    return this.guardDnsPort === null ? null : `udp://127.0.0.1:${this.guardDnsPort}`;
  }

  async start(): Promise<void> {
    if (this.state === 'started') return;
    if (this.state !== 'idle') {
      throw new MihomoKernelError('startup_failed', 'Mihomo 内核状态不允许重复启动');
    }
    this.state = 'starting';
    try {
      await mkdir(this.workDir, { recursive: true, mode: 0o700 });
      await chmod(this.workDir, 0o700).catch(() => {
        // 某些文件系统不支持 chmod；忽略不影响后续权限校验。
      });

      const guardDns = new TargetGuardDnsServer({
        resolve: this.options.resolve,
        blockedAddresses: this.options.blockedAddresses,
        allowedAddresses: this.options.allowedAddresses,
        ttlSeconds: this.options.dnsTtlSeconds ?? 0,
        onEvent: this.options.onDnsEvent,
        now: this.options.now,
      });
      await guardDns.start();
      this.guardDns = guardDns;
      this.guardDnsPort = guardDns.port;
      if (this.portAllocator.isUsed(this.guardDnsPort)) {
        throw new MihomoKernelError('startup_failed', 'DNS 守卫端口与已分配端口冲突');
      }
      this.portAllocator.reserve(this.guardDnsPort);

      this.controllerPort = await this.portAllocator.allocate();
      this.secret = randomBytes(32).toString('hex');
      this.controllerImpl = new MihomoController({
        baseUrl: `http://127.0.0.1:${this.controllerPort}`,
        secret: this.secret,
        requestTimeoutMs: this.requestTimeoutMs,
        fetchImpl: this.fetchImpl,
      });

      const initialConfig = buildMihomoProbeConfig({
        controllerPort: this.controllerPort,
        guardDnsPort: this.guardDnsPort,
        secret: this.secret,
        ipv6: this.ipv6,
        logLevel: this.logLevel,
        bindings: [],
      });
      const configPath = await this.writeConfigFile(initialConfig);
      this.currentConfigPath = configPath;

      this.child = this.spawnImpl(this.binaryPath, ['-d', this.workDir, '-f', configPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
      this.attachChildEvents(this.child);

      const deadline = Date.now() + this.startupTimeoutMs;
      let ready: MihomoVersionInfo | null = null;
      while (Date.now() < deadline) {
        if (this.childExit) {
          throw new MihomoKernelError(
            'startup_failed',
            `Mihomo 启动后提前退出：${this.recentLog()}`,
          );
        }
        try {
          ready = await this.controllerImpl.getVersion();
          break;
        } catch (error) {
          if (error instanceof MihomoControllerError && error.code === 'auth_failed') {
            throw new MihomoKernelError('startup_failed', 'Mihomo 控制接口鉴权失败');
          }
          await sleep(80);
        }
      }
      if (!ready) {
        throw new MihomoKernelError('startup_failed', '等待 Mihomo 控制接口就绪超时');
      }
      await this.controllerImpl.verifyAuth();
      const report = await verifyRuntimePolicy(this.controllerImpl, { expectedProxyNames: [] });
      if (!report.ok) {
        throw new MihomoKernelError(
          'startup_failed',
          `Mihomo 运行策略校验失败：${report.issues.map((issue) => issue.message).join('；')}`,
        );
      }
      this.versionInfo = ready;
      this.state = 'started';
    } catch (error) {
      await this.cleanupAfterFailure();
      throw error instanceof MihomoKernelError
        ? error
        : new MihomoKernelError('startup_failed', 'Mihomo 内核启动失败');
    }
  }

  async applyConfig(bindings: readonly MihomoProbeBindingSpec[]): Promise<void> {
    if (this.state !== 'started' || !this.controllerImpl || !this.controllerPort || !this.guardDnsPort) {
      throw new MihomoKernelError('not_started', 'Mihomo 内核尚未启动');
    }
    if (this.failedFlag) {
      throw new MihomoKernelError('kernel_failed', 'Mihomo 内核已异常退出');
    }
    const config = buildMihomoProbeConfig({
      controllerPort: this.controllerPort,
      guardDnsPort: this.guardDnsPort,
      secret: this.secret,
      ipv6: this.ipv6,
      logLevel: this.logLevel,
      bindings,
    });
    validateMihomoProbeConfig(config);
    const nextPath = await this.writeConfigFile(config);
    try {
      await this.controllerImpl.reloadConfig(nextPath);
    } catch (error) {
      await unlink(nextPath).catch(() => undefined);
      this.configFiles.delete(nextPath);
      if (error instanceof MihomoKernelError) throw error;
      if (error instanceof MihomoControllerError) {
        throw new MihomoKernelError('reload_failed', `重载 Mihomo 配置失败：${error.message}`);
      }
      throw new MihomoKernelError('reload_failed', '重载 Mihomo 配置失败');
    }
    const previous = this.currentConfigPath;
    this.currentConfigPath = nextPath;
    if (previous && previous !== nextPath) {
      await unlink(previous).catch(() => undefined);
      this.configFiles.delete(previous);
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    if (this.state === 'idle') {
      this.state = 'stopped';
      return;
    }
    this.state = 'stopping';
    this.stopping = true;
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已退出
      }
      const exited = await waitForChildExit(child, this.stopTimeoutMs);
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略
        }
        await waitForChildExit(child, 1_000);
      }
    }
    this.child = null;
    const guardDns = this.guardDns;
    this.guardDns = null;
    if (guardDns) {
      await guardDns.close().catch(() => undefined);
    }
    for (const file of [...this.configFiles]) {
      await unlink(file).catch(() => undefined);
    }
    this.configFiles.clear();
    this.currentConfigPath = null;
    if (this.controllerPort !== null) this.portAllocator.release(this.controllerPort);
    if (this.guardDnsPort !== null) this.portAllocator.release(this.guardDnsPort);
    this.state = 'stopped';
  }

  private async cleanupAfterFailure(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略
      }
      const exited = await waitForChildExit(child, Math.min(this.stopTimeoutMs, 1_500));
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略
        }
        await waitForChildExit(child, 500);
      }
    }
    this.child = null;
    const guardDns = this.guardDns;
    this.guardDns = null;
    if (guardDns) await guardDns.close().catch(() => undefined);
    for (const file of [...this.configFiles]) {
      await unlink(file).catch(() => undefined);
    }
    this.configFiles.clear();
    this.currentConfigPath = null;
    if (this.controllerPort !== null) this.portAllocator.release(this.controllerPort);
    if (this.guardDnsPort !== null) this.portAllocator.release(this.guardDnsPort);
    this.state = 'stopped';
    this.failedFlag = true;
  }

  private attachChildEvents(child: ChildProcess): void {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const onData = (chunk: string): void => {
      this.appendLog(chunk);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', () => {
      if (this.childExit === null) {
        this.childExit = { code: -1, signal: null };
      }
    });
    child.once('exit', (code, signal) => {
      this.childExit = { code, signal };
      if (!this.stopping && this.state === 'started') {
        this.failedFlag = true;
        const sanitized = this.recentLog();
        this.options.onLog?.(
          sanitizeLogText(
            `[mihomo] 内核意外退出 code=${String(code)} signal=${String(signal)}${sanitized ? `：${sanitized}` : ''}`,
            this.secret,
          ),
        );
        this.options.onUnexpectedExit?.({ code, signal });
      }
    });
  }

  private appendLog(chunk: string): void {
    const sanitized = sanitizeLogText(chunk, this.secret);
    this.logBuffer += sanitized;
    if (this.logBuffer.length > MAX_LOG_BUFFER) {
      this.logBuffer = this.logBuffer.slice(this.logBuffer.length - MAX_LOG_BUFFER);
    }
    for (const line of sanitized.split(/\r?\n/)) {
      if (line.trim().length > 0) this.options.onLog?.(line);
    }
  }

  private recentLog(): string {
    const lines = this.logBuffer
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return lines.slice(-5).join(' | ').slice(0, 400);
  }

  private async writeConfigFile(config: MihomoProbeConfig): Promise<string> {
    let yaml: string;
    try {
      yaml = renderMihomoProbeConfigYaml(config);
    } catch (error) {
      throw new MihomoKernelError(
        'config_write_failed',
        `Mihomo 配置校验失败：${error instanceof Error ? error.message : '未知错误'}`,
      );
    }
    this.configCounter += 1;
    const fileName = `probe-config-${String(this.configCounter).padStart(4, '0')}.yaml`;
    const target = path.join(this.workDir, fileName);
    const temp = path.join(
      this.workDir,
      `.${fileName}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      await writeFile(temp, yaml, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
      await chmod(target, 0o600).catch(() => undefined);
    } catch {
      await unlink(temp).catch(() => undefined);
      throw new MihomoKernelError('config_write_failed', '写入 Mihomo 配置文件失败');
    }
    this.configFiles.add(target);
    return target;
  }
}
