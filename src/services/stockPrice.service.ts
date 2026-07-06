import { logger } from '../utils/logger.js';

/**
 * 股价同步服务 - 从新浪财经获取实时股价
 */
export class StockPriceService {
  /**
   * 获取单只股票实时价格
   * @param stockCode 股票代码（如 000063）
   */
  async getRealtimePrice(stockCode: string): Promise<number> {
    try {
      // 判断市场：0开头为深圳，6开头为上海
      const market = stockCode.startsWith('6') ? 'sh' : 'sz';
      const symbol = `${market}${stockCode}`;
      const url = `https://hq.sinajs.cn/list=${symbol}`;

      const response = await fetch(url, {
        headers: {
          'Referer': 'https://finance.sina.com.cn',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      const text = await response.text();

      // 解析返回数据：var hq_str_sh600000="浦发银行,11.10,..."
      const match = text.match(/="([^"]+)"/);
      if (!match || !match[1]) {
        throw new Error(`无法解析股价数据: ${text}`);
      }

      const parts = match[1].split(',');
      // 第3个字段是当前价格
      const price = parseFloat(parts[3]);

      if (isNaN(price) || price <= 0) {
        throw new Error(`无效的价格: ${parts[3]}`);
      }

      logger.info(`获取 ${stockCode} 实时价格成功: ${price}`);
      return price;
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
    try {
      // 构建批量查询符号
      const symbols = stockCodes.map(code => {
        const market = code.startsWith('6') ? 'sh' : 'sz';
        return `${market}${code}`;
      });

      const url = `https://hq.sinajs.cn/list=${symbols.join(',')}`;

      const response = await fetch(url, {
        headers: {
          'Referer': 'https://finance.sina.com.cn',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      const text = await response.text();

      // 解析多只股票数据
      const prices: Record<string, number> = {};
      const lines = text.split('\n');

      for (const line of lines) {
        const match = line.match(/hq_str_(sh|sz)(\d+)="([^"]+)"/);
        if (match && match[3]) {
          const stockCode = match[2];
          const parts = match[3].split(',');
          const price = parseFloat(parts[3]);

          if (!isNaN(price) && price > 0) {
            prices[stockCode] = price;
          }
        }
      }

      logger.info(`批量获取 ${stockCodes.length} 只股票价格成功，有效数据 ${Object.keys(prices).length} 条`);
      return prices;
    } catch (error: any) {
      logger.error('批量获取实时价格失败:', error.message);
      throw error;
    }
  }
}

export const stockPriceService = new StockPriceService();
