/**
 * 数据获取模块 — 日K线适配器
 *
 * 委托 stockKlineService 拉取日K/收盘价，归一为统一契约 FetchResult<KlineBar[]>。
 * 数据源：腾讯 web.ifzq.gtimg.cn（主源）→ proxy.finance.qq.com → 新浪 quotes.sina.cn。
 */

import { stockKlineService, SOURCE_ID_BY_NAME } from './stockKline.provider.js';
import { resolveSource } from '../sources.js';
import type { CloseQuote, DataSourceLevel, FetchResult, KlineBar, KlineQuery } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export const klineProvider = {
  /** 日K主源（腾讯 ifzq，L2） */
  async getDaily(query: KlineQuery): Promise<FetchResult<KlineBar[]>> {
    try {
      const code = String(query?.code ?? '').trim();
      if (!/^\d{6}$/.test(code)) return fail(`无效证券代码: ${code}`);
      const limit = Number(query?.limit) || 120;

      const res = await stockKlineService.getDailyKline(code, limit);
      if (!Array.isArray(res.rows) || !res.rows.length) return fail(`K线数据为空: ${code}`);
      const bars: KlineBar[] = res.rows.map((r) => ({
        date: r.date,
        open: Number(r.open),
        close: Number(r.close),
        high: Number(r.high),
        low: Number(r.low),
        volume: Number(r.volume),
        amount: Number(r.amount) || 0,
      }));
      // 按实际命中源标注 source/sourceLevel（多源轮换可能命中备用源或新浪）
      const sourceId = SOURCE_ID_BY_NAME[res.sourceName as keyof typeof SOURCE_ID_BY_NAME] ?? 'tencent-ifzq';
      const meta = resolveSource(sourceId);
      return ok(bars, meta?.id ?? sourceId, (meta?.level as DataSourceLevel) ?? 'L2');
    } catch (e: any) {
      return fail(e?.message || 'K线获取失败');
    }
  },

  /** 权威收盘价（快照上传/AI 复盘用） */
  async getClose(code: string, tradeDate: string): Promise<FetchResult<CloseQuote>> {
    try {
      const c = String(code ?? '').trim();
      const t = String(tradeDate ?? '').trim();
      if (!/^\d{6}$/.test(c) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return fail('无效代码或日期');
      const hit = await stockKlineService.getClosePrice(c, t);
      if (!hit) return fail(`目标日无有效行情: ${c} @ ${t}`);
      // 剥离命中源名，CloseQuote 契约不含该字段
      const { sourceName, ...close } = hit;
      const sourceId = SOURCE_ID_BY_NAME[sourceName as keyof typeof SOURCE_ID_BY_NAME] ?? 'tencent-ifzq';
      const meta = resolveSource(sourceId);
      return ok(close, meta?.id ?? sourceId, (meta?.level as DataSourceLevel) ?? 'L2');
    } catch (e: any) {
      return fail(e?.message || '收盘价获取失败');
    }
  },
};