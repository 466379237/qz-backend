import { aiWorkflowRunService } from '../../services/aiWorkflowRun.service.js';

/**
 * 运行中执行的注册表（拆解 T15）
 *
 * 用途：
 *   1) cancel：按 runId 找到 AbortController 并 abort，引擎按 CANCELLED 收尾；
 *   2) 服务重启兜底：把库里遗留的 RUNNING / PENDING run 置 INTERRUPTED。
 *
 * 注意：注册表是进程内的，进程重启后天然为空，因此必须靠 interruptStaleRuns 做状态纠正。
 */

const activeRuns = new Map<number, AbortController>();

export function registerRun(runId: number): AbortController {
  const existing = activeRuns.get(runId);
  if (existing) {
    existing.abort();
    activeRuns.delete(runId);
  }
  const controller = new AbortController();
  activeRuns.set(runId, controller);
  return controller;
}

export function unregisterRun(runId: number): void {
  activeRuns.delete(runId);
}

export function getRunController(runId: number): AbortController | undefined {
  return activeRuns.get(runId);
}

export function countActiveRuns(): number {
  return activeRuns.size;
}

/**
 * 启动时调用：把上次进程遗留的运行中记录置 INTERRUPTED
 * 只读校验之外唯一会写的地方；重复执行安全。
 */
export async function interruptStaleRuns(): Promise<number> {
  return aiWorkflowRunService.interruptStaleRuns();
}
