/**
 * 数据获取模块 — 板块K线/成分股获取适配器
 *
 * 承载 boardMa38Score 的「外部拉取」部分，与「评分计算 computeIndicators」分离：
 *   getBoardKline         — 东财板块指数日K（push2，L2）
 *   getMemberCount        — 东财板块真实成分数（push2 → push2delay 降级，L3 镜像兜底）
 *   getMemberStocks       — 东财板块真实成分股代码（同样 push2 → push2delay 降级）
 *   getMxBoardSeries      — 妙想板块近N日涨跌幅序列（L1，需 MX_APIKEY，分批+进程缓存）
 *   syntheticKline        — 成分股腾讯日K等权合成板块收盘序列（L4 合成兜底）
 *
 * 注意：本 provider 只负责「对外的纯拉取/合成」，不含 DB 持久化、不含评分与落库。
 * 缓存均为全市场公共数据，不按 userId 隔离，与 boardMa38Score 原语义一致。
 */

import axios from 'axios';
import { stockKlineService } from '../../../services/stockKline.service.js';
import { logger } from '../../../utils/logger.js';
import { eastmoneyHosts, sourceTimeoutMs } from '../sources.js';

const EASTMONEY_UT = 'bd1d9ddb04089700cf9c27f6f7426281';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** K线单根（与 stockKline.service 返回对齐） */
export type BoardKlineBar = { date: string; open: number; close: number; high: number; low: number; volume: number; amount: number };

/** 妙想返回的板块日涨跌幅序列（旧→新） */
export interface MxBoardSeries {
  pcts: number[];
  dates: string[];
}

const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';
const MX_BOARD_SERIES_DAYS = 60;
const MX_BATCH_SIZE = 5;
const MX_SLEEP_MS = 350;

/** 东财板块真实成分数缓存（boardCode -> total，全市场公共数据） */
const memberCountCache = new Map<string, number>();
/** 东财板块真实成分股代码缓存（boardCode -> string[]，全市场公共数据） */
const memberStocksCache = new Map<string, string[]>();
/** 妙想板块涨跌幅序列缓存（全市场公共数据） */
let mxBoardSeriesCache: { map: Map<string, MxBoardSeries> } | null = null;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 板块名去后缀（板块/概念），与妙想返回的键名对齐 */
function cleanSectorName(name: unknown): string {
  return String(name ?? '')
    .replace(/\(板块\)/g, '')
    .replace(/\(概念\)/g, '')
    .replace(/板块$/g, '')
    .replace(/概念$/g, '')
    .trim();
}

/** 归一化日期为 YYYY-MM-DD；无法解析返回空串 */
function normalizeDate(raw: unknown): string {
  const s = String(raw ?? '').trim();
  let m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{8})$/);
  if (m) return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
  return '';
}

