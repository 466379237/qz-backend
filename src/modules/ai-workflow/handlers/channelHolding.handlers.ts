import type { NodeHandler } from '../types.js';

/**
 * M2 渠道商持仓检查（channel_holding_v1）rule handler
 *
 * 口径与 watchlist_purchase_v1 / hotspot_query_v1 保持一致：
 *   - batch 容器内只做「逐项提示词透传 → llm」，取数与拼装在 service（不取数、不写库）；
 *   - 聚合节点只按输入下标对齐逐项结果，并给出结构化失败标识（类别 + 机器可读错误码 + 文案），
 *     业务字段映射与落库留在 review.provider（避免 handler 反向依赖 provider 造成循环引用）。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 失败类别（对前端可稳定消费的枚举）
 *   DATA_FETCH        前置取数失败（service 层，聚合里不会出现，由 review.provider 直接标注）
 *   LLM_CALL          AI 调用失败（模型不可达 / 超时 / 返回失败）
 *   QUOTA_BLOCKED     被配额拦截（含开跑前预检不足）
 *   INVALID_DEFINITION 定义/参数错误（handler 未注册、提示词缺失、输出契约不合法等）
 */
export type ChannelHoldingFailureCategory =
  | 'DATA_FETCH'
  | 'LLM_CALL'
  | 'QUOTA_BLOCKED'
  | 'INVALID_DEFINITION';

/** 与 engine.ts 内 QUOTA_BLOCKED_ERROR_CODES 同口径（该常量未导出，这里按 errorCode 字面量判定） */
const QUOTA_ERROR_CODES = new Set<string>([
  'MAX_STEPS_EXCEEDED',
  'MAX_LLM_CALLS_EXCEEDED',
  'MAX_COST_YUAN_EXCEEDED',
  'QUOTA_PREFLIGHT_EXCEEDED',
]);

/**
 * 把批内失败归到稳定类别：
 *   - 配额类错误码 → QUOTA_BLOCKED（与引擎回落判定同一集合）；
 *   - llm 子节点失败 → LLM_CALL；
 *   - prompt/rule 子节点失败 → INVALID_DEFINITION（缺 prompt、handler 抛错等定义/参数问题）；
 *   - 其余未知节点 → INVALID_DEFINITION（引擎层面的定义错误）。
 */
function classifyFailure(nodeKey: string, errorCode: string | null): ChannelHoldingFailureCategory {
  if (errorCode && QUOTA_ERROR_CODES.has(errorCode)) return 'QUOTA_BLOCKED';
  if (nodeKey === 'chLlm') return 'LLM_CALL';
  return 'INVALID_DEFINITION';
}

/** 逐项提示词：service 已在 item.prompt 里拼好与 legacy 完全一致的输入 */
export const channelHoldingPromptHandler: NodeHandler = async (_node, ctx) => {
  const item = isPlainObject((ctx as any).iteration?.item) ? (ctx as any).iteration.item : null;
  const prompt = String(item?.prompt ?? '');
  if (!prompt.trim()) {
    throw new Error('channelHoldingPrompt: 批次项缺少 prompt');
  }
  return { output: prompt };
};

/**
 * 聚合：把 batch 输出按 input.items 下标对齐，保留失败项定位与结构化失败语义
 *
 * 输出结构：
 *   { items: [{ channelId, channelName, stockId, stockCode, stockName, keyword, ok,
 *               aiModeRunId, data, llmCallCount, parseStatus,
 *               error?: { category, errorCode, message, iterationNo, nodeKey } }],
 *     summary: { total, success, failed, failedIndexes } }
 */
export const channelHoldingAggregateHandler: NodeHandler = async (_node, ctx) => {
  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const inputItems = Array.isArray(input.items) ? input.items : [];
  const results = Array.isArray((ctx as any).vars?.chResults) ? (ctx as any).vars.chResults : [];

  const items: any[] = [];
  const failedIndexes: number[] = [];
  const failures: Array<{
    index: number;
    stockId: number | null;
    stockCode: string;
    category: ChannelHoldingFailureCategory;
    errorCode: string | null;
    message: string;
  }> = [];

  for (let i = 0; i < inputItems.length; i++) {
    const src = isPlainObject(inputItems[i]) ? inputItems[i] : {};
    const batchItem = results[i];
    const base = {
      channelId: Number(src.channelId ?? 0) || null,
      channelName: String(src.channelName ?? ''),
      stockId: Number(src.stockId ?? 0) || null,
      stockCode: String(src.stockCode ?? ''),
      stockName: String(src.stockName ?? ''),
      keyword: String(src.keyword ?? src.stockCode ?? ''),
    };

    if (!isPlainObject(batchItem) || isPlainObject((batchItem as any)._error)) {
      const err = isPlainObject((batchItem as any)?._error) ? (batchItem as any)._error : {};
      const nodeKey = String(err.nodeKey ?? '');
      const errorCode = err.errorCode != null ? String(err.errorCode) : null;
      const category = classifyFailure(nodeKey, errorCode);
      const message = String(err.message || errorCode || '该股票 AI 分析失败');
      failedIndexes.push(i);
      failures.push({
        index: i,
        stockId: base.stockId,
        stockCode: base.stockCode,
        category,
        errorCode,
        message,
      });
      items.push({
        ...base,
        ok: false,
        error: {
          category,
          errorCode,
          message,
          iterationNo: Number(err.iterationNo ?? i),
          nodeKey: nodeKey || null,
        },
      });
      continue;
    }

    items.push({
      ...base,
      ok: true,
      aiModeRunId: Number((batchItem as any).aiModeRunId ?? 0) || null,
      data: (batchItem as any).data ?? null,
      llmCallCount: Math.max(1, Number((batchItem as any).llmCallCount ?? 1) || 1),
      parseStatus: String((batchItem as any).parseStatus ?? 'none'),
    });
  }

  return {
    output: {
      items,
      summary: {
        total: inputItems.length,
        success: inputItems.length - failedIndexes.length,
        failed: failedIndexes.length,
        failedIndexes,
      },
      // 失败项逐只留痕：审计时能直接从 run 输出看到「哪只、什么类别、什么错」
      failures,
    },
  };
};
