/**
 * 复盘逐股（review_stock_v1）rule handler（M3 第 2 条）
 *
 * 设计口径与 M2 的 watchlist_purchase_v1 / channel_holding_v1 一致：
 *   - batch 容器内只做「逐项提示词透传 → llm」，多来源取数与提示词拼装全部留在
 *     review.provider（与 legacy 同一份函数），handler 不取数、不写库；
 *   - 聚合节点按输入下标对齐逐项结果，给出结构化失败标识（类别 + 机器可读错误码 + 文案），
 *     业务回写（review_holdings / stock_ma_diff_history / stock_strategy_directions）仍在 service。
 *
 * 本链路是第一次真正依赖 C-B3 变量契约：
 *   - 容器 rsBatch 声明 outputs:['reviewStockResults']，聚合节点通过 inputs 读取
 *     vars.reviewStockResults（run 级变量作用域）；
 *   - 聚合节点同时用 inputs 读取 input.items / input.summary（run 入参作用域）；
 *   - 批内提示词节点用 inputs 读取 item.prompt（iteration 作用域）。
 */
import type { NodeHandler } from '../types.js';
import {
  buildFailureOutcome,
  buildSuccessOutcome,
  classifyFailureCategory,
  type AiFailureCategory,
} from '../aiOutcome.js';

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 逐项提示词透传：service 已把总览摘要、持仓行、权威指标、板块、上次复盘等
 * 多来源数据拼进 item.prompt，这里只做非空校验。
 */
export const reviewStockPromptHandler: NodeHandler = async (_node, ctx) => {
  const prompt = String((ctx.resolvedInputs as Record<string, any> | undefined)?.prompt ?? '');
  if (!prompt.trim()) {
    throw new Error('reviewStockPrompt: 批次项缺少 prompt');
  }
  return { output: prompt };
};

/**
 * 聚合：把 batch 输出按 input.items 下标对齐，保留失败项定位与结构化失败语义。
 *
 * 输出结构：
 *   { items: [{ holdingId, code, name, type, ok, aiModeRunId, data, llmCallCount, parseStatus,
 *               aiOutcome, error? }],
 *     failures: [{ index, holdingId, code, category, errorCode, message }],
 *     summary: { total, success, failed, failedIndexes } }
 */
export const reviewStockAggregateHandler: NodeHandler = async (_node, ctx) => {
  const resolved = (ctx.resolvedInputs ?? {}) as Record<string, any>;
  const inputItems = Array.isArray(resolved.items) ? resolved.items : [];
  const results = Array.isArray(resolved.results) ? resolved.results : [];

  const items: any[] = [];
  const failedIndexes: number[] = [];
  const failures: Array<{
    index: number;
    holdingId: number | null;
    code: string;
    category: AiFailureCategory;
    errorCode: string | null;
    message: string;
  }> = [];

  for (let i = 0; i < inputItems.length; i++) {
    const src = isPlainObject(inputItems[i]) ? inputItems[i] : {};
    const batchItem = results[i];
    const base = {
      holdingId: Number(src.holdingId ?? 0) || null,
      code: String(src.code ?? ''),
      name: String(src.name ?? ''),
      type: String(src.type ?? ''),
    };

    if (!isPlainObject(batchItem) || isPlainObject((batchItem as any)._error)) {
      const err = isPlainObject((batchItem as any)?._error) ? (batchItem as any)._error : {};
      const nodeKey = String(err.nodeKey ?? '');
      const errorCode = err.errorCode != null ? String(err.errorCode) : null;
      const category = classifyFailureCategory(nodeKey, errorCode);
      const message = String(err.message || errorCode || '该持仓 AI 复盘失败');
      failedIndexes.push(i);
      failures.push({
        index: i,
        holdingId: base.holdingId,
        code: base.code,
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
        aiOutcome: buildFailureOutcome({ category, errorCode, message }),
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
      aiOutcome: buildSuccessOutcome(),
    });
  }

  return {
    output: {
      items,
      failures,
      summary: {
        total: inputItems.length,
        success: inputItems.length - failedIndexes.length,
        failed: failedIndexes.length,
        failedIndexes,
      },
      // 总览摘要回传：service 落库时与 legacy 用同一份 summaryHint，避免上下文口径漂移
      summaryHint: String(resolved.summary ?? ''),
    },
  };
};
