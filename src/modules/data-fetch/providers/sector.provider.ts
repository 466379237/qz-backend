/**
 * 数据获取模块 — 个股所属板块适配器
 *
 * 委托 stockSectorService 拉取个股所属板块，归一为统一 FetchResult<SectorItem[]>。
 * 数据源：东财 push2 slist（spt=3 行业+概念，无需 MX_APIKEY）。
 */

import { stockSectorService } from '../../../services/stockSector.service.js';
import { classifySecurity } from '../utils.js';
import type { DataSourceLevel, FetchResult, SecurityType } from '../types.js';

export interface SectorItem {
  /** 板块代码（BK 码或 null） */
  code: string | null;
  /** 板块中文名 */
  name: string;
}

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export const sectorProvider = {
  /** 个股所属板块列表 */
  async fetchSectors(code: string, type?: SecurityType): Promise<FetchResult<SectorItem[]>> {
    try {
      const c = String(code ?? '').trim();
      if (!/^\d{6}$/.test(c)) return fail<SectorItem[]>(`无效证券代码: ${c}`);
      classifySecurity(c, type); // 触发类型校验（板块拉取对转债/ETF 不自动拉取，仅校验格式）
      const sectors = await stockSectorService.fetchSectors(c);
      const meta = { id: 'eastmoney-push2', level: 'L2' };
      return ok<SectorItem[]>(
        (sectors || []).map((s) => ({ code: s.code, name: s.name })),
        meta.id,
        meta.level as DataSourceLevel,
      );
    } catch (e: any) {
      return fail<SectorItem[]>(e?.message || `板块拉取失败`);
    }
  },

  /** 个股所属板块中文名列表（逗号分隔前拼接，供板块字段展示） */
  async fetchSectorNames(code: string, type?: SecurityType): Promise<FetchResult<string[]>> {
    try {
      const c = String(code ?? '').trim();
      if (!/^\d{6}$/.test(c)) return fail<string[]>(`无效证券代码: ${c}`);
      const names = await stockSectorService.fetchSectorNames(c);
      const meta = { id: 'eastmoney-push2', level: 'L2' };
      return ok<string[]>(names || [], meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<string[]>(e?.message || `板块拉取失败`);
    }
  },

  /** 板块名列表拼接为逗号分隔串（落库 industry 字段用） */
  joinSectorNames(names: string[]): string {
    return stockSectorService.joinSectorNames(names || []);
  },
};