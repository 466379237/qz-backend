import { eq } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPrices, stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';

/**
 * 妙想资讯搜索专用接口（与 mx-search skill 对齐）
 * 区别于通用 `/query` 表数据接口，该接口专门返回资讯/公告/研报列表
 */
const MX_NEWS_SEARCH_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/news-search';

/** 单条近3天公告 / 重要资讯 返回结构 */
export interface StockRecentNewsItem {
  /** 标题 */
  title: string;
  /** 发布日期 YYYY-MM-DD */
  date: string;
  /** 类型：NOTICE=正式公告 / NEWS=新闻 / RESEARCH=研报 / INV_NEWS=财经资讯 / OTHER=其他 */
  type: 'NOTICE' | 'NEWS' | 'RESEARCH' | 'INV_NEWS' | 'OTHER';
  /** 摘要 / 正文前几段（控制长度避免过大） */
  summary: string;
  /** 机构名称，研报类型时有值 */
  institution?: string | null;
  /** 研报评级，研报类型时有值 */
  rating?: string | null;
  /** 原始链接/来源，取不到为空字符串 */
  sourceUrl?: string | null;
}

/** 近3天公告 / 重要资讯 返回结构 */
export interface StockRecentNewsResult {
  stockCode: string;
  stockName: string;
  /** 查询语句（用于调试） */
  query: string;
  /** 妙想接口请求耗时 ms */
  costMs: number;
  /** 有效条目数 */
  total: number;
  items: StockRecentNewsItem[];
}

/** 妙想 /news-search 返回的单条资讯原始结构 */
interface MxNewsItem {
  title?: string;
  content?: string;
  date?: string;
  insName?: string;
  informationType?: 'REPORT' | 'NEWS' | 'ANNOUNCEMENT' | string;
  rating?: string;
  entityFullName?: string;
  sourceUrl?: string;
  url?: string;
  [key: string]: unknown;
}

