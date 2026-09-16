import { eq, and, isNull, isNotNull, lte, max, desc, count, inArray } from 'drizzle-orm';
import axios from 'axios';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { conceptBoards, conceptBoardStocks, sectorMa38Score, stockPool } from '../db/schema.js';
import { calcMa3Ma8 } from '../utils/techIndicators.js';
import { stockKlineService } from './stockKline.service.js';
import { stockSectorService } from './stockSector.service.js';
import { logger } from '../utils/logger.js';

/**
 * 板块38战法评分服务
 * 数据源优先级：东财 push2 板块指数日K → 妙想「板块近N日每日涨跌幅」→ 成分股腾讯日K等权合成；
 * 个人复盘时返回全部概念板块的38指标供前端展示，复盘完成后 saveScores 幂等落库
 */
const EASTMONEY_UT = 'bd1d9ddb04089700cf9c27f6f7426281';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const KLINE_LIMIT = 60;
/** 首批并发拉取板块K线的并发数（兼顾提速与东财/腾讯 WAF 风控，避免过高被拦截） */
const CONCURRENCY = 5;

/**
 * 补充挂库时排除的板块类型关键词（命运：风格/指数/地域/交易类，非行业题材）
 * 命中任一即跳过该板块，避免把 AH股/HS300/深股通/融资融券/新疆板块 等噪音板落库
 * 边界可后续按实际新增板块名增删本清单
 */
const EXCLUDED_SECTOR_KEYWORDS = [
  'HS', '沪深300', '中证', '上证', '深证', '深成', '创业板', '科创板做市',
  'AH股', '标普', '标准普尔', 'MSCI', '融资融券', '深股通', '沪股通', '转融',
  '两融', '北向', '南向', 'ETF', '重仓', 'QFII', '机构', '指数', '成分',
  '风格', '先进制造', '新疆', '西藏', '青海', '宁夏', '甘肃', '内蒙古', '雄安',
  '京津冀', '长三角', '粤港澳', '海南自贸', '西部大开发',
];

/** 妙想查询协议（与 hotspotFetch.service 同口径） */
const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';
/** 38 战法需 ≥8 根，取 60 覆盖前移 20 日窗口 */
const MX_BOARD_SERIES_DAYS = 60;
const MX_BATCH_SIZE = 5;
const MX_SLEEP_MS = 350;

/** 38战法各评分项权重（前后端以本常量保持一致） */
export const MA38_SCORE_WEIGHTS = {
  goldenCross: 2, // 金叉 +2 / 死叉 -2
  trend: 2, // 多头 +2 / 空头 -2
  trendScope: 1, // 趋势扩大 +1 / 缩小 -1
  newHighLow: 1, // 创新高 +1 / 新低 -1
  highLow: 1, // 突破高点 +1 / 破位低点 -1
} as const;

/** K线单根（与 stockKline.service 返回对齐） */
type KlineBar = { date: string; open: number; close: number; high: number; low: number; volume: number; amount: number };

/** 板块38指标 + 各评分项 + 总分 */
export type Ma38Indicators = {
  /** 最新收盘价 */
  close: number | null;
  /** 当日 MA3 */
  ma3: number | null;
  /** 当日 MA8 */
  ma8: number | null;
  /** (ma3-ma8)/ma8*100 */
  diffPct: number | null;
  /** 前一交易日 MA3 / MA8 / diffPct */
  prevMa3: number | null;
  prevMa8: number | null;
  prevDiffPct: number | null;
  /** 近20日收盘高/低点（含当日） */
  high20: number | null;
  low20: number | null;
  /** 上一交易日的近20日高/低点（不含当日），用于突破/破位判定 */
  prevHigh20: number | null;
  prevLow20: number | null;
  /** 指标对应交易日 */
  tradeDate: string | null;
  /** 是否数据完整（MA3/MA8 有效）可判分 */
  ok: boolean;
  /** 各评分项与总分；数据不足时为 null */
  scores: {
    goldenCross: number;
    trend: number;
    trendScope: number;
    newHighLow: number;
    highLow: number;
    total: number;
  } | null;
};

/** 妙想返回的板块日涨跌幅序列（旧→新） */
interface MxBoardSeries {
  pcts: number[];
  dates: string[];
}

/** 板块38指标返回单条（getAllIndicators / getStoredIndicators / computingPromise 共用形状） */
type Ma38SectorResult = {
  conceptId: number;
  name: string;
  boardCode: string | null;
  stockCount: number;
  indicators: Ma38Indicators | null;
  owned: boolean;
  /** 数据状态：'ok'=评分成功；'no_data'=取不到K线(或K线不足)无法评分，前端归入「可手动重试」区 */
  dataStatus: 'ok' | 'no_data';
};

/** 当日内存缓存（避免一次复盘内反复拉K线） */
let indicatorCache: { key: string; data: Array<{
  conceptId: number;
  name: string;
  boardCode: string | null;
  stockCount: number;
  indicators: Ma38Indicators | null;
}> } | null = null;

/**
 * 全量重算单飞标记（核心加固）：
 * key = `u${userId}|${targetDate||''}`，用于「创建复盘后台批次」与「页面 load 读库未命中兜底」之间去重，
 * 避免同一 userId+复盘日期出现多份满负荷全量并发拉K线（进程崩溃/反复刷新的资源风暴来源）。
 */
let computingKey: string | null = null;
let computingPromise: Promise<Ma38SectorResult[]> | null = null;

/** 妙想板块涨跌幅序列缓存（全市场公共数据，不按 userId 隔离） */
let mxBoardSeriesCache: { map: Map<string, MxBoardSeries> } | null = null;

/** 东财板块真实成分数缓存（boardCode -> total，全市场公共数据，不按 userId 隔离） */
const memberCountCache = new Map<string, number>();

