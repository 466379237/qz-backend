import { logger } from '../utils/logger.js';

/**
 * 股票历史K线服务
 * 数据源：腾讯行情日K接口（web.ifzq.gtimg.cn），免费公开接口，无需 API Key
 * （原东方财富 push2his 域名在本机 DNS 解析到不可达节点，已切换；该接口对 A 股/基金 ETF/北交所全覆盖）
 * 供 AI 复盘页 / 持仓详情页的蜡烛图（K线图）展示使用
 */

/** 市场前缀映射：6/5 开头沪市(sh)，0/3/1 开头深市(sz)，其余(4/8/9)北交所(bj)；可转债按交易所单独判断 */
function getMarketPrefix(stockCode: string): string {
  if (/^11[0138]/.test(stockCode)) return 'sh'; // 沪市可转债（110/111/113/118 开头）
  if (/^[56]/.test(stockCode)) return 'sh';  // 沪市 A 股 + 沪市基金/ETF（510/512/513/515/588…）
  if (/^[013]/.test(stockCode)) return 'sz'; // 深市 A 股 + 深市基金/ETF（159…）+ 深市可转债（123/127/128）
  return 'bj';                               // 北交所（4/8/9 开头）
}

export class StockKlineService {
  /**
   * 获取单只股票的日K历史数据（前复权）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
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
      const prefix = getMarketPrefix(stockCode);
      const maxLimit = Math.min(Number(limit) || 120, 500);
      // qfq=前复权（与东方财富 fqt=1 语义一致，保证 K 线与成本价参考线口径不变）
      const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${prefix}${stockCode},day,,,${maxLimit},qfq`;

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://gu.qq.com/',
        },
      });

      // 腾讯接口返回嵌套 JSON：data.{sh|sz|bj}{code}.{qfqday|day}，每根为 [日期,开盘,收盘,最高,最低,成交量]
      const json = await response.json() as {
        data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
      };
      const node = json?.data?.[`${prefix}${stockCode}`];
      const rows: string[][] = node?.qfqday || node?.day || [];
      if (!rows.length) {
        logger.warn(`获取 ${stockCode} K线数据为空`);
        return [];
      }

      // 腾讯每根格式：[日期, 开盘, 收盘, 最高, 最低, 成交量]（不含成交额，amount 置 0 占位保持返回结构）
      const result = rows.map(([date, open, close, high, low, volume]) => ({
        date,
        open: Number(open),
        close: Number(close),
        high: Number(high),
        low: Number(low),
        volume: Number(volume),
        amount: 0,
      }));

      logger.info(`获取 ${stockCode} K线成功: ${result.length} 根`);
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
   * @returns { tradeDate, close, changePct, volume }；目标日缺失或偏离最近交易日超 14 天返回 null
   */
  async getClosePrice(stockCode: string, tradeDate: string): Promise<{
    tradeDate: string;
    close: number;
    changePct: number | null;
    volume: number;
  } | null> {
    try {
      const prefix = getMarketPrefix(stockCode);
      // 拉取 320 根前复权日K，覆盖 14 天容差窗口及涨跌幅、成交量的计算
      const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${prefix}${stockCode},day,,,320,qfq`;

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://gu.qq.com/',
        },
      });

      const json = await response.json() as {
        data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
      };
      const node = json?.data?.[`${prefix}${stockCode}`];
      const rows: string[][] = node?.qfqday || node?.day || [];
      const target = String(tradeDate ?? '').slice(0, 10);
      if (!target || !rows.length) return null;

      // 从最新向前找首个交易日 ≤ 目标日
      let idx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (String(rows[i][0]) <= target) {
          idx = i;
          break;
        }
      }
      if (idx < 0) return null;

      // 目标日与最近交易日相差超过 14 天视为「目标日无有效行情」，不采用
      const bar = rows[idx];
      const targetMs = Date.parse(`${target}T00:00:00`);
      const barMs = Date.parse(`${bar[0]}T00:00:00`);
      if (Number.isFinite(targetMs) && Number.isFinite(barMs) && targetMs - barMs > 14 * 24 * 3600 * 1000) {
        return null;
      }

      const close = Number(bar[2]);
      const prevClose = idx > 0 ? Number(rows[idx - 1][2]) : null;
      const changePct = prevClose && prevClose > 0
        ? Number((((close - prevClose) / prevClose) * 100).toFixed(2))
        : null;
      const volume = Number(bar[5]);

      logger.info(`获取 ${stockCode} ${bar[0]} 收盘价成功: ${close}`);
      return { tradeDate: bar[0], close, changePct, volume };
    } catch (error: any) {
      logger.error(`获取 ${stockCode} 收盘价失败:`, error.message);
      return null;
    }
  }
}

export const stockKlineService = new StockKlineService();
