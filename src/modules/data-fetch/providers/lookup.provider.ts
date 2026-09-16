/**
 * 数据获取模块 — 股票代码/名称互查适配器
 *
 * 委托 stockLookupService 做代码/名称互查，归一为统一 FetchResult<LookupItem[]>。
 * 数据源：本地库（代码精确）→ 新浪 suggest → 本地库（名称模糊）。
 */

import { stockLookupService } from '../../../services/stockLookup.service.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

export interface LookupItem {
  code: string;
  name: string;
}

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

/** 代码/名称互查：本地库优先，新浪 suggest 兜底（L2） */
export const lookupProvider = {
  async search(keyword: string, limit = 10): Promise<FetchResult<LookupItem[]>> {
    const analyzer = 'lookup';
    try {
      const kw = String(keyword ?? '').trim();
      if (!kw) return fail<LookupItem[]>(`请输入股票代码或名称`);
      const items = await stockLookupService.search(kw, limit);
      const meta = { id: 'local-db', level: 'L2' };
      return ok<LookupItem[]>(items.map((i) => ({ code: i.code, name: i.name })), meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<LookupItem[]>(e?.message || `股票查询失败`);
    }
  },

  /** 权威解析（妙想优先）：确定代码/名称 */
  async resolve(keyword: string, limit = 10): Promise<FetchResult<LookupItem[]>> {
    try {
      const kw = String(keyword ?? '').trim();
      if (!kw) return fail<LookupItem[]>(`请输入股票代码或名称`);
      const items = await stockLookupService.resolve(kw, limit);
      const meta = { id: 'mx-data', level: 'L1' };
      return ok<LookupItem[]>(items.map((i) => ({ code: i.code, name: i.name })), meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<LookupItem[]>(e?.message || `股票解析失败`);
    }
  },
};