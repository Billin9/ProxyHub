/** 订阅源、任务、发布批次、配置订阅和已签发链接记录使用 UUID 作为内部标识。 */
export type SourceId = string;
export type TaskId = string;
export type PublishBatchId = string;
export type ConfigSubscriptionId = string;
export type IssuedLinkId = string;

/**
 * 节点在来源内的稳定标识：由连接参数（协议、服务器、端口、凭据及其他必需参数）的摘要生成，
 * 与节点显示名无关。仅改名不变；任一连接参数变化即视为新节点。
 */
export type NodeKey = string;

/** 来源节点清单版本：首次成功保存为 1，每次完整、有效、非空的清单原子替换成功后 +1。 */
export type SourceListVersion = number;

/**
 * 请求标识（幂等操作标识）：客户端生成的 UUID，放在 Idempotency-Key 请求头。
 * 同一请求标识与同一请求内容重试只产生同一结果；撤销后迟到的重试不重建记录。
 */
export type RequestId = string;

/**
 * 短编号：6 位大写字母数字，仅用于在界面和确认提示中区分同名记录。
 * 与令牌无关：不得由令牌推导，也不能作为鉴权或查找凭据。
 */
export type ShortId = string;

/** 去掉容易混淆的 0、1、I、O，共 32 个字符。 */
export const SHORT_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const SHORT_ID_LENGTH = 6;
export const SHORT_ID_PATTERN = /^[2-9A-HJ-NP-Z]{6}$/;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isShortId(value: unknown): value is ShortId {
  return typeof value === 'string' && SHORT_ID_PATTERN.test(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isRequestId(value: unknown): value is RequestId {
  return isUuid(value);
}
