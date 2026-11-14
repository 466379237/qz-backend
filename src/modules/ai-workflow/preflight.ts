import { normalizeBatchConfig, resolveBatchItems } from './batch.js';
import type { LlmCallFactor } from './llmCallFactor.js';
import type { WorkflowDefinition } from './types.js';

/**
 * 开跑前 LLM 配额预检（M2 缺口 1 修复；B0-1 口径修正）
 *
 * 为什么要有它：引擎的 maxLlmCalls 是「跑到一半才拦」的运行时闸门，
 * 拦下时前面的调用已经花出去了；而 legacy_on_error 一旦回落，又会再花一整轮。
 * 预检把「预计需要多少次」和「配额上限」在**第一次 LLM 调用之前**比一次：
 * 不够就不启动，做到一分钱不花。
 *
 * 口径（B0-1 修正后）：
 *   - `maxLlmCalls` 的语义 = **节点尝试次数**，与运行时闸门 `counters.llmAttempts` 一致；
 *     预检也按节点尝试次数比较（每个 llm 节点 1 次，batch 容器按 项数 × 成员节点数）。
 *   - 之前预检按「真实模型调用次数」（节点 × K，多角色 K = 角色数 + 1）比较，
 *     而运行时闸门按节点尝试计数，两者口径不一致，导致多角色链路（channel_holding_v1
 *     预检 110 次 / 配额 48 次、investment_event_v1 预检 9 次 / 配额 4 次）被必然误拦。
 *   - 真实调用次数仍由调用方通过 expectedLlmCalls 传入，但**只用于日级配额与成本口径**，
 *     不参与本次节点尝试预算的比较。
 */

export interface LlmQuotaPreflight {
  /** 调用方预估的真实模型调用次数（仅用于日级配额/成本口径，不参与本次预算比较） */
  expectedLlmCalls: number | null;
  /** 本次预计消耗的节点尝试次数（与 maxLlmCalls 同口径） */
  expectedNodeAttempts: number | null;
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
 * 按图静态推算 LLM 次数。
 *
 * `countMode` 决定口径：
 *   - `attempt`（默认，与 maxLlmCalls 同口径）：每个 llm 节点 1 次，不乘调用系数 K；
 *   - `call`：乘每节点的真实调用系数 K，用于成本/日配额展示。
 * 批量源来自上游节点产出时用 batchMaxItems 作上界，标 conservative，绝不给出偏小值。
 */
export function estimateExpectedLlmCalls(
  definition: WorkflowDefinition,
  input: Record<string, any>,
  batchMaxItems: number | null,
  callFactors?: Map<string, LlmCallFactor>,
  countMode: 'attempt' | 'call' = 'attempt',
): EstimateLlmCallsResult {
  const nodes = definition.nodes ?? [];
  const llmNodes = nodes.filter((node) => node.nodeType === 'llm');
  const parts: string[] = [];
  let total = 0;
  let conservative = false;

  const factorOf = (nodeKey: string): number => {
    // 节点尝试口径不乘 K：运行时闸门按 llmAttempts 计数，预检必须与之同口径
    if (countMode === 'attempt') return 1;
    const factor = Number(callFactors?.get(nodeKey)?.factor ?? 1);
    return Number.isFinite(factor) && factor >= 1 ? Math.floor(factor) : 1;
  };

  /** 模式/角色数解析不出时的保守上界：文案必须标明，避免被误读成实测次数 */
  const isConservativeFactor = (nodeKey: string): boolean =>
    countMode === 'call' && callFactors?.get(nodeKey)?.source === 'estimate_max';

  // 主链 llm：每个节点按其真实调用系数计（重试不计入预估，重试属于失败路径，由运行时闸门兜底）
  const mainLlmNodes = llmNodes.filter((node) => !node.parentBatchKey);
  for (const node of mainLlmNodes) {
    const factor = factorOf(node.nodeKey);
    if (isConservativeFactor(node.nodeKey)) conservative = true;
    total += factor;
    parts.push(`${node.nodeKey}×${factor}`);
  }

  let unknownReason: string | undefined;
  for (const batch of nodes.filter((node) => node.nodeType === 'batch')) {
    const members = llmNodes.filter((node) => node.parentBatchKey === batch.nodeKey);
    if (members.length === 0) continue;
    const perItem = members.reduce((sum, node) => sum + factorOf(node.nodeKey), 0);
    if (members.some((node) => isConservativeFactor(node.nodeKey))) conservative = true;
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

/**
 * 预检入口：按节点尝试次数与 maxLlmCalls 比较（与运行时闸门同口径）。
 * 调用方传入的真实调用数只作为审计信息与日级配额口径，不参与这里的比较。
 */
export function preflightLlmQuota(params: {
  definition: WorkflowDefinition;
  input: Record<string, any>;
  expectedLlmCalls?: number | null;
  maxLlmCalls: number;
  batchMaxItems: number | null;
}): LlmQuotaPreflight {
  const callerValue = params.expectedLlmCalls;
  const callerCalls =
    typeof callerValue === 'number' && Number.isFinite(callerValue) && callerValue >= 0
      ? Math.floor(callerValue)
      : null;
  const callerNote =
    callerCalls === null ? '' : `调用方预估真实调用 ${callerCalls} 次（仅用于日配额与成本口径）；`;

  const estimate = estimateExpectedLlmCalls(
    params.definition,
    params.input,
    params.batchMaxItems,
    undefined,
    'attempt',
  );
  if (estimate.value === null) {
    return {
      expectedLlmCalls: callerCalls,
      expectedNodeAttempts: null,
      source: 'unknown',
      budget: params.maxLlmCalls,
      exceeded: false,
      detail: callerNote + (estimate.unknownReason ?? '无法静态推算节点尝试次数，跳过预检'),
    };
  }
  return {
    expectedLlmCalls: callerCalls,
    expectedNodeAttempts: estimate.value,
    source: 'estimate',
    budget: params.maxLlmCalls,
    exceeded: estimate.value > params.maxLlmCalls,
    detail:
      callerNote +
      `节点尝试 ${estimate.value} 次${estimate.conservative ? '（含上界估计）' : ''}（${estimate.parts.join(' + ') || '无 llm 节点'}）/ 配额 ${params.maxLlmCalls} 次`,
  };
}
