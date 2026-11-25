/**
 * 主动ETF采集（review_active_etf_v1）rule handler
 *
 * 与 review_stock_v1 的口径一致：工作流只读 + 聚合，不写库；
 * 快照落库与 review_records.active_etf_check 由 activeEtfService.startReview 在
 * 引擎返回后统一写入（避免新增写节点注册表）。
 */

import type { NodeHandler } from '../types.js';
import {
  activeEtfService,
  type ActiveEtfTarget,
  type ActiveEtfWorkflowItem,
} from '../../data-analysis/providers/business/activeEtf.provider.js';

function readUserId(ctx: { input?: Record<string, any> }): number {
  const userId = Number((ctx.input ?? {}).userId ?? 0);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('主动ETF工作流缺少有效 userId');
  }
  return userId;
}

/** 识别股池内的主动ETF，写入 run 变量 activeEtfTargets / activeEtfSkipped */
export const reviewActiveEtfBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const userId = readUserId(ctx as any);
  const { targets, skipped } = await activeEtfService.listActiveEtfTargets(userId);
  // 多 outputs 契约：output 必须带同名字段（runtime.extractOutputValue）
  return { output: { activeEtfTargets: targets, activeEtfSkipped: skipped } };
};

/** 逐只 ETF：拉取全部披露持仓 → 与上一期快照对比（失败返回 ok=false，由 batch 承接） */
export const reviewActiveEtfFetchHoldingsHandler: NodeHandler = async (_node, ctx) => {
  const userId = readUserId(ctx as any);
  const resolved = (ctx.resolvedInputs ?? {}) as Record<string, any>;
  const raw = resolved.item;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('主动ETF批次项缺少 item');
  }
  const target: ActiveEtfTarget = {
    etfCode: String((raw as any).etfCode ?? '').trim(),
    etfName: String((raw as any).etfName ?? '').trim(),
    fundType: String((raw as any).fundType ?? ''),
    indexCode: (raw as any).indexCode ?? null,
  };
  if (!/^\d{6}$/.test(target.etfCode)) {
    throw new Error(`主动ETF批次项代码非法: ${target.etfCode}`);
  }
  return { output: await activeEtfService.fetchEtfResult(userId, target) };
};

/** 汇总：持仓占比 / 行业分布 / 关联标的去重；失败项与跳过项分别保留 */
export const reviewActiveEtfAggregateHandler: NodeHandler = async (_node, ctx) => {
  const resolved = (ctx.resolvedInputs ?? {}) as Record<string, any>;
  const rawResults = Array.isArray(resolved.results) ? resolved.results : [];
  const targets = Array.isArray(resolved.targets) ? resolved.targets : [];
  const skipped = Array.isArray(resolved.skipped) ? resolved.skipped : [];

  // batch 失败占位（{_error}）按输入下标补成可读失败项，保证汇总不丢 ETF
  const results: ActiveEtfWorkflowItem[] = rawResults.map((item, index) => {
    if (item && typeof item === 'object' && !Array.isArray(item) && (item as any)._error) {
      const target = (targets[index] ?? {}) as Record<string, any>;
      return {
        etfCode: String(target.etfCode ?? ''),
        etfName: String(target.etfName ?? ''),
        fundType: String(target.fundType ?? ''),
        indexCode: target.indexCode ?? null,
        reportDate: '',
        holdingCount: 0,
        totalWeight: 0,
        source: 'f10',
        baseline: false,
        ok: false,
        error: String((item as any)._error?.message || '采集失败').slice(0, 300),
        holdings: [],
        added: [],
        removed: [],
        keptCount: 0,
      } satisfies ActiveEtfWorkflowItem;
    }
    return item as ActiveEtfWorkflowItem;
  });

  const aggregated = activeEtfService.computeAggregates(results);
  return { output: { ...aggregated, skipped } };
};
