import { logger } from '../../../utils/logger.js';
// 市场前缀转换 / 乱码检测收敛至 data-fetch 模块（唯一事实来源），此处 re-export 保持外部 import 兼容
import { getMarketPrefix, isLikelyGarbledName } from '../utils.js';
export { isLikelyGarbledName };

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

    try {
      const quote = await this.fetchSinaQuote(code);
      logger.info(`获取 ${code} 实时行情成功（新浪）: ${quote.price} (${quote.dataDate} ${quote.dataTime})`);
      return quote;
    } catch (sinaErr: any) {
      logger.warn(`新浪行情获取失败，切换东财兜底 ${code}: ${sinaErr?.message || sinaErr}`);
      try {
        const quote = await this.fetchEastMoneyQuote(code);
        logger.info(`获取 ${code} 实时行情成功（东财兜底）: ${quote.price} (${quote.dataDate} ${quote.dataTime})`);
        return quote;
      } catch (eastErr: any) {
        throw new Error(
          `实时行情获取失败（新浪+东财均失败）: ${eastErr instanceof Error ? eastErr.message : String(eastErr)}`,
        );
      }
    }
  }

  /**
   * 主源：新浪实时行情。失败时抛错，由上级切换到东财兜底。
   */
  private async fetchSinaQuote(code: string): Promise<StockRealtimeQuote> {
    const market = getMarketPrefix(code);
    const url = `https://hq.sinajs.cn/list=${market}${code}`;
    const response = await fetch(url, {
      headers: {
        Referer: 'https://finance.sina.com.cn',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    // 新浪报文为 GBK 编码，直接用 response.text()（默认 UTF-8）会解码成莫吉乱码；
    // 改为按 GBK 解码（Node full-icu 内置支持 TextDecoder('gbk')），解码失败时回退 UTF-8。
    const raw = await response.arrayBuffer();
    let text: string;
    try {
      text = new TextDecoder('gbk').decode(raw);
    } catch {
      text = new TextDecoder('utf-8').decode(raw);
    }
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
    // 新浪报文 GBK 经上面转码后应为正常中文；仍套乱码检测兜底，异常时置空由调用方用库表/关键词补全
    const rawName = String(parts[0] || '').trim();
    const name = !isLikelyGarbledName(rawName) ? rawName : '';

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
    return quote;
  }

  /**
   * 兜底源：东财 push2 实时行情。与新浪字段归一化为同一 StockRealtimeQuote。
   * secid 市场：沪市(sh)=1，深/北(sz/bj)=0。
   */
  private async fetchEastMoneyQuote(code: string): Promise<StockRealtimeQuote> {
    const secidMarket = getMarketPrefix(code) === 'sh' ? 1 : 0;
    const url =
      `https://push2.eastmoney.com/api/qt/stock/get` +
      `?ut=fa5fd1943c7b386f172d6893dbfba10b&invt=2&fltt=2&secure=1` +
      `&fields=f43,f47,f57,f58,f60,f86,f170&secid=${secidMarket}.${code}`;

    // 兜底源加 8s 超时，避免被调用方流程长时间阻塞
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(url, {
        headers: { Referer: 'https://quote.eastmoney.com/' },
        signal: controller.signal,
      });
      const json = (await resp.json()) as any;
      const d = json?.data || {};
      const price = Number(d.f43);
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`东财无效价格: ${d.f43}`);
      }
      const prevClose = Number(d.f60) || 0;
      // 东财 f170 即涨跌幅%；缺失时用昨收推算；f47 单位为「手」，换算回「股」（*100）
      const rawPct = Number(d.f170);
      const changePct = Number.isFinite(rawPct)
        ? Number(rawPct)
        : prevClose > 0
          ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
          : 0;
      const volumeHands = Number(d.f47);
      const volume = Number.isFinite(volumeHands) && volumeHands > 0 ? Math.round(volumeHands * 100) : 0;

      // f86 东财可能返回毫秒(13位)或秒(10位)时间戳，统一转毫秒；异常时回退当前时间
      const ts = Number(d.f86);
      let tsMs = 0;
      if (Number.isFinite(ts) && ts > 0) {
        tsMs = ts < 1e12 ? ts * 1000 : ts;
      }
      const time = new Date(tsMs || Date.now());
      const pad = (n: number) => String(n).padStart(2, '0');
      const dataDate = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
      const dataTime = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`;

      return {
        code,
        name: String(d.f58 || '').trim(),
        price,
        prevClose,
        changePct,
        volume,
        volumeText: formatVolumeText(volume),
        dataDate,
        dataTime,
      };
    } finally {
      clearTimeout(timer);
    }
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
    try {
      const symbols = stockCodes.map((code) => `${getMarketPrefix(code)}${code}`);
      const url = `https://hq.sinajs.cn/list=${symbols.join(',')}`;

      const response = await fetch(url, {
        headers: {
          'Referer': 'https://finance.sina.com.cn',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      // 新浪报文为 GBK，需按 GBK 解码避免名称乱码（此处虽不取名称，统一解码保证分隔符正确）
      const raw = await response.arrayBuffer();
      let text: string;
      try {
        text = new TextDecoder('gbk').decode(raw);
      } catch {
        text = new TextDecoder('utf-8').decode(raw);
      }

      const snapshots: Record<string, { price: number; prevClose: number; volume: number }> = {};
      const lines = text.split('\n');

      for (const line of lines) {
        const match = line.match(/hq_str_(sh|sz)(\d+)="([^"]+)"/);
        if (match && match[3]) {
          const stockCode = match[2];
          const parts = match[3].split(',');
          const price = parseFloat(parts[3]);
          const prevClose = parseFloat(parts[2]);
          const volume = parseFloat(parts[8]);

          if (!isNaN(price) && price > 0) {
            snapshots[stockCode] = {
              price,
              prevClose: Number.isFinite(prevClose) ? prevClose : 0,
              volume: Number.isFinite(volume) ? volume : 0,
            };
          }
        }
      }

      logger.info(`批量获取 ${stockCodes.length} 只股票行情快照成功，有效数据 ${Object.keys(snapshots).length} 条`);
      return snapshots;
    } catch (error: any) {
      logger.error('批量获取实时行情快照失败:', error.message);
      throw error;
    }
  }
}

export const stockPriceService = new StockPriceService();
