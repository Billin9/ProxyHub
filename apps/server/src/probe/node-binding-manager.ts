import { randomUUID } from 'node:crypto';
import {
  OutboundValidationError,
  type OutboundValidationOptions,
} from '../outbound/index.ts';
import { LoopbackPortAllocator, checkLoopbackListener } from './loopback-port.ts';
import {
  MihomoConfigValidationError,
  sanitizeProbeProxy,
  verifyRuntimePolicy,
  type MihomoProbeBindingSpec,
} from './mihomo-config.ts';
import type { MihomoConnectionInfo } from './mihomo-controller.ts';
import { getConnectionInboundPort } from './mihomo-controller.ts';
import { MihomoKernelError, type ProbeKernel } from './mihomo-kernel.ts';
import { validateNodeServerTarget } from './target-guard.ts';

/**
 * 节点绑定与释放管理器。
 *
 * 每个正在探测的节点获得一个独立的回环监听器（`listeners[].proxy`）和一个唯一租约；
 * 配置重载串行化，所有节点共享同一份配置但互不干扰，不使用共享 selector。
 * 释放时先关闭该监听器上的全部连接（含 CONNECT 长隧道），再从配置移除监听器；
 * 无法确认旧连接关闭或监听器移除的端口会被永久隔离，禁止复用。
 * 任何重载/校验失败都会标记失败关闭，后续获取与归属校验均拒绝，避免直连或改走其他节点。
 */

export interface ProbeNodeInput {
  /** 稳定节点标识（例如 nodeKey），同一时间只能有一个活动绑定。 */
  nodeId: string;
  /** Clash 代理字段；`name` 会被覆盖为内部唯一代理名。 */
  proxy: Record<string, unknown>;
}

export interface NodeBinding {
  readonly leaseId: string;
  readonly nodeId: string;
  readonly proxyName: string;
  readonly listenerName: string;
  readonly listenerPort: number;
  /** 该节点独立监听器的本地 HTTP 代理地址。 */
  readonly proxyUrl: string;
  readonly configVersion: number;
  readonly createdAt: string;
}

export type BindingVerificationFailure =
  | 'released'
  | 'unknown_binding'
  | 'manager_unavailable'
  | 'controller_unreachable'
  | 'proxy_missing'
  | 'policy_lost'
  | 'listener_missing'
  | 'binding_lost';

export type BindingVerification =
  | { ok: true }
  | { ok: false; reason: BindingVerificationFailure; detail: string | null };

export interface BindingReleaseResult {
  leaseId: string;
  nodeId: string;
  released: boolean;
  /** 通过控制接口主动关闭的连接数量。 */
  closedConnections: number;
  /** 释放时仍未能确认关闭的连接数量；大于 0 时端口被隔离不复用。 */
  staleConnections: number;
  /** 端口是否进入隔离集合（旧连接未确认关闭、监听器未确认关闭或重载失败）。 */
  portQuarantined: boolean;
  configVersion: number | null;
  error: string | null;
}

export interface BindingConnectionCloseResult {
  closedConnections: number;
  staleConnections: number;
  error: string | null;
}

export type NodeBindingErrorCode =
  | 'manager_unavailable'
  | 'invalid_node'
  | 'duplicate_node'
  | 'target_blocked'
  | 'target_dns_failed'
  | 'no_target_addresses'
  | 'config_apply_failed'
  | 'binding_unverified'
  | 'release_failed'
  | 'unknown_binding';

export class NodeBindingError extends Error {
  readonly code: NodeBindingErrorCode;
  readonly reason: string | null;

  constructor(code: NodeBindingErrorCode, message: string, reason: string | null = null) {
    super(message);
    this.name = 'NodeBindingError';
    this.code = code;
    this.reason = reason;
  }
}

