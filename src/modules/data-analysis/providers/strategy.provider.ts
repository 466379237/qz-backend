/**
 * 数据分析模块 — 战法分析适配器
 *
 * 委托 strategyIndicatorService 计算战法权威信号（38战法 MA3/MA8、MACD、MACD快速、回跌线套餐），
 * 输出统一契约 AnalysisResult<StrategySignals>。
 * 数据流：拉取日K → 计算指标 → 输出权威数值（禁止 AI 编造）。
 */

import { strategyIndicatorService } from '../../../services/strategyIndicator.service.js';
import type { AnalysisResult, StrategyAnalysisQuery } from '../types.js';
import type { StrategySignals } from '../../../services/strategyIndicator.service.js';

function ok<T>(data: T, analyzer: string): AnalysisResult<T> {
  return { success: true, data, analyzer, analyzedAt: new Date().toISOString() };
}

function fail<T = never>(analyzer: string, message: string): AnalysisResult<T> {
  return { success: false, data: null, analyzer, analyzedAt: new Date().toISOString(), message };
}

/** 战法权威快照块（text 提示词段 + signals 数值），与 strategyIndicatorService.buildStrategyAuthorityBlock 返回等价 */
export interface StrategyAuthorityBlock {
  text: string;
  signals: StrategySignals | null;
}

/** 战法快照门面入参（与 stockEval/review 调用 buildStrategyAuthorityBlock 的形参对齐） */
export interface StrategyBlockQuery {
  /** 6 位证券代码 */
  code: string;
  /** 用户 ID（回退查询 stock_pool 回跌线数值用） */
  userId: number;
  /** 启用战法清单（EnabledStrategyMeta[]）；缺省读 strategies 表启用项 */
  strategyKeys?: any[];
  /** 固化值（如复盘 review_holdings 的警戒价/撤离价），可选 */
  opts?: { warningPrice?: any; withdrawalPrice?: any };
  /** 复用调用方已拉取的日K，避免重复请求行情源 */
  prefetchedKlines?: any[];
}

export const strategyProvider = {
  /**
   * 战法权威信号分析
   * @returns signals（战法权威数值信号，不可用为 null）
   */
  async analyze(query: StrategyAnalysisQuery): Promise<AnalysisResult<StrategySignals>> {
    const analyzer = 'strategy';
    try {
      const code = String(query?.security?.code ?? '').trim();
      if (!/^\d{6}$/.test(code)) return fail(analyzer, `无效证券代码: ${code}`);

      // 启用战法清单：显式指定优先，否则读 strategies 表启用项（与现有行为一致）
      const metas =
        query?.strategyKeys && query.strategyKeys.length
          ? query.strategyKeys.map((k) => ({ strategyKey: k, strategyName: k, description: null }))
          : await strategyIndicatorService.getEnabledStrategyMetas(query?.userId ?? 0);

      const { signals } = await strategyIndicatorService.buildStrategyAuthorityBlock(
        code,
        query?.userId ?? 0,
        query?.opts ?? {},
        metas,
        query?.prefetchedKlines,
      );
      if (!signals) return fail(analyzer, `战法信号不可用: ${code}`);
      return ok(signals, analyzer);
    } catch (e: any) {
      return fail(analyzer, e?.message || '战法分析失败');
    }
  },

  /**
   * 战法权威快照块（text + signals）
   * 直接委托 buildStrategyAuthorityBlock，作为其现有调用方（stockEval/review）的门面替代，语义完全等价。
   */
  async analyzeBlock(query: StrategyBlockQuery): Promise<StrategyAuthorityBlock> {
    try {
      const code = String(query?.code ?? '').trim();
      const metas = Array.isArray(query?.strategyKeys) && query.strategyKeys.length
        ? (query.strategyKeys as any[])
        : await strategyIndicatorService.getEnabledStrategyMetas(query?.userId ?? 0);
      return await strategyIndicatorService.buildStrategyAuthorityBlock(
        code,
        query?.userId ?? 0,
        query?.opts ?? {},
        metas,
        query?.prefetchedKlines,
      );
    } catch (e: any) {
      return { text: '', signals: null };
    }
  },
};