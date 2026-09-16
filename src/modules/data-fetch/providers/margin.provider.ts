/**
 * 数据获取模块 — 融资融券适配器
 *
 * 委托 stockMarginService 拉取融资融券信息，归一为统一 FetchResult<StockMarginInfo>。
 * 数据源：妙想 mkapi2（需 MX_APIKEY，权威 L1）→ 东财 datacenter（兜底，1h 进程缓存）。
 */

import { stockMarginService } from '../../../services/stockMargin.service.js';
import type { StockMarginInfo } from '../../../services/stockMargin.service.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export type { StockMarginInfo } from '../../../services/stockMargin.service.js';

/** 融资融券（妙想权威 → 东财兜底，1h 缓存） */
export const marginProvider = {
  /** 融资融券信息 */
  async getMarginInfo(code?: string | null, stockName?: string | null): Promise<FetchResult<StockMarginInfo>> {
    try {
      const c = String(code ?? '').trim();
      // 妙想按名称查询，若无名称则尝试用代码；交由底层兜底逻辑处理
      const info = await stockMarginService.getMarginInfo(c || null, stockName || null);
      if (!info) return fail<StockMarginInfo>(`融资融券无数据: ${c || stockName || '未知'}`);
      // 底层优先妙想，无法精确感知命中源，按「妙想优先」标注主源（L1）
      const meta = { id: 'mx-data', level: 'L1' };
      return ok<StockMarginInfo>(info, meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<StockMarginInfo>(e?.message || `融资融券获取失败`);
    }
  },
};