function parsePct(raw: unknown): number | null {
  try {
    const n = parseFloat(String(raw ?? '').replace(/%/g, '').replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** 读取妙想 API Key（未配置时该级兜底直接跳过） */
function getApiKey(): string {
  return String(process.env.MX_APIKEY || '').trim();
}

export const boardKlineProvider = {
  /** 东财板块指数日K（secid=90.BKxxxx），失败返回 null */
  async getBoardKline(boardCode: string, limit = 60): Promise<BoardKlineBar[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    const url =
      'https://push2.eastmoney.com/api/qt/stock/kline/get' +
      `?secid=90.${code}` +
      '&fields1=f1,f2,f3,f4,f5,f6' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
      `&klt=101&fqt=1&beg=0&end=20500101&lmt=${limit}&ut=${EASTMONEY_UT}`;
    try {
      const res = await fetch(url, {
        headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
        signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as any;
      const lines = Array.isArray(json?.data?.klines) ? json.data.klines : [];
      if (!lines.length) return null;
      const bars: BoardKlineBar[] = lines.map((line: string) => {
        const p = String(line).split(',');
        return {
          date: p[0],
          open: Number(p[1]),
          close: Number(p[2]),
          high: Number(p[3]),
          low: Number(p[4]),
          volume: Number(p[5]) || 0,
          amount: Number(p[6]) || 0,
        };
      });
      return bars.sort((a, b) => (a.date < b.date ? -1 : 1));
    } catch (error: any) {
      logger.warn(`[ma38] 东财拉取板块 ${code} K线失败: ${error?.message || error}`);
      return null;
    }
  },

  /** 东财板块真实成分股数（clist fs=b:BKxxxx pz=1 取 total），失败返回 null
   *  多源兜底：push2 主域常被 WAF 拦截，依次降级 push2delay 镜像；成功即缓存，失败不缓存 */
  async getMemberCount(boardCode: string): Promise<number | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberCountCache.has(code)) return memberCountCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=1&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of eastmoneyHosts({ includeDelay: true })) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const total = Number(json?.data?.total);
        if (Number.isFinite(total) && total > 0) {
          memberCountCache.set(code, total);
          return total;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块 ${code} 成分数失败(${host}): ${error?.message || error}`);
      }
    }
    return null;
  },

  /** 东财板块真实成分股代码列表（clist fs=b:BKxxxx pz=200），失败返回 null；成功缓存 */
  async getMemberStocks(boardCode: string): Promise<string[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberStocksCache.has(code)) return memberStocksCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=200&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of eastmoneyHosts({ includeDelay: true })) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
        const codes = diff
          .map((it: any) => String(it?.f12 ?? '').trim())
          .filter((c: string) => /^\d{6}$/.test(c));
        if (codes.length) {
          memberStocksCache.set(code, codes);
          return codes;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块 ${code} 成分股列表失败(${host}): ${error?.message || error}`);
      }
    }
    return null;
  },

  /** 妙想拉取板块近N日涨跌幅序列（分批查询 + 进程级缓存），未配置 APIKEY/protal 失败返回空 Map */
  async getMxBoardSeries(names: string[]): Promise<Map<string, MxBoardSeries>> {
    const apiKey = getApiKey();
    if (!apiKey || !names.length) return new Map();
    if (mxBoardSeriesCache) return mxBoardSeriesCache.map;

    const merged = new Map<string, MxBoardSeries>();
    for (const batch of chunks(names, MX_BATCH_SIZE)) {
      const query = `${batch.join('、')}板块近${MX_BOARD_SERIES_DAYS}个交易日每日涨跌幅`;
      try {
        const resp = await axios.post(
          MX_QUERY_URL,
          { toolQuery: query },
          { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
        );
        const result = resp.data;
        const inner = result?.data?.data?.searchDataResultDTO || {};
        const tables = Array.isArray(inner.dataTableDTOList) ? inner.dataTableDTOList : [];
        for (const tableDto of tables) {
          const table = tableDto?.table || {};
          const heads: string[] = (Array.isArray(table.headName) ? table.headName : []).map((h: any) => String(h ?? ''));
          for (const [key, values] of Object.entries(table)) {
            if (key === 'headName') continue;
            const name = cleanSectorName(key);
            if (!name) continue;
            const vals = Array.isArray(values) ? values : [values];
            const reversedPcts = [...vals].reverse();
            const reversedDates = [...heads].reverse();
            const pcts: number[] = [];
            const dates: string[] = [];
            for (let i = 0; i < reversedPcts.length; i++) {
              const p = parsePct(reversedPcts[i]);
              if (p == null) continue;
              pcts.push(p);
              dates.push(normalizeDate(reversedDates[i]));
            }
            if (pcts.length >= 8 && !merged.has(name)) merged.set(name, { pcts, dates });
          }
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想拉取板块涨跌幅失败: ${error?.message || error}`);
      }
      await sleep(MX_SLEEP_MS);
    }
    if (merged.size) mxBoardSeriesCache = { map: merged };
    return merged;
  },

  /** 日涨跌幅累计还原为合成收盘序列（base=100），供 38 评分相对比较 */
  reconstructCloseFromPct(series: MxBoardSeries): BoardKlineBar[] {
    const { pcts, dates } = series;
    const bars: BoardKlineBar[] = [];
    let close = 100;
    for (let i = 0; i < pcts.length; i++) {
      close = close * (1 + pcts[i] / 100);
      bars.push({
        date: dates[i],
        open: round4(close),
        close: round4(close),
        high: round4(close),
        low: round4(close),
        volume: 0,
        amount: 0,
      });
    }
    return bars;
  },

  /**
   * 成分股腾讯日K等权合成板块收盘序列兜底（L4 合成）。
   * @param stockCodes 参与合成的成分股代码列表（由调用方提供用户私有成分股或真实成分股）
   * @param limit 每只拉取根数
   * @returns 合成 K 线（close 等权均值）；无有效数据返回 null
   */
  async syntheticKline(stockCodes: string[], limit = 60): Promise<BoardKlineBar[] | null> {
    try {
      if (!Array.isArray(stockCodes) || !stockCodes.length) return null;
      const perDate = new Map<string, number[]>();
      for (const s of stockCodes) {
        try {
          const klines = await stockKlineService.getDailyKline(s, limit);
          for (const k of klines) {
            const arr = perDate.get(k.date) || [];
            arr.push(k.close);
            perDate.set(k.date, arr);
          }
        } catch {
          // 单只失败跳过，不影响合成
        }
      }
      if (!perDate.size) return null;
      const dates = [...perDate.keys()].sort();
      return dates.map((date) => {
        const closes = perDate.get(date)!;
        const avg = closes.reduce((a, b) => a + b, 0) / closes.length;
        return { date, open: avg, close: avg, high: avg, low: avg, volume: 0, amount: 0 };
      });
    } catch (error: any) {
      logger.warn(`[ma38] 合成板块K线失败: ${error?.message || error}`);
      return null;
    }
  },

  /** 清空进程级缓存（内存回收用） */
  invalidateCache(): void {
    memberCountCache.clear();
    memberStocksCache.clear();
    mxBoardSeriesCache = null;
  },
};

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}