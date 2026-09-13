import { logger } from '../utils/logger.js';

/**
 * 股票历史K线服务
 * 数据源：腾讯行情日K接口，免费公开接口，无需 API Key
 * 多源轮换兜底（2026-09-07 修复：主源 web.ifzq.gtimg.cn 被腾讯 WAF 拦截返回 HTML，
 * 导致 K线图/筹码峰/AI复盘收盘价全链路空态）：
 *   1. 腾讯主源 web.ifzq.gtimg.cn（前复权 qfqday，volume 单位「手」）
 *   2. 腾讯备用 proxy.finance.qq.com（同结构同单位，实测可用）
 *   3. 新浪兜底 quotes.sina.cn（不复权，volume 单位「股」→ ÷100 归一为「手」）
 * 三个源任一成功即返回；全部失败保持原行为（getDailyKline 返回 [] / getClosePrice 返回 null）
 */

/** K线单根结构（volume 统一为「手」口径，与腾讯源一致，下游 formatVolumeText/×100 换算零改动） */
export interface KlineRow {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

/** 市场前缀映射：6/5 开头沪市(sh)，0/3/1 开头深市(sz)，其余(4/8/9)北交所(bj)；可转债按交易所单独判断 */
function getMarketPrefix(stockCode: string): string {
  if (/^11[0138]/.test(stockCode)) return 'sh'; // 沪市可转债（110/111/113/118 开头）
  if (/^[56]/.test(stockCode)) return 'sh';  // 沪市 A 股 + 沪市基金/ETF（510/512/513/515/588…）
  if (/^[013]/.test(stockCode)) return 'sz'; // 深市 A 股 + 深市基金/ETF（159…）+ 深市可转债（123/127/128）
  return 'bj';                               // 北交所（4/8/9 开头）
}

/** 腾讯 K 线接口返回结构（qfqday/day 均可），每根 [日期,开盘,收盘,最高,最低,成交量(手)] */
type TencentKlineJson = {
  data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
};

/** 新浪 K 线接口返回结构（单根 {day, open, high, low, close, volume}，volume 单位为股） */
type SinaKlineItem = { day?: string; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown };

export class StockKlineService {
  /**
   * 多源轮换拉取单只股票日K历史（任一源成功即返回）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
   * @param limit 拉取根数（上限 500，调用方已归一）
   * @param qfq 腾讯接口复权参数（qfq 前复权 / 空=不复权）
   * @returns KlineRow[] 按日期升序；全部源失败时抛出异常
   */
  private async fetchKlineRows(stockCode: string, limit: number, qfq: string): Promise<KlineRow[]> {
    const prefix = getMarketPrefix(stockCode);
    const sources: Array<{ name: string; url: string; kind: 'tencent' | 'sina' }> = [
      {
        name: '腾讯主源',
        url: `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${prefix}${stockCode},day,,,${limit},${qfq}`,
        kind: 'tencent',
      },
      {
        name: '腾讯备用',
        url: `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${prefix}${stockCode},day,,,${limit},${qfq}`,
        kind: 'tencent',
      },
      {
        name: '新浪兜底',
        url: `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${prefix}${stockCode}&scale=240&ma=no&datalen=${limit}`,
        kind: 'sina',
      },
    ];

    let lastError: unknown = null;
    for (const source of sources) {
      try {
        const rows = await this.fetchFromSource(source.url, source.kind, prefix, stockCode);
        if (rows.length) {
          if (source.kind !== 'tencent') {
            logger.info(`获取 ${stockCode} K线成功（${source.name}）: ${rows.length} 根`);
          }
          return rows;
        }
        logger.warn(`获取 ${stockCode} K线数据为空（${source.name}）`);
      } catch (e: any) {
        lastError = e;
        // WAF 拦截时返回 HTML，json 解析抛 "Unexpected token '<'"；逐个源降级
        logger.warn(`获取 ${stockCode} K线失败（${source.name}）: ${e?.message || e}`);
      }
    }
    throw lastError ?? new Error('K线数据源全部不可用');
  }

  /**
   * 请求单个数据源并解析为 KlineRow[]（volume 统一归一为「手」）
   */
  private async fetchFromSource(url: string, kind: 'tencent' | 'sina', prefix: string, stockCode: string): Promise<KlineRow[]> {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': kind === 'sina' ? 'https://finance.sina.com.cn/' : 'https://gu.qq.com/',
      },
    });
    // 非 JSON 响应（如 WAF 拦截 HTML）在此抛错，由 fetchKlineRows 降级切源
    const json = await response.json();

    if (kind === 'sina') {
      // 新浪返回 [{day, open, high, low, close, volume}]，volume 单位为股 → ÷100 归一为手
      const arr = Array.isArray(json) ? (json as SinaKlineItem[]) : [];
      return arr.map((it) => ({
        date: String(it?.day ?? ''),
        open: Number(it?.open),
        close: Number(it?.close),
        high: Number(it?.high),
        low: Number(it?.low),
        volume: (Number(it?.volume) || 0) / 100,
        amount: 0,
      }));
    }

    // 腾讯返回 data.{prefix}{code}.{qfqday|day}，每根 [日期,开盘,收盘,最高,最低,成交量(手)]
    const node = (json as TencentKlineJson)?.data?.[`${prefix}${stockCode}`];
    const rows: string[][] = node?.qfqday || node?.day || [];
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

  /**
   * 获取单只股票的日K历史数据（前复权优先）
   * @param stockCode 股票代码（如 600000 / 000063 / 512630 / 159995 / 920002）
   * @param limit 返回K线根数（默认 120，上限 500）
   * @returns [{ date, open, close, high, low, volume, amount }] 按日期升序
   */
  async getDailyKline(stockCode: string, limit = 120): Promise<KlineRow[]> {
    try {
      const maxLimit = Math.min(Number(limit) || 120, 500);
      const result = await this.fetchKlineRows(stockCode, maxLimit, 'qfq');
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
      // 拉取 320 根前复权日K，覆盖 14 天容差窗口及涨跌幅、成交量的计算
      const rows = await this.fetchKlineRows(stockCode, 320, 'qfq');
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

      logger.info(`获取 ${stockCode} ${bar.date} 收盘价成功: ${close}`);
      return { tradeDate: bar.date, close, changePct, volume };
    } catch (error: any) {
      logger.error(`获取 ${stockCode} 收盘价失败:`, error.message);
      return null;
    }
  }
}

export const stockKlineService = new StockKlineService();