export interface NodeBindingManagerOptions extends OutboundValidationOptions {
  kernel: ProbeKernel;
  portAllocator: LoopbackPortAllocator;
  /** 重载后是否校验运行时策略（默认 true）。 */
  verifyRuntime?: boolean;
  /** 关闭旧连接的最长等待时间，默认 2000ms。 */
  closeWaitMs?: number;
  /** 关闭连接轮询间隔，默认 100ms。 */
  closePollIntervalMs?: number;
  /** 监听器就绪探活最长等待时间，默认 2000ms。 */
  listenerReadyTimeoutMs?: number;
  now?: () => Date;
}

interface BindingRecord {
  binding: NodeBinding;
  proxy: Record<string, unknown>;
  released: boolean;
  releaseResult: BindingReleaseResult | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapTargetError(error: unknown): NodeBindingError {
  if (error instanceof OutboundValidationError) {
    if (error.kind === 'blocked') {
      return new NodeBindingError('target_blocked', '节点服务器地址不在允许的公网范围内', error.reason);
    }
    if (error.kind === 'dns_failed') {
      return new NodeBindingError('target_dns_failed', '节点服务器域名解析失败');
    }
    return new NodeBindingError('no_target_addresses', '节点服务器没有可用地址');
  }
  return new NodeBindingError('invalid_node', '节点服务器地址校验失败');
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return '未知错误';
}

export class NodeBindingManager {
  private readonly kernel: ProbeKernel;
  private readonly portAllocator: LoopbackPortAllocator;
  private readonly outboundOptions: OutboundValidationOptions;
  private readonly verifyRuntime: boolean;
  private readonly closeWaitMs: number;
  private readonly closePollIntervalMs: number;
  private readonly listenerReadyTimeoutMs: number;
  private readonly now: () => Date;
  private readonly records = new Map<string, BindingRecord>();
  private sequence = 0;
  private configVersion = 0;
  private managerFailed = false;
  private failureReason: string | null = null;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(options: NodeBindingManagerOptions) {
    this.kernel = options.kernel;
    this.portAllocator = options.portAllocator;
    this.outboundOptions = {
      resolve: options.resolve,
      family: options.family,
      blockedAddresses: options.blockedAddresses,
      allowedAddresses: options.allowedAddresses,
    };
    this.verifyRuntime = options.verifyRuntime ?? true;
    this.closeWaitMs = options.closeWaitMs ?? 2_000;
    this.closePollIntervalMs = options.closePollIntervalMs ?? 100;
    this.listenerReadyTimeoutMs = options.listenerReadyTimeoutMs ?? 2_000;
    this.now = options.now ?? (() => new Date());
  }

  get controller() {
    return this.kernel.controller;
  }

  get currentConfigVersion(): number {
    return this.configVersion;
  }

  /** 内核配置写入版本；每次成功重载（含其他节点绑定/释放）都会递增。 */
  get configRevision(): number {
    return this.kernel.configVersion;
  }

  /**
   * 等待当前排队中的配置绑定/释放变更完成。
   * 探测步骤在发起外连前调用，避免请求落入其他节点绑定/释放触发的配置重载窗口。
   */
  waitForIdle(): Promise<void> {
    return this.mutationQueue.then(
      () => undefined,
      () => undefined,
    );
  }

  get failed(): boolean {
    return this.managerFailed;
  }

  get failure(): string | null {
    return this.failureReason;
  }

  get activeBindings(): NodeBinding[] {
    const result: NodeBinding[] = [];
    for (const record of this.records.values()) {
      if (!record.released) result.push(record.binding);
    }
    return result;
  }

