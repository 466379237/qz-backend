import { normalizeBatchConfig, resolveBatchItems } from './batch.js';
import type { LlmCallFactor } from './llmCallFactor.js';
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
 *   1) 调用方显式传 expectedLlmCalls（service 按本次真实 N × K 算）→ 以此为准，
 *      因为只有调用方知道本周期会扇出多少只股票、用的是单角色还是多角色模式；
 *   2) 未传时引擎按图静态推算：每个 llm 节点按其模式的真实调用系数 K 计一次，
 *      batch 容器再乘数据源长度；K 读 ai_modes（单角色 1 / 多角色 角色数+1），
 *      不可解析时按最大 9 次保守估计，宁可偏大；
 *   3) 批量源依赖上游节点产物、预检时还不存在 → 用 batchMaxItems 作为上界估算，
 *      仍标 source=estimate；连上界都没有才放弃（返回 null，由运行时闸门兜底）。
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
  /** 是否含「拿不到精确值、按上界估」的成分（source 仍为 estimate） */
  conservative?: boolean;
  unknownReason?: string;
}

/**
 * 按图静态推算 LLM 调用次数。
 *
 * 每个 llm 节点乘以其模式的真实调用系数 K（callFactors，由 resolveDefinitionLlmCallFactors 提供）；
 * 未提供时按 1 计，保持纯函数可测试。批量源来自上游节点产出时用 batchMaxItems 作上界，
 * 仍标注 conservative，绝不因为「算不准」而给出偏小的值。
 */
export function estimateExpectedLlmCalls(
  definition: WorkflowDefinition,
  input: Record<string, any>,
  batchMaxItems: number | null,
  callFactors?: Map<string, LlmCallFactor>,
): EstimateLlmCallsResult {
  const nodes = definition.nodes ?? [];
  const llmNodes = nodes.filter((node) => node.nodeType === 'llm');
  const parts: string[] = [];
  let total = 0;
  let conservative = false;

  const factorOf = (nodeKey: string): number => {
    const factor = Number(callFactors?.get(nodeKey)?.factor ?? 1);
    return Number.isFinite(factor) && factor >= 1 ? Math.floor(factor) : 1;
  };

  // 主链 llm：每个节点按其真实调用系数计（重试不计入预估，重试属于失败路径，由运行时闸门兜底）
  const mainLlmNodes = llmNodes.filter((node) => !node.parentBatchKey);
  for (const node of mainLlmNodes) {
    const factor = factorOf(node.nodeKey);
    total += factor;
    parts.push(`${node.nodeKey}×${factor}`);
  }

  let unknownReason: string | undefined;
  for (const batch of nodes.filter((node) => node.nodeType === 'batch')) {
    const members = llmNodes.filter((node) => node.parentBatchKey === batch.nodeKey);
    if (members.length === 0) continue;
    const perItem = members.reduce((sum, node) => sum + factorOf(node.nodeKey), 0);
    try {
      const batchConfig = normalizeBatchConfig(batch);
      // 预检阶段只有 run input，没有运行期 vars
      const items = resolveBatchItems(batch, batchConfig, { vars: {}, input }, batchMaxItems);
      total += items.length * perItem;
      parts.push(`${batch.nodeKey}:${items.length}项×${perItem}`);
    } catch {
      if (batchMaxItems !== null && batchMaxItems > 0) {
        total += batchMaxItems * perItem;
        conservative = true;
        parts.push(`${batch.nodeKey}:≤${batchMaxItems}项×${perItem}（批量源不可求值，按上限估）`);
      } else {
        unknownReason = `批量源 ${batch.nodeKey} 无法在预检阶段求值且未配置 batchMaxItems，无法给出上界`;
      }
    }
  }

  if (unknownReason) {
    return { value: null, parts, conservative, unknownReason };
  }
  return { value: total, parts, conservative };
}

/** 预检入口：调用方数值优先，否则用图推算；推算不出则放行 */
export function preflightLlmQuota(params: {
  definition: WorkflowDefinition;
  input: Record<string, any>;
  expectedLlmCalls?: number | null;
  maxLlmCalls: number;
  batchMaxItems: number | null;
  /** 每个 llm 节点的真实调用系数 K（由 resolveDefinitionLlmCallFactors 解析） */
  llmCallFactors?: Map<string, LlmCallFactor>;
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

  const estimate = estimateExpectedLlmCalls(
    params.definition,
    params.input,
    params.batchMaxItems,
    params.llmCallFactors,
  );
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
    detail: `引擎推算 ${estimate.value} 次${estimate.conservative ? '（含上界估计）' : ''}（${estimate.parts.join(' + ') || '无 llm 节点'}）/ 配额 ${params.maxLlmCalls} 次`,
  };
}
