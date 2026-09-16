import axios from 'axios';
import { logger } from '../../../utils/logger.js';

/**
 * 融资融券数据服务 — 复用妙想 mx-data 直连方式获取单只股票融资情况
 *
 * 数据来源：妙想 mx-data 接口（与 hotspotFetch 同源），无需 Python 脚本。
 * 仅作权威快照供股票AI测评参考与面板展示，不做持久化。
 * 降级惯例：接口异常 / 未配置 MX_APIKEY / 无数据时返回 null，不阻断调用方主流程。
 */

/** 妙想 mx-data 查询端点 */
const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';

/** 兜底数据源：东财 datacenter 个股融资融券明细（妙想未配置 key / 异常 / 无数据时回退） */
const EASTMONEY_MARGIN_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

/** 内存缓存 TTL：融资数据按交易日更新，1 小时内无需重复请求 */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** 融资余额环比指标名（匹配 nameMap 中文列名） */
const KEY_ALIAS = {
  marginBalance: /融资余额/,
  marginBuy: /融资买入/,
  shortBalance: /融券余额/,
};

/** 融资融券权威快照 */
export interface StockMarginInfo {
  code?: string;
  name?: string;
  /** 融资余额（元） */
  marginBalance: number | null;
  /** 融资余额环比变化（%，较前一交易日，正=上升） */
  marginBalanceChangePct: number | null;
  /** 融资买入额（元） */
  marginBuy: number | null;
  /** 融券余额（元） */
  shortBalance: number | null;
  /** 统计日期 YYYY-MM-DD */
  dataDate: string | null;
}

/**
 * 解析妙想返回的金额字符串（含单位）为「元」数值。
 * 例："173.9亿元"→173.9e8、"1.408亿元"→1.408e8、"12345.6万元"→*1e4、纯数字→原值；
 * 百分比/负号/空值/不可解析返回 null。
 */
function parseAmount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/,/g, '').trim();
  if (!s || s === '-' || s === '--') return null;
  const m = s.match(/^(-?[0-9]+(?:\.[0-9]+)?)\s*(亿(?:元)?|万(?:元)?|千(?:元)?|通证|％|%)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] || '';
  if (unit.startsWith('亿')) return n * 1e8;
  if (unit.startsWith('万')) return n * 1e4;
  if (unit) return null; // 千/% 等非常规金额列，丢弃避免误判
  return n;
}

function listOrEmpty(arr: unknown): any[] {
  return Array.isArray(arr) ? arr : [];
}

/**
 * 遍历一张表，把「指标编码列」映射为「中文列名 + 数值序列（按 headName 时间序，index0=最新）」。
 * 妙想返回的 key 为指标编码，中文名在 nameMap；数值数组与 headName 一一对应且「新→旧」。
 */
function collectColumns(tableDto: any): Array<{ name: string; values: Array<number | null> }> {
  if (!tableDto || typeof tableDto !== 'object') return [];
  const nameMap: Record<string, any> = tableDto.nameMap && typeof tableDto.nameMap === 'object'
    ? tableDto.nameMap
    : {};
  const table = tableDto.table && typeof tableDto.table === 'object' ? tableDto.table : {};
  const columns: Array<{ name: string; values: Array<number | null> }> = [];
  for (const [key, rawValues] of Object.entries(table)) {
    if (key === 'headName') continue;
    const mapName = String(nameMap[key] ?? nameMap[key.replace(/_\d+$/, '')] ?? '').trim();
    if (!mapName) continue;
    const vals = Array.isArray(rawValues) ? rawValues : [rawValues];
    columns.push({ name: mapName, values: vals.map(parseAmount) });
  }
  return columns;
}