  /**
   * 为节点建立独立监听器绑定。
   * 目标地址校验失败、配置重载失败或运行时校验失败时不会返回可用绑定。
   */
  async acquireNode(input: ProbeNodeInput): Promise<NodeBinding> {
    return this.serialize(async () => {
      if (this.managerFailed) {
        throw new NodeBindingError('manager_unavailable', '绑定管理器已失败关闭，拒绝新绑定');
      }
      if (this.kernel.failed) {
        this.markFailed('Mihomo 内核已异常退出');
        throw new NodeBindingError('manager_unavailable', 'Mihomo 内核已异常退出');
      }
      if (typeof input?.nodeId !== 'string' || input.nodeId.trim().length === 0) {
        throw new NodeBindingError('invalid_node', '节点标识不能为空');
      }
      for (const record of this.records.values()) {
        if (!record.released && record.binding.nodeId === input.nodeId) {
          throw new NodeBindingError('duplicate_node', '同一节点已存在活动绑定');
        }
      }

      let proxy: Record<string, unknown>;
      const seq = this.sequence + 1;
      const proxyName = `phprobe_node_${seq}`;
      const listenerName = `phprobe_in_${seq}`;
      try {
        proxy = sanitizeProbeProxy({ nodeId: input.nodeId, proxyName, proxy: input.proxy });
      } catch (error) {
        if (error instanceof MihomoConfigValidationError) {
          throw new NodeBindingError('invalid_node', error.message);
        }
        throw new NodeBindingError('invalid_node', '节点配置无效');
      }

      const server = proxy['server'] as string;
      try {
        await validateNodeServerTarget(server, this.outboundOptions);
      } catch (error) {
        throw mapTargetError(error);
      }

      const listenerPort = await this.portAllocator.allocate();
      this.sequence = seq;
      const spec: MihomoProbeBindingSpec = {
        nodeId: input.nodeId,
        proxyName,
        listenerName,
        listenerPort,
        proxy,
      };
      const previousSpecs = this.buildActiveSpecs();
      const nextSpecs = [...previousSpecs, spec];

      let applied = false;
      try {
        await this.kernel.applyConfig(nextSpecs);
        applied = true;
      } catch (error) {
        const safeFailure =
          error instanceof MihomoConfigValidationError ||
          (error instanceof MihomoKernelError && error.code === 'config_write_failed');
        if (safeFailure) {
          this.portAllocator.release(listenerPort);
          throw new NodeBindingError('config_apply_failed', errorText(error));
        }
        this.portAllocator.quarantine(listenerPort);
        this.markFailed(`重载配置失败：${errorText(error)}`);
        throw new NodeBindingError('config_apply_failed', '重载 Mihomo 配置失败，已停止新外连');
      }

      const configVersion = applied ? this.kernel.configVersion : this.configVersion + 1;
      const binding: NodeBinding = Object.freeze({
        leaseId: randomUUID(),
        nodeId: input.nodeId,
        proxyName,
        listenerName,
        listenerPort,
        proxyUrl: `http://127.0.0.1:${listenerPort}`,
        configVersion,
        createdAt: this.now().toISOString(),
      });
      const record: BindingRecord = {
        binding,
        proxy,
        released: false,
        releaseResult: null,
      };
      this.records.set(binding.leaseId, record);

      let verificationFailure: string | null = null;
      const ready = await this.waitForListener(listenerPort);
      if (!ready) {
        verificationFailure = '节点监听器未在回环地址上就绪';
      } else if (this.verifyRuntime) {
        const report = await this.safeVerifyRuntimePolicy(this.expectedProxyNames());
        if (!report.ok) {
          verificationFailure = report.issues.map((issue) => issue.message).join('；');
        }
      }
      if (verificationFailure === null) {
        this.configVersion = configVersion;
        return binding;
      }

      // 绑定校验失败：撤销新绑定，能回滚则回滚，否则失败关闭。
      this.records.delete(binding.leaseId);
      const rolledBack = await this.tryApplyConfig(previousSpecs);
      if (!rolledBack) {
        this.portAllocator.quarantine(listenerPort);
        this.markFailed(`绑定校验失败且回滚失败：${verificationFailure}`);
      } else {
        const stillReachable = await checkLoopbackListener(listenerPort, 300);
        if (stillReachable) {
          this.portAllocator.quarantine(listenerPort);
        } else {
          this.portAllocator.release(listenerPort);
        }
      }
      throw new NodeBindingError('binding_unverified', verificationFailure);
    });
  }

