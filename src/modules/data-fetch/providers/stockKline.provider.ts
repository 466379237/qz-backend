import { logger } from '../../../utils/logger.js';
import { klineTencentIfzqAdapter, klineTencentProxyAdapter } from '../adapters/klineTencent.adapter.js';
import { klineSinaAdapter } from '../adapters/klineSina.adapter.js';

/**
 * 股票历史K线服务
 *
 * 单源请求/解析已迁到 adapters/（腾讯 ifzq / 腾讯 proxy / 新浪），
 * 本文件只保留「多源轮换顺序」这一层，公开签名与返回不变：
 *   1. 腾讯主源 web.ifzq.gtimg.cn（前复权 qfqday，volume 单位「手」）
 *   2. 腾讯备用 proxy.finance.qq.com（同结构同单位）
 *   3. 新浪兜底 quotes.sina.cn（不复权，volume 单位「股」→ ÷100 归一为「手」）
 * 三个源任一成功即返回；全部失败保持原行为（getDailyKline 抛异常 / getClosePrice 返回 null）。
 */

/** K线单根结构（volume 统一为「手」口径，与腾讯源一致，下游 formatVolumeText/×100 换算零改动） */
export type KlineRow = import('../adapters/types.js').KlineRowData;

/** 日K拉取结果：rows + 实际命中源名（供门面把真实来源标注到 FetchResult.source） */
export interface KlineDailyResult {
  rows: KlineRow[];
  sourceName: string;
}

/** 源名 → 数据源注册表 id 映射（id 以 sources.ts 为唯一事实来源） */
export const SOURCE_ID_BY_NAME = {
  '腾讯主源': 'tencent-ifzq',
  '腾讯备用': 'tencent-qq-proxy',
  '新浪兜底': 'sina-kline',
} as const;

/** source_key → 中文源名（保持既有 sourceName 口径不变） */
const SOURCE_LABEL_BY_KEY: Record<string, string> = {
  'tencent-ifzq': '腾讯主源',
  'tencent-qq-proxy': '腾讯备用',
  'sina-kline': '新浪兜底',
};

export class StockKlineService {
  /**
   * 多源轮换拉取单只股票日K历史（任一源成功即返回）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
   * @param limit 拉取根数（上限 500，调用方已归一）
   * @param adjust 复权（qfq 前复权 / none 不复权）
   * @returns { rows, sourceName } 按日期升序 + 实际命中源名；全部源失败时抛出异常
   */
  private async fetchKlineRows(
    stockCode: string,
    limit: number,
    adjust: 'qfq' | 'none',
  ): Promise<KlineDailyResult> {
    const sources = [
      { key: 'tencent-ifzq', adapter: klineTencentIfzqAdapter },
      { key: 'tencent-qq-proxy', adapter: klineTencentProxyAdapter },
      { key: 'sina-kline', adapter: klineSinaAdapter },
    ];

    let lastError: unknown = null;
    for (const source of sources) {
      const res = await source.adapter.fetchRows(stockCode, limit, adjust);
      if (res.ok && Array.isArray(res.data) && res.data.length) {
        return { rows: res.data, sourceName: SOURCE_LABEL_BY_KEY[source.key] ?? source.key };
      }
      if (res.ok) {
        logger.warn(`获取 ${stockCode} K线数据为空（${res.source}）`);
      } else {
        lastError = new Error(res.error || 'K线获取失败');
        // WAF 拦截时返回 HTML，json 解析抛 "Unexpected token '<'"；逐个源降级
        logger.warn(`获取 ${stockCode} K线失败（${res.source}）: ${res.error}`);
      }
    }
    throw lastError ?? new Error('K线数据源全部不可用');
  }

  /**
   * 获取单只股票的日K历史数据（前复权优先）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
   * @param limit 返回K线根数（默认 120，上限 500）
   * @returns { rows, sourceName } 按日期升序 + 实际命中源名
   */
  async getDailyKline(stockCode: string, limit = 120): Promise<KlineDailyResult> {
    try {
      const maxLimit = Math.min(Number(limit) || 120, 500);
      const result = await this.fetchKlineRows(stockCode, maxLimit, 'qfq');
      logger.info(`获取 ${stockCode} K线成功（${result.sourceName}）: ${result.rows.length} 根`);
      return result;
    } catch (error: any) {
      logger.error(`获取 ${stockCode} K线失败:`, error.message);
      throw error;
    }
  }

  /**
   * 获取指定股票在目标交易日（或最近一个不晚于该日的交易日）的官方收盘价
   * 供快照上传 / AI 复盘等依赖「权威收盘价」的场景使用；与 scripts/backfill-review-close-price.mjs 口径一致
   * @param stockCode 股票代码（如 600000 / 000063 / 512630）
   * @param tradeDate 目标交易日（YYYY-MM-DD）
   * @returns { tradeDate, close, changePct, volume, sourceName }；目标日缺失或偏离最近交易日超 14 天返回 null
   */
  async getClosePrice(stockCode: string, tradeDate: string): Promise<{
    tradeDate: string;
    close: number;
    changePct: number | null;
    volume: number;
    sourceName: string;
  } | null> {
    try {
      // 拉取 320 根前复权日K，覆盖 14 天容差窗口及涨跌幅、成交量的计算
      const { rows, sourceName } = await this.fetchKlineRows(stockCode, 320, 'qfq');
      const target = String(tradeDate ?? '').slice(0, 10);
      if (!target || !rows.length) return null;

      // 从最新向前找首个交易日 ≤ 目标日
      let idx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (String(rows[i].date) <= target) {
          idx = i;
          break;
        }
      }
      if (idx < 0) return null;

      // 目标日与最近交易日相差超过 14 天视为「目标日无有效行情」，不采用
      const bar = rows[idx];
      const targetMs = Date.parse(`${target}T00:00:00`);
      const barMs = Date.parse(`${bar.date}T00:00:00`);
      if (Number.isFinite(targetMs) && Number.isFinite(barMs) && targetMs - barMs > 14 * 24 * 3600 * 1000) {
        return null;
      }

      const close = bar.close;
      const prevClose = idx > 0 ? rows[idx - 1].close : null;
      const changePct = prevClose && prevClose > 0
        ? Number((((close - prevClose) / prevClose) * 100).toFixed(2))
        : null;
      const volume = bar.volume;

      logger.info(`获取 ${stockCode} ${bar.date} 收盘价成功（${sourceName}）: ${close}`);
      return { tradeDate: bar.date, close, changePct, volume, sourceName };
    } catch (error: any) {
      logger.error(`获取 ${stockCode} 收盘价失败:`, error.message);
      return null;
    }
  }
}

export const stockKlineService = new StockKlineService();
