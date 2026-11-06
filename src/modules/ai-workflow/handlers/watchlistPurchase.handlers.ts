import type { NodeHandler } from '../types.js';
import {
  buildFailureOutcome,
  buildSuccessOutcome,
  classifyFailureCategory,
} from '../aiOutcome.js';

/**
 * M2 关注股购入检查（watchlist_purchase_v1）rule handler
 *
 * 口径与 hotspot_query_v1 保持一致：
 *   - batch 容器内只做「逐项提示词透传 → llm」，取数与拼装在 service（不取数、不写库）；
 *   - 聚合节点只按输入下标对齐逐项结果并汇总成功/失败，不做业务字段映射，
 *     业务映射与落库留在 review.provider（避免 handler 反向依赖 provider 造成循环引用）。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 逐项提示词：service 已在 item.prompt 里拼好与 legacy 完全一致的输入 */
export const watchlistPurchasePromptHandler: NodeHandler = async (_node, ctx) => {
  const item = isPlainObject((ctx as any).iteration?.item) ? (ctx as any).iteration.item : null;
  const prompt = String(item?.prompt ?? '');
  if (!prompt.trim()) {
    throw new Error('watchlistPurchasePrompt: 批次项缺少 prompt');
  }
  return { output: prompt };
};

/**
 * 聚合：把 batch 输出按 input.items 下标对齐，保留失败项定位信息
 *
 * 输出结构：
 *   { items: [{ watchlistId, stockCode, stockName, ok, aiModeRunId, data, llmCallCount,
 *               parseStatus, error? }], summary: { total, success, failed, failedIndexes } }
 */
export const watchlistPurchaseAggregateHandler: NodeHandler = async (_node, ctx) => {
  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const inputItems = Array.isArray(input.items) ? input.items : [];
  const results = Array.isArray((ctx as any).vars?.watchResults) ? (ctx as any).vars.watchResults : [];

  const items: any[] = [];
  const failedIndexes: number[] = [];
  const failedCodes: Array<{ index: number; stockCode: string; category: string; errorCode: string | null; message: string }> = [];

  for (let i = 0; i < inputItems.length; i++) {
    const src = isPlainObject(inputItems[i]) ? inputItems[i] : {};
    const batchItem = results[i];
    const base = {
      watchlistId: Number(src.watchlistId ?? 0) || null,
      stockCode: String(src.stockCode ?? ''),
      stockName: String(src.stockName ?? ''),
      keyword: String(src.keyword ?? src.stockCode ?? ''),
    };

    if (!isPlainObject(batchItem) || isPlainObject((batchItem as any)._error)) {
      const err = isPlainObject((batchItem as any)?._error) ? (batchItem as any)._error : {};
      const nodeKey = String(err.nodeKey ?? '');
      const message = String(err.message || err.errorCode || '该股票 AI 分析失败');
      const errorCode = err.errorCode != null ? String(err.errorCode) : null;
      const category = classifyFailureCategory(nodeKey, errorCode);
      failedIndexes.push(i);
      failedCodes.push({ index: i, stockCode: base.stockCode, category, errorCode, message });
      items.push({
        ...base,
        ok: false,
        error: { category, errorCode, message, iterationNo: Number(err.iterationNo ?? i), nodeKey: nodeKey || null },
        // 与渠道商链路共用同一构造入口：成功/失败都显式标记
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
      summary: {
        total: inputItems.length,
        success: inputItems.length - failedIndexes.length,
        failed: failedIndexes.length,
        failedIndexes,
      },
      // 失败项逐只留痕：审计时能直接从 run 输出看到「哪只、什么错」
      failures: failedCodes,
    },
  };
};