  /**
   * 校验绑定仍然有效：未释放、管理器和内核正常、运行时策略仍为 MATCH,REJECT、
   * 节点代理仍存在且不是策略组、独立监听器仍在回环端口监听。
   */
  async verifyBinding(binding: NodeBinding): Promise<BindingVerification> {
    if (this.managerFailed) {
      return { ok: false, reason: 'manager_unavailable', detail: this.failureReason };
    }
    if (this.kernel.failed) {
      return { ok: false, reason: 'manager_unavailable', detail: 'Mihomo 内核已异常退出' };
    }
    const record = this.records.get(binding.leaseId);
    if (!record || record.binding.proxyName !== binding.proxyName) {
      return { ok: false, reason: 'unknown_binding', detail: null };
    }
    if (record.released) {
      return { ok: false, reason: 'released', detail: null };
    }

    const releasedDuringCheck = (): boolean => {
      const latest = this.records.get(binding.leaseId);
      return !latest || latest.released || latest.binding.proxyName !== binding.proxyName;
    };

    if (this.verifyRuntime) {
      let report;
      try {
        report = await verifyRuntimePolicy(this.controller, {
          expectedProxyNames: this.expectedProxyNames(),
        });
      } catch {
        if (releasedDuringCheck()) return { ok: false, reason: 'released', detail: null };
        return { ok: false, reason: 'controller_unreachable', detail: null };
      }
      if (!report.ok) {
        // 校验期间绑定已被释放时，返回 released 而不是把正常的释放过程记作策略/代理丢失。
        if (releasedDuringCheck()) return { ok: false, reason: 'released', detail: null };
        const hasUnavailable = report.issues.some((issue) => issue.code.endsWith('_unavailable'));
        if (hasUnavailable) {
          return {
            ok: false,
            reason: 'controller_unreachable',
            detail: report.issues[0]?.message ?? null,
          };
        }
        const issuesForBinding = report.issues.filter(
          (issue) => issue.proxyName === binding.proxyName,
        );
        if (issuesForBinding.length > 0) {
          return {
            ok: false,
            reason: 'proxy_missing',
            detail: issuesForBinding[0]?.message ?? null,
          };
        }
        // 校验期间其他绑定可能并发释放：expectedProxyNames 快照中已释放的代理可能被报告为缺失。
        // 若所有问题都只是当前已不在活动绑定中的代理，则不判为策略丢失，继续执行本绑定监听器与释放状态校验；
        // 其他策略问题仍然失败关闭。
        const currentExpected = new Set(this.expectedProxyNames());
        const staleOtherBindings = report.issues.every(
          (issue) =>
            (issue.code === 'proxy_missing' || issue.code === 'proxy_not_node') &&
            issue.proxyName !== undefined &&
            !currentExpected.has(issue.proxyName),
        );
        if (!staleOtherBindings) {
          return {
            ok: false,
            reason: 'policy_lost',
            detail: report.issues.map((issue) => issue.message).join('；'),
          };
        }
        // 仅忽略已释放其他绑定的过期缺失；仍继续执行本绑定监听器与释放状态校验。
      }
    }

    const listenerOpen = await checkLoopbackListener(binding.listenerPort, 500);
    if (!listenerOpen) {
      if (releasedDuringCheck()) return { ok: false, reason: 'released', detail: null };
      return { ok: false, reason: 'listener_missing', detail: null };
    }
    if (releasedDuringCheck()) {
      return { ok: false, reason: 'released', detail: null };
    }
    return { ok: true };
  }

  /** 仅关闭该绑定监听器上的连接，不改变配置；用于归属失效时立即停止外连。 */
  async closeBindingConnections(binding: NodeBinding): Promise<BindingConnectionCloseResult> {
    const record = this.records.get(binding.leaseId);
    if (!record) return { closedConnections: 0, staleConnections: 0, error: 'unknown_binding' };
    if (this.kernel.failed) return { closedConnections: 0, staleConnections: 0, error: 'kernel_failed' };
    try {
      return await this.closeConnectionsForRecord(record, this.closeWaitMs);
    } catch (error) {
      return { closedConnections: 0, staleConnections: 0, error: errorText(error) };
    }
  }

