import { eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { stockPrices, stockPool } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import { dataDictService } from '../../../services/dataDict.service.js';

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
  /** 原文跳转链接（实测本接口字段名为 jumpUrl） */
  jumpUrl?: string;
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

/**
 * 构建「与目标股票相关」判定用的名称变体。
 * 妙想 news-search 是语义检索，会混入大盘/政策/栏目等通用资讯，
 * 需用「标题/正文文本命中」把与该股无关的条目剔除。
 */
function buildNameVariants(stockName: string): string[] {
  const raw = String(stockName || '').trim();
  if (!raw) return [];
  const set = new Set<string>();
  // 原始名，如 *ST闻泰 / 机器人PH
  set.add(raw);
  // 去交易所前缀：*ST / ST / XD / XR / DR / N / C
  const stripped = raw.replace(/^\*?(ST|XD|XR|DR|N|C)/i, '').trim();
  if (stripped && stripped !== raw) set.add(stripped);
  // ETF/基金简称常带英文后缀（机器人PH、芯片ETF）→ 追加中文主体前缀，使「机器人…ETF」类资讯算作相关
  const cjkPrefix = raw.replace(/[A-Za-z0-9]+$/, '').trim();
  if (cjkPrefix.length >= 2 && cjkPrefix !== raw) set.add(cjkPrefix);
  // 过短名称不参与匹配，避免误命中
  return [...set].filter((t) => t.length >= 2);
}

/**
 * 归一化标题用于去重：去除空白/全角空白与常见标点、统一小写。
 * 妙想语义检索会以不同 title/来源重复召回同一公告，需按「日期+归一标题」判重。
 */
function normalizeTitleForDedup(title: unknown): string {
  return String(title ?? '')
    .trim()
    .replace(/[\s，。：；、·!！?？"'“”‘’（）()\[\]【】]+/g, '')
    .toLowerCase();
}

/** 相关性判定：标题或正文命中 6 位代码，或命中任一名称变体 */
function isRelatedToStock(item: MxNewsItem, code: string, nameVariants: string[]): boolean {
  const blob = `${String(item.title ?? '')} ${String(item.content ?? '')}`;
  if (blob.includes(code)) return true;
  return nameVariants.some((t) => blob.includes(t));
}

// ===== 数据源黑白名单（data_dicts 字典驱动）=====

/** 新闻源黑名单字典 key */
const NEWS_SOURCE_BLACKLIST_KEY = 'news_source_blacklist';
/** 新闻源白名单字典 key */
const NEWS_SOURCE_WHITELIST_KEY = 'news_source_whitelist';
/** 名单缓存有效期：一键拉黑接口写入后会主动失效，其余场景最迟 60s 生效 */
const NEWS_SOURCE_CACHE_TTL_MS = 60_000;

/** 数据源规则（黑/白名单域名集合） */
interface NewsSourceRules {
  blacklist: Set<string>;
  whitelist: Set<string>;
}

let newsSourceRulesCache: { rules: NewsSourceRules; loadedAt: number } | null = null;

/**
 * 从 URL 提取裸域名：hostname 小写、去 www. 前缀
 * 解析失败返回 null（该条目不做来源过滤）
 */
export function extractDomain(url: unknown): string | null {
  const s = String(url ?? '').trim();
  if (!s) return null;
  try {
    const host = new URL(s).hostname.toLowerCase();
    const bare = host.replace(/^www\./, '');
    return bare || null;
  } catch {
    return null;
  }
}

/** 域名匹配：相等或来源域名以 `.规则域名` 结尾（子域名命中） */
export function matchesDomain(host: string, ruleDomain: string): boolean {
  if (!host || !ruleDomain) return false;
  return host === ruleDomain || host.endsWith(`.${ruleDomain}`);
}

/** 来源域名是否命中规则集合中任一域名（含子域名） */
function hitRules(rules: Set<string>, host: string): boolean {
  for (const r of rules) {
    if (matchesDomain(host, r)) return true;
  }
  return false;
}

/**
 * 加载数据源黑白名单（读两个字典 key 的启用项，60s TTL 缓存）
 * 读库异常回退空名单（不过滤），不阻断资讯查询
 */
async function loadNewsSourceRules(): Promise<NewsSourceRules> {
  if (newsSourceRulesCache && Date.now() - newsSourceRulesCache.loadedAt < NEWS_SOURCE_CACHE_TTL_MS) {
    return newsSourceRulesCache.rules;
  }
  const rules: NewsSourceRules = { blacklist: new Set(), whitelist: new Set() };
  try {
    const [blackItems, whiteItems] = (await Promise.all([
      dataDictService.getList({ dictKey: NEWS_SOURCE_BLACKLIST_KEY }),
      dataDictService.getList({ dictKey: NEWS_SOURCE_WHITELIST_KEY }),
    ])) as any[][];
    for (const it of blackItems) {
      const d = String(it.dictValue ?? '').trim().toLowerCase();
      if (d && it.enabled) rules.blacklist.add(d);
    }
    for (const it of whiteItems) {
      const d = String(it.dictValue ?? '').trim().toLowerCase();
      if (d && it.enabled) rules.whitelist.add(d);
    }
  } catch (e: any) {
    // 名单读失败按空名单处理（不过滤），下次调用自动重试
    logger.warn(`stockNews 加载数据源黑白名单失败（按空名单处理）: ${e?.message || e}`);
    return rules;
  }
  newsSourceRulesCache = { rules, loadedAt: Date.now() };
  return rules;
}

/** 失效名单缓存（一键拉黑写入后调用，保证下次查询立即生效，不等 TTL） */
export function invalidateNewsSourceRulesCache(): void {
  newsSourceRulesCache = null;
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
   * 通用资讯检索（供事件证据/历史案例等任意查询词使用）
   * 复用妙想 /news-search 通道与来源黑名单；返回归一化后的资讯条目。
   * 失败不抛异常，返回 { ok:false, error }，由调用方决定降级。
   */
  async searchNewsByQuery(params: {
    query: string;
    maxItems?: number;
    startDate?: string;
    endDate?: string;
  }): Promise<{
    ok: boolean;
    items: Array<{ title: string; date: string | null; content: string; institution: string; informationType: string; sourceUrl: string | null }>;
    error?: string;
    costMs: number;
  }> {
    const query = String(params.query || '').trim();
    const started = Date.now();
    if (!query) return { ok: false, items: [], error: 'EMPTY_QUERY', costMs: 0 };
    const apiKey = this.getApiKey();
    if (!apiKey) return { ok: false, items: [], error: 'MX_NOT_CONFIGURED', costMs: 0 };
    const maxItems = Math.min(30, Math.max(1, Number(params.maxItems ?? 10) || 10));
    try {
      const { data, costMs } = await this.mxNewsSearch(query);
      const llm = data?.data?.data?.llmSearchResponse;
      const rawItems: MxNewsItem[] = Array.isArray(llm?.data) ? llm.data : [];
      const rules = await loadNewsSourceRules();
      const seen = new Set<string>();
      const items: Array<{ title: string; date: string | null; content: string; institution: string; informationType: string; sourceUrl: string | null }> = [];
      for (const raw of rawItems) {
        const title = String(raw.title ?? '').trim();
        if (!title) continue;
        const date = normalizeDate(raw.date) ?? normalizeDate(title);
        if (params.startDate && date && date < params.startDate) continue;
        if (params.endDate && date && date > params.endDate) continue;
        const sourceUrl = String(raw.jumpUrl ?? raw.sourceUrl ?? raw.url ?? '').trim() || null;
        const domain = extractDomain(sourceUrl);
        if (domain && rules.blacklist.size > 0 && hitRules(rules.blacklist, domain)) continue;
        const dedupKey = `${date || ''}|${normalizeTitleForDedup(title)}`;
        if (!dedupKey.endsWith('|') && seen.has(dedupKey)) continue;
        if (!dedupKey.endsWith('|')) seen.add(dedupKey);
        items.push({
          title,
          date,
          content: String(raw.content ?? '').trim(),
          institution: String(raw.insName ?? '').trim(),
          informationType: String(raw.informationType ?? '').trim().toUpperCase(),
          sourceUrl,
        });
      }
      items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      return { ok: true, items: items.slice(0, maxItems), costMs };
    } catch (error: any) {
      const msg = String(error?.message || error || 'MX_ERROR');
      let errorCode = 'MX_ERROR';
      if (/HTTP\s+(\d+)/i.test(msg)) errorCode = `MX_HTTP_${msg.match(/HTTP\s+(\d+)/i)?.[1] || 'ERR'}`;
      else if (/timeout|aborted|timeout/i.test(msg)) errorCode = 'MX_TIMEOUT';
      logger.warn(`stockNews 通用资讯检索失败 query=${query.slice(0, 80)}: ${msg}`);
      return { ok: false, items: [], error: errorCode, costMs: Date.now() - started };
    }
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
    // 相关性判定用的名称变体（妙想返回体无关联证券字段，只能文本命中）
    const nameVariants = buildNameVariants(stockName);
    let items: StockRecentNewsItem[] = [];

    try {
      const { data, costMs: _mxCost } = await this.mxNewsSearch(query);

      // 妙想 /news-search 返回：{ data: { data: { llmSearchResponse: { data: MxNewsItem[] } } } }
      const llm = data?.data?.data?.llmSearchResponse;
      const rawItems: MxNewsItem[] = Array.isArray(llm?.data) ? llm.data : [];
      let droppedIrrelevant = 0;

      for (const raw of rawItems) {
        const title = String(raw.title ?? '').trim();
        if (!title) continue;
        const date = normalizeDate(raw.date) ?? normalizeDate(title);
        if (!date || !validDates.has(date)) continue; // 只保留近 N 天
        // 妙想是语义检索，会召回大盘/政策/栏目等通用资讯，需再剔除与个股无关的条目
        if (!isRelatedToStock(raw, code, nameVariants)) {
          droppedIrrelevant++;
          continue;
        }

        const type = normalizeInfoType(raw.informationType, title);
        let summary = String(raw.content ?? '').trim();
        if (summary.length > maxSummary) summary = summary.slice(0, maxSummary) + '…';
        const institution = String(raw.insName ?? '').trim() || null;
        const rating = String(raw.rating ?? '').trim() || null;
        const sourceUrl = String(raw.jumpUrl ?? raw.sourceUrl ?? raw.url ?? '').trim() || null;

        items.push({ title, date, type, summary, institution, rating, sourceUrl });
      }

      // 去重：同一公告可能被妙想以不同标题/来源重复召回，按「日期 + 归一标题」判重，保留第一条
      const seen = new Set<string>();
      const deduped: StockRecentNewsItem[] = [];
      let droppedDup = 0;
      for (const it of items) {
        const key = `${it.date}|${normalizeTitleForDedup(it.title)}`;
        // 归一标题为空（key 以 | 结尾）视为唯一、不参与判重，原样保留
        if (!key.endsWith('|')) {
          if (seen.has(key)) {
            droppedDup++;
            continue;
          }
          seen.add(key);
        }
        deduped.push(it);
      }
      items = deduped;

      // 数据源黑白名单过滤：黑名单命中剔除，白名单命中标记（参与排序加权）
      const sourceRules = await loadNewsSourceRules();
      let droppedBlacklist = 0;
      const whitelisted = new Set<StockRecentNewsItem>();
      if (sourceRules.blacklist.size > 0 || sourceRules.whitelist.size > 0) {
        const kept: StockRecentNewsItem[] = [];
        for (const it of items) {
          const domain = extractDomain(it.sourceUrl);
          if (domain) {
            if (hitRules(sourceRules.blacklist, domain)) {
              droppedBlacklist++;
              continue;
            }
            if (hitRules(sourceRules.whitelist, domain)) whitelisted.add(it);
          }
          kept.push(it);
        }
        items = kept;
      }

      logger.debug(
        `stockNews code=${code} raw=${rawItems.length} droppedIrrelevant=${droppedIrrelevant} droppedDup=${droppedDup} droppedBlacklist=${droppedBlacklist} kept=${items.length}`,
      );

      // 按日期降序，同日按 NOTICE 优先，再 RESEARCH；同类型内白名单权威来源优先
      items.sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? 1 : -1;
        const rank = (t: string) =>
          t === 'NOTICE' ? 0 : t === 'RESEARCH' ? 1 : t === 'INV_NEWS' ? 2 : t === 'NEWS' ? 3 : 4;
        const typeDiff = rank(a.type) - rank(b.type);
        if (typeDiff !== 0) return typeDiff;
        const wa = whitelisted.has(a) ? 0 : 1;
        const wb = whitelisted.has(b) ? 0 : 1;
        return wa - wb;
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

  /**
   * 一键拉黑数据源：把 sourceUrl 的域名写入 news_source_blacklist 字典
   * 已存在启用项 → duplicated；已存在停用项 → 重新启用；写入后主动失效名单缓存立即生效
   */
  async blacklistSourceDomain(
    sourceUrl: string,
    sourceName?: string | null,
  ): Promise<{ domain: string; label: string; duplicated?: boolean; reEnabled?: boolean }> {
    const domain = extractDomain(sourceUrl);
    if (!domain) {
      throw new Error('sourceUrl 无效，无法提取域名');
    }
    const label = String(sourceName ?? '').trim() || domain;

    // 查重：同 key 同域名（未软删，含停用项）
    const existing = (await dataDictService.getList({
      dictKey: NEWS_SOURCE_BLACKLIST_KEY,
    })) as any[];
    const hit = existing.find(
      (it) => String(it.dictValue ?? '').trim().toLowerCase() === domain,
    );
    if (hit) {
      if (hit.enabled) {
        return { domain, label: hit.dictLabel || label, duplicated: true };
      }
      // 已在黑名单但被停用 → 重新启用
      await dataDictService.update(hit.id, { enabled: true });
      invalidateNewsSourceRulesCache();
      logger.info(`stockNews 一键拉黑数据源（重新启用）domain=${domain}`);
      return { domain, label: hit.dictLabel || label, reEnabled: true };
    }

    await dataDictService.create({
      dictKey: NEWS_SOURCE_BLACKLIST_KEY,
      dictLabel: label,
      dictValue: domain,
      description: '资讯页一键拉黑',
    });
    invalidateNewsSourceRulesCache();
    logger.info(`stockNews 一键拉黑数据源 domain=${domain} label=${label}`);
    return { domain, label };
  }
}

export const stockNewsService = new StockNewsService();
