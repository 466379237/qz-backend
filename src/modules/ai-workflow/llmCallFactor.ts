import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { aiModes } from '../../db/schema.js';
import { logger } from '../../utils/logger.js';
import type { WorkflowDefinition } from './types.js';

/**
 * 一个 llm 节点实际会打几次模型（K）
 *
 * 为什么需要：多角色模式的 1 个 llm 节点 = 角色数 + 1 次汇总调用，
 * 引擎的 maxLlmCalls 与预检若按「节点数」算会低估 5 倍（复盘总览实测 1 节点打 5 次）。
 *
 * K 的来源选择：读 ai_modes 的 run_mode / agent_config.roles / agent_config.executionMode，
 * 而不是在定义里声明常数。
 *   1) 角色数与执行方式是模式侧配置，运维改角色时定义不会跟着改；写在定义里必然漂移；
 *   2) 七条已有链路的定义 hash 不允许动，读模式配置不产生定义变更；
 *   3) 角色数只有运行时那一份真实来源，预检读它才能和实际调用对齐。
 * 执行方式口径：
 *   - single_pass_roles → 1 次（四角色观点 + 汇总合并为一次请求）；
 *   - two_pass_roles    → 2 次（角色观点 1 次 + 汇总 1 次）；
 *   - parallel_roles/未配置 → 角色数 + 1 次汇总。
 * 注意：这是「预检/预估」口径，single_pass 解析失败回退两段式时实际会多花 1 次，
 * 真实次数以运行时回传与 llm_call_logs 为准。
 * 拿不到模式或角色数不可解析时，按最大角色数（8）+ 1 汇总 = 9 保守估计：
 * 配额宽一次只是多拦一次预检，窄一次则会跑到一半把钱花掉。
 */

/** 与 aiMode.provider 的多角色上限保持一致 */
export const MAX_AGENT_ROLES = 8;

export interface LlmCallFactor {
  /** 单次节点调用对应的真实模型调用次数 */
  factor: number;
  /** mode_config=模式配置实测；single=单角色；estimate_max=不可解析时的保守上界 */
  source: 'mode_config' | 'single' | 'direct_model' | 'estimate_max';
  detail: string;
}

const CONSERVATIVE: LlmCallFactor = {
  factor: MAX_AGENT_ROLES + 1,
  source: 'estimate_max',
  detail: `模式/角色数不可解析，按最大 ${MAX_AGENT_ROLES} 角色 + 1 次汇总保守估计`,
};

/** 纯函数：由 ai_modes 行推算 K（供调用方与预检共用，避免两处口径漂移） */
export function llmCallFactorFromModeRow(
  mode: { runMode?: string | null; agentConfig?: string | null } | null | undefined,
): LlmCallFactor {
  if (!mode) return CONSERVATIVE;
  if (String(mode.runMode ?? 'single') !== 'multi_agent') {
    return { factor: 1, source: 'single', detail: 'single 模式 1 次' };
  }
  let config: any = null;
  try {
    config = mode.agentConfig ? JSON.parse(String(mode.agentConfig)) : null;
  } catch (error: any) {
    logger.warn(`[ai-workflow] 模式 agent_config 解析失败，按保守上界估计: ${error?.message || error}`);
    return CONSERVATIVE;
  }
  // 执行方式优先：合并调用下 K 与角色数解耦（single=1 / two_pass=2）
  const executionMode = String(config?.executionMode ?? '').trim();
  if (executionMode === 'single_pass_roles') {
    return { factor: 1, source: 'mode_config', detail: 'single_pass_roles 单请求合并 1 次（回退两段式时为 2~3 次）' };
  }
  if (executionMode === 'two_pass_roles') {
    return { factor: 2, source: 'mode_config', detail: 'two_pass_roles 角色 1 次 + 汇总 1 次' };
  }
  const roles = Array.isArray(config?.roles) ? config.roles.length : 0;
  if (roles >= 2 && roles <= MAX_AGENT_ROLES) {
    return {
      factor: roles + 1,
      source: 'mode_config',
      detail: `multi_agent ${roles} 角色 + 1 次汇总`,
    };
  }
  return CONSERVATIVE;
}

/** 按模式 id 查库拿 K；查不到/非法 id 返回保守上界，绝不低于真实次数 */
export async function resolveModeLlmCallFactor(modeId: number | null | undefined): Promise<LlmCallFactor> {
  const id = Number(modeId);
  if (!Number.isFinite(id) || id <= 0) return CONSERVATIVE;
  const db = getDb();
  const rows = await db
    .select({ runMode: aiModes.runMode, agentConfig: aiModes.agentConfig })
    .from(aiModes)
    .where(and(eq(aiModes.id, id), isNull(aiModes.deletedAt)))
    .limit(1);
  return llmCallFactorFromModeRow(rows[0] ?? null);
}

export interface ResolveFactorOptions {
  /**
   * 定义里没有模式线索时由调用方补一个默认模式 id。
   * 目前只有 stock_eval_v1：它的 llm 节点在 handler 内按 sys_configs 解析模式，
   * 定义里既没有 modeId 也没有 modeFromInput，预检只能给保守上界 9。
   * 仅供试运行/诊断预估使用，不参与运行时取数。
   */
  fallbackModeId?: number | null;
}

/**
 * 为定义里的每个 llm 节点解出 K。
 *
 * 取数顺序与 llm.handler 保持一致：directModel → config.modeId → config.modeFromInput →
 * options.fallbackModeId（调用方补充）→ 未知。
 * 最后一种（stock_eval_v1 由 handler 内按证券类型选模式）在预检阶段无法确定，
 * 直接给保守上界，而不是假装 1 次。
 */
export async function resolveDefinitionLlmCallFactors(
  definition: WorkflowDefinition,
  input: Record<string, any>,
  options?: ResolveFactorOptions,
): Promise<Map<string, LlmCallFactor>> {
  const result = new Map<string, LlmCallFactor>();
  const cache = new Map<number, LlmCallFactor>();
  const nodes = definition.nodes ?? [];
  const fallbackModeId = Number(options?.fallbackModeId ?? 0);

  for (const node of nodes) {
    if (node.nodeType !== 'llm') continue;
    const config = (node.config || {}) as Record<string, any>;

    if (config.directModel === true || String(config.directModel ?? '') === 'true') {
      result.set(node.nodeKey, { factor: 1, source: 'direct_model', detail: '直连模型 1 次' });
      continue;
    }

    let modeId = Number(config.modeId);
    if (!Number.isFinite(modeId) || modeId <= 0) {
      const field = typeof config.modeFromInput === 'string' ? config.modeFromInput.trim() : '';
      if (field) modeId = Number(input?.[field]);
    }
    if (!Number.isFinite(modeId) || modeId <= 0) {
      modeId = Number.isFinite(fallbackModeId) && fallbackModeId > 0 ? fallbackModeId : 0;
    }
    if (!Number.isFinite(modeId) || modeId <= 0) {
      result.set(node.nodeKey, CONSERVATIVE);
      continue;
    }

    let factor = cache.get(modeId);
    if (!factor) {
      factor = await resolveModeLlmCallFactor(modeId);
      cache.set(modeId, factor);
    }
    result.set(node.nodeKey, factor);
  }

  return result;
}
