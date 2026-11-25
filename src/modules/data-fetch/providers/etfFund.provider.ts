/**
 * 数据获取模块 — 东财基金（ETF）基本信息与持仓适配器
 *
 * 为什么单独一个 provider：
 *   - 主动ETF识别与持仓采集是「基金维度」数据，现有 quote/kline 的证券行情链路覆盖不到；
 *   - 东财两个接口分工明确：
 *       FundMNNBasicInformation（JSON）→ 基金类型 FTYPE + 跟踪指数 INDEXCODE，用于主动/被动判定；
 *       FundArchivesDatas.aspx（HTML）   → 季报/半年报/年报「股票投资明细」，取全部披露持仓；
 *       FundMNInverstPosition（JSON）    → 前十大重仓，作为 F10 解析失败时的兜底。
 *   - 判定与解析只放这里，业务层（activeEtf.provider）不感知东财字段名。
 *
 * 数据源：eastmoney-fundmobapi（L2）/ eastmoney-fundf10（L2）
 */

import { withRetry, toErrorMessage } from '../adapters/helpers.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

const MOBILE_SOURCE = 'eastmoney-fundmobapi';
const F10_SOURCE = 'eastmoney-fundf10';
const REQUEST_TIMEOUT_MS = 8000;
/** 外部接口重试次数（额外尝试 1 次） */
const REQUEST_RETRY = 1;
const MOBILE_BASE = 'https://fundmobapi.eastmoney.com/FundMNewApi';
/** 东财移动端固定参数（缺任一都可能被网关拒绝） */
const MOBILE_QUERY = 'deviceid=1&plat=Android&product=EFund&version=6.2.8';

/** 基金基本信息（主动/被动判定所需字段） */
export interface EtfFundBasicInfo {
  code: string;
  name: string;
  /** 东财基金类型，如「指数型-股票」「货币型-普通货币」 */
  fundType: string;
  /** 跟踪指数代码；主动ETF为空 */
  indexCode: string | null;
  indexName: string | null;
  establishDate: string | null;
}

/** 单条持仓 */
export interface EtfHoldingItem {
  stockCode: string;
  stockName: string;
  /** 占基金净值比例（%） */
  weight: number;
  /** 所属行业（F10 无此列时为 null） */
  industry: string | null;
  /** 较上期变动方向：新增 / 增持 / 减持（F10 无此列时为 null） */
  changeType: string | null;
  /** 较上期权重变动（%），无则为 null */
  changePct: number | null;
}

/** 某只 ETF 的持仓快照 */
export interface EtfHoldingsResult {
  /** 持仓披露截止日 YYYY-MM-DD */
  reportDate: string;
  /** 数据源：f10=全部披露 / mobile-top10=前十大 */
  source: 'f10' | 'mobile-top10';
  holdings: EtfHoldingItem[];
}

function ok<T>(data: T, source: string, level: DataSourceLevel = 'L2'): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

/** 东财空值占位统一转 null（接口用 "--" 表示无数据） */
function emptyToNull(value: unknown): string | null {
  const text = String(value ?? '').trim();
  if (!text || text === '--' || text === '-') return null;
  return text;
}

/** 有限数值转换，非法值返回 0 */
function toNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/** 基金移动端接口对浏览器 UA 有反爬（ErrCode 61136403「网络繁忙」），用 curl 类 UA 才能正常返回 */
const MOBILE_HEADERS = { 'User-Agent': 'curl/8.4.0' };
/** F10 接口需要 Referer；UA 无强校验，沿用浏览器 UA 保证 HTML 结构稳定 */
const F10_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
};

