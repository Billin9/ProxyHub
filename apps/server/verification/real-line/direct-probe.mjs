// ProxyHub 真实线路验证 · 旁路组件低频补充观测（仅验证脚本，不修改产品代码）。
//
// 背景：产品链路现已支持 anytls（Clash/QX/Shadowrocket）、字符串端口规范化与同源重复连接
// 去重，并由产品任务流水线完成真实节点探测/排名/发布。本脚本作为补充观测，在验证容器内
// 直接调用产品构建产物中的探测隔离组件（MihomoProbeIsolator / probeNodeIsolated）与
// Gemini 浏览器探测组件，对按地区选出的 N1–N6 六个真实节点执行串行与 10 分钟低频持续探测，
// 用于观测：
// - 单节点真实出口归属/前后一致性与节点间出口是否互不串用；
// - 真实 Gemini 页面判定（未登录、不提交问题）与耗时分布；
// - 真实出口漂移与有界低频持续运行。
//
// 本脚本独立于产品任务/发布链路：结果与产品链路分开记录，不得用于替代产品链路验收。
//
// 输入：stdin 传入真实 provider YAML（仅内存）；输出：仅脱敏 JSON（N1–N6、E1–En、耗时、
// 判定、请求 ID 与计数），绝不输出节点名称/服务器/端口/密码/SNI 或原始出口 IP。
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

const requireFromServer = createRequire('/app/apps/server/package.json');
const YAML = requireFromServer('yaml');
const isolation = await import('/app/apps/server/dist/probe/isolation.js');

