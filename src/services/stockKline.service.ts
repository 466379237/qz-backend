import { logger } from '../utils/logger.js';

/**
 * 股票历史K线服务
 * 主源：腾讯行情日K（web.ifzq.gtimg.cn）
 * 兜底：东方财富日K（push2his.eastmoney.com）——腾讯 WAF/空数据时使用
 * 供个人复盘 / 持仓详情蜡烛图，以及收盘价权威覆盖
 */

/**
 * 市场前缀映射
 * - 沪市 A/ETF：5/6 开头 → sh
 * - 沪市可转债：11 开头 → sh
 * - 深市 A/ETF/可转债：0/3 或 12 开头 → sz
 * - 其余（4/8/9）北交所 → bj
 */
function getMarketPrefix(stockCode: string): string {
  if (/^11\d{4}$/.test(stockCode)) return 'sh'; // 沪市可转债
  if (/^12\d{4}$/.test(stockCode)) return 'sz'; // 深市可转债
  if (/^[56]/.test(stockCode)) return 'sh';
  if (/^[013]/.test(stockCode)) return 'sz';
  return 'bj';
}

/** 东方财富 secid：沪市 1.代码，深市/北交所 0.代码 */
function getEastMoneySecId(stockCode: string): string {
  const prefix = getMarketPrefix(stockCode);
  return prefix === 'sh' ? `1.${stockCode}` : `0.${stockCode}`;
}

/** 日K 一根 */
export interface DailyKlineBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

/** 指定交易日（或上一交易日）的收盘行情 */
export interface ClosePriceQuote {
  /** 实际取到的交易日 YYYY-MM-DD */
  tradeDate: string;
  close: number;
  /** 上一交易日收盘，用于算涨跌幅；无则 null */
  prevClose: number | null;
  /** 涨跌幅百分比；无法计算则为 null */
  changePct: number | null;
  /** 成交量（手/股，以行情源返回为准） */
  volume: number | null;
}

/** 归一化为 YYYY-MM-DD */
function normalizeDateStr(d: string | Date | undefined | null): string {
  if (!d) return '';
  if (d instanceof Date) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return String(d).slice(0, 10);
}

/** 判断响应体是否被腾讯 WAF 拦截 */
function isTencentWafBody(text: string): boolean {
  return text.includes('waf.tencent.com') || /^\s*<!DOCTYPE/i.test(text) || /^\s*<html/i.test(text);
}

export class StockKlineService {
  /**
   * 获取单只股票的日K历史数据（前复权）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
   * @param limit 返回K线根数（默认 120，上限 500）
   * @returns [{ date, open, close, high, low, volume, amount }] 按日期升序
   */
  async getDailyKline(stockCode: string, limit = 120): Promise<DailyKlineBar[]> {
    const code = String(stockCode || '').trim();
    const maxLimit = Math.min(Number(limit) || 120, 500);

    // 1) 腾讯主源
    try {
      const tencentBars = await this.fetchTencentKline(code, maxLimit);
      if (tencentBars.length > 0) {
        logger.info(`获取 ${code} K线成功(腾讯): ${tencentBars.length} 根`);
        return tencentBars;
      }
      logger.warn(`获取 ${code} K线腾讯为空，尝试东方财富兜底`);
    } catch (error: any) {
      logger.warn(`获取 ${code} K线腾讯失败，尝试东方财富兜底: ${error.message}`);
    }

    // 2) 东方财富兜底（腾讯 WAF / 空数据 / 网络异常）
    try {
      const emBars = await this.fetchEastMoneyKline(code, maxLimit);
      if (emBars.length > 0) {
        logger.info(`获取 ${code} K线成功(东方财富兜底): ${emBars.length} 根`);
        return emBars;
      }
      logger.warn(`获取 ${code} K线数据为空（腾讯+东财均无）`);
      return [];
    } catch (error: any) {
      logger.error(`获取 ${code} K线失败:`, error.message);
      throw error;
    }
  }

