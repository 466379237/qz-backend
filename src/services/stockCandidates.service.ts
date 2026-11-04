import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool, watchlist, doTWatchStocks } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';

/**
 * 股票名称候选服务（聊天上下文识别与做T 聊天解析共用）
 *
 * 为什么独立成服务：两处都要做「文本里的名字 → 代码」解析，名单来源
 * （持仓 / 自选 / 做T 监听）与缓存口径必须一致；且绝不把名单当兜底注入来源，
 * 只用于「文本确实提到了」的匹配。
 */

/** 名称候选项 */
export interface StockCandidate {
  code: string;
  name: string;
}

/** 名单缓存：60 秒 TTL（连续提问不重复扫库），单用户上限 200 条 */
interface CandidatesCache {
  items: StockCandidate[];
  ts: number;
}

const CANDIDATES_TTL = 60 * 1000;
const CANDIDATES_LIMIT = 200;
/** 名称搜索外呼缓存：10 分钟 TTL */
const NAME_SEARCH_TTL = 10 * 60 * 1000;

export class StockCandidatesService {
  private cache = new Map<number, CandidatesCache>();
  private searchCache = new Map<string, { items: StockCandidate[]; ts: number }>();

  /**
   * 用户名单候选：持仓 + 自选 + 做T 监听名单（按代码去重、限上限）
   * 只用于「文本里出现的名字 → 代码」匹配。
   */
  async listForUser(userId: number): Promise<StockCandidate[]> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.ts < CANDIDATES_TTL) return hit.items;

    const items: StockCandidate[] = [];
    const seen = new Set<string>();
    const push = (code: string | null | undefined, name: string | null | undefined) => {
      if (!code || !name || seen.has(code) || items.length >= CANDIDATES_LIMIT) return;
      seen.add(code);
      items.push({ code, name });
    };
    try {
      const db = getDb();
      const holdings = await db
        .select({ code: stockPool.stockCode, name: stockPool.stockName })
        .from(stockPool)
        .where(and(eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));
      for (const r of holdings) push(r.code, r.name);
      const watches = await db
        .select({ code: watchlist.stockCode, name: watchlist.stockName })
        .from(watchlist)
        .where(and(eq(watchlist.userId, userId), isNull(watchlist.deletedAt)));
      for (const r of watches) push(r.code, r.name);
      const dotWatches = await db
        .select({ code: doTWatchStocks.stockCode, name: doTWatchStocks.stockName })
        .from(doTWatchStocks)
        .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)));
      for (const r of dotWatches) push(r.code, r.name);
    } catch (e: any) {
      logger.warn(`标的候选名单读取失败: ${e?.message || e}`);
    }
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(userId, { items, ts: Date.now() });
    return items;
  }

  /**
   * 在名单候选里按名称匹配：全名相等 / 候选名包含名称块（如「闻泰」⊂「闻泰科技」）。
   * 返回全部命中（可能多只，由调用方决定歧义处理）。
   */
  matchByName(items: StockCandidate[], chunks: string[]): StockCandidate[] {
    const matched: StockCandidate[] = [];
    for (const cand of items) {
      if (!cand.name) continue;
      const hit = chunks.some((chunk) => {
        if (!chunk) return false;
        return chunk === cand.name || cand.name.includes(chunk) || (chunk.length >= 3 && chunk.includes(cand.name));
      });
      if (hit && !matched.some((m) => m.code === cand.code)) matched.push(cand);
    }
    return matched;
  }

  /** 带缓存的名称搜索（外呼新浪 suggest，10 分钟 TTL）：唯一命中 / 多候选原样返回 */
  async searchByName(chunk: string): Promise<StockCandidate[]> {
    const key = String(chunk || '').trim();
    if (!key) return [];
    const hit = this.searchCache.get(key);
    if (hit && Date.now() - hit.ts < NAME_SEARCH_TTL) return hit.items;
    let items: StockCandidate[] = [];
    try {
      items = await stockLookupService.search(key, 6);
    } catch (e: any) {
      logger.warn(`标的名称搜索「${key}」失败: ${e?.message || e}`);
    }
    if (this.searchCache.size > 200) this.searchCache.clear();
    this.searchCache.set(key, { items, ts: Date.now() });
    return items;
  }

  /** 清空指定用户名单缓存（名单变更后可调用；不传则全清） */
  invalidate(userId?: number) {
    if (userId === undefined) this.cache.clear();
    else this.cache.delete(userId);
  }
}

export const stockCandidatesService = new StockCandidatesService();
