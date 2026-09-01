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
/** 兜底数据源：东财 F10 股东研究接口（季度披露明细，datacenter 快照表对个别股票覆盖缺失） */
const EASTMONEY_F10_HOLDER_URL = 'https://emweb.securities.eastmoney.com/PC_HSF10/ShareholderResearch/PageAjax';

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
   * 兜底数据归一化：F10 gdrs 明细（新→旧排序，index0=最新期）映射为权威快照结构。
   * F10 无公告日期字段，holdNoticeDate 固定 null；区间涨跌幅由两期期末股价估算。
   */
  private normalizeF10HolderRow(cur: Record<string, any>, prev: Record<string, any> | null): StockHolderInfo | null {
    const toNum = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const holderNum = toNum(cur?.HOLDER_TOTAL_NUM);
    if (holderNum == null) return null;
    const preHolderNum = prev ? toNum(prev?.HOLDER_TOTAL_NUM) : null;
    const changeNum = preHolderNum != null ? holderNum - preHolderNum : null;
    // 户数环比优先取 F10 自带值，缺失时由两期户数自算
    let changeRatio = toNum(cur?.TOTAL_NUM_RATIO);
    if (changeRatio == null && changeNum != null && preHolderNum) {
      changeRatio = Number(((changeNum / preHolderNum) * 100).toFixed(2));
    }
    const curPrice = toNum(cur?.PRICE);
    const prevPrice = prev ? toNum(prev?.PRICE) : null;
    const intervalChrate = curPrice != null && prevPrice != null && prevPrice !== 0
      ? Number((((curPrice - prevPrice) / prevPrice) * 100).toFixed(2))
      : null;
    const endDateRaw = String(cur?.END_DATE || '').trim();
    return {
      holderNum,
      preHolderNum,
      changeNum,
      changeRatio,
      intervalChrate,
      endDate: endDateRaw ? endDateRaw.slice(0, 10) : null,
      avgHoldNum: toNum(cur?.AVG_FREE_SHARES),
      avgMarketCap: toNum(cur?.AVG_HOLD_AMT),
      holdNoticeDate: null,
    };
  }

  /** 兜底拉取：东财 F10 股东研究接口（6 开头沪市 SH，其余深市 SZ） */
  private async fetchHolderInfoFromF10(code: string): Promise<StockHolderInfo | null> {
    const marketPrefix = code.startsWith('6') ? 'SH' : 'SZ';
    const url = `${EASTMONEY_F10_HOLDER_URL}?code=${marketPrefix}${code}`;
    const response = await fetch(url, {
      headers: {
        Referer: 'https://emweb.securities.eastmoney.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    const json = (await response.json()) as any;
    const gdrs = Array.isArray(json?.gdrs) ? json.gdrs : [];
    if (!gdrs.length) return null;
    return this.normalizeF10HolderRow(gdrs[0], gdrs[1] ?? null);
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

    const fallback = async (reason: string): Promise<StockHolderInfo | null> => {
      // 主源无数据/异常时走 F10 兜底，个别股票在 datacenter 快照表中覆盖缺失（如 002202）
      try {
        const info = await this.fetchHolderInfoFromF10(code);
        if (info) {
          this.cache.set(code, { time: Date.now(), info });
          logger.info(`获取 ${code} 股东户数成功（F10 兜底，主源${reason}）: ${info.holderNum} (截至 ${info.endDate})`);
          return info;
        }
      } catch (e: any) {
        logger.warn(`获取 ${code} 股东户数 F10 兜底失败: ${e?.message || e}`);
      }
      // 兜底也无数据则缓存 null，避免高频空请求
      this.cache.set(code, { time: Date.now(), info: null });
      return null;
    };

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
        return await fallback('无数据');
      }
      const info = this.normalizeRow(row);
      this.cache.set(code, { time: Date.now(), info });
      logger.info(`获取 ${code} 股东户数成功: ${info.holderNum} (截至 ${info.endDate})`);
      return info;
    } catch (error: any) {
      logger.warn(`获取 ${code} 股东户数失败: ${error?.message || error}`);
      return await fallback('异常');
    }
  }
}

export const stockHolderService = new StockHolderService();