/**
 * 数据获取模块 — 股东户数/筹码概览适配器
 *
 * 委托 stockHolderService 拉取股东户数信息与趋势，归一为统一 FetchResult。
 * 数据源：东财 datacenter → F10 ShareholderResearch（进程级缓存，命中缓存时 source 标注 'cache'）。
 */

import { stockHolderService } from '../../../services/stockHolder.service.js';
import type { StockHolderInfo, StockHolderTrend } from '../../../services/stockHolder.service.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export type { StockHolderInfo, StockHolderTrend } from '../../../services/stockHolder.service.js';

/** 股东户数（东财 datacenter → F10 兜底，L2，进程缓存） */
export const holderProvider = {
  /** 最新股东户数信息 */
  async getHolderInfo(code: string): Promise<FetchResult<StockHolderInfo>> {
    try {
      const c = String(code ?? '').trim();
      if (!/^\d{6}$/.test(c)) return fail<StockHolderInfo>(`无效证券代码: ${c}`);
      const info = await stockHolderService.getHolderInfo(c);
      if (!info) return fail<StockHolderInfo>(`股东户数无数据: ${c}`);
      const meta = { id: 'eastmoney-datacenter', level: 'L2' };
      return ok<StockHolderInfo>(info, meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<StockHolderInfo>(e?.message || `股东户数获取失败`);
    }
  },

  /** 股东户数趋势（多期 + 连增/连减派生） */
  async getHolderTrend(code: string): Promise<FetchResult<StockHolderTrend>> {
    try {
      const c = String(code ?? '').trim();
      if (!/^\d{6}$/.test(c)) return fail<StockHolderTrend>(`无效证券代码: ${c}`);
      const trend = await stockHolderService.getHolderTrend(c);
      if (!trend) return fail<StockHolderTrend>(`股东趋势无数据: ${c}`);
      const meta = { id: 'eastmoney-datacenter', level: 'L2' };
      return ok<StockHolderTrend>(trend, meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<StockHolderTrend>(e?.message || `股东趋势获取失败`);
    }
  },
};