const rawArgs = process.argv.slice(2);
const args = {};
for (const item of rawArgs) {
  const trimmed = item.startsWith('--') ? item.slice(2) : item;
  const eq = trimmed.indexOf('=');
  if (eq >= 0) args[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  else args[trimmed] = '1';
}

const OUT_PATH = args.out || '/data/real-line-direct.json';
const SERIAL_ROUNDS = Number.parseInt(args['serial-rounds'] ?? '2', 10);
const LONG_RUN_SECONDS = Number.parseInt(args['long-run-seconds'] ?? '0', 10);
const LONG_RUN_INTERVAL_SECONDS = Number.parseInt(args['long-run-interval'] ?? '60', 10);
const MAX_GEMINI_PAGES = Number.parseInt(args['max-gemini-pages'] ?? '60', 10);
const TARGET_REGIONS = ['HK', 'JP', 'KR', 'SG', 'US', 'GB'];
const MIHOMO_BINARY = '/usr/local/bin/mihomo';
const WORK_DIR = '/data/real-line-mihomo';
const EGRESS_URL = 'https://cloudflare.com/cdn-cgi/trace';
const LATENCY_URL = 'https://www.google.com/generate_204';
const GEMINI_URL = 'https://gemini.google.com/';

function logProgress(message) {
  process.stderr.write(`[direct] ${message}\n`);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function writeResultAtomic(payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const tmp = `${OUT_PATH}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // 忽略权限设置失败（容器内临时文件随容器删除）
  }
  renameSync(tmp, OUT_PATH);
}

function flagCountry(name) {
  const match = /[\u{1F1E6}-\u{1F1FF}]{2}/u.exec(name);
  if (!match) return null;
  let out = '';
  for (const ch of match[0]) {
    out += String.fromCharCode(ch.codePointAt(0) - 0x1f1e6 + 65);
  }
  return out;
}

function parseTraceResponse(body) {
  let ip = null;
  let loc = null;
  for (const line of String(body).split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key === 'ip') ip = value;
    if (key === 'loc') loc = value;
  }
  return {
    exitIp: ip,
    probeId: null,
    regionCode: typeof loc === 'string' && /^[A-Za-z]{2}$/.test(loc) ? loc.toLowerCase() : null,
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(1));
}

function statsOf(values) {
  const finite = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!finite.length) return { count: 0, min: null, p50: null, p95: null, max: null };
  return {
    count: finite.length,
    min: Number(Math.min(...finite).toFixed(1)),
    p50: percentile(finite, 50),
    p95: percentile(finite, 95),
    max: Number(Math.max(...finite).toFixed(1)),
  };
}

const providerText = await readStdin();
let providerDoc;
try {
  providerDoc = YAML.parse(providerText);
} catch (error) {
  throw new Error(`provider YAML 解析失败：${error?.name ?? 'Error'}`);
}
if (!providerDoc || !Array.isArray(providerDoc.proxies) || providerDoc.proxies.length === 0) {
  throw new Error('provider YAML 缺少非空 proxies 列表');
}
const proxies = providerDoc.proxies;

// 收集敏感字段值仅用于日志脱敏与输出泄漏审计（绝不出现在输出中）。
const sensitiveValues = new Set();
for (const item of proxies) {
  if (!item || typeof item !== 'object') continue;
  for (const key of ['name', 'server', 'password', 'sni', 'uuid', 'private-key', 'public-key']) {
    const value = item[key];
    if (typeof value === 'string' && value.length >= 4) sensitiveValues.add(value);
  }
}
function redactText(text) {
  let output = String(text ?? '');
  for (const secret of sensitiveValues) {
    output = output.split(secret).join('[REDACTED]');
  }
  return output;
}

const protocolCounts = {};
const portFieldTypes = {};
for (const item of proxies) {
  const type = typeof item?.type === 'string' ? item.type.trim().toLowerCase() : 'unknown';
  protocolCounts[type] = (protocolCounts[type] ?? 0) + 1;
  const portType = typeof item?.port;
  portFieldTypes[portType] = (portFieldTypes[portType] ?? 0) + 1;
}

let portStringsNormalized = 0;
function toProbeProxy(item) {
  if (!item || typeof item !== 'object') throw new Error('节点项不是对象');
  const copy = { ...item };
  if (typeof copy.port === 'string' && /^\d+$/.test(copy.port.trim())) {
    copy.port = Number(copy.port.trim());
    portStringsNormalized += 1;
  }
  if (!Number.isInteger(copy.port) || copy.port < 1 || copy.port > 65535) {
    throw new Error('所选节点端口无法规范化为 1–65535 整数');
  }
  return copy;
}

const selected = [];
for (const region of TARGET_REGIONS) {
  const index = proxies.findIndex((item) => flagCountry(String(item?.name ?? '')) === region);
  if (index < 0) continue;
  const sourceProxy = proxies[index];
  const proxy = toProbeProxy(sourceProxy);
  const label = `N${selected.length + 1}`;
  selected.push({
    label,
    region,
    proxy,
    info: {
      label,
      region,
      protocol: typeof sourceProxy?.type === 'string' ? sourceProxy.type.trim().toLowerCase() : 'unknown',
      fieldNames: Object.keys(sourceProxy ?? {}).sort(),
      rawPortType: typeof sourceProxy?.port,
    },
  });
}
if (!selected.length) {
  throw new Error('未能从 provider 中按脱敏地区标签选出节点');
}

const providerMeta = {
  entryCount: proxies.length,
  protocolCounts,
  portFieldTypes,
  portTypeNormalization: {
    applied: portStringsNormalized > 0,
    changedCount: portStringsNormalized,
    note: '原始 provider 文件未修改；本旁路脚本仅在绑定内存对象中把端口字符串转为整数（产品链路自行规范化端口）',
  },
  selected: selected.map((item) => item.info),
  selectionRule: '按 provider 顺序在地区 HK/JP/KR/SG/US/GB 各取首个带地区旗帜的节点并依次脱敏为 N1–N6',
};

const exitLabelByIp = new Map();
let nextExitLabel = 1;
const observedRawIps = new Set();
const directIps = new Set();
let anyNodeExitMatchesDirect = false;

function labelFor(ip) {
  if (typeof ip !== 'string' || ip.length === 0) return null;
  observedRawIps.add(ip);
  if (directIps.has(ip)) anyNodeExitMatchesDirect = true;
  if (!exitLabelByIp.has(ip)) {
    exitLabelByIp.set(ip, `E${nextExitLabel}`);
    nextExitLabel += 1;
  }
  return exitLabelByIp.get(ip);
}

const output = {
  schemaVersion: 1,
  kind: 'real_line_direct_component_baseline',
  classification: {
    productChain: false,
    note: '旁路组件低频补充观测：复用产品构建产物中的 MihomoProbeIsolator/probeNodeIsolated 与 Gemini 浏览器探测组件，独立于产品任务/发布链路，不计入产品验收通过',
  },
  startedAt: new Date().toISOString(),
  provider: providerMeta,
  config: {
    egressUrl: EGRESS_URL,
    egressParse: 'cloudflare_trace(ip,loc)',
    latencyUrl: LATENCY_URL,
    geminiUrl: GEMINI_URL,
    geminiTimeoutMs: 45000,
    egressTimeoutMs: 15000,
    latencyTimeoutMs: 10000,
    serialRounds: SERIAL_ROUNDS,
    longRunSeconds: LONG_RUN_SECONDS,
    longRunIntervalSeconds: LONG_RUN_INTERVAL_SECONDS,
    maxGeminiPages: MAX_GEMINI_PAGES,
  },
  directBaselineEgress: null,
  serial: { enabled: SERIAL_ROUNDS > 0, rounds: [] },
  longRun: {
    enabled: LONG_RUN_SECONDS > 0,
    plannedSeconds: LONG_RUN_SECONDS,
    intervalSeconds: LONG_RUN_INTERVAL_SECONDS,
    iterations: [],
  },
  summary: null,
  error: null,
};

let pageProbesUsed = 0;
let isolator = null;
let stage = 'init';

async function runProbe(entry, withWeb, context) {
  const request = {
    egress: {
      url: EGRESS_URL,
      timeoutMs: 15000,
      requireProbeIdEcho: false,
      parseResponse: parseTraceResponse,
    },
    latency: { url: LATENCY_URL, timeoutMs: 10000 },
    ...(withWeb ? { web: { targetUrl: GEMINI_URL, timeoutMs: 45000 } } : {}),
  };
  try {
    const result = await isolator.probeNode({ nodeId: entry.label, proxy: entry.proxy }, request);
    const probe = sanitizeProbeResult(entry, result, withWeb, context);
    logProgress(
      `${probe.label}(${entry.region}) attribution=${probe.attribution} egress=${probe.egress.beforeLabel ?? '-'}->${probe.egress.afterLabel ?? '-'} web=${probe.web ? `${probe.web.kind}${probe.web.reason ? `:${probe.web.reason}` : ''}` : 'none'} latency=${probe.latency.state === 'measured' ? probe.latency.ms : probe.latency.state} ms`,
    );
    return probe;
  } catch (error) {
    if (withWeb) {
      // 保守计入一次页面探测尝试，避免异常场景低报预算。
      pageProbesUsed += 1;
    }
    logProgress(`${entry.label}(${entry.region}) 探测异常：${redactText(error?.message ?? error).slice(0, 160)}`);
    return {
      label: entry.label,
      expectedRegion: entry.region,
      phase: context,
      attribution: 'unknown',
      unknownReasons: ['probe_exception'],
      egress: { state: 'unverifiable' },
      web: null,
      webHttpStatus: null,
      webProbeAttempts: withWeb ? 1 : 0,
      latency: { state: 'failed' },
      timing: null,
      binding: null,
      release: null,
      releaseError: null,
      errorCode: 'probe_exception',
      records: [],
    };
  }
}

function sanitizeProbeResult(entry, result, withWeb, phase) {
  const beforeIp = result.egressIps?.before ?? null;
  const afterIp = result.egressIps?.after ?? null;
  const beforeLabel = labelFor(beforeIp);
  const afterLabel = labelFor(afterIp);

  const records = (result.records ?? []).map((record) => {
    const exitLabel = record.kind === 'egress' ? labelFor(record.exitIp) : null;
    return {
      kind: record.kind,
      phase: record.phase,
      probeId: record.probeId,
      attribution: record.attribution,
      unknownReasons: [...(record.unknownReasons ?? [])],
      httpStatus: record.httpStatus,
      durationMs: record.durationMs,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      attempts: record.attempts,
      exitLabel,
      measuredDelayMs: record.measuredDelayMs,
    };
  });
  const webRecord = records.find((record) => record.kind === 'web') ?? null;
  const webAttempts = webRecord ? webRecord.attempts : 0;
  if (withWeb && webRecord) {
    pageProbesUsed += webAttempts;
  }

  return {
    label: entry.label,
    expectedRegion: entry.region,
    phase,
    attribution: result.attribution,
    unknownReasons: [...(result.unknownReasons ?? [])],
    egress:
      result.egress?.state === 'observed'
        ? {
            state: 'observed',
            beforeLabel,
            afterLabel,
            sameExit: beforeLabel !== null && beforeLabel === afterLabel,
            driftWithinProbe: beforeLabel !== afterLabel,
            regionCode: result.egress.regionCode ?? null,
          }
        : { state: result.egress?.state ?? 'unverifiable' },
    web: result.web
      ? { kind: result.web.kind, reason: result.web.reason ?? null, observedAt: result.web.observedAt }
      : null,
    webHttpStatus: webRecord?.httpStatus ?? null,
    webProbeAttempts: withWeb ? webAttempts : 0,
    latency:
      result.latency?.state === 'measured'
        ? { state: 'measured', ms: result.latency.ms }
        : { state: result.latency?.state ?? 'failed' },
    timing: result.timing ? { ...result.timing } : null,
    binding: result.binding
      ? {
          proxyName: result.binding.proxyName,
          listenerPort: result.binding.listenerPort,
          configVersion: result.binding.configVersion,
        }
      : null,
    release: result.release
      ? {
          released: result.release.released,
          closedConnections: result.release.closedConnections,
          staleConnections: result.release.staleConnections,
          portQuarantined: result.release.portQuarantined,
        }
      : null,
    releaseError: result.releaseError ? 'present' : null,
    errorCode: result.error?.code ?? null,
    records,
  };
}

function probeExitLabels(probe) {
  const labels = new Set();
  if (probe.egress?.beforeLabel) labels.add(probe.egress.beforeLabel);
  if (probe.egress?.afterLabel) labels.add(probe.egress.afterLabel);
  for (const record of probe.records ?? []) {
    if (record.kind === 'egress' && record.exitLabel) labels.add(record.exitLabel);
  }
  return [...labels];
}

function summarize(probes) {
  const attributionCounts = { verified: 0, unknown: 0 };
  const verdictCounts = {};
  const unknownReasonCounts = {};
  const nodeLabelCounts = {};
  const beforeAfterMismatchCount = { count: 0 };
  const webDurations = [];
  const egressBeforeDurations = [];
  const egressAfterDurations = [];
  const latencyWallDurations = [];
  const measuredLatencies = [];
  const totalTimings = [];
  let webStepAttempts = 0;
  let requestAttempts = 0;
  let releaseFailureCount = 0;

  for (const probe of probes) {
    attributionCounts[probe.attribution] = (attributionCounts[probe.attribution] ?? 0) + 1;
    if (!nodeLabelCounts[probe.label]) nodeLabelCounts[probe.label] = {};
    for (const label of probeExitLabels(probe)) {
      nodeLabelCounts[probe.label][label] = (nodeLabelCounts[probe.label][label] ?? 0) + 1;
    }
    if (probe.egress?.state === 'observed' && probe.egress.sameExit === false) {
      beforeAfterMismatchCount.count += 1;
    }
    if (probe.web) {
      const key = probe.web.reason ? `${probe.web.kind}:${probe.web.reason}` : probe.web.kind;
      verdictCounts[key] = (verdictCounts[key] ?? 0) + 1;
    }
    webStepAttempts += probe.webProbeAttempts ?? 0;
    for (const reason of probe.unknownReasons ?? []) {
      unknownReasonCounts[reason] = (unknownReasonCounts[reason] ?? 0) + 1;
    }
    for (const record of probe.records ?? []) {
      requestAttempts += record.attempts ?? 0;
    }
    if (probe.release && probe.release.released !== true) releaseFailureCount += 1;
    if (probe.releaseError) releaseFailureCount += 1;
    if (typeof probe.timing?.webMs === 'number') webDurations.push(probe.timing.webMs);
    if (typeof probe.timing?.egressBeforeMs === 'number') egressBeforeDurations.push(probe.timing.egressBeforeMs);
    if (typeof probe.timing?.egressAfterMs === 'number') egressAfterDurations.push(probe.timing.egressAfterMs);
    if (typeof probe.timing?.latencyWallMs === 'number') latencyWallDurations.push(probe.timing.latencyWallMs);
    if (typeof probe.timing?.totalMs === 'number') totalTimings.push(probe.timing.totalMs);
    if (probe.latency?.state === 'measured' && typeof probe.latency.ms === 'number') {
      measuredLatencies.push(probe.latency.ms);
    }
  }

  const distinctLabelsByNode = {};
  const labelToNodes = {};
  for (const [node, counts] of Object.entries(nodeLabelCounts)) {
    distinctLabelsByNode[node] = Object.keys(counts).sort();
    for (const label of distinctLabelsByNode[node]) {
      if (!labelToNodes[label]) labelToNodes[label] = [];
      labelToNodes[label].push(node);
    }
  }
  const sharedExits = Object.entries(labelToNodes)
    .filter(([, nodes]) => nodes.length > 1)
    .map(([label, nodes]) => ({ label, nodes: nodes.sort() }));
  const driftObservedPerNode = {};
  for (const [node, labels] of Object.entries(distinctLabelsByNode)) {
    if (labels.length > 1) driftObservedPerNode[node] = labels;
  }

  return {
    probeCount: probes.length,
    attributionCounts,
    verdictCounts,
    unknownReasonCounts,
    nodeLabelCounts,
    distinctLabelsByNode,
    driftObservedPerNode,
    sharedExits,
    beforeAfterMismatchCount: beforeAfterMismatchCount.count,
    anyNodeExitMatchesDirect,
    releaseFailureCount,
    webStepAttempts,
    requestAttempts,
    timing: {
      egressBeforeMs: statsOf(egressBeforeDurations),
      webMs: statsOf(webDurations),
      egressAfterMs: statsOf(egressAfterDurations),
      latencyWallMs: statsOf(latencyWallDurations),
      mihomoLatencyMs: statsOf(measuredLatencies),
      totalMs: statsOf(totalTimings),
    },
  };
}

function buildLeakAudit() {
  const text = JSON.stringify(output);
  let rawExitIpLeaks = 0;
  for (const ip of observedRawIps) {
    if (text.includes(ip)) rawExitIpLeaks += 1;
  }
  let providerSecretLeaks = 0;
  for (const secret of sensitiveValues) {
    if (text.includes(secret)) providerSecretLeaks += 1;
  }
  return { rawExitIpLeaks, providerSecretLeaks, observedRawExitCount: observedRawIps.size };
}

try {
  // 1) 直连基线出口（仅用于核对节点出口不是容器直连出口；不计入 Gemini 页面预算）。
  stage = 'direct_baseline';
  try {
    const started = Date.now();
    const response = await fetch(EGRESS_URL, { redirect: 'error' });
    const parsed = parseTraceResponse(await response.text());
    if (parsed.exitIp) {
      directIps.add(parsed.exitIp);
      observedRawIps.add(parsed.exitIp);
    }
    output.directBaselineEgress = {
      reachable: response.ok,
      httpStatus: response.status,
      exitLabel: parsed.exitIp ? 'D1' : null,
      regionCode: parsed.regionCode,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    output.directBaselineEgress = {
      reachable: false,
      exitLabel: null,
      regionCode: null,
      errorName: error?.name ?? 'Error',
      errorCode: error?.code ?? error?.cause?.code ?? null,
    };
  }
  writeResultAtomic({ ...output, inProgress: true });

  // 2) 启动产品探测隔离组件（Mihomo 独立监听器 + 回环 DNS 守卫 + MATCH,REJECT）。
  stage = 'isolator_start';
  mkdirSync(WORK_DIR, { recursive: true });
  isolator = new isolation.MihomoProbeIsolator({
    binaryPath: MIHOMO_BINARY,
    workDir: WORK_DIR,
    logLevel: 'error',
  });
  await isolator.start();
  logProgress(`Mihomo 探测内核已启动，版本 ${isolator.version ?? 'unknown'}`);

  // 3) 串行基线：正向/反向交替顺序，每节点每轮一次完整探测（出口前后 + Gemini 页面 + 延迟）。
  if (SERIAL_ROUNDS > 0) {
    stage = 'serial';
    for (let round = 1; round <= SERIAL_ROUNDS; round += 1) {
      const order = round % 2 === 1 ? selected : [...selected].reverse();
      const roundRecord = {
        round,
        order: order.map((item) => item.label),
        startedAt: new Date().toISOString(),
        probes: [],
      };
      for (const entry of order) {
        const withWeb = pageProbesUsed < MAX_GEMINI_PAGES;
        const probe = await runProbe(entry, withWeb, `serial_r${round}`);
        probe.webBudgetAllowed = withWeb;
        roundRecord.probes.push(probe);
        writeResultAtomic({
          ...output,
          serial: { enabled: true, rounds: [...output.serial.rounds, roundRecord] },
          budget: {
            maxGeminiPages: MAX_GEMINI_PAGES,
            geminiPageProbesUsed: pageProbesUsed,
          },
          inProgress: true,
        });
      }
      roundRecord.finishedAt = new Date().toISOString();
      output.serial.rounds.push(roundRecord);
    }
  }

  // 4) 有界低频持续运行：按间隔轮转节点，每次完整探测（受总页面预算约束）。
  if (LONG_RUN_SECONDS > 0) {
    stage = 'long_run';
    const intervalMs = Math.max(1, LONG_RUN_INTERVAL_SECONDS) * 1000;
    const maxIterations = Math.floor((LONG_RUN_SECONDS * 1000) / intervalMs) + 1;
    const longRunStartedAt = new Date().toISOString();
    for (let index = 0; index < maxIterations; index += 1) {
      const entry = selected[index % selected.length];
      const withWeb = pageProbesUsed < MAX_GEMINI_PAGES;
      const targetStart = Date.now();
      const probe = await runProbe(entry, withWeb, `long_run_${index + 1}`);
      probe.webBudgetAllowed = withWeb;
      const iteration = {
        iteration: index + 1,
        node: entry.label,
        startedAt: new Date(Date.now() - (probe.timing?.totalMs ?? 0)).toISOString(),
        probe,
      };
      output.longRun.iterations.push(iteration);
      output.longRun.startedAt = longRunStartedAt;
      writeResultAtomic({
        ...output,
        budget: {
          maxGeminiPages: MAX_GEMINI_PAGES,
          geminiPageProbesUsed: pageProbesUsed,
        },
        inProgress: true,
      });
      if (index < maxIterations - 1) {
        const elapsed = Date.now() - targetStart;
        const waitMs = Math.max(0, intervalMs - elapsed);
        if (waitMs > 0) await sleep(waitMs);
      }
    }
    output.longRun.finishedAt = new Date().toISOString();
  }

  stage = 'summary';
  const allProbes = [
    ...output.serial.rounds.flatMap((round) => round.probes),
    ...output.longRun.iterations.map((item) => item.probe),
  ];
  output.serial.summary = SERIAL_ROUNDS > 0 ? summarize(output.serial.rounds.flatMap((round) => round.probes)) : null;
  if (LONG_RUN_SECONDS > 0) {
    const longProbes = output.longRun.iterations.map((item) => item.probe);
    output.longRun.summary = {
      iterations: output.longRun.iterations.length,
      plannedSeconds: LONG_RUN_SECONDS,
      intervalSeconds: LONG_RUN_INTERVAL_SECONDS,
      ...summarize(longProbes),
    };
  }
  output.summary = {
    productChainProbes: 0,
    geminiPageProbesUsed: pageProbesUsed,
    maxGeminiPages: MAX_GEMINI_PAGES,
    budgetRespected: pageProbesUsed <= MAX_GEMINI_PAGES,
    ...summarize(allProbes),
  };
} catch (error) {
  let message = redactText(error?.message ?? String(error));
  for (const ip of observedRawIps) {
    message = message.split(ip).join('[redacted-ip]');
  }
  output.error = {
    stage,
    name: error?.name ?? 'Error',
    code: error?.code ?? null,
    message: message.slice(0, 400),
  };
  process.exitCode = 1;
} finally {
  if (isolator) {
    try {
      await isolator.stop();
      logProgress('Mihomo 探测内核已停止');
    } catch (error) {
      logProgress(`停止 Mihomo 失败：${redactText(error?.message ?? error).slice(0, 120)}`);
    }
  }
  output.finishedAt = new Date().toISOString();
  output.pageBudget = {
    maxGeminiPages: MAX_GEMINI_PAGES,
    geminiPageProbesUsed: pageProbesUsed,
    budgetRespected: pageProbesUsed <= MAX_GEMINI_PAGES,
  };
  output.leakAudit = buildLeakAudit();
  delete output.inProgress;
  writeResultAtomic(output);
  process.stdout.write(
    JSON.stringify({
      ok: output.error === null,
      out: OUT_PATH,
      geminiPageProbesUsed: pageProbesUsed,
      probeCount: output.summary?.probeCount ?? 0,
      leakAudit: output.leakAudit,
    }) + '\n',
  );
}