  /** 腾讯日K（前复权 qfq） */
  private async fetchTencentKline(stockCode: string, maxLimit: number): Promise<DailyKlineBar[]> {
    const prefix = getMarketPrefix(stockCode);
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${prefix}${stockCode},day,,,${maxLimit},qfq`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'application/json,text/plain,*/*',
        Referer: 'https://gu.qq.com/',
      },
    });

    const text = await response.text();
    if (isTencentWafBody(text)) {
      throw new Error(`腾讯K线被WAF拦截(HTTP ${response.status})`);
    }

    const json = JSON.parse(text) as {
      data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
    };
    const node = json?.data?.[`${prefix}${stockCode}`];
    const rows: string[][] = node?.qfqday || node?.day || [];
    if (!rows.length) return [];

    // 腾讯每根：[日期, 开盘, 收盘, 最高, 最低, 成交量]
    return rows.map(([date, open, close, high, low, volume]) => ({
      date,
      open: Number(open),
      close: Number(close),
      high: Number(high),
      low: Number(low),
      volume: Number(volume),
      amount: 0,
    }));
  }

  /** 东方财富日K（前复权 fqt=1） */
  private async fetchEastMoneyKline(stockCode: string, maxLimit: number): Promise<DailyKlineBar[]> {
    const secid = getEastMoneySecId(stockCode);
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/kline/get` +
      `?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6` +
      `&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61` +
      `&klt=101&fqt=1&end=20500101&lmt=${maxLimit}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Referer: 'https://quote.eastmoney.com/',
      },
    });

    const json = await response.json() as {
      data?: { klines?: string[] } | null;
    };
    const lines = json?.data?.klines || [];
    if (!lines.length) return [];

    // 东财每根："日期,开盘,收盘,最高,最低,成交量,成交额,..."
    return lines.map((line) => {
      const [date, open, close, high, low, volume, amount] = line.split(',');
      return {
        date,
        open: Number(open),
        close: Number(close),
        high: Number(high),
        low: Number(low),
        volume: Number(volume),
        amount: Number(amount) || 0,
      };
    });
  }

  /**
   * 按目标日取官方收盘价（腾讯日K，失败时走东财兜底）
   * - 优先精确匹配 tradeDate 的收盘
   * - 无当日 K 线（周末/节假日/未上市日）则取不晚于该日的最近一根
   * - 取不到返回 null（调用方应空置，禁止用上传文本价冒充）
   */
  async getClosePrice(stockCode: string, tradeDate?: string | Date | null): Promise<ClosePriceQuote | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`getClosePrice 无效代码: ${stockCode}`);
      return null;
    }
    const target = normalizeDateStr(tradeDate) || normalizeDateStr(new Date());
    try {
      const klines = await this.getDailyKline(code, 320);
      if (!klines.length) return null;

      // 不晚于目标日的最后一根
      let idx = -1;
      for (let i = klines.length - 1; i >= 0; i--) {
        if (klines[i].date <= target) {
          idx = i;
          break;
        }
      }
      if (idx < 0) return null;

      const bar = klines[idx];
      // 与目标日相差超过 14 天视为无效（节假日回退够用；避免可转债等取到多年前残留 K 线）
      const targetMs = Date.parse(`${target}T00:00:00`);
      const barMs = Date.parse(`${bar.date}T00:00:00`);
      if (Number.isFinite(targetMs) && Number.isFinite(barMs) && targetMs - barMs > 14 * 24 * 3600 * 1000) {
        logger.warn(`getClosePrice ${code}: K线日 ${bar.date} 距目标 ${target} 超过14天，视为无数据`);
        return null;
      }

      const close = Number(bar.close);
      if (!Number.isFinite(close) || close <= 0) return null;

      const prev = idx > 0 ? klines[idx - 1] : null;
      const prevClose = prev && Number.isFinite(Number(prev.close)) && Number(prev.close) > 0
        ? Number(prev.close)
        : null;
      const changePct = prevClose != null
        ? Number((((close - prevClose) / prevClose) * 100).toFixed(2))
        : null;
      const volume = Number.isFinite(Number(bar.volume)) ? Number(bar.volume) : null;

      logger.info(`getClosePrice ${code}: 目标=${target}, 实际=${bar.date}, close=${close}`);
      return {
        tradeDate: bar.date,
        close,
        prevClose,
        changePct,
        volume,
      };
    } catch (error: any) {
      logger.error(`getClosePrice 失败 ${code}:`, error.message);
      return null;
    }
  }
}

export const stockKlineService = new StockKlineService();
