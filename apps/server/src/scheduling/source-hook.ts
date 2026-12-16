import type { TaskSubmitResult } from '@proxyhub/contracts';
import type { SourceDetectionRequest } from '../sources/index.ts';
import { StorageError } from '../storage/index.ts';
import type { DetectionScheduler } from './scheduler.ts';

/**
 * 适配 PH12 `SourceService` 的 `onDetectionRequest` 回调：
 * 将来源添加/刷新/换链/重新启用产生的单源检测请求提交给调度器，
 * 按来源当前清单版本去重并沿用请求时间；非单源来源范围的请求拒绝提交。
 */
export function createSourceDetectionHandler(
  scheduler: DetectionScheduler,
): (request: SourceDetectionRequest) => TaskSubmitResult {
  return (request: SourceDetectionRequest): TaskSubmitResult => {
    if (
      request.scope.kind !== 'sources' ||
      request.scope.sourceIds.length !== 1 ||
      request.scope.sourceIds[0] !== request.sourceId
    ) {
      throw new StorageError('VALIDATION_ERROR', '来源检测请求必须只包含该来源自身');
    }
    return scheduler.requestSingleSource(request.sourceId, {
      requestedAt: request.requestedAt,
      trigger: 'manual_single',
      skipPreparation: request.useCachedListAsIs,
    });
  };
}
