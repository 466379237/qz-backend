import { normalizeBatchConfig, resolveBatchItems } from './batch.js';
import type { WorkflowDefinition } from './types.js';

/**
 * 开跑前 LLM 配额预检（M2 缺口 1 修复）
 *
 * 为什么要有它：引擎的 maxLlmCalls 是「跑到一半才拦」的运行时闸门，
 * 拦下时前面的调用已经花出去了；而 legacy_on_error 一旦回落，又会再花一整轮。
 * 预检把「预计需要多少次」和「配额上限」在**第一次 LLM 调用之前**比一次：
 * 不够就不启动，做到一分钱不花。
 *
 * 取数口径（调用方优先，引擎推算兜底）：
 *   1) 调用方显式传 expectedLlmCalls（service 按本次真实 N 算）→ 以此为准，
 *      因为只有调用方知道本周期会扇出多少只股票；
 *   2) 未传时引擎按图静态推算：非 batch 的 llm 节点各 1 次，
 *      batch 容器按其数据源长度 × 容器内 llm 成员数；
 *   3) 推算不出来（批量源来自上游节点产出的 vars，预检时还不存在）→ 返回 null，
 *      不阻断执行，由运行时闸门兜底。
 */

export interface LlmQuotaPreflight {
  /** 预计调用次数；null = 无法静态推算且调用方未指定 */
  expectedLlmCalls: number | null;
  source: 'caller' | 'estimate' | 'unknown';
  budget: number;
  exceeded: boolean;
  detail: string;
}

export interface EstimateLlmCallsResult {
  value: number | null;
  /** 推算明细，便于把预检结论写进 error_message 审计 */
  parts: string[];
  unknownReason?: string;
}

/**
 * 按图静态推算 LLM 调用次数。
 *
 * 只认能从 run input 直接读到的批量源；批量源来自上游节点产出时无法在预检阶段求值，
 * 这种情况返回 null（宁可不拦，也不能把正常执行误判成配额不足）。
 */
export function estimateExpectedLlmCalls(
  definition: WorkflowDefinition,
  input: Record<string, any>,
  batchMaxItems: number | null,
): EstimateLlmCallsResult {
  const nodes = definition.nodes ?? [];
  const llmNodes = nodes.filter((node) => node.nodeType === 'llm');
  const parts: string[] = [];
  let total = 0;

  // 主链 llm：每个节点一次（重试不计入预估，重试属于失败路径，由运行时闸门兜底）
  const mainLlmCount = llmNodes.filter((node) => !node.parentBatchKey).length;
  if (mainLlmCount > 0) {
    total += mainLlmCount;
    parts.push(`主链 llm×${mainLlmCount}`);
  }

  let unknownReason: string | undefined;
  for (const batch of nodes.filter((node) => node.nodeType === 'batch')) {
    const members = llmNodes.filter((node) => node.parentBatchKey === batch.nodeKey).length;
    if (members === 0) continue;
    try {
      const batchConfig = normalizeBatchConfig(batch);
      // 预检阶段只有 run input，没有运行期 vars
      const items = resolveBatchItems(batch, batchConfig, { vars: {}, input }, batchMaxItems);
      total += items.length * members;
      parts.push(`${batch.nodeKey}:${items.length}项×${members}llm`);
    } catch {
      unknownReason = `批量源 ${batch.nodeKey} 无法在预检阶段求值（可能依赖上游节点产物）`;
    }
  }

  if (unknownReason) {
    return { value: null, parts, unknownReason };
  }
  return { value: total, parts };
}

/** 预检入口：调用方数值优先，否则用图推算；推算不出则放行 */
export function preflightLlmQuota(params: {
  definition: WorkflowDefinition;
  input: Record<string, any>;
  expectedLlmCalls?: number | null;
  maxLlmCalls: number;
  batchMaxItems: number | null;
}): LlmQuotaPreflight {
  const callerValue = params.expectedLlmCalls;
  if (typeof callerValue === 'number' && Number.isFinite(callerValue) && callerValue >= 0) {
    const expected = Math.floor(callerValue);
    return {
      expectedLlmCalls: expected,
      source: 'caller',
      budget: params.maxLlmCalls,
      exceeded: expected > params.maxLlmCalls,
      detail: `调用方预估 ${expected} 次 / 配额 ${params.maxLlmCalls} 次`,
    };
  }

  const estimate = estimateExpectedLlmCalls(params.definition, params.input, params.batchMaxItems);
  if (estimate.value === null) {
    return {
      expectedLlmCalls: null,
      source: 'unknown',
      budget: params.maxLlmCalls,
      exceeded: false,
      detail: estimate.unknownReason ?? '无法静态推算 LLM 调用次数，跳过预检',
    };
  }
  return {
    expectedLlmCalls: estimate.value,
    source: 'estimate',
    budget: params.maxLlmCalls,
    exceeded: estimate.value > params.maxLlmCalls,
    detail: `引擎推算 ${estimate.value} 次（${estimate.parts.join(' + ') || '无 llm 节点'}）/ 配额 ${params.maxLlmCalls} 次`,
  };
}
