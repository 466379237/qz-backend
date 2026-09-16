/**
 * 数据获取模块 — 实时行情适配器
 *
 * 委托 stockPriceService 拉取实时行情，归一为统一契约 FetchResult<QuoteData>。
 * 数据源：新浪 hq.sinajs.cn（主源，GBK 解码）→ 东财 push2（兜底）。
 */

import { stockPriceService } from '../../../services/stockPrice.service.js';
import { resolveSource } from '../sources.js';
import { classifySecurity } from '../utils.js';
import type { DataSourceLevel, FetchResult, QuoteData, QuoteQuery, SecurityType } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export const quoteProvider = {
  /**
   * 单只证券实时行情
   * 注意：底层服务内部有新浪→东财降级，但无法从外部精确得知命中源；
   * 此处按「新浪优先、东财兜底」的既定链标注基准主源为 sina-hq（L2），
   * 待后续批次改造 service 暴露真实命中源后再精确标注。
   */
  async get(query: QuoteQuery): Promise<FetchResult<QuoteData>> {
    try {
      const code = String(query?.code ?? '').trim();
      if (!/^\d{6}$/.test(code)) return fail(`无效证券代码: ${code}`);
      const type: SecurityType = classifySecurity(code, query?.type);

      const quote = await stockPriceService.getRealtimeQuote(code);
      if (!quote || !Number.isFinite(quote.price) || quote.price <= 0) {
        return fail(`实时行情无效: ${code}`);
      }
      const meta = resolveSource('sina-hq');
      const data: QuoteData = {
        code: quote.code,
        name: quote.name,
        type,
        price: quote.price,
        prevClose: quote.prevClose,
        changePct: quote.changePct,
        volume: quote.volume,
        volumeText: quote.volumeText,
        dataDate: quote.dataDate,
        dataTime: quote.dataTime,
      };
      return ok(data, meta?.id ?? 'sina-hq', (meta?.level as DataSourceLevel) ?? 'L2');
    } catch (e: any) {
      return fail(e?.message || '实时行情获取失败');
    }
  },

  /**
   * 批量实时价格（返回 code → 价格 映射）
   */
  async getBatch(codes: string[]): Promise<FetchResult<Record<string, number>>> {
    try {
      const list = (codes || []).map((c) => String(c?.trim()).replace(/[^0-9]/g, '')).filter((c) => c.length === 6);
      if (!list.length) return fail('证券代码列表为空');
      const prices = await stockPriceService.getBatchRealtimePrices(list);
      const meta = resolveSource('sina-hq');
      return ok(prices, meta?.id ?? 'sina-hq', (meta?.level as DataSourceLevel) ?? 'L2');
    } catch (e: any) {
      return fail(e?.message || '批量行情获取失败');
    }
  },
};