/** 东财板块真实成分股代码缓存（boardCode -> string[]，全市场公共数据，不按 userId 隔离） */
const memberStocksCache = new Map<string, string[]>();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function parsePct(raw: unknown): number | null {
  try {
    const n = parseFloat(String(raw ?? '').replace(/%/g, '').replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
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

/** 归一化日期为 YYYY-MM-DD；无法解析返回空串（由调用方回退） */
function normalizeDate(raw: unknown): string {
  const s = String(raw ?? '').trim();
  let m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{8})$/);
  if (m) return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
  m = s.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (m) return `${new Date().getFullYear()}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return '';
}

export class BoardMa38ScoreService {
  /** 东财板块指数日K（secid=90.BKxxxx），失败返回 null */
  async fetchBoardKline(boardCode: string): Promise<KlineBar[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    const url =
      'https://push2.eastmoney.com/api/qt/stock/kline/get' +
      `?secid=90.${code}` +
      '&fields1=f1,f2,f3,f4,f5,f6' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
      `&klt=101&fqt=1&beg=0&end=20500101&lmt=${KLINE_LIMIT}&ut=${EASTMONEY_UT}`;
    try {
      const res = await fetch(url, {
        headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as any;
      const lines = Array.isArray(json?.data?.klines) ? json.data.klines : [];
      if (!lines.length) return null;
      // 每根: 日期,开,收,高,低,量,额,振幅
      const bars: KlineBar[] = lines.map((line: string) => {
        const p = String(line).split(',');
        const close = Number(p[2]);
        return {
          date: p[0],
          open: Number(p[1]),
          close,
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
  }

  /** 东财板块真实成分股数（clist fs=b:BKxxxx pz=1 取 total），失败返回 null
   *  多源兜底：push2 主域常被本机 WAF 拦截，依次降级 push2delay 镜像（同 clist 接口同返回），
   *  任一成功即缓存并返回；全部失败返回 null（不缓存失败，下次可重试） */
  async fetchBoardMemberCount(boardCode: string): Promise<number | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberCountCache.has(code)) return memberCountCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=1&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com']) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const total = Number(json?.data?.total);
        if (Number.isFinite(total) && total > 0) {
          memberCountCache.set(code, total);
          return total;
        }
        // 接口可达但 total 无效（如 0），继续尝试下一个源
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块 ${code} 成分数失败(${host}): ${error?.message || error}`);
      }
    }
    return null;
  }

  /** 东财板块真实成分股代码列表（clist fs=b:BKxxxx pz=200 取 diff[].f12）
   *  供「无私有成分股」的板块走腾讯日K等权合成兜底；进程级缓存，成功才缓存，失败返回 null */
  async fetchBoardMemberStocks(boardCode: string): Promise<string[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberStocksCache.has(code)) return memberStocksCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=200&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com']) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(10000),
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
  }

  /**
   * 补齐板块全市场真实成分数（concept_boards.stock_count），并返回 id -> 真实成分数的映射。
   * 仅处理带 board_code 且 stock_count 缺失(空/0)的板块，分批并发拉取并回填落库；
   * 无码或拉取失败的板块不计入映射，由调用方回退到私有成分数。best-effort：失败仅告警。
   */
  private async backfillStockCounts(
    boards: Array<{ id: number; boardCode: string | null; stockCount: number | null }>,
  ): Promise<Map<number, number>> {
    const db = getDb();
    const out = new Map<number, number>();
    for (const b of boards) {
      const n = Number(b.stockCount);
      if (Number.isFinite(n) && n > 0) out.set(Number(b.id), n);
    }
    const missing = boards.filter((b) => b.boardCode && !(Number(b.stockCount) > 0));
    if (missing.length) {
      for (const batch of chunks(missing, CONCURRENCY)) {
        await Promise.all(
          batch.map(async (b) => {
            const total = await this.fetchBoardMemberCount(b.boardCode!);
            if (total == null) return;
            out.set(Number(b.id), total);
            try {
              await db
                .update(conceptBoards)
                .set({ stockCount: total, updatedAt: new Date() })
                .where(eq(conceptBoards.id, b.id));
            } catch (error: any) {
              logger.warn(`[ma38] 回填板块 ${b.id} 成分数失败: ${error?.message || error}`);
            }
          }),
        );
      }
    }
    return out;
  }

  /** 成分股腾讯日K等权合成板块收盘序列兜底，失败返回 null
   *  优先读用户私有成分股；为空且带 boardCode 时，改拉东财真实成分股（push2delay 兜底）合成，
   *  不持久化到 concept_board_stocks（避免污染用户板块库） */
  async fetchSyntheticKline(userId: number, conceptId: number, boardCode?: string | null): Promise<KlineBar[] | null> {
    try {
      const db = getDb();
      let stocks: Array<{ stockCode: string }> = await db
        .select({ stockCode: conceptBoardStocks.stockCode })
        .from(conceptBoardStocks)
        .where(and(eq(conceptBoardStocks.userId, userId), eq(conceptBoardStocks.conceptId, conceptId)));
      if (!stocks.length && boardCode) {
        const codes = await this.fetchBoardMemberStocks(boardCode);
        if (codes?.length) stocks = codes.map((stockCode) => ({ stockCode }));
      }
      if (!stocks.length) return null;

      const perDate = new Map<string, number[]>();
      for (const s of stocks) {
        try {
          const klines = await stockKlineService.getDailyKline(s.stockCode, KLINE_LIMIT);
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
      logger.warn(`[ma38] 合成板块 ${conceptId} K线失败: ${error?.message || error}`);
      return null;
    }
  }

  /** 读取妙想 API Key（未配置时该级兜底直接跳过） */
  private getApiKey(): string {
    return String(process.env.MX_APIKEY || '').trim();
  }

  /** 妙想 claw 查询（与 hotspotFetch.service 同口径） */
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

  /** 从妙想查询结果解析 Map<板块名, 日涨跌幅序列(旧→新)> */
  private parseSeriesTables(result: any): Map<string, MxBoardSeries> {
    const out = new Map<string, MxBoardSeries>();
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
        // 妙想多新→旧，反转为旧→新以便与日期对齐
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
        if (pcts.length >= 8) out.set(name, { pcts, dates });
      }
    }
    return out;
  }

  /**
   * 妙想拉取板块近N日涨跌幅序列（分批查询 + 进程级缓存）。
   * 板块涨跌幅为全市场公共数据，不按 userId 隔离，命中缓存直接复用。
   */
  private async fetchBoardSeriesViaMx(names: string[]): Promise<Map<string, MxBoardSeries>> {
    const apiKey = this.getApiKey();
    if (!apiKey || !names.length) return new Map();
    if (mxBoardSeriesCache) return mxBoardSeriesCache.map;

    const merged = new Map<string, MxBoardSeries>();
    for (const batch of chunks(names, MX_BATCH_SIZE)) {
      const query = `${batch.join('、')}板块近${MX_BOARD_SERIES_DAYS}个交易日每日涨跌幅`;
      try {
        const result = await this.mxQuery(query, apiKey);
        const parsed = this.parseSeriesTables(result);
        for (const [name, series] of parsed) {
          if (!merged.has(name)) merged.set(name, series);
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想拉取板块涨跌幅失败: ${error?.message || error}`);
      }
      await sleep(MX_SLEEP_MS);
    }

    if (merged.size) mxBoardSeriesCache = { map: merged };
    return merged;
  }

  /** 日涨跌幅累计还原为合成收盘序列（base=100），供 38 评分相对比较 */
  private reconstructCloseFromPct(series: MxBoardSeries): KlineBar[] {
    const { pcts, dates } = series;
    const bars: KlineBar[] = [];
    let close = 100;
    for (let i = 0; i < pcts.length; i++) {
      close = close * (1 + pcts[i] / 100);
      bars.push({
        date: dates[i] || '',
        open: close,
        close,
        high: close,
        low: close,
        volume: 0,
        amount: 0,
      });
    }
    return bars;
  }

  /** 计算板块38指标 + 各评分项 */
  computeIndicators(klines: KlineBar[]): Ma38Indicators {
    const empty: Ma38Indicators = {
      close: null, ma3: null, ma8: null, diffPct: null,
      prevMa3: null, prevMa8: null, prevDiffPct: null,
      high20: null, low20: null, prevHigh20: null, prevLow20: null,
      tradeDate: null, ok: false, scores: null,
    };
    const list = Array.isArray(klines) ? klines : [];
    if (list.length < 8) return empty;

    const closes = list.map((k) => Number(k.close));
    const last = closes.length - 1;
    const { ma3, ma8 } = calcMa3Ma8(list);
    const curMa3 = Number(ma3[last]);
    const curMa8 = Number(ma8[last]);
    const prevMa3 = last - 1 >= 0 ? Number(ma3[last - 1]) : Number.NaN;
    const prevMa8 = last - 1 >= 0 ? Number(ma8[last - 1]) : Number.NaN;

    const isNum = (v: number) => Number.isFinite(v);
    const ok = isNum(curMa3) && isNum(curMa8);

    const diff = (a: number, b: number) => (isNum(a) && isNum(b) && b > 0 ? ((a - b) / b) * 100 : Number.NaN);
    const curDiff = diff(curMa3, curMa8);
    const prevDiff = last - 1 >= 0 ? diff(prevMa3, prevMa8) : Number.NaN;

    // 近20日高/低（含当日）与上一交易日20日窗口（不含当日）
    const win = closes.slice(-20);
    const prevWin = last > 0 ? closes.slice(-21, -1) : [];
    const high20 = win.length ? Math.max(...win) : Number.NaN;
    const low20 = win.length ? Math.min(...win) : Number.NaN;
    const prevHigh20 = prevWin.length ? Math.max(...prevWin) : Number.NaN;
    const prevLow20 = prevWin.length ? Math.min(...prevWin) : Number.NaN;
    const curClose = Number(closes[last]);

    let scores = null;
    if (ok) {
      const w = MA38_SCORE_WEIGHTS;
      // 金叉/死叉
      let goldenCross = 0;
      if (isNum(prevMa3) && isNum(prevMa8)) {
        if (prevMa3 <= prevMa8 && curMa3 > curMa8) goldenCross = w.goldenCross;
        else if (prevMa3 >= prevMa8 && curMa3 < curMa8) goldenCross = -w.goldenCross;
      }
      // 趋势
      const trend = curMa3 > curMa8 ? w.trend : curMa3 < curMa8 ? -w.trend : 0;
      // 趋势扩大/缩小
      let trendScope = 0;
      if (isNum(curDiff) && isNum(prevDiff) && prevDiff !== 0) {
        if (Math.abs(curDiff) > Math.abs(prevDiff)) trendScope = w.trendScope;
        else if (Math.abs(curDiff) < Math.abs(prevDiff)) trendScope = -w.trendScope;
      }
      // 创新高/新低
      let newHighLow = 0;
      if (isNum(high20) && curClose >= high20) newHighLow = w.newHighLow;
      else if (isNum(low20) && curClose <= low20) newHighLow = -w.newHighLow;
      // 突破高点/破位低点（相对上一交易日20日窗口）
      let highLow = 0;
      if (isNum(prevHigh20) && curClose > prevHigh20) highLow = w.highLow;
      else if (isNum(prevLow20) && curClose < prevLow20) highLow = -w.highLow;

      scores = { goldenCross, trend, trendScope, newHighLow, highLow, total: goldenCross + trend + trendScope + newHighLow + highLow };
    }

    return {
      close: curClose,
      ma3: isNum(curMa3) ? curMa3 : null,
      ma8: isNum(curMa8) ? curMa8 : null,
      diffPct: isNum(curDiff) ? curDiff : null,
      prevMa3: isNum(prevMa3) ? prevMa3 : null,
      prevMa8: isNum(prevMa8) ? prevMa8 : null,
      prevDiffPct: isNum(prevDiff) ? prevDiff : null,
      high20: isNum(high20) ? high20 : null,
      low20: isNum(low20) ? low20 : null,
      prevHigh20: isNum(prevHigh20) ? prevHigh20 : null,
      prevLow20: isNum(prevLow20) ? prevLow20 : null,
      tradeDate: list[last].date || null,
      ok,
      scores,
    };
  }

  /**
   * 读取该用户最近一次已落库的全部板块38评分（读库优先路径）
   * 从 sector_ma38_score 取该用户 MAX(trade_date) 的记录，重建与计算路径一致的返回结构；
   * 无任何记录时返回 null。owned 统一为 false（已合并全量展示，不再区分持仓/其他）。
   */
  private async getStoredIndicators(
    userId: number,
    realCount: Map<number, number> = new Map(),
    targetDate?: string,
  ): Promise<
    Array<{
      conceptId: number;
      name: string;
      boardCode: string | null;
      stockCount: number;
      indicators: Ma38Indicators | null;
      owned: boolean;
      dataStatus: 'ok' | 'no_data';
    }> | null
  > {
    const db = getDb();
    let maxDate: string | null | undefined;
    if (targetDate) {
      // 复盘日期口径：精确读该日快照
      maxDate = targetDate;
    } else {
      const [maxRow] = await db
        .select({ maxDate: max(sectorMa38Score.tradeDate) })
        .from(sectorMa38Score)
        .where(eq(sectorMa38Score.userId, userId));
      maxDate = maxRow?.maxDate;
    }
    if (!maxDate) return null;
    const rows = await db
      .select()
      .from(sectorMa38Score)
      .where(and(eq(sectorMa38Score.userId, userId), eq(sectorMa38Score.tradeDate, maxDate)));
    if (!rows.length) return null;

    // 成分股数量（concept_board_stocks 按 conceptId 聚合）
    const conceptIds = rows.map((r) => Number(r.conceptId));
    const countRows = conceptIds.length
      ? await db
          .select({ conceptId: conceptBoardStocks.conceptId, n: count() })
          .from(conceptBoardStocks)
          .where(
            and(eq(conceptBoardStocks.userId, userId), inArray(conceptBoardStocks.conceptId, conceptIds)),
          )
          .groupBy(conceptBoardStocks.conceptId)
      : [];
    const countMap = new Map<number, number>();
    for (const r of countRows) countMap.set(Number(r.conceptId), Number(r.n));

    // decimal 列转 number；null/非法置 null
    const num = (v: unknown): number | null => {
      if (v == null) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    return rows.map((r) => {
      const close = num(r.closePrice);
      const ma3 = num(r.ma3);
      const ma8 = num(r.ma8);
      const totalScore = num(r.totalScore);
      const s = (v: unknown): number => num(v) ?? 0;
      // no_data 占位行：总分0不可作为有效评分，读库时一律返回 indicators=null，前端归「可手动重试」
      const dataStatus = String(r.dataStatus ?? 'ok') === 'no_data' ? 'no_data' : 'ok';
      return {
        conceptId: Number(r.conceptId),
        name: String(r.conceptName ?? ''),
        boardCode: r.conceptCode ? String(r.conceptCode).toUpperCase() : null,
        stockCount: realCount.get(Number(r.conceptId)) ?? countMap.get(Number(r.conceptId)) ?? 0,
        indicators:
          dataStatus === 'no_data'
            ? null
            : {
                close,
                ma3,
                ma8,
                diffPct: num(r.diffPct),
                prevMa3: null,
                prevMa8: null,
                prevDiffPct: null,
                high20: null,
                low20: null,
                prevHigh20: null,
                prevLow20: null,
                tradeDate: r.tradeDate ?? null,
                ok: totalScore != null,
                scores: {
                  goldenCross: s(r.goldenCross),
                  trend: s(r.trend),
                  trendScope: s(r.trendScope),
                  newHighLow: s(r.newHighLow),
                  highLow: s(r.highLow),
                  total: totalScore ?? 0,
                },
              },
        owned: false,
        dataStatus,
      };
    });
  }

  /** 全部概念板块38指标（读库优先 → 全量并发计算）
   *  stockCodes：当前持仓股代码列表；带值先 backfill 补充持仓真实板块
   *  force：为 true 时强制重算（跳过读库优先，从数据源重新并发拉取并落库），供前端「手动查询」按钮使用
   *  targetDate：复盘日期（YYYY-MM-DD）。提供时按该日期精确读库/计算/落库：
   *    K线截断到 ≤ 该日期，落库 trade_date = 该日期，保证非交易日复盘也能按日期精确命中
   * 读库优先：非 force 且该（复盘）日期已落库评分覆盖全部板块（stored >= concepts 数）即直接返回，不再重算；
   * 未齐全则全量并发拉K线计算并落库，返回全量（含无评分，前端排后展示）。 */
  async getAllIndicators(
    userId: number,
    stockCodes?: string[],
    force = false,
    targetDate?: string,
    readOnly = false,
  ): Promise<Array<Ma38SectorResult>> {
    const db = getDb();
    // 只读路径（首页板块评分卡片用）：跳过 backfill 与全量计算，仅返回已落库最近一次评分，
    // 无数据返回 []。绝不触发东财/腾讯/妙想外部请求与并发重算，避免首页加载引发资源风暴崩溃。
    if (readOnly) {
      return (await this.getStoredIndicators(userId, new Map(), targetDate)) ?? [];
    }
    // 带当前持仓代码：先补充持仓股真实板块，保证板块齐全
    if (stockCodes?.length) {
      await this.backfillHeldSectors(userId, stockCodes);
    }
    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        stockCount: conceptBoards.stockCount,
      })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)));

    // 补齐板块全市场真实成分数（含存量缺失），并得到 id -> 真实成分数映射；best-effort
    const realCount = await this.backfillStockCounts(concepts);

    // 读库优先（未强制重算）：该（复盘）日期已落库评分且覆盖全部板块 → 直接返回，不重算
    if (concepts.length && !force) {
      const stored = await this.getStoredIndicators(userId, realCount, targetDate);
      if (stored && stored.length >= concepts.length) return stored;
    }

    // 未齐全 → 全量并发计算（东财优先 → 妙想 → 合成兜底）+ 落库
    const conceptIds = concepts.map((c) => c.id as number);
    const countRows = conceptIds.length
      ? await db
          .select({ conceptId: conceptBoardStocks.conceptId, n: count() })
          .from(conceptBoardStocks)
          .where(
            and(eq(conceptBoardStocks.userId, userId), inArray(conceptBoardStocks.conceptId, conceptIds)),
          )
          .groupBy(conceptBoardStocks.conceptId)
      : [];
    const countMap = new Map<number, number>();
    for (const r of countRows) countMap.set(Number(r.conceptId), Number(r.n));

    // 妙想板块涨跌幅序列（东财被风控时的主兜底）：一次拉全量概念名并进程级缓存
    const conceptNames = [...new Set(concepts.map((c) => String(c.name || '').trim()).filter(Boolean))];
    const mxSeriesMap = await this.fetchBoardSeriesViaMx(conceptNames);

    const result: Array<{
      conceptId: number;
      name: string;
      boardCode: string | null;
      stockCount: number;
      indicators: Ma38Indicators | null;
    }> = [];
    const saveItems: Array<{
      conceptId: number;
      conceptName: string;
      conceptCode?: string | null;
      totalScore: number;
      goldenCross?: number | null;
      trend?: number | null;
      trendScope?: number | null;
      newHighLow?: number | null;
      highLow?: number | null;
      closePrice?: number | null;
      ma3?: number | null;
      ma8?: number | null;
      diffPct?: number | null;
      klineJson?: string | null;
    }> = [];
    // 三源均取不到K线（或合成K线不足）的板块：单独收集，作为 no_data 占位落库，
    // 保证读库优先可覆盖全板块，避免因少数板块取不到数据而每次进入都全量重算
    const noDataItems: Array<{ conceptId: number; conceptName: string; conceptCode?: string | null }> = [];
    let tradeDate: string | null = null;

    // 分批并发：每批 CONCURRENCY 个板块并行拉K线，Promise.all 保持每批内输入顺序
    for (const batch of chunks(concepts, CONCURRENCY)) {
      const batchRes = await Promise.all(
        batch.map(async (concept) => {
          let klines: KlineBar[] | null = null;
          if (concept.boardCode) klines = await this.fetchBoardKline(concept.boardCode);
          if (!klines) {
            const series = mxSeriesMap.get(cleanSectorName(concept.name));
            if (series) klines = this.reconstructCloseFromPct(series);
          }
          if (!klines) klines = await this.fetchSyntheticKline(userId, concept.id, concept.boardCode);
          // 复盘日期口径：只保留 ≤ 复盘日期的K线，指标与图表均截至该日
          if (klines && targetDate) klines = klines.filter((k) => String(k.date) <= targetDate);
          const indicators = klines ? this.computeIndicators(klines) : null;
          return { concept, indicators, klines };
        }),
      );
      for (const { concept, indicators, klines } of batchRes) {
        const scored = !!(indicators?.scores);
        result.push({
          conceptId: concept.id,
          name: concept.name,
          boardCode: concept.boardCode ?? null,
          // 真实成分数优先，缺失回退私有成分数
          stockCount: realCount.get(Number(concept.id)) ?? countMap.get(Number(concept.id)) ?? 0,
          // 取不到K线/评分不了的板块统一返回 null，前端据此归入「可手动重试」区，不再混入主网格
          indicators: scored ? indicators : null,
        });
        if (scored) {
          // 有评分才按 ok 落库（与前端 buildPayload 过滤口径一致），K线序列一并落库供点击板块名弹窗渲染
          if (!tradeDate && indicators!.tradeDate) tradeDate = indicators!.tradeDate;
          saveItems.push({
            conceptId: concept.id,
            conceptName: concept.name,
            conceptCode: concept.boardCode ?? null,
            totalScore: indicators!.scores!.total,
            goldenCross: indicators!.scores!.goldenCross,
            trend: indicators!.scores!.trend,
            trendScope: indicators!.scores!.trendScope,
            newHighLow: indicators!.scores!.newHighLow,
            highLow: indicators!.scores!.highLow,
            closePrice: indicators!.close,
            ma3: indicators!.ma3,
            ma8: indicators!.ma8,
            diffPct: indicators!.diffPct,
            klineJson: klines ? JSON.stringify(klines) : null,
          });
        } else {
          // 无评分 → 记 no_data 占位（不写入 ok 快照）
          noDataItems.push({
            conceptId: concept.id,
            conceptName: concept.name,
            conceptCode: concept.boardCode ?? null,
          });
        }
      }
    }

    // 直接落库（best-effort：失败仅告警，不阻塞返回指标）
    // 落库日期优先用复盘日期，保证「按复盘日期」可精确命中（含非交易日复盘）
    const saveDay = targetDate ?? tradeDate;
    if (saveDay && saveItems.length) {
      try {
        await this.saveScores(userId, saveDay, saveItems);
      } catch (error: any) {
        logger.warn(`[ma38] 板块评分直接落库失败: ${error?.message || error}`);
      }
    }
    // no_data 占位落库：让读库优先能覆盖全板块（归并到同一 saveDay）
    if (saveDay && noDataItems.length) {
      try {
        await this.saveNoData(userId, saveDay, noDataItems);
      } catch (error: any) {
        logger.warn(`[ma38] 板块no_data占位落库失败: ${error?.message || error}`);
      }
    }

    indicatorCache = {
      key: `u${userId}`,
      data: result.map((r) => ({ ...r, owned: false })),
    };
    return result.map((r) => ({
      ...r,
      owned: false,
      // 与返回主体的 indicators 一致：由上面 result 已决定，这里补 dataStatus 字段
      dataStatus: r.indicators ? 'ok' : 'no_data',
    }));
  }

  /**
   * 补充落库（best-effort）：把当前持仓股的真实「行业/题材」板块写入 concept_boards，
   * 并同步写入该股成分股 concept_board_stocks（使 owned 的代码交集也能命中）。
   * 仅处理带 BK code、且非风格/指数/地域负向命中、且库中不存在的板块；失败仅告警不抛出。
   */
  private async backfillHeldSectors(userId: number, stockCodes: string[]): Promise<void> {
    const codes = (stockCodes || []).filter((c) => c && /^\d{6}$/.test(String(c).trim()));
    if (!codes.length) return;
    const db = getDb();
    try {
      // 现有板块映射（按 board_code / 名称去空）
      const existing = await db
        .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
        .from(conceptBoards)
        .where(and(eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)));
      const byCode = new Map<string, number>();
      const byName = new Map<string, number>();
      for (const b of existing) {
        if (b.boardCode) byCode.set(String(b.boardCode).trim().toUpperCase(), Number(b.id));
        byName.set(String(b.name).trim(), Number(b.id));
      }

      // 持仓股名称（stock_pool），缺失回退代码
      const sd = getDb();
      const nameRows = await sd
        .select({ stockCode: stockPool.stockCode, stockName: stockPool.stockName })
        .from(stockPool)
        .where(and(eq(stockPool.userId, userId), inArray(stockPool.stockCode, codes)));
      const nameMap = new Map<string, string>();
      for (const r of nameRows) nameMap.set(String(r.stockCode), String(r.stockName).trim());
      const stockNameFor = (code: string) => nameMap.get(code) || code;

      for (const code of codes) {
        let sectors: Array<{ code: string | null; name: string }> = [];
        try {
          sectors = await stockSectorService.fetchSectors(code);
        } catch (e: any) {
          logger.warn(`[ma38] 补充挂库拉取 ${code} 板块失败: ${e?.message || e}`);
          continue;
        }
        for (const sec of sectors) {
          const sectorCode = sec.code ? String(sec.code).trim().toUpperCase() : '';
          const sectorName = String(sec.name).trim();
          if (!sectorCode || !sectorName) continue;
          // 命中负向（风格/指数/地域）或库中已存在（按 code/名称）则跳过
          if (EXCLUDED_SECTOR_KEYWORDS.some((k) => sectorName.includes(k))) continue;
          if (byCode.has(sectorCode) || byName.has(sectorName)) continue;
          // 建板块 + 写成分股
          const [inserted] = await db.insert(conceptBoards).values({
            uuid: generateUuid(),
            userId,
            name: sectorName,
            boardCode: sectorCode,
          });
          const newId = Number(inserted.insertId);
          await db.insert(conceptBoardStocks).values({
            uuid: generateUuid(),
            conceptId: newId,
            userId,
            stockCode: code,
            stockName: stockNameFor(code),
          });
          byCode.set(sectorCode, newId);
          byName.set(sectorName, newId);
        }
      }
    } catch (error: any) {
      logger.warn(`[ma38] 持仓股真实板块补充挂库失败(不阻断): ${error?.message || error}`);
    }
  }

  /** 按 tradeDate 幂等 upsert 各板块评分 */
  async saveScores(userId: number, tradeDate: string, items: Array<{
    conceptId: number;
    conceptName: string;
    conceptCode?: string | null;
    totalScore: number;
    goldenCross?: number;
    trend?: number;
    trendScope?: number;
    newHighLow?: number;
    highLow?: number;
    closePrice?: number | null;
    ma3?: number | null;
    ma8?: number | null;
    diffPct?: number | null;
    klineJson?: string | null;
  }>): Promise<number> {
    if (!items.length) return 0;
    const day = String(tradeDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('tradeDate 无效');
    const db = getDb();
    let written = 0;
    for (const item of items) {
      const conceptId = Number(item.conceptId);
      const totalScore = Number(item.totalScore);
      if (!Number.isInteger(conceptId) || !Number.isFinite(totalScore)) continue;
      const numOrNull = (v: number | null | undefined) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v).toFixed(4));
      await db
        .insert(sectorMa38Score)
        .values({
          uuid: generateUuid(),
          userId,
          conceptId,
          conceptName: String(item.conceptName || '').slice(0, 64),
          conceptCode: item.conceptCode?.toUpperCase() || null,
          tradeDate: day,
          totalScore: totalScore.toFixed(4),
          goldenCross: numOrNull(item.goldenCross),
          trend: numOrNull(item.trend),
          trendScope: numOrNull(item.trendScope),
          newHighLow: numOrNull(item.newHighLow),
          highLow: numOrNull(item.highLow),
          closePrice: numOrNull(item.closePrice),
          ma3: numOrNull(item.ma3),
          ma8: numOrNull(item.ma8),
          diffPct: numOrNull(item.diffPct),
          klineJson: item.klineJson ?? null,
          dataStatus: 'ok',
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            conceptName: String(item.conceptName || '').slice(0, 64),
            conceptCode: item.conceptCode?.toUpperCase() || null,
            totalScore: totalScore.toFixed(4),
            goldenCross: numOrNull(item.goldenCross),
            trend: numOrNull(item.trend),
            trendScope: numOrNull(item.trendScope),
            newHighLow: numOrNull(item.newHighLow),
            highLow: numOrNull(item.highLow),
            closePrice: numOrNull(item.closePrice),
            ma3: numOrNull(item.ma3),
            ma8: numOrNull(item.ma8),
            diffPct: numOrNull(item.diffPct),
            // 仅当调用方显式携带K线时才更新该列：前端复盘落库不带 klineJson，
            // 若固定写 null 会把全量计算路径已落库的K线覆盖为空
            ...(item.klineJson != null ? { klineJson: item.klineJson } : {}),
            // 重试命中后由 no_data 恢复为 ok，避免陈旧状态
            dataStatus: 'ok',
            updatedAt: new Date(),
          } as any,
        });
      written += 1;
    }
    logger.info(`[ma38] userId=${userId} tradeDate=${day} 板块评分落库 ${written} 条`);
    return written;
  }

  /** no_data 占位落库：三源均取不到K线的板块也写一条（总分0、data_status='no_data'），
   *  使读库优先可覆盖全板块，避免因少数板块取不到数据而每次进入都全量重算。upsert 幂等。
   *  该板块当天由「无数据 → 有数据」时，会走 saveScores 把 data_status 覆盖回 'ok'。 */
  private async saveNoData(
    userId: number,
    tradeDate: string,
    items: Array<{ conceptId: number; conceptName: string; conceptCode?: string | null }>,
  ): Promise<number> {
    if (!items.length) return 0;
    const day = String(tradeDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return 0;
    const db = getDb();
    let written = 0;
    for (const item of items) {
      const conceptId = Number(item.conceptId);
      if (!Number.isInteger(conceptId)) continue;
      await db
        .insert(sectorMa38Score)
        .values({
          uuid: generateUuid(),
          userId,
          conceptId,
          conceptName: String(item.conceptName || '').slice(0, 64),
          conceptCode: item.conceptCode?.toUpperCase() || null,
          tradeDate: day,
          totalScore: '0.0000',
          goldenCross: null,
          trend: null,
          trendScope: null,
          newHighLow: null,
          highLow: null,
          closePrice: null,
          ma3: null,
          ma8: null,
          diffPct: null,
          klineJson: null,
          dataStatus: 'no_data',
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            conceptName: String(item.conceptName || '').slice(0, 64),
            conceptCode: item.conceptCode?.toUpperCase() || null,
            totalScore: '0.0000',
            goldenCross: null,
            trend: null,
            trendScope: null,
            newHighLow: null,
            highLow: null,
            closePrice: null,
            ma3: null,
            ma8: null,
            diffPct: null,
            klineJson: null,
            dataStatus: 'no_data',
            updatedAt: new Date(),
          } as any,
        });
      written += 1;
    }
    logger.info(`[ma38] userId=${userId} tradeDate=${day} 板块no_data占位落库 ${written} 条`);
    return written;
  }

  /** 失效该用户的板块指标内存缓存（删除复盘恢复评分时调用；未指定或非该用户缓存则清空） */
  invalidateCache(userId?: number) {
    if (userId == null || indicatorCache?.key === `u${userId}`) {
      indicatorCache = null;
    }
  }

  /** 单/多板块手动重算（前端对「无法获取数据」板块点重试时调用）。
   *  仅对传入 conceptIds 走与全量计算相同的数据源链（东财 → 妙想 → 成分股腾讯合成），
   *  按 targetDate 截断后 computeIndicators；成功 upsert 为 ok，仍失败则维持/写回 no_data。
   *  分批并发防止单板块重触发风暴；返回这些板块的最新结构供前端就地更新。 */
  async retryScores(
    userId: number,
    conceptIdList: number[],
    targetDate?: string,
  ): Promise<Array<Ma38SectorResult>> {
    const db = getDb();
    const rawIds = (conceptIdList || [])
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!rawIds.length) return [];

    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        stockCount: conceptBoards.stockCount,
      })
      .from(conceptBoards)
      .where(
        and(
          eq(conceptBoards.userId, userId),
          isNull(conceptBoards.deletedAt),
          inArray(conceptBoards.id, rawIds),
        ),
      );

    // 私有成分数（与 getAllIndicators 同一口径，作为 stockCount 兜底）
    const countRows = concepts.length
      ? await db
          .select({ conceptId: conceptBoardStocks.conceptId, n: count() })
          .from(conceptBoardStocks)
          .where(
            and(eq(conceptBoardStocks.userId, userId), inArray(conceptBoardStocks.conceptId, concepts.map((c) => Number(c.id)))),
          )
          .groupBy(conceptBoardStocks.conceptId)
      : [];
    const countMap = new Map<number, number>();
    for (const r of countRows) countMap.set(Number(r.conceptId), Number(r.n));

    // 妙想涨跌幅序列（批量兜底）
    const conceptNames = [...new Set(concepts.map((c) => String(c.name || '').trim()).filter(Boolean))];
    const mxSeriesMap = await this.fetchBoardSeriesViaMx(conceptNames);

    const result: Array<Ma38SectorResult> = [];
    const okItems: Array<{
      conceptId: number;
      conceptName: string;
      conceptCode?: string | null;
      totalScore: number;
      goldenCross?: number | null;
      trend?: number | null;
      trendScope?: number | null;
      newHighLow?: number | null;
      highLow?: number | null;
      closePrice?: number | null;
      ma3?: number | null;
      ma8?: number | null;
      diffPct?: number | null;
      klineJson?: string | null;
    }> = [];
    const noDataItems: Array<{ conceptId: number; conceptName: string; conceptCode?: string | null }> = [];
    let tradeDate: string | null = null;

    for (const batch of chunks(concepts, CONCURRENCY)) {
      const batchRes = await Promise.all(
        batch.map(async (concept) => {
          let klines: KlineBar[] | null = null;
          if (concept.boardCode) klines = await this.fetchBoardKline(concept.boardCode);
          if (!klines) {
            const series = mxSeriesMap.get(cleanSectorName(concept.name));
            if (series) klines = this.reconstructCloseFromPct(series);
          }
          if (!klines) klines = await this.fetchSyntheticKline(userId, concept.id, concept.boardCode);
          if (klines && targetDate) klines = klines.filter((k) => String(k.date) <= targetDate);
          const indicators = klines ? this.computeIndicators(klines) : null;
          return { concept, indicators, klines };
        }),
      );
      for (const { concept, indicators, klines } of batchRes) {
        const scored = !!(indicators?.scores);
        result.push({
          conceptId: concept.id,
          name: concept.name,
          boardCode: concept.boardCode ?? null,
          stockCount: countMap.get(Number(concept.id)) ?? 0,
          indicators: scored ? indicators : null,
          owned: false,
          dataStatus: scored ? 'ok' : 'no_data',
        });
        if (scored) {
          if (!tradeDate && indicators!.tradeDate) tradeDate = indicators!.tradeDate;
          okItems.push({
            conceptId: concept.id,
            conceptName: concept.name,
            conceptCode: concept.boardCode ?? null,
            totalScore: indicators!.scores!.total,
            goldenCross: indicators!.scores!.goldenCross,
            trend: indicators!.scores!.trend,
            trendScope: indicators!.scores!.trendScope,
            newHighLow: indicators!.scores!.newHighLow,
            highLow: indicators!.scores!.highLow,
            closePrice: indicators!.close,
            ma3: indicators!.ma3,
            ma8: indicators!.ma8,
            diffPct: indicators!.diffPct,
            klineJson: klines ? JSON.stringify(klines) : null,
          });
        } else {
          noDataItems.push({
            conceptId: concept.id,
            conceptName: concept.name,
            conceptCode: concept.boardCode ?? null,
          });
        }
      }
    }

    const saveDay = targetDate ?? tradeDate;
    if (saveDay) {
      if (okItems.length) {
        try {
          await this.saveScores(userId, saveDay, okItems);
        } catch (error: any) {
          logger.warn(`[ma38] 重试板块评分落库失败: ${error?.message || error}`);
        }
      }
      if (noDataItems.length) {
        try {
          await this.saveNoData(userId, saveDay, noDataItems);
        } catch (error: any) {
          logger.warn(`[ma38] 重试板块no_data落库失败: ${error?.message || error}`);
        }
      }
    }

    // 就地更新该用户的读取缓存，避免重试后仍命中旧值
    if (indicatorCache?.key === `u${userId}`) {
      const map = new Map(indicatorCache.data.map((it) => [it.conceptId, it]));
      for (const it of result) map.set(it.conceptId, it);
      indicatorCache = { key: `u${userId}`, data: Array.from(map.values()) };
    }

    return result;
  }

  /** 获取各概念板块最近一条评分（供板块列表综合排序 LEFT JOIN，取当日最新） */
  async getLatestByConceptIds(userId: number): Promise<Map<number, {
    totalScore: number;
    goldenCross: number | null;
    trend: number | null;
    trendScope: number | null;
    newHighLow: number | null;
    highLow: number | null;
    tradeDate: string | null;
  }>> {
    const db = getDb();
    // 每个板块取 trade_date 最大的记录（当日数据最新）
    const sub = db
      .select({
        conceptId: sectorMa38Score.conceptId,
        maxDate: max(sectorMa38Score.tradeDate).as('maxDate'),
      })
      .from(sectorMa38Score)
      .where(eq(sectorMa38Score.userId, userId))
      .groupBy(sectorMa38Score.conceptId)
      .as('latest');

    const rows = await db
      .select()
      .from(sectorMa38Score)
      .innerJoin(
        sub,
        and(
          eq(sectorMa38Score.conceptId, sub.conceptId),
          eq(sectorMa38Score.tradeDate, sub.maxDate),
          eq(sectorMa38Score.userId, userId),
        ),
      );
    const map = new Map<number, any>();
    for (const r of rows) {
      map.set(r.sector_ma38_score.conceptId, {
        totalScore: Number(r.sector_ma38_score.totalScore),
        goldenCross: r.sector_ma38_score.goldenCross == null ? null : Number(r.sector_ma38_score.goldenCross),
        trend: r.sector_ma38_score.trend == null ? null : Number(r.sector_ma38_score.trend),
        trendScope: r.sector_ma38_score.trendScope == null ? null : Number(r.sector_ma38_score.trendScope),
        newHighLow: r.sector_ma38_score.newHighLow == null ? null : Number(r.sector_ma38_score.newHighLow),
        highLow: r.sector_ma38_score.highLow == null ? null : Number(r.sector_ma38_score.highLow),
        tradeDate: r.sector_ma38_score.tradeDate ?? null,
      });
    }
    return map;
  }

  /** 读取某板块已落库的K线序列（点击板块名弹窗渲染K线+MA3/MA8）
   *  targetDate：复盘日期（YYYY-MM-DD），提供时取 ≤ 该日期的最新一条；
   *  恒跳过 kline_json 为空的记录（被前端落库覆盖写空的历史数据），保证能取到图 */
  async getStoredKline(userId: number, conceptId: number, targetDate?: string): Promise<{
    conceptId: number;
    conceptName: string;
    boardCode: string | null;
    tradeDate: string | null;
    klines: KlineBar[] | null;
  } | null> {
    const db = getDb();
    const conds = [
      eq(sectorMa38Score.userId, userId),
      eq(sectorMa38Score.conceptId, conceptId),
      // 跳过被覆盖写空的记录，避免命中 kline_json 为 NULL 的那条导致弹窗空态
      isNotNull(sectorMa38Score.klineJson),
    ];
    // 复盘日期口径：只取 ≤ 该日期的记录
    if (targetDate) conds.push(lte(sectorMa38Score.tradeDate, targetDate));
    const rows = await db
      .select()
      .from(sectorMa38Score)
      .where(and(...conds))
      .orderBy(desc(sectorMa38Score.tradeDate))
      .limit(1);
    if (!rows.length) return null;
    const r = rows[0];
    const raw = r.klineJson as unknown;
    const klines: KlineBar[] | null = raw == null ? null : (typeof raw === 'string' ? JSON.parse(raw) : (raw as KlineBar[]));
    return {
      conceptId,
      conceptName: r.conceptName,
      boardCode: r.conceptCode ?? null,
      tradeDate: r.tradeDate ?? null,
      klines,
    };
  }
}

export const boardMa38ScoreService = new BoardMa38ScoreService();