/** 返回近 N 天（含今天）的日期字符串集合，用于过滤条目 */
function recentDateStrings(days: number): Set<string> {
  const out = new Set<string>();
  const today = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  for (let i = 0; i < days; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    out.add(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return out;
}

/** 解析日期：从 "2026-08-22 08:30:00" / "2026/08/22" 等中取 YYYY-MM-DD */
function normalizeDate(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // 先匹配完整 YYYY-MM-DD
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
  }
  // 再匹配 YYYY/MM/DD
  m = s.match(/(\d{4})[\/年](\d{1,2})[\/月](\d{1,2})/);
  if (m) {
    return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
  }
  return null;
}

/** 将妙想 informationType -> 前端展示类型（与前端 newsTypeLabel / newsTypeTagType 对齐） */
function normalizeInfoType(
  rawType: unknown,
  title: string,
): StockRecentNewsItem['type'] {
  const t = String(rawType ?? '').trim().toUpperCase();
  // 精确映射妙想原生枚举
  if (t === 'ANNOUNCEMENT' || t === 'NOTICE') return 'NOTICE';
  if (t === 'REPORT' || t === 'RESEARCH') return 'RESEARCH';
  if (t === 'NEWS') return 'NEWS';
  if (t.includes('INVEST')) return 'INV_NEWS';
  // 基于标题兜底推断
  if (/公告/.test(title)) return 'NOTICE';
  if (/研报|评级|机构.*(推荐|点评|买入|增持|减持|卖出|中性)/.test(title)) return 'RESEARCH';
  if (/财经|证券时报|中国证券报|券商/.test(title)) return 'INV_NEWS';
  if (t) return 'INV_NEWS';
  return 'OTHER';
}

export class StockNewsService {
  private getApiKey(): string {
    return String(process.env.MX_APIKEY || '').trim();
  }

  /** 按 6 位股票代码从本地库查股票名称（先 stock_prices，再 stock_pool） */
  private async findStockNameByCode(code: string): Promise<string | null> {
    const db = getDb();
    try {
      const priceRows = await db
        .select({ name: stockPrices.stockName })
        .from(stockPrices)
        .where(eq(stockPrices.stockCode, code))
        .limit(1);
      if (priceRows.length && priceRows[0].name) return priceRows[0].name;
    } catch (e: any) {
      logger.warn(`stockNews stockPrices 查询失败 code=${code}: ${e?.message || e}`);
    }
    try {
      const poolRows = await db
        .select({ name: stockPool.stockName })
        .from(stockPool)
        .where(eq(stockPool.stockCode, code))
        .limit(1);
      if (poolRows.length && poolRows[0].name) return poolRows[0].name;
    } catch (e: any) {
      logger.warn(`stockNews stockPool 查询失败 code=${code}: ${e?.message || e}`);
    }
    return null;
  }

  /** 调用妙想资讯搜索接口（/news-search 专用接口，body: { query }） */
  private async mxNewsSearch(query: string): Promise<{ data: any; costMs: number }> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('MX_APIKEY 未配置');
    const started = Date.now();
    const resp = await fetch(MX_NEWS_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) throw new Error(`妙想资讯接口 HTTP ${resp.status}`);
    const data = await resp.json();
    return { data, costMs: Date.now() - started };
  }

  /**
   * 查询某只股票近 N 天的公告和重要事件
   * @param stockCode 6 位股票代码
   * @param days 近 N 天，默认 3
   * @param stockNameHint 可选的股票名称提示，传了就跳过本地库查名
   */
  async fetchRecentNews(
    stockCode: string,
    days = 3,
    stockNameHint?: string | null,
  ): Promise<StockRecentNewsResult> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new Error('stockCode 必须为 6 位数字');
    }
    const stockName = stockNameHint || (await this.findStockNameByCode(code)) || code;

    // 查询词：锁定近3天 + 公告 + 重要事件 + 研报
    const query = `${stockName}(${code}) 近${days}天公告 重要事件 研报`;

    const started = Date.now();
    const validDates = recentDateStrings(days);
    const maxSummary = 500;
    let items: StockRecentNewsItem[] = [];

    try {
      const { data, costMs: _mxCost } = await this.mxNewsSearch(query);

      // 妙想 /news-search 返回：{ data: { data: { llmSearchResponse: { data: MxNewsItem[] } } } }
      const llm = data?.data?.data?.llmSearchResponse;
      const rawItems: MxNewsItem[] = Array.isArray(llm?.data) ? llm.data : [];

      for (const raw of rawItems) {
        const title = String(raw.title ?? '').trim();
        if (!title) continue;
        const date = normalizeDate(raw.date) ?? normalizeDate(title);
        if (!date || !validDates.has(date)) continue; // 只保留近 N 天

        const type = normalizeInfoType(raw.informationType, title);
        let summary = String(raw.content ?? '').trim();
        if (summary.length > maxSummary) summary = summary.slice(0, maxSummary) + '…';
        const institution = String(raw.insName ?? '').trim() || null;
        const rating = String(raw.rating ?? '').trim() || null;
        const sourceUrl = String(raw.sourceUrl ?? raw.url ?? '').trim() || null;

        items.push({ title, date, type, summary, institution, rating, sourceUrl });
      }

      // 按日期降序，同日按 NOTICE 优先，再 RESEARCH
      items.sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? 1 : -1;
        const rank = (t: string) =>
          t === 'NOTICE' ? 0 : t === 'RESEARCH' ? 1 : t === 'INV_NEWS' ? 2 : t === 'NEWS' ? 3 : 4;
        return rank(a.type) - rank(b.type);
      });
    } catch (error: any) {
      logger.warn(
        `stockNews 妙想资讯搜索失败 code=${code} query=${query}: ${error?.message || error}`,
      );
      // 异常时返回空列表，前端可正常渲染空态
      items = [];
    }

    return {
      stockCode: code,
      stockName,
      query,
      costMs: Date.now() - started,
      total: items.length,
      items,
    };
  }
}

export const stockNewsService = new StockNewsService();
