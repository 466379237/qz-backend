/**
 * 数据获取模块 — 东方财富自选管理适配器
 *
 * 委托 mxSelfSelectService 封装「添加自选股」能力，归一为统一 FetchResult<SelfSelectAddResult>。
 * 数据源：妙想 self-select/manage API（需 MX_APIKEY）。
 */

import { mxSelfSelectService } from '../../../services/mxSelfSelect.service.js';
import type { SelfSelectAddResult, SelfSelectStock } from '../../../services/mxSelfSelect.service.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export { type SelfSelectAddResult, type SelfSelectStock, type SelfSelectResultItem } from '../../../services/mxSelfSelect.service.js';

/** 东方财富自选管理（妙想权威，L1） */
export const selfSelectProvider = {
  /** 批量添加自选股 */
  async addStocks(stocks: SelfSelectStock[]): Promise<FetchResult<SelfSelectAddResult>> {
    try {
      if (!Array.isArray(stocks) || !stocks.length) return fail<SelfSelectAddResult>(`自选股列表为空`);
      const result = await mxSelfSelectService.addStocks(stocks);
      const meta = { id: 'mx-data', level: 'L1' };
      return ok<SelfSelectAddResult>(result, meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<SelfSelectAddResult>(e?.message || `添加自选失败`);
    }
  },
};