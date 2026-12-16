import { aiModeService } from '../../data-analysis/providers/aiMode.provider.js';
import { aiModelService } from '../../data-analysis/providers/aiModel.provider.js';
import { stockEvalService } from '../../data-analysis/providers/business/stockEval.provider.js';
import { aiPromptAssetService } from '../../../services/aiPromptAsset.service.js';
import { normalizeLlmPromptConfig } from '../definition.js';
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
 *     例如投资事件解读由 service 按自己的 sys_config 解析后传入）；批量容器内还可用
 *     `modelFromItem` 按当前项覆盖模型（如 items[i].modelId）；都没有才回落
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

/**
 * 契约失败回退时的纠偏提示：把字段级失败原因追加到用户输入。
 * 只在引擎标记了 rewindFeedback 的轮次生效，普通执行保持原提示词不变。
 */
function buildRewindCorrection(feedback: NodeContext['rewindFeedback']): string {
  if (!feedback) return '';
  return `\n\n【上一次输出未通过「${feedback.sourceNodeKey}」校验，请严格修正后重新输出完整 JSON】\n`
    + `错误码：${feedback.errorCode}\n`
    + `失败原因：${String(feedback.message ?? '').slice(0, 1000)}\n`
    + '只输出修正后的 JSON，不要解释。';
}

/** 从本次执行入参的指定字段取字符串（字段名由 config 指定，config 本身只带标量 key） */
function readFromInput(config: Record<string, any>, configKey: string, ctx: NodeContext): string | undefined {
  const field = typeof config[configKey] === 'string' ? String(config[configKey]).trim() : '';
  if (!field) return undefined;
  const value = (ctx.input as Record<string, any>)?.[field];
  return value == null ? undefined : String(value);
}

/**
 * batch 容器内按「当前项」字段覆盖模型 id（如 items[i].modelId）。
 *
 * 为什么需要：`modelFromInput` 读的是 run 级入参，同一批只能共用一个模型；
 * 逐项链路在测试/灰度时需要「某一只指定另一个模型」，这里只读 iteration.item，
 * 非批量场景返回 undefined，不改变既有取数顺序（config.modelId → item → input → 默认）。
 */
function readFromItem(config: Record<string, any>, configKey: string, ctx: NodeContext): number | null {
  const field = typeof config[configKey] === 'string' ? String(config[configKey]).trim() : '';
  if (!field) return null;
  const item = (ctx as any).iteration?.item;
  if (!item || typeof item !== 'object') return null;
  return positiveInt((item as Record<string, any>)[field]);
}