/** 抽取数据日期：表头 index0 即最新交易日（"2026-08-27(日)" → "2026-08-27"） */
function extractDataDate(tableDto: any): string | null {
  const headName = tableDto?.table?.headName;
  if (Array.isArray(headName) && headName.length) {
    const first = String(headName[0] ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(first)) return first.slice(0, 10);
  }
  // 兜底：DTO 日期字段
  for (const d of [tableDto?.field?.endDate, tableDto?.field?.startDate]) {
    const raw = String(d ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  }
  return null;
}

/**
 * 从妙想响应中解析融资快照；解析失败返回 null
 */
function parseMarginResult(result: any): StockMarginInfo | null {
  const tables = listOrEmpty(result?.data?.data?.searchDataResultDTO?.dataTableDTOList);
  const info: StockMarginInfo = {
    marginBalance: null,
    marginBalanceChangePct: null,
    marginBuy: null,
    shortBalance: null,
    dataDate: null,
  };

  // 每条记录：{ 字段, 最新值, 次新值 }，用于计算融资余额环比
  const matched: Array<{ field: keyof StockMarginInfo; latest: number | null; prev: number | null }> = [];

  for (const tableDto of tables) {
    const cols = collectColumns(tableDto);
    if (!cols.length) continue;
    const dataDate = extractDataDate(tableDto);
    if (dataDate && !info.dataDate) info.dataDate = dataDate;
    for (const col of cols) {
      for (const [field, regex] of Object.entries(KEY_ALIAS)) {
        if (regex.test(col.name) && !matched.some((m) => m.field === field)) {
          // 新→旧：index0 为最新，index1 为前一交易日
          matched.push({ field: field as keyof StockMarginInfo, latest: col.values[0] ?? null, prev: col.values[1] ?? null });
        }
      }
    }
  }

  for (const m of matched) {
    if (m.field === 'marginBalance') {
      info.marginBalance = m.latest;
      if (m.latest != null && m.prev != null && m.prev !== 0) {
        info.marginBalanceChangePct = Number((((m.latest - m.prev) / m.prev) * 100).toFixed(2));
      }
    } else if (m.field === 'marginBuy') {
      info.marginBuy = m.latest;
    } else if (m.field === 'shortBalance') {
      info.shortBalance = m.latest;
    }
  }

  const found = info.marginBalance != null
    || info.marginBuy != null
    || info.shortBalance != null;
  if (!found) return null;
  return info;
}

export class StockMarginService {
  /** 简单内存缓存：key=stockCode，value={time, info} */
  private cache = new Map<string, { time: number; info: StockMarginInfo | null }>();

  private getApiKey(): string {
    return String(process.env.MX_APIKEY || '').trim();
  }

  private async mxQuery(toolQuery: string, apiKey: string): Promise<any> {
    const resp = await axios.post(
      MX_QUERY_URL,
      { toolQuery },
      {
        headers: { 'Content-Type': 'application/json', apikey: apiKey },
        timeout: 90000,
      },
    );
    return resp.data;
  }

  /**
   * 兜底拉取：东财 datacenter 个股融资融券明细（RPTA_WEB_RZRQ_GGMX）。
   * 按 DATE 降序取最新 2 期，index0=最新交易日，index1=前一交易日（用于计算融资余额环比）。
   */
  private async fetchMarginInfoFromEastmoney(code: string): Promise<StockMarginInfo | null> {
    const url =
      `${EASTMONEY_MARGIN_URL}` +
      `?reportName=RPTA_WEB_RZRQ_GGMX` +
      `&columns=ALL` +
      `&filter=(sCode="${code}")` +
      `&pageNumber=1&pageSize=2` +
      `&sortColumns=DATE&sortTypes=-1`;
    const resp = await axios.get(url, {
      headers: {
        Referer: 'https://data.eastmoney.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      timeout: 15000,
    });
    const rows = resp.data?.result?.data;
    if (!Array.isArray(rows) || !rows.length) return null;
    const toNum = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const cur = rows[0] || {};
    const prev = rows[1] || null;
    const marginBalance = toNum(cur.RZYE);
    const marginBuy = toNum(cur.RZMRE);
    const shortBalance = toNum(cur.RQYE);
    // 三项全空视为无数据
    if (marginBalance == null && marginBuy == null && shortBalance == null) return null;
    const prevBalance = prev ? toNum(prev.RZYE) : null;
    const marginBalanceChangePct = marginBalance != null && prevBalance != null && prevBalance !== 0
      ? Number((((marginBalance - prevBalance) / prevBalance) * 100).toFixed(2))
      : null;
    const dateRaw = String(cur.DATE || '').trim();
    const info: StockMarginInfo = {
      marginBalance,
      marginBalanceChangePct,
      marginBuy,
      shortBalance,
      dataDate: dateRaw ? dateRaw.slice(0, 10) : null,
    };
    return info;
  }

  /**
   * 获取单只股票融资融券快照；主源（妙想）未配置 key / 异常 / 无数据时走东财兜底，仍无数据返回 null
   * @param stockCode 6 位股票代码
   * @param stockName 股票中文名（用于查询，可选）
   */
  async getMarginInfo(stockCode?: string | null, stockName?: string | null): Promise<StockMarginInfo | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`融资数据请求跳过：无效代码 ${stockCode}`);
      return null;
    }

    // 命中缓存直接返回（含命中 null，避免错误结果重复请求）
    const cached = this.cache.get(code);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return cached.info;
    }

    const name = String(stockName || '').trim();
    const fallback = async (reason: string): Promise<StockMarginInfo | null> => {
      try {
        const info = await this.fetchMarginInfoFromEastmoney(code);
        if (info) {
          if (!info.name && name) info.name = name;
          info.code = code;
          this.cache.set(code, { time: Date.now(), info });
          logger.info(`获取 ${code} 融资数据成功（东财兜底，主源${reason}）: 融资余额=${info.marginBalance ?? '无'} (截至 ${info.dataDate ?? '未知'})`);
          return info;
        }
      } catch (e: any) {
        logger.warn(`获取 ${code} 融资数据东财兜底失败: ${e?.message || e}`);
      }
      // 兜底也无数据则缓存 null，避免高频空请求
      this.cache.set(code, { time: Date.now(), info: null });
      return null;
    };

    const apiKey = this.getApiKey();
    if (apiKey) {
      const query = name
        ? `${name} 融资余额 融资买入额 融券余额`
        : `${code} 融资余额 融资买入额 融券余额`;

      try {
        const result = await this.mxQuery(query, apiKey);
        const info = parseMarginResult(result);
        if (info) {
          info.code = code;
          if (!info.name && name) info.name = name;
          this.cache.set(code, { time: Date.now(), info });
          logger.info(`获取 ${code} 融资数据成功: 融资余额=${info?.marginBalance ?? '无'} 融券=${info?.shortBalance ?? '无'} (截至 ${info?.dataDate ?? '未知'})`);
          return info;
        }
        // 妙想无数据 → 东财兜底
        return await fallback('无数据');
      } catch (error: any) {
        logger.warn(`获取 ${code} 融资数据失败: ${error?.message || error}`);
        return await fallback('异常');
      }
    }

    // 未配置 MX_APIKEY → 直接走东财兜底
    return await fallback('未配置');
  }
}

export const stockMarginService = new StockMarginService();