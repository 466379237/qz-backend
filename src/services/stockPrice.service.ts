import { logger } from '../utils/logger.js';

/** 新浪实时行情快照（供测评/展示回填） */
export interface StockRealtimeQuote {
  code: string;
  /** 名称可能因编码乱码为空，调用方可用库表/关键词补全 */
  name: string;
  price: number;
  prevClose: number;
  changePct: number;
  /** 成交量（股） */
  volume: number;
  volumeText: string;
  /** 行情日期 YYYY-MM-DD */
  dataDate: string;
  dataTime: string;
}

/** 市场前缀：6/5 沪，0/3/1 深，其余北交所；沪市可转债（110/111/113/118）单独归 sh */
function getMarketPrefix(stockCode: string): string {
  if (/^11[0138]/.test(stockCode)) return 'sh';
  if (/^[56]/.test(stockCode)) return 'sh';
  if (/^[013]/.test(stockCode)) return 'sz';
  return 'bj';
}

function formatVolumeText(volumeShares: number): string {
  if (!Number.isFinite(volumeShares) || volumeShares <= 0) return '';
  // 1 万手 = 100 万股
  if (volumeShares >= 1_000_000) {
    return `${(volumeShares / 1_000_000).toFixed(2)}万手`;
  }
  if (volumeShares >= 100) {
    return `${(volumeShares / 100).toFixed(0)}手`;
  }
  return `${volumeShares}股`;
}

/**
 * 股价同步服务 - 从新浪财经获取实时股价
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
    const market = getMarketPrefix(code);
    const url = `https://hq.sinajs.cn/list=${market}${code}`;
    const response = await fetch(url, {
      headers: {
        Referer: 'https://finance.sina.com.cn',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    const text = await response.text();
    // var hq_str_sz000333="名称,开盘,昨收,最新价,...,成交量,...,日期,时间,..."
    const match = text.match(/="([^"]*)"/);
    if (!match?.[1]) {
      throw new Error(`无法解析股价数据: ${text.slice(0, 120)}`);
    }
    const parts = match[1].split(',');
    const price = parseFloat(parts[3]);
    const prevClose = parseFloat(parts[2]);
    const volume = parseFloat(parts[8]);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`无效的价格: ${parts[3]}`);
    }
    const changePct =
      Number.isFinite(prevClose) && prevClose > 0
        ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
        : 0;
    const dataDate = String(parts[30] || '').trim();
    const dataTime = String(parts[31] || '').trim();
    // 新浪报文多为 GBK，Node 默认解码易乱码；无中文则视为无效，由调用方用库表/关键词补全
    const rawName = String(parts[0] || '').trim();
    const name = /[\u4e00-\u9fff]/.test(rawName) ? rawName : '';

    const quote: StockRealtimeQuote = {
      code,
      name,
      price,
      prevClose: Number.isFinite(prevClose) ? prevClose : 0,
      changePct,
      volume: Number.isFinite(volume) ? volume : 0,
      volumeText: formatVolumeText(volume),
      dataDate,
      dataTime,
    };
    logger.info(`获取 ${code} 实时行情成功: ${quote.price} (${quote.dataDate} ${quote.dataTime})`);
    return quote;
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
    try {
      // 构建批量查询符号
      const symbols = stockCodes.map((code) => `${getMarketPrefix(code)}${code}`);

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