  /**
   * 释放绑定：关闭该监听器上的旧连接/长隧道，重载配置移除监听器与节点，
   * 确认监听器关闭后才把端口归还分配器；否则永久隔离该端口。
   */
  async releaseBinding(binding: NodeBinding): Promise<BindingReleaseResult> {
    return this.serialize(async () => {
      const record = this.records.get(binding.leaseId);
      if (!record || record.binding.proxyName !== binding.proxyName) {
        throw new NodeBindingError('unknown_binding', '节点绑定不存在或已释放');
      }
      if (record.released && record.releaseResult) {
        return record.releaseResult;
      }
      record.released = true;

      if (this.managerFailed) {
        this.portAllocator.quarantine(record.binding.listenerPort);
        throw new NodeBindingError('release_failed', '绑定管理器已失败关闭，无法确认旧连接与监听器已清理');
      }
      if (this.kernel.failed) {
        this.markFailed('Mihomo 内核已异常退出');
        this.portAllocator.quarantine(record.binding.listenerPort);
        throw new NodeBindingError('release_failed', 'Mihomo 内核已异常退出，无法确认旧连接已清理');
      }

      let closeResult: BindingConnectionCloseResult;
      try {
        closeResult = await this.closeConnectionsForRecord(record, this.closeWaitMs);
      } catch (error) {
        this.portAllocator.quarantine(record.binding.listenerPort);
        this.markFailed(`释放时无法读取连接列表：${errorText(error)}`);
        throw new NodeBindingError('release_failed', '释放时无法确认旧连接已关闭');
      }
      if (closeResult.error !== null) {
        this.portAllocator.quarantine(record.binding.listenerPort);
        this.markFailed(`释放时无法确认旧连接已关闭：${closeResult.error}`);
        throw new NodeBindingError('release_failed', '释放时无法确认旧连接已关闭');
      }

      this.records.delete(binding.leaseId);
      const remainingSpecs = this.buildActiveSpecs();
      let portQuarantined = closeResult.staleConnections > 0;
      let applyError: string | null = null;
      try {
        await this.kernel.applyConfig(remainingSpecs);
      } catch (error) {
        applyError = errorText(error);
        portQuarantined = true;
        this.portAllocator.quarantine(record.binding.listenerPort);
        this.markFailed(`释放时重载配置失败：${applyError}`);
        const result: BindingReleaseResult = {
          leaseId: binding.leaseId,
          nodeId: binding.nodeId,
          released: true,
          closedConnections: closeResult.closedConnections,
          staleConnections: closeResult.staleConnections,
          portQuarantined: true,
          configVersion: this.configVersion,
          error: applyError,
        };
        record.releaseResult = result;
        throw new NodeBindingError('release_failed', '释放节点时重载配置失败，已失败关闭');
      }

      if (this.verifyRuntime) {
        const report = await this.safeVerifyRuntimePolicy(this.expectedProxyNames());
        if (!report.ok) {
          portQuarantined = true;
          this.portAllocator.quarantine(record.binding.listenerPort);
          this.markFailed(`释放后运行时校验失败：${report.issues.map((issue) => issue.message).join('；')}`);
          throw new NodeBindingError('release_failed', '释放后运行时策略校验失败');
        }
      }

      if (!portQuarantined) {
        const listenerClosed = await this.waitForListenerClosed(record.binding.listenerPort);
        if (listenerClosed) {
          this.portAllocator.release(record.binding.listenerPort);
        } else {
          portQuarantined = true;
          this.portAllocator.quarantine(record.binding.listenerPort);
        }
      } else {
        this.portAllocator.quarantine(record.binding.listenerPort);
      }

      this.configVersion = this.kernel.configVersion;
      const result: BindingReleaseResult = {
        leaseId: binding.leaseId,
        nodeId: binding.nodeId,
        released: true,
        closedConnections: closeResult.closedConnections,
        staleConnections: closeResult.staleConnections,
        portQuarantined,
        configVersion: this.configVersion,
        error: null,
      };
      record.releaseResult = result;
      return result;
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private markFailed(reason: string): void {
    this.managerFailed = true;
    this.failureReason = reason;
  }

  private expectedProxyNames(): string[] {
    const names: string[] = [];
    for (const record of this.records.values()) {
      if (!record.released) names.push(record.binding.proxyName);
    }
    return names;
  }

  private buildActiveSpecs(): MihomoProbeBindingSpec[] {
    const specs: MihomoProbeBindingSpec[] = [];
    for (const record of this.records.values()) {
      if (record.released) continue;
      specs.push({
        nodeId: record.binding.nodeId,
        proxyName: record.binding.proxyName,
        listenerName: record.binding.listenerName,
        listenerPort: record.binding.listenerPort,
        proxy: record.proxy,
      });
    }
    return specs;
  }

  private async tryApplyConfig(specs: readonly MihomoProbeBindingSpec[]): Promise<boolean> {
    try {
      await this.kernel.applyConfig(specs);
      this.configVersion = this.kernel.configVersion;
      return true;
    } catch {
      return false;
    }
  }

  private async safeVerifyRuntimePolicy(
    expectedProxyNames: readonly string[],
  ): Promise<{ ok: boolean; issues: { code: string; message: string }[] }> {
    try {
      const report = await verifyRuntimePolicy(this.controller, { expectedProxyNames });
      return { ok: report.ok, issues: report.issues };
    } catch {
      return { ok: false, issues: [{ code: 'runtime_unavailable', message: '无法读取 Mihomo 运行时策略' }] };
    }
  }

  private async waitForListener(port: number): Promise<boolean> {
    const deadline = Date.now() + this.listenerReadyTimeoutMs;
    while (Date.now() < deadline) {
      if (await checkLoopbackListener(port, 300)) return true;
      await sleep(40);
    }
    return checkLoopbackListener(port, 300);
  }

  /** 等待监听器关闭；返回 true 表示已关闭，false 表示超时后仍可连接。 */
  private async waitForListenerClosed(port: number): Promise<boolean> {
    const deadline = Date.now() + Math.min(this.listenerReadyTimeoutMs, 1_000);
    while (Date.now() < deadline) {
      if (!(await checkLoopbackListener(port, 200))) return true;
      await sleep(40);
    }
    return !(await checkLoopbackListener(port, 200));
  }

  private connectionBelongsToBinding(
    connection: MihomoConnectionInfo,
    record: BindingRecord,
  ): boolean {
    const inboundPort = getConnectionInboundPort(connection);
    if (inboundPort !== null && inboundPort === String(record.binding.listenerPort)) return true;
    if (connection.metadata.inboundName === record.binding.listenerName) return true;
    if (connection.chains.includes(record.binding.proxyName)) return true;
    return false;
  }

  private async closeConnectionsForRecord(
    record: BindingRecord,
    waitMs: number,
  ): Promise<BindingConnectionCloseResult> {
    const deadline = Date.now() + Math.max(0, waitMs);
    let closedCount = 0;
    let lastMatching = 0;
    while (true) {
      let connections: MihomoConnectionInfo[];
      try {
        connections = await this.controller.getConnections();
      } catch (error) {
        return {
          closedConnections: closedCount,
          staleConnections: lastMatching,
          error: `无法读取连接列表：${errorText(error)}`,
        };
      }
      const matching = connections.filter((connection) =>
        this.connectionBelongsToBinding(connection, record),
      );
      lastMatching = matching.length;
      if (matching.length === 0) {
        return { closedConnections: closedCount, staleConnections: 0, error: null };
      }
      for (const connection of matching) {
        try {
          await this.controller.closeConnection(connection.id);
          closedCount += 1;
        } catch {
          // 可能在读取与关闭之间已自行关闭；通过下一轮列表确认。
        }
      }
      if (Date.now() >= deadline) {
        return { closedConnections: closedCount, staleConnections: lastMatching, error: null };
      }
      await sleep(this.closePollIntervalMs);
    }
  }
}
