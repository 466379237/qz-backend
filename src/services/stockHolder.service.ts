import { logger } from '../utils/logger.js';

/**
 * 股东户数权威快照（东财 datacenter RPT_HOLDERNUMLATEST 归一化）
 * 仅供审计/测评等权威回填使用，不做持久化
 */
export interface StockHolderInfo {
  /** 本次股东户数 */
  holderNum: number | null;
  /** 上次股东户数 */
  preHolderNum: number | null;
  /** 较上期增减（+/- 绝对数） */
  changeNum: number | null;
  /** 较上期增减百分比（已换算为百分点，负=减少/筹码集中） */
  changeRatio: number | null;
  /** 统计区间涨跌幅（%） */
  intervalChrate: number | null;
  /** 统计截止日 YYYY-MM-DD */
  endDate: string | null;
  /** 户均持股数量 */
  avgHoldNum: number | null;
  /** 户均持股市值（元） */
  avgMarketCap: number | null;
  /** 公告日期 */
  holdNoticeDate: string | null;
}

const EASTMONEY_DATACENTER_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

/** 内存缓存 TTL：股东户数为季度披露数据，6 小时内无需重复请求 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * 股东户数同步服务 - 从东方财富公开 datacenter 接口获取
 * 免鉴权；接口异常或无数据时返回 null（不阻断调用方主流程，遵循降级惯例）
 */
export class StockHolderService {
  /** 简单内存缓存：key=stockCode，value={time, info} */
  private cache = new Map<string, { time: number; info: StockHolderInfo | null }>();

  private normalizeRow(row: Record<string, any> | null | undefined): StockHolderInfo {
    const toNum = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const endDateRaw = String(row?.END_DATE || '').trim();
    const endDate = endDateRaw ? endDateRaw.slice(0, 10) : null; // "2026-03-31 00:00:00" -> "2026-03-31"
    return {
      holderNum: toNum(row?.HOLDER_NUM),
      preHolderNum: toNum(row?.PRE_HOLDER_NUM),
      changeNum: toNum(row?.HOLDER_NUM_CHANGE),
      changeRatio: toNum(row?.HOLDER_NUM_RATIO),
      intervalChrate: toNum(row?.INTERVAL_CHRATE),
      endDate,
      avgHoldNum: toNum(row?.AVG_HOLD_NUM),
      avgMarketCap: toNum(row?.AVG_MARKET_CAP),
      holdNoticeDate: (() => {
        const raw = String(row?.HOLD_NOTICE_DATE || '').trim();
        return raw ? raw.slice(0, 10) : null;
      })(),
    };
  }

  /**
   * 获取单只股票股东户数快照；失败/无数据返回 null
   */
  async getHolderInfo(stockCode: string): Promise<StockHolderInfo | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`股东户数请求跳过：无效代码 ${stockCode}`);
      return null;
    }

    // 命中缓存直接返回（含缓存命中的 null 结果，避免同一错误结果反复请求）
    const cached = this.cache.get(code);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return cached.info;
    }

    try {
      const url =
        `${EASTMONEY_DATACENTER_URL}` +
        `?reportName=RPT_HOLDERNUMLATEST` +
        `&columns=ALL` +
        `&filter=(SECURITY_CODE="${code}")` +
        `&pageNumber=1&pageSize=1`;
      const response = await fetch(url, {
        headers: {
          Referer: 'https://data.eastmoney.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      const json = (await response.json()) as any;
      const row = json?.result?.data?.[0];
      if (!row || typeof row !== 'object') {
        // 无数据也缓存，避免高频空请求
        this.cache.set(code, { time: Date.now(), info: null });
        return null;
      }
      const info = this.normalizeRow(row);
      this.cache.set(code, { time: Date.now(), info });
      logger.info(`获取 ${code} 股东户数成功: ${info.holderNum} (截至 ${info.endDate})`);
      return info;
    } catch (error: any) {
      logger.warn(`获取 ${code} 股东户数失败: ${error?.message || error}`);
      return null;
    }
  }
}

export const stockHolderService = new StockHolderService();