import { aiModeService } from '../../data-analysis/providers/aiMode.provider.js';
import { stockEvalService } from '../../data-analysis/providers/business/stockEval.provider.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeExecutionResult,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * llm 节点（拆解 T12）
 *
 * 复用既有 LLM 调用封装，绝不新造 client：
 *   - 唯一入口是 `aiModeService.run(modeId, { modelId, input })`；
 *   - 多 Agent 管线、防占位①②、重试主体全部留在 aiMode.provider.ts，本节点零改动地复用；
 *   - 模式/模型优先取节点 config（`modeId` / `modelId`）；也可用 `modeFromInput` /
 *     `modelFromInput` 指定「从本次执行入参的哪个字段读 id」（供非 stockEval 链路复用，
 *     例如投资事件解读由 service 按自己的 sys_config 解析后传入）；都没有才回落
 *     `stock_eval_ai_mode_id` / `stock_eval_ai_model_id`；
 *   - 温度优先取节点 config.temperature，其次由模式自身的 temperature 生效。
 */

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function buildInput(config: Record<string, any>, ctx: NodeContext): string {
  const fixed = config.input != null ? String(config.input) : '';
  if (fixed.trim()) return fixed;
  const source = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
  try {
    return typeof source === 'string' ? source : JSON.stringify(source);
  } catch {
    return String(source ?? '');
  }
}

export async function executeLlmNode(
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  const config = (node.config || {}) as Record<string, any>;

  let modeId = positiveInt(config.modeId);
  if (!modeId && typeof config.modeFromInput === 'string' && config.modeFromInput.trim()) {
    modeId = positiveInt((ctx.input as Record<string, any>)?.[config.modeFromInput.trim()]);
  }
  if (!modeId) {
    const mode = await stockEvalService.resolveStockEvalAiMode({ requireEnabled: true });
    modeId = Number(mode.id);
  }

  let modelId = positiveInt(config.modelId);
  if (!modelId && typeof config.modelFromInput === 'string' && config.modelFromInput.trim()) {
    modelId = positiveInt((ctx.input as Record<string, any>)?.[config.modelFromInput.trim()]);
  }
  if (!modelId) {
    const model = await stockEvalService.resolveStockEvalAiModel();
    modelId = Number(model.id);
  }

  if (!modeId || !modelId) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `llm 节点 ${node.nodeKey} 未解析到可用的模式或模型`);
  }

  const input = buildInput(config, ctx);
  const temperature = config.temperature != null ? Number(config.temperature) : undefined;
  const maxTokens = config.maxTokens != null ? positiveInt(config.maxTokens) : null;
  const systemPrompt = config.systemPrompt != null ? String(config.systemPrompt) : undefined;

  try {
    const result = await aiModeService.run(modeId, {
      modelId,
      input,
      systemPrompt,
      ...(temperature !== undefined && Number.isFinite(temperature) ? { temperature } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    } as any);

    const runRow = (result?.run ?? {}) as Record<string, any>;
    const runStatus = String(runRow.status ?? '');
    if (runStatus !== 'success') {
      throw WorkflowError.from(
        ENGINE_ERRORS.NODE_FAILED,
        `llm 节点 ${node.nodeKey} 调用失败: ${result?.errorMessage || runStatus || '未知原因'}`,
      );
    }

    const responseText = String(result?.responseLog ?? '');
    // 按 provider 回传的真实次数计量：含网络重试 / JSON 修复重试 / 占位纠偏重做那一次，
    // 避免引擎把「1 个节点」误当成「1 次模型调用」而少算成本与上限（B5 口径修正）
    const actualCalls = Math.max(1, Number((result as any)?.llmCallCount ?? 1) || 1);
    const output = {
      aiModeRunId: runRow.id ?? null,
      modeId,
      modelId,
      temperature: temperature !== undefined && Number.isFinite(temperature) ? temperature : (runRow.temperature ?? null),
      parseStatus: result?.parseStatus ?? 'none',
      llmCallCount: actualCalls,
      data: result?.parseResult ?? null,
      // 只留摘要，完整响应继续留在 ai_mode_runs.responseLog，避免 trace 二次放大
      contentDigest: responseText.length > 2000 ? `${responseText.slice(0, 2000)}...[TRUNCATED]` : responseText,
    };

    return {
      output,
      metrics: {
        llmCalls: actualCalls,
        promptTokens: Number(runRow.promptTokens ?? 0) || 0,
        completionTokens: Number(runRow.completionTokens ?? 0) || 0,
        costYuan: Number(runRow.costYuan ?? 0) || 0,
      },
    };
  } catch (error: any) {
    if (error instanceof WorkflowError) throw error;
    throw WorkflowError.from(
      ENGINE_ERRORS.NODE_FAILED,
      `llm 节点 ${node.nodeKey} 执行异常: ${error?.message || error}`,
    );
  }
}
