import type { RequestId } from './ids.ts';
import type { RegionLimit } from './limits.ts';
import type { DistributionStateExample } from './examples.ts';

export const API_ERROR_CODES = [
  'INVALID_REQUEST',
  'INVALID_REQUEST_ID',
  'REQUEST_ID_CONFLICT',
  'INVALID_LIMIT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CSRF_REJECTED',
  'NOT_FOUND',
  'RESOURCE_REVOKED',
  'DISTRIBUTION_SUSPENDED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  code: ApiErrorCode;
  /** 面向用户的中文提示。 */
  message: string;
  details?: unknown;
}

/** 成功响应统一信封；requestId 与响应头 X-Request-Id 一致。 */
export interface ApiSuccess<T> {
  requestId: RequestId;
  data: T;
}

/** 失败响应统一信封；HTTP 状态码按语义使用 400/401/403/404/409/410/429/500。 */
export interface ApiFailure {
  requestId: RequestId;
  error: ApiError;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export interface HealthData {
  service: 'proxyhub';
  status: 'ok';
  version: string;
  contractVersion: string;
  time: string;
}

export interface SampleLimits {
  presets: readonly RegionLimit[];
  default: RegionLimit;
  custom: 'positive_safe_integer';
}

export interface SampleData {
  contractVersion: string;
  limits: SampleLimits;
  shortIdExample: string;
  distributionExamples: DistributionStateExample[];
}
