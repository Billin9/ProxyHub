import type { CandidateNode } from '../nodes/types.ts';
import { LoopbackPortAllocator } from './loopback-port.ts';
import { buildProbeProxyFromCandidate } from './mihomo-config.ts';
import { MihomoKernel, type MihomoKernelOptions } from './mihomo-kernel.ts';
import { NodeBindingManager } from './node-binding-manager.ts';
import {
  probeNodeIsolated,
  type IsolatedProbeRequest,
  type IsolatedProbeResult,
} from './probe-attribution.ts';
import type { NodeBinding, ProbeNodeInput } from './node-binding-manager.ts';

export * from './loopback-port.ts';
export * from './target-guard.ts';
export * from './mihomo-controller.ts';
export * from './mihomo-config.ts';
export * from './mihomo-kernel.ts';
export * from './node-binding-manager.ts';
export * from './probe-attribution.ts';

/**
 * 探测隔离入口：组合 Mihomo 内核（独立密钥、DNS 守卫、配置重载）、
 * 节点绑定管理器（每节点独立回环监听器）与单候选归属探测执行器。
 */

export interface MihomoProbeIsolatorOptions extends MihomoKernelOptions {
  portAllocator?: LoopbackPortAllocator;
  verifyRuntime?: boolean;
  closeWaitMs?: number;
  closePollIntervalMs?: number;
  listenerReadyTimeoutMs?: number;
}

/** 将产品候选节点转换为探测输入；协议明确不兼容时沿用节点转换器抛出的错误。 */
export function createProbeNodeFromCandidate(node: CandidateNode): ProbeNodeInput {
  return {
    nodeId: node.nodeKey,
    proxy: buildProbeProxyFromCandidate(node, 'phprobe_candidate'),
  };
}

export class MihomoProbeIsolator {
  readonly portAllocator: LoopbackPortAllocator;
  readonly kernel: MihomoKernel;
  readonly manager: NodeBindingManager;
  private stopped = false;

  constructor(options: MihomoProbeIsolatorOptions) {
    this.portAllocator = options.portAllocator ?? new LoopbackPortAllocator();
    this.kernel = new MihomoKernel({ ...options, portAllocator: this.portAllocator });
    this.manager = new NodeBindingManager({
      kernel: this.kernel,
      portAllocator: this.portAllocator,
      verifyRuntime: options.verifyRuntime,
      closeWaitMs: options.closeWaitMs,
      closePollIntervalMs: options.closePollIntervalMs,
      listenerReadyTimeoutMs: options.listenerReadyTimeoutMs,
      resolve: options.resolve,
      family: options.family,
      blockedAddresses: options.blockedAddresses,
      allowedAddresses: options.allowedAddresses,
      now: options.now,
    });
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error('探测隔离实例已停止，不能重新启动');
    await this.kernel.start();
  }

  /** 停止前尽力释放仍活动的绑定，随后关闭内核、DNS 守卫并清理配置文件。 */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const binding of [...this.manager.activeBindings]) {
      try {
        await this.manager.releaseBinding(binding);
      } catch {
        // 继续关闭内核；失败关闭由调用方记录。
      }
    }
    await this.kernel.stop();
  }

  async probeNode(
    node: ProbeNodeInput,
    request: IsolatedProbeRequest,
  ): Promise<IsolatedProbeResult> {
    return probeNodeIsolated(this.manager, node, request);
  }

  acquireNode(node: ProbeNodeInput): Promise<NodeBinding> {
    return this.manager.acquireNode(node);
  }

  releaseBinding(binding: NodeBinding) {
    return this.manager.releaseBinding(binding);
  }

  verifyBinding(binding: NodeBinding) {
    return this.manager.verifyBinding(binding);
  }

  get controller() {
    return this.kernel.controller;
  }

  get version(): string | null {
    return this.kernel.version;
  }

  get controllerAddress(): string | null {
    return this.kernel.controllerAddress;
  }

  get dnsGuardAddress(): string | null {
    return this.kernel.dnsGuardAddress;
  }
}