async function fetchText(url: string, extraHeaders: Record<string, string> = {}): Promise<string> {
  const resp = await fetch(url, {
    headers: { ...extraHeaders },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.text();
}

/**
 * F10 返回 `var apidata={ content:"<div ...>" }`，其中 content 是转义过的 HTML 字符串。
 * 只取 content 片段，避免把外层的 arryear/curyear 等元信息混进解析。
 */
function extractApidataContent(text: string): string {
  const start = text.indexOf('content:"');
  if (start < 0) return '';
  const from = start + 'content:"'.length;
  const end = text.indexOf('",arryear', from) >= 0
    ? text.indexOf('",arryear', from)
    : text.indexOf('",curyear', from);
  const raw = end > from ? text.slice(from, end) : text.slice(from);
  // 反转义：\" → "，\' → '，\\ → \
  return raw.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
}

/** 从 F10 HTML 里取披露截止日（截止至：<font class='px12'>2026-09-30</font>） */
function parseReportDate(html: string): string | null {
  const match = html.match(/截止至：?\s*<font[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/font>/);
  return match ? match[1] : null;
}

/**
 * 解析 F10「股票投资明细」表格行。
 * 每行结构：序号 | 股票代码 | 股票名称 | 最新价 | 涨跌幅 | 相关资讯 | 占净值比例 | 持股数 | 持仓市值
 * 只认前三个单元格中的代码/名称与「占净值比例」的百分数，其余列跳过。
 */
function parseF10Holdings(html: string): EtfHoldingItem[] {
  const items: EtfHoldingItem[] = [];
  const seen = new Set<string>();
  const rowRegex = /<tr>([\s\S]*?)<\/tr>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const row = rowMatch[1];
    // 代码：优先 quote.eastmoney.com/unify/r/{market}.{code}，兜底纯 6 位数字单元格
    const codeMatch = row.match(/unify\/r\/\d\.(\d{6})/) || row.match(/<td>\s*(\d{6})\s*<\/td>/);
    if (!codeMatch) continue;
    const stockCode = codeMatch[1];
    if (seen.has(stockCode)) continue;
    // 名称：代码链接后的第一个 class='tol' 单元格
    const nameMatch = row.match(/class='tol'[^>]*>\s*<a[^>]*>([^<]+)<\/a>/);
    if (!nameMatch) continue;
    const stockName = nameMatch[1].trim();
    // 占净值比例：单元格内唯一带 % 的文本
    const weightMatch = row.match(/>(\d+(?:\.\d+)?)%</);
    if (!weightMatch) continue;
    seen.add(stockCode);
    items.push({
      stockCode,
      stockName,
      weight: toNumber(weightMatch[1]),
      industry: null,
      changeType: null,
      changePct: null,
    });
  }
  return items;
}

async function getBasicInfoImpl(code: string): Promise<FetchResult<EtfFundBasicInfo>> {
  try {
    const c = String(code ?? '').trim();
    if (!/^\d{6}$/.test(c)) return fail<EtfFundBasicInfo>(`无效基金代码: ${c}`);
    const data = await withRetry(async () => {
      const text = await fetchText(`${MOBILE_BASE}/FundMNNBasicInformation?FCODE=${c}&${MOBILE_QUERY}`, MOBILE_HEADERS);
      const json = JSON.parse(text) as any;
      const d = json?.Datas;
      if (!d) throw new Error(json?.ErrMsg || json?.ErrorMessage || '基金基本信息为空');
      return {
        code: String(d.FCODE || c),
        name: String(d.SHORTNAME || ''),
        fundType: String(d.FTYPE || ''),
        indexCode: emptyToNull(d.INDEXCODE),
        indexName: emptyToNull(d.INDEXNAME),
        establishDate: emptyToNull(d.ESTABDATE),
      } satisfies EtfFundBasicInfo;
    }, REQUEST_RETRY);
    return ok(data, MOBILE_SOURCE);
  } catch (e: any) {
    return fail<EtfFundBasicInfo>(`基金基本信息获取失败: ${toErrorMessage(e)}`);
  }
}

async function getTopHoldingsImpl(code: string): Promise<FetchResult<EtfHoldingsResult>> {
  try {
    const c = String(code ?? '').trim();
    if (!/^\d{6}$/.test(c)) return fail<EtfHoldingsResult>(`无效基金代码: ${c}`);
    const data = await withRetry(async () => {
      const text = await fetchText(`${MOBILE_BASE}/FundMNInverstPosition?FCODE=${c}&${MOBILE_QUERY}`, MOBILE_HEADERS);
      const json = JSON.parse(text) as any;
      const list = json?.Datas?.fundStocks;
      if (!Array.isArray(list)) throw new Error(json?.ErrMsg || json?.ErrorMessage || '持仓数据为空');
      const holdings: EtfHoldingItem[] = list
        .map((item: any) => ({
          stockCode: String(item?.GPDM || '').trim(),
          stockName: String(item?.GPJC || '').trim(),
          weight: toNumber(item?.JZBL),
          industry: emptyToNull(item?.INDEXNAME),
          changeType: emptyToNull(item?.PCTNVCHGTYPE),
          changePct: item?.PCTNVCHG === undefined || item?.PCTNVCHG === null || item?.PCTNVCHG === '--'
            ? null
            : toNumber(item?.PCTNVCHG),
        }))
        .filter((item: EtfHoldingItem) => /^\d{6}$/.test(item.stockCode));
      const reportDate = String(json?.Expansion || '').trim();
      if (!holdings.length) throw new Error('前十大持仓为空');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) throw new Error('持仓截止日缺失');
      return { reportDate, source: 'mobile-top10' as const, holdings };
    }, REQUEST_RETRY);
    return ok(data, MOBILE_SOURCE);
  } catch (e: any) {
    return fail<EtfHoldingsResult>(`前十大持仓获取失败: ${toErrorMessage(e)}`);
  }
}

async function getAllHoldingsImpl(code: string): Promise<FetchResult<EtfHoldingsResult>> {
  try {
    const c = String(code ?? '').trim();
    if (!/^\d{6}$/.test(c)) return fail<EtfHoldingsResult>(`无效基金代码: ${c}`);
    const data = await withRetry(async () => {
      const url = `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${c}&topline=1000&rt=${Date.now()}`;
      const text = await fetchText(url, { ...F10_HEADERS, Referer: `https://fundf10.eastmoney.com/ccmx_${c}.html` });
      const html = extractApidataContent(text);
      if (!html) throw new Error('F10 返回内容为空');
      const reportDate = parseReportDate(html);
      const holdings = parseF10Holdings(html);
      if (!reportDate) throw new Error('F10 未取到持仓截止日');
      if (!holdings.length) throw new Error('F10 未解析到持仓行');
      return { reportDate, source: 'f10' as const, holdings };
    }, REQUEST_RETRY);
    return ok(data, F10_SOURCE);
  } catch (e: any) {
    return fail<EtfHoldingsResult>(`全部持仓获取失败: ${toErrorMessage(e)}`);
  }
}

export const etfFundProvider = {
  /** 基金基本信息（含 FTYPE / 跟踪指数，用于主动ETF判定） */
  getBasicInfo: getBasicInfoImpl,

  /** 前十大重仓（JSON，F10 解析失败时兜底） */
  getTopHoldings: getTopHoldingsImpl,

  /** 全部披露持仓（F10 股票投资明细） */
  getAllHoldings: getAllHoldingsImpl,

  /** 持仓统一入口：F10 全部披露优先，失败自动回落前十大 */
  async getHoldings(code: string): Promise<FetchResult<EtfHoldingsResult>> {
    const all = await getAllHoldingsImpl(code);
    if (all.success && all.data) return all;
    const top = await getTopHoldingsImpl(code);
    if (top.success && top.data) return top;
    return fail<EtfHoldingsResult>(
      `持仓获取失败（全部披露: ${all.message || '未知'}；前十大: ${top.message || '未知'}）`,
    );
  },
};