export async function executeLlmNode(
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  const config = (node.config || {}) as Record<string, any>;

  /**
   * C-F：提示词资产引用。
   * 不配 promptAssetKey 时这里完全不变（legacy 走 config.input / prevOutput）；
   * 配了则按 asset_key（可选钉版本）取当前生效版本，变量从 resolvedInputs → vars → input 解析，
   * 缺失直接 PROMPT_VAR_MISSING，绝不静默拼空串。
   * 解析结果（versionId/versionNo）写入 ctx.promptUsage，由引擎落 step trace。
   */
  let promptContent: string | null = null;
  let promptTarget: 'input' | 'system_prompt' = 'input';
  const promptConfig = normalizeLlmPromptConfig(node);
  if (promptConfig) {
    const resolved = await aiPromptAssetService.resolveForRun({
      assetKey: promptConfig.assetKey,
      versionId: promptConfig.versionId,
      scopes: [ctx.resolvedInputs, ctx.vars, ctx.input as Record<string, any>],
    });
    promptContent = resolved.content;
    promptTarget = promptConfig.target;
    ctx.promptUsage = { ...resolved.usage, target: promptTarget };
  }
  const resolveInput = (): string =>
    promptContent !== null && promptTarget === 'input' ? promptContent : buildInput(config, ctx);
  const resolveSystemPrompt = (fallback: string | undefined): string | undefined =>
    promptContent !== null && promptTarget === 'system_prompt' ? promptContent : fallback;

  /**
   * 直连模型模式：不经过 ai_modes，直接用 ai_models 行调用。
   * 为什么需要：定时盯盘等链路的老实现是「模型 + 每条规则自己的模板」，库里没有对应智能体，
   * 若强行走 mode 会引入模式侧的 temperature/工具配置，属于实现分叉。
   */
  const directModel = config.directModel === true || String(config.directModel ?? '') === 'true';

  let modelId = positiveInt(config.modelId)
    ?? readFromItem(config, 'modelFromItem', ctx)
    ?? positiveInt(readFromInput(config, 'modelFromInput', ctx));
  const temperature = config.temperature != null ? Number(config.temperature) : undefined;
  const maxTokens = config.maxTokens != null ? positiveInt(config.maxTokens) : null;

  /**
   * 节点级 LLM 超时覆盖：节点声明了 timeoutMs 时，把该值（提前 1s 收口，保证节点外层超时不会先触发）
   * 作为本次模型调用超时，避免为了单个长耗时节点拉大全局 ai_models.timeout 影响所有调用；
   * 未声明 timeoutMs 的节点保持原口径（ai_models.timeout），行为不变。
   */
  const nodeTimeoutMs = positiveInt(node.timeoutMs);
  const llmTimeoutMs = nodeTimeoutMs ? Math.max(1000, nodeTimeoutMs - 1000) : undefined;
  const timeoutPatch = llmTimeoutMs ? { timeoutMs: llmTimeoutMs } : {};

  if (directModel) {
    if (!modelId) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `llm 节点 ${node.nodeKey} 直连模式缺少 modelId/modelFromInput`);
    }
    const model = await aiModelService.getById(modelId);
    if (!model) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `llm 节点 ${node.nodeKey} 直连模型不存在或已删除: ${modelId}`);
    }
    const systemPrompt = resolveSystemPrompt(
      config.systemPrompt != null
        ? String(config.systemPrompt)
        : readFromInput(config, 'systemPromptFromInput', ctx) ?? '',
    ) ?? '';
    const input = resolveInput() + buildRewindCorrection(ctx.rewindFeedback);
    try {
      const direct = await aiModeService.runDirectLlmJson(model, systemPrompt, input, {
        ...(temperature !== undefined && Number.isFinite(temperature) ? { temperature } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        ...timeoutPatch,
      });
      const text = String(direct.content ?? '');
      return {
        output: {
          // 直连模式没有 ai_mode_runs 行（与 legacy runDirectLlmJson 一致），故 runId 为 null
          aiModeRunId: null,
          modeId: null,
          modelId,
          temperature: temperature !== undefined && Number.isFinite(temperature) ? temperature : null,
          parseStatus: direct.parsed ? 'success' : 'failed',
          llmCallCount: direct.llmCallCount,
          data: direct.parsed,
          // 完整原文必须回传：定时盯盘要把整段文本写入 scheduled_ai_runs.result，截断会破坏逐字段一致
          content: text,
          contentDigest: text.length > 2000 ? `${text.slice(0, 2000)}...[TRUNCATED]` : text,
        },
        metrics: {
          llmCalls: direct.llmCallCount,
          promptTokens: Number(direct.usage?.promptTokens ?? 0) || 0,
          completionTokens: Number(direct.usage?.completionTokens ?? 0) || 0,
          costYuan: Number(direct.costYuan ?? 0) || 0,
        },
      };
    } catch (error: any) {
      if (error instanceof WorkflowError) throw error;
      throw WorkflowError.from(
        ENGINE_ERRORS.NODE_FAILED,
        `llm 节点 ${node.nodeKey} 直连调用异常: ${error?.message || error}`,
      );
    }
  }

  let modeId = positiveInt(config.modeId)
    ?? readFromItem(config, 'modeFromItem', ctx)
    ?? positiveInt(readFromInput(config, 'modeFromInput', ctx));
  if (!modeId) {
    const mode = await stockEvalService.resolveStockEvalAiMode({ requireEnabled: true });
    modeId = Number(mode.id);
  }

  if (!modelId) {
    const model = await stockEvalService.resolveStockEvalAiModel();
    modelId = Number(model.id);
  }

  if (!modeId || !modelId) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `llm 节点 ${node.nodeKey} 未解析到可用的模式或模型`);
  }

  const input = resolveInput() + buildRewindCorrection(ctx.rewindFeedback);
  const systemPrompt = resolveSystemPrompt(config.systemPrompt != null ? String(config.systemPrompt) : undefined);
  // M2 热点风向逐股分析：legacy 明确 skipSnapshotEnrich 且不挂技能，
  // 工作流里必须能把这两个开关透传下去，否则逐股提示词会被再注入一份热点快照。
  const skipSnapshotEnrich = config.skipSnapshotEnrich === true || String(config.skipSnapshotEnrich ?? '') === 'true';
  const skillIds = Array.isArray(config.skillIds)
    ? config.skillIds.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
    : undefined;

  try {
    const result = await aiModeService.run(modeId, {
      modelId,
      input,
      systemPrompt,
      // 单请求四角色灰度按用户维度判断；节点/工作流已带 userId，这里原样透传
      userId: Number(ctx.userId) > 0 ? Number(ctx.userId) : undefined,
      ...(temperature !== undefined && Number.isFinite(temperature) ? { temperature } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(skipSnapshotEnrich ? { skipSnapshotEnrich: true } : {}),
      ...(skillIds ? { skillIds } : {}),
      ...timeoutPatch,
    } as any);

    const runRow = (result?.run ?? {}) as Record<string, any>;
    const runStatus = String(runRow.status ?? '');
    if (runStatus !== 'success') {
      // 三段归类，避免把「余额/鉴权/网络」误报成「输出无法解析」：
      //   providerFailure：请求根本没成功（HTTP 402/401/403/404、超时、连接失败）；
      //   outputInvalid ：请求成功但模型输出不可解析；
      //   其余          ：普通节点调用失败。
      // 三种都带上 ai_mode_run_id，便于直接回查 ai_mode_runs.responseLog。
      const parseStatus = String(result?.parseStatus ?? 'none');
      const errorMessage = String(result?.errorMessage || runStatus || '未知原因');
      // 「未返回有效内容」属于供应商侧空响应：文案已改为「模型输出异常」，这里补关键词保持原归类与整批中止行为
      const providerFailure = runStatus === 'error'
        && /HTTP\s*\d{3}|鉴权失败|请求超时|无法连接|API 地址|API Key|未返回有效内容/i.test(errorMessage);
      const outputInvalid = !providerFailure && parseStatus === 'failed';
      const label = providerFailure ? '供应商调用失败' : outputInvalid ? '输出无法解析' : '调用失败';
      throw WorkflowError.from(
        providerFailure
          ? ENGINE_ERRORS.LLM_PROVIDER_ERROR
          : outputInvalid
            ? ENGINE_ERRORS.LLM_OUTPUT_INVALID
            : ENGINE_ERRORS.NODE_FAILED,
        `llm 节点 ${node.nodeKey} ${label}: ${errorMessage}（parseStatus=${parseStatus}, ai_mode_run_id=${runRow.id ?? '-'}）`,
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
