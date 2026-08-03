import { logger } from '../utils/logger.js';

/**
 * 东方财富历史K线服务
 * 免费公开接口，无需 API Key，返回日K OHLC + 成交量历史序列
 * 供 AI 复盘页 / 持仓详情页的蜡烛图（K线图）展示使用
 */
export class StockKlineService {
  /**
   * 获取单只股票的日K历史数据
   * @param stockCode 股票代码（如 600000 / 000063）
   * @param limit 返回K线根数（默认 120，上限 500）
   * @returns [{ date, open, close, high, low, volume, amount }] 按日期升序
   */
  async getDailyKline(stockCode: string, limit = 120): Promise<Array<{
    date: string;
    open: number;
    close: number;
    high: number;
    low: number;
    volume: number;
    amount: number;
  }>> {
    try {
      // 市场判断：6开头为沪市（secid=1.xxx），0/3开头为深市（secid=0.xxx）
      const market = stockCode.startsWith('6') ? '1' : '0';
      const secid = `${market}.${stockCode}`;
      const maxLimit = Math.min(Number(limit) || 120, 500);
      const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1&end=20500101&lmt=${maxLimit}`;

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://quote.eastmoney.com/',
        },
      });

      // 东方财富接口返回 JSON，data.klines 为 K线字符串数组（新 @types/node 下 json() 返回 unknown，需断言）
      const json = await response.json() as { data?: { klines?: string[] } };
      const klines: string[] = json?.data?.klines || [];
      if (!klines.length) {
        logger.warn(`获取 ${stockCode} K线数据为空`);
        return [];
      }

      // 每根格式：日期,开盘,收盘,最高,最低,成交量,成交额
      const result = klines.map((line) => {
        const [date, open, close, high, low, volume, amount] = line.split(',');
        return {
          date,
          open: Number(open),
          close: Number(close),
          high: Number(high),
          low: Number(low),
          volume: Number(volume),
          amount: Number(amount),
        };
      });

      logger.info(`获取 ${stockCode} K线成功: ${result.length} 根`);
      return result;
    } catch (error: any) {
      logger.error(`获取 ${stockCode} K线失败:`, error.message);
      throw error;
    }
  }
}

export const stockKlineService = new StockKlineService();
