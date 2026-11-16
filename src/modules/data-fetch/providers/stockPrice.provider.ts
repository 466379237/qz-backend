import { logger } from '../../../utils/logger.js';
// 市场前缀转换 / 乱码检测收敛至 data-fetch 模块（唯一事实来源），此处 re-export 保持外部 import 兼容
import { isLikelyGarbledName } from '../utils.js';
export { isLikelyGarbledName };
import { quoteSinaAdapter } from '../adapters/quoteSina.adapter.js';
import { quoteEastmoneyAdapter } from '../adapters/quoteEastmoney.adapter.js';

/**
 * 新浪实时行情快照（供测评/展示回填）
 * 结构由 adapters/types.ts 的 RealtimeQuoteSnapshot 统一，这里保留原导出名兼容既有 import。
 */
export type StockRealtimeQuote = import('../adapters/types.js').RealtimeQuoteSnapshot;

/**
 * 股价同步服务
 *
 * 单源请求/解析已迁到 adapters/（sina-hq / eastmoney-push2），
 * 本文件只保留「多源降级顺序」这一层，公开签名与返回不变。
 */
export class StockPriceService {
  /**
   * 获取单只股票实时行情快照（价/涨跌幅/量/日期）
   */
  async getRealtimeQuote(stockCode: string): Promise<StockRealtimeQuote> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new Error(`无效股票代码: ${stockCode}`);
    }

    const sina = await quoteSinaAdapter.fetchOne(code);
    if (sina.ok && sina.data) {
      logger.info(`获取 ${code} 实时行情成功（新浪）: ${sina.data.price} (${sina.data.dataDate} ${sina.data.dataTime})`);
      return sina.data;
    }

    logger.warn(`新浪行情获取失败，切换东财兜底 ${code}: ${sina.error}`);
    const east = await quoteEastmoneyAdapter.fetchOne(code);
    if (east.ok && east.data) {
      logger.info(`获取 ${code} 实时行情成功（东财兜底）: ${east.data.price} (${east.data.dataDate} ${east.data.dataTime})`);
      return east.data;
    }
    throw new Error(`实时行情获取失败（新浪+东财均失败）: ${east.error}`);
  }

  /**
   * 获取单只股票实时价格
   * @param stockCode 股票代码（如 000063）
   */
  async getRealtimePrice(stockCode: string): Promise<number> {
    try {
      const quote = await this.getRealtimeQuote(stockCode);
      return quote.price;
    } catch (error: any) {
      logger.error(`获取 ${stockCode} 实时价格失败:`, error.message);
      throw error;
    }
  }

  /**
   * 批量获取多只股票实时价格
   * @param stockCodes 股票代码数组
   */
  async getBatchRealtimePrices(stockCodes: string[]): Promise<Record<string, number>> {
    const res = await quoteSinaAdapter.fetchPrices(stockCodes);
    if (!res.ok || !res.data) {
      logger.error('批量获取实时价格失败:', res.error);
      throw new Error(res.error || '批量获取实时价格失败');
    }
    logger.info(`批量获取 ${stockCodes.length} 只股票价格成功，有效数据 ${Object.keys(res.data).length} 条`);
    return res.data;
  }

  /**
   * 批量获取多只股票实时行情快照（价/昨收/成交量）
   * 为什么新增：监听需要成交量做 OBV 背离、昨收做涨跌参考；
   * 不改 getBatchRealtimePrices 签名，避免影响网格等既有调用方。
   * @param stockCodes 股票代码数组
   * @returns 以股票代码为 key 的快照（仅含有效价格的代码）
   */
  async getBatchRealtimeQuoteSnapshots(
    stockCodes: string[],
  ): Promise<Record<string, { price: number; prevClose: number; volume: number }>> {
    const res = await quoteSinaAdapter.fetchSnapshots(stockCodes);
    if (!res.ok || !res.data) {
      logger.error('批量获取实时行情快照失败:', res.error);
      throw new Error(res.error || '批量获取实时行情快照失败');
    }
    logger.info(`批量获取 ${stockCodes.length} 只股票行情快照成功，有效数据 ${Object.keys(res.data).length} 条`);
    return res.data;
  }
}

export const stockPriceService = new StockPriceService();
