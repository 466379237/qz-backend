/**
 * 主动ETF —— 识别、持仓采集、逐期对比与汇总（个人复盘第5环节）
 *
 * 职责边界：
 *   1) 识别：股池 security_type='ETF' 的标的，用东财基金基本信息自动判定主动/被动
 *      （FTYPE 属于指数型/股票型/混合型 且 INDEXCODE 为空 → 主动ETF）；
 *   2) 采集：F10 全部披露持仓优先，失败回落前十大（etfFundProvider.getHoldings）；
 *   3) 对比：与 etf_fund_snapshots 中上一披露期快照对比，得到新增/删除（首次采集无基线）；
 *   4) 汇总：持仓占比、行业分布、跨 ETF 关联标的去重；
 *   5) 编排：startReview 懒加载工作流引擎执行 review_active_etf_v1，返回后统一落库。
 *
 * 为什么引擎用动态 import：engine → rule.handlers → reviewActiveEtf.handlers → 本文件，
 * 静态引用会形成模块环（与 data-fetch/index 的懒加载编排器同一处理方式）。
 */

import { and, asc, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { getDb } from '../../../../config/database.js';
import { etfFundSnapshots, reviewRecords, stockPool } from '../../../../db/schema.js';
import { generateUuid } from '../../../../utils/uuid.js';
import { logger } from '../../../../utils/logger.js';
import { etfFundProvider } from '../../../data-fetch/providers/etfFund.provider.js';
import type { EtfHoldingItem, EtfHoldingsResult } from '../../../data-fetch/providers/etfFund.provider.js';
import { stockPriceService } from '../../../data-fetch/providers/stockPrice.provider.js';

export type ActiveEtfType = 'ACTIVE' | 'PASSIVE' | 'UNKNOWN';

export interface EtfClassification {
  etfType: ActiveEtfType;
  fundType: string;
  indexCode: string | null;
  indexName: string | null;
  reason?: string;
}

export interface ActiveEtfTarget {
  etfCode: string;
  etfName: string;
  fundType: string;
  indexCode: string | null;
}

export interface HoldingDiffItem {
  stockCode: string;
  stockName: string;
  weight: number;
  industry: string | null;
}

export interface ActiveEtfHoldingsDiff {
  added: HoldingDiffItem[];
  removed: HoldingDiffItem[];
  keptCount: number;
}

export interface ActiveEtfWorkflowItem {
  etfCode: string;
  etfName: string;
  fundType: string;
  indexCode: string | null;
  reportDate: string;
  holdingCount: number;
  totalWeight: number;
  source: 'f10' | 'mobile-top10';
  baseline: boolean;
  ok: boolean;
  error?: string;
  holdings: EtfHoldingItem[];
  added: HoldingDiffItem[];
  removed: HoldingDiffItem[];
  keptCount: number;
}

export interface ActiveEtfStockAggregate {
  stockCode: string;
  stockName: string;
  industry: string | null;
  etfCount: number;
  etfCodes: string[];
  totalWeight: number;
  changeType: 'ADDED' | 'REMOVED' | 'KEPT';
}

export interface ActiveEtfIndustryAggregate {
  industry: string;
  weight: number;
  etfCount: number;
}

export interface ActiveEtfAggregateResult {
  summary: {
    etfCount: number;
    holdingsCount: number;
    addedCount: number;
    removedCount: number;
    totalWeight: number;
    generatedAt: string;
  };
  etfs: ActiveEtfWorkflowItem[];
  stocks: ActiveEtfStockAggregate[];
  industries: ActiveEtfIndustryAggregate[];
  failures: Array<{ etfCode: string; etfName: string; message: string }>;
}

export type ActiveEtfCheckStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';

/** 实时行情快照（读取结果时附加，不落库） */
export interface ActiveEtfQuoteItem {
  price: number;
  prevClose: number;
  /** 当日涨跌幅（%），相对昨收 */
  changePct: number;
}

export interface ActiveEtfCheckPayload {
  status: ActiveEtfCheckStatus;
  updatedAt: string;
  workflowRunId?: number;
  message?: string;
  progress?: { total: number; done: number; failed: number; message: string };
  summary?: ActiveEtfAggregateResult['summary'];
  etfs?: ActiveEtfWorkflowItem[];
  stocks?: ActiveEtfStockAggregate[];
  industries?: ActiveEtfIndustryAggregate[];
  failures?: ActiveEtfAggregateResult['failures'];
  /** 读取时附加的实时行情（code → 快照），不写库 */
  quotes?: Record<string, ActiveEtfQuoteItem>;
  quotesUpdatedAt?: string;
}

/** 分类缓存：避免 ETF 页与复盘工作流对同一代码重复打外部接口 */
const CLASSIFY_CACHE_TTL_MS = 10 * 60 * 1000;
const classifyCache = new Map<string, { at: number; value: EtfClassification }>();

/** RUNNING 超过该时长视为中断（前端可重试） */
const RUNNING_STALE_MS = 10 * 60 * 1000;

/** 行情单批代码数：控制新浪批量接口 URL 长度，单批失败不影响其它批 */
const QUOTE_CHUNK_SIZE = 60;

/** 进行中的复盘（进程内防重，避免同一复盘被并发触发两次） */
const runningReviews = new Set<number>();

function nowIso(): string {
  return new Date().toISOString();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 按东财基本信息判定主动/被动（规则集中在此，后续兜底策略只改这里） */
function classifyByBasic(fundType: string, indexCode: string | null): ActiveEtfType {
  const type = String(fundType || '').trim();
  const supported = type.startsWith('指数型') || type.startsWith('股票型') || type.startsWith('混合型');
  if (!supported) return 'UNKNOWN';
  // 有跟踪指数 → 被动；无跟踪指数 → 主动管理
  return indexCode ? 'PASSIVE' : 'ACTIVE';
}

export const activeEtfService = {
  /** 股池内全部 ETF（代码 + 名称） */
  async listPoolEtfs(userId: number): Promise<Array<{ code: string; name: string }>> {
    const db = getDb();
    const rows = await db
      .select({ stockCode: stockPool.stockCode, stockName: stockPool.stockName })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        eq(stockPool.securityType, 'ETF'),
        isNull(stockPool.deletedAt),
      ))
      .orderBy(asc(stockPool.stockCode));
    const seen = new Set<string>();
    return rows
      .filter((row) => {
        if (!row.stockCode || seen.has(row.stockCode)) return false;
        seen.add(row.stockCode);
        return true;
      })
      .map((row) => ({ code: row.stockCode, name: row.stockName }));
  },

  /** 单只 ETF 主动/被动分类（10 分钟缓存） */
  async classifyEtf(code: string): Promise<EtfClassification> {
    const key = String(code || '').trim();
    if (!/^\d{6}$/.test(key)) {
      return { etfType: 'UNKNOWN', fundType: '', indexCode: null, indexName: null, reason: '无效基金代码' };
    }
    const cached = classifyCache.get(key);
    if (cached && Date.now() - cached.at < CLASSIFY_CACHE_TTL_MS) return cached.value;

    const basic = await etfFundProvider.getBasicInfo(key);
    let value: EtfClassification;
    if (!basic.success || !basic.data) {
      value = {
        etfType: 'UNKNOWN',
        fundType: '',
        indexCode: null,
        indexName: null,
        reason: basic.message || '基金基本信息获取失败',
      };
    } else {
      const fundType = basic.data.fundType;
      const indexCode = basic.data.indexCode;
      value = {
        etfType: classifyByBasic(fundType, indexCode),
        fundType,
        indexCode,
        indexName: basic.data.indexName,
      };
    }
    classifyCache.set(key, { at: Date.now(), value });
    return value;
  },

  /** 识别股池中的主动ETF（并发 3，失败项进 skipped，不抛异常） */
  async listActiveEtfTargets(userId: number): Promise<{ targets: ActiveEtfTarget[]; skipped: Array<{ code: string; name: string; reason: string }> }> {
    const pool = await this.listPoolEtfs(userId);
    const targets: ActiveEtfTarget[] = [];
    const skipped: Array<{ code: string; name: string; reason: string }> = [];
    const CONCURRENCY = 3;

    for (let i = 0; i < pool.length; i += CONCURRENCY) {
      const chunk = pool.slice(i, i + CONCURRENCY);
      const results = await Promise.all(chunk.map(async (item) => ({ item, cls: await this.classifyEtf(item.code) })));
      for (const { item, cls } of results) {
        if (cls.etfType === 'ACTIVE') {
          targets.push({
            etfCode: item.code,
            etfName: item.name,
            fundType: cls.fundType,
            indexCode: cls.indexCode,
          });
        } else if (cls.etfType === 'UNKNOWN') {
          skipped.push({ code: item.code, name: item.name, reason: cls.reason || '无法判定基金类型' });
        }
      }
    }
    return { targets, skipped };
  },

  /** 股池 ETF 分类映射（供股池 ETF 页只读展示「ETF类型」） */
  async classifyPoolEtfs(userId: number): Promise<Array<{ stockCode: string; etfType: ActiveEtfType }>> {
    const pool = await this.listPoolEtfs(userId);
    const result: Array<{ stockCode: string; etfType: ActiveEtfType }> = [];
    const CONCURRENCY = 3;
    for (let i = 0; i < pool.length; i += CONCURRENCY) {
      const chunk = pool.slice(i, i + CONCURRENCY);
      const classified = await Promise.all(chunk.map(async (item) => ({
        stockCode: item.code,
        etfType: (await this.classifyEtf(item.code)).etfType,
      })));
      result.push(...classified);
    }
    return result;
  },

  /** 上一期快照（report_date 早于当前披露期的最新一条） */
  async getPreviousSnapshot(userId: number, etfCode: string, currentReportDate: string): Promise<EtfHoldingsResult | null> {
    const db = getDb();
    const rows = await db
      .select({ reportDate: etfFundSnapshots.reportDate, holdings: etfFundSnapshots.holdings })
      .from(etfFundSnapshots)
      .where(and(
        eq(etfFundSnapshots.userId, userId),
        eq(etfFundSnapshots.etfCode, etfCode),
        lt(etfFundSnapshots.reportDate, currentReportDate),
      ))
      .orderBy(desc(etfFundSnapshots.reportDate))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const holdings = Array.isArray(row.holdings) ? row.holdings as EtfHoldingItem[] : [];
    return { reportDate: row.reportDate, source: 'f10', holdings };
  },

  /**
   * 逐期对比：按股票代码集合求新增/删除/保留。
   * 无上一期快照时返回 baseline=true 且新增/删除为空（首次采集不做误报）。
   */
  diffHoldings(prev: EtfHoldingsResult | null, cur: EtfHoldingsResult): { diff: ActiveEtfHoldingsDiff; baseline: boolean } {
    const toItem = (h: EtfHoldingItem): HoldingDiffItem => ({
      stockCode: h.stockCode,
      stockName: h.stockName,
      weight: round2(Number(h.weight) || 0),
      industry: h.industry ?? null,
    });
    if (!prev || !prev.holdings.length) {
      return { diff: { added: [], removed: [], keptCount: cur.holdings.length }, baseline: true };
    }
    const prevMap = new Map(prev.holdings.map((h) => [h.stockCode, h]));
    const curMap = new Map(cur.holdings.map((h) => [h.stockCode, h]));
    const added: HoldingDiffItem[] = [];
    const removed: HoldingDiffItem[] = [];
    let keptCount = 0;
    for (const [code, item] of curMap) {
      if (prevMap.has(code)) keptCount += 1;
      else added.push(toItem(item));
    }
    for (const [code, item] of prevMap) {
      if (!curMap.has(code)) removed.push(toItem(item));
    }
    return { diff: { added, removed, keptCount }, baseline: false };
  },

  /** 采集单只 ETF：持仓 + 与上一期对比（失败返回 ok=false，不抛） */
  async fetchEtfResult(userId: number, target: ActiveEtfTarget): Promise<ActiveEtfWorkflowItem> {
    const base: ActiveEtfWorkflowItem = {
      etfCode: target.etfCode,
      etfName: target.etfName,
      fundType: target.fundType,
      indexCode: target.indexCode,
      reportDate: '',
      holdingCount: 0,
      totalWeight: 0,
      source: 'f10',
      baseline: false,
      ok: false,
      holdings: [],
      added: [],
      removed: [],
      keptCount: 0,
    };
    const res = await etfFundProvider.getHoldings(target.etfCode);
    if (!res.success || !res.data) {
      return { ...base, error: res.message || '持仓获取失败' };
    }
    const cur = res.data;
    // F10 持仓表没有行业列：用前十大 JSON（INDEXNAME）+ 股池已有行业补全，缺失归入「未分类」
    const missingIndustry = cur.holdings.filter((h) => !h.industry).map((h) => h.stockCode);
    if (missingIndustry.length) {
      const filled: Record<string, string> = {};
      if (cur.source === 'f10') {
        const top = await etfFundProvider.getTopHoldings(target.etfCode);
        if (top.success && top.data) {
          for (const h of top.data.holdings) {
            if (h.industry) filled[h.stockCode] = h.industry;
          }
        }
      }
      const rest = missingIndustry.filter((code) => !filled[code]);
      if (rest.length) {
        const db = getDb();
        const rows = await db
          .select({ stockCode: stockPool.stockCode, industry: stockPool.industry })
          .from(stockPool)
          .where(and(
            eq(stockPool.userId, userId),
            inArray(stockPool.stockCode, rest),
            isNull(stockPool.deletedAt),
          ));
        for (const row of rows) {
          const first = String(row.industry || '').split(',')[0].trim();
          if (first) filled[row.stockCode] = first;
        }
      }
      cur.holdings = cur.holdings.map((h) => (
        h.industry ? h : { ...h, industry: filled[h.stockCode] || null }
      ));
    }
    const prev = await this.getPreviousSnapshot(userId, target.etfCode, cur.reportDate);
    const { diff, baseline } = this.diffHoldings(prev, cur);
    return {
      ...base,
      reportDate: cur.reportDate,
      holdingCount: cur.holdings.length,
      totalWeight: round2(cur.holdings.reduce((sum, h) => sum + (Number(h.weight) || 0), 0)),
      source: cur.source,
      baseline,
      ok: true,
      holdings: cur.holdings.map((h) => ({
        ...h,
        weight: round2(Number(h.weight) || 0),
        changePct: h.changePct === null ? null : round2(Number(h.changePct) || 0),
      })),
      added: diff.added,
      removed: diff.removed,
      keptCount: diff.keptCount,
    };
  },

  /** 汇总：持仓占比、行业分布、跨 ETF 关联标的去重 */
  computeAggregates(etfResults: ActiveEtfWorkflowItem[]): ActiveEtfAggregateResult {
    const okEtfs = etfResults.filter((item) => item && item.ok !== false);
    const failures = etfResults
      .filter((item) => item && item.ok === false)
      .map((item) => ({ etfCode: item.etfCode, etfName: item.etfName, message: item.error || '采集失败' }));

    const stockMap = new Map<string, ActiveEtfStockAggregate & { removedOnly: boolean }>();
    const industryMap = new Map<string, { weight: number; etfCodes: Set<string> }>();
    let totalWeight = 0;
    let addedCount = 0;
    let removedCount = 0;

    for (const etf of okEtfs) {
      totalWeight += Number(etf.totalWeight) || 0;
      addedCount += etf.added.length;
      removedCount += etf.removed.length;
      const addedSet = new Set(etf.added.map((h) => h.stockCode));

      for (const holding of etf.holdings) {
        const weight = Number(holding.weight) || 0;
        const existing = stockMap.get(holding.stockCode);
        if (existing) {
          existing.etfCount += 1;
          if (!existing.etfCodes.includes(etf.etfCode)) existing.etfCodes.push(etf.etfCode);
          existing.totalWeight = round2(existing.totalWeight + weight);
          if (!existing.industry && holding.industry) existing.industry = holding.industry;
          if (addedSet.has(holding.stockCode)) existing.changeType = 'ADDED';
        } else {
          stockMap.set(holding.stockCode, {
            stockCode: holding.stockCode,
            stockName: holding.stockName,
            industry: holding.industry ?? null,
            etfCount: 1,
            etfCodes: [etf.etfCode],
            totalWeight: round2(weight),
            changeType: addedSet.has(holding.stockCode) ? 'ADDED' : 'KEPT',
            removedOnly: false,
          });
        }

        const industry = holding.industry || '未分类';
        const bucket = industryMap.get(industry) || { weight: 0, etfCodes: new Set<string>() };
        bucket.weight = round2(bucket.weight + weight);
        bucket.etfCodes.add(etf.etfCode);
        industryMap.set(industry, bucket);
      }

      // 已删除但其他 ETF 仍持有的标的：只补记 ETF 归属，不改 changeType
      for (const removed of etf.removed) {
        if (stockMap.has(removed.stockCode)) continue;
        stockMap.set(removed.stockCode, {
          stockCode: removed.stockCode,
          stockName: removed.stockName,
          industry: removed.industry ?? null,
          etfCount: 0,
          etfCodes: [],
          totalWeight: 0,
          changeType: 'REMOVED',
          removedOnly: true,
        });
      }
    }

    const stocks = Array.from(stockMap.values())
      .map(({ removedOnly: _removedOnly, ...rest }) => rest)
      .sort((a, b) => b.totalWeight - a.totalWeight);

    const industries = Array.from(industryMap.entries())
      .map(([industry, bucket]) => ({ industry, weight: round2(bucket.weight), etfCount: bucket.etfCodes.size }))
      .sort((a, b) => b.weight - a.weight);

    return {
      summary: {
        etfCount: okEtfs.length,
        holdingsCount: stocks.filter((s) => s.changeType !== 'REMOVED').length,
        addedCount,
        removedCount,
        totalWeight: round2(totalWeight),
        generatedAt: nowIso(),
      },
      etfs: okEtfs,
      stocks,
      industries,
      failures,
    };
  },

  /** 落库快照（同一披露期 upsert，只更新不新增） */
  async persistSnapshots(userId: number, items: ActiveEtfWorkflowItem[]): Promise<void> {
    const db = getDb();
    const okItems = items.filter((item) => item && item.ok && item.reportDate);
    for (const item of okItems) {
      await db.insert(etfFundSnapshots).values({
        uuid: generateUuid(),
        userId,
        etfCode: item.etfCode,
        etfName: item.etfName,
        fundType: item.fundType || null,
        indexCode: item.indexCode || null,
        reportDate: item.reportDate,
        source: item.source,
        holdingCount: item.holdingCount,
        holdings: item.holdings as unknown as any,
      } as any).onDuplicateKeyUpdate({
        set: {
          etfName: item.etfName,
          fundType: item.fundType || null,
          indexCode: item.indexCode || null,
          source: item.source,
          holdingCount: item.holdingCount,
          holdings: item.holdings as unknown as any,
        } as any,
      });
    }
  },

  /** 读取复盘主动ETF结果（RUNNING 超时降级为 FAILED，不落库） */
  async getCheck(userId: number, reviewId: number): Promise<ActiveEtfCheckPayload | null> {
    const db = getDb();
    const rows = await db
      .select({ activeEtfCheck: reviewRecords.activeEtfCheck })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    const raw = rows[0]?.activeEtfCheck as ActiveEtfCheckPayload | null | undefined;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.status === 'RUNNING' && raw.updatedAt) {
      const age = Date.now() - new Date(raw.updatedAt).getTime();
      if (Number.isFinite(age) && age > RUNNING_STALE_MS) {
        return { ...raw, status: 'FAILED', message: '采集超时，请重试' };
      }
    }
    return raw;
  },

  /**
   * 为读取结果附加实时行情（不落库）
   * 为什么在读取时附加：行情时效性强，落库会迅速过期；仅 DONE 时取，
   * 避免 RUNNING 轮询期间重复打外部行情接口。
   */
  async attachRealtimeQuotes(payload: ActiveEtfCheckPayload | null): Promise<ActiveEtfCheckPayload | null> {
    if (!payload || payload.status !== 'DONE') return payload;
    const etfs = Array.isArray(payload.etfs) ? payload.etfs : [];
    const stocks = Array.isArray(payload.stocks) ? payload.stocks : [];
    if (!etfs.length && !stocks.length) return payload;

    // ETF 自身 + 当前持仓股票（已删除的标的无行情意义，跳过）
    const codes = new Set<string>();
    for (const etf of etfs) {
      if (etf.etfCode) codes.add(etf.etfCode);
      for (const holding of etf.holdings ?? []) {
        if (holding.stockCode) codes.add(holding.stockCode);
      }
    }
    for (const stock of stocks) {
      if (stock.changeType !== 'REMOVED' && stock.stockCode) codes.add(stock.stockCode);
    }
    const list = [...codes].filter((code) => /^\d{6}$/.test(code));
    if (!list.length) return payload;

    const quotes: Record<string, ActiveEtfQuoteItem> = {};
    for (let i = 0; i < list.length; i += QUOTE_CHUNK_SIZE) {
      const chunk = list.slice(i, i + QUOTE_CHUNK_SIZE);
      try {
        const snapshots = await stockPriceService.getBatchRealtimeQuoteSnapshots(chunk);
        for (const [code, snap] of Object.entries(snapshots)) {
          const price = Number(snap?.price);
          if (!Number.isFinite(price) || price <= 0) continue;
          const prevClose = Number(snap?.prevClose) || 0;
          quotes[code] = {
            price,
            prevClose,
            changePct: prevClose > 0 ? round2(((price - prevClose) / prevClose) * 100) : 0,
          };
        }
      } catch (error: any) {
        // 单批失败不影响其它批次与已落库的采集结果
        logger.warn(`主动ETF行情附加失败（${chunk.length} 只）: ${error?.message || error}`);
      }
    }
    if (!Object.keys(quotes).length) return payload;
    return { ...payload, quotes, quotesUpdatedAt: nowIso() };
  },

  /** 写复盘的主动ETF结果（仅写 active_etf_check 列） */
  async writeCheck(userId: number, reviewId: number, payload: ActiveEtfCheckPayload): Promise<void> {
    const db = getDb();
    await db
      .update(reviewRecords)
      .set({ activeEtfCheck: payload as unknown as any, updatedAt: new Date() })
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)));
  },

  /**
   * 触发主动ETF采集（fire-and-forget）
   * 已完成：RUNNING 判重 → 调 review_active_etf_v1 → 成功落快照 + DONE，失败落 FAILED。
   */
  async startReview(userId: number, reviewId: number): Promise<{ status: ActiveEtfCheckStatus; alreadyRunning: boolean }> {
    if (runningReviews.has(reviewId)) return { status: 'RUNNING', alreadyRunning: true };
    const existing = await this.getCheck(userId, reviewId);
    if (existing?.status === 'RUNNING') return { status: 'RUNNING', alreadyRunning: true };

    runningReviews.add(reviewId);
    const startedAt = nowIso();
    await this.writeCheck(userId, reviewId, {
      status: 'RUNNING',
      updatedAt: startedAt,
      progress: { total: 0, done: 0, failed: 0, message: '正在识别主动ETF…' },
    });

    // 后台执行：调用方不 await（batchCompleteHoldings 等主流程不被外部接口拖住）
    void (async () => {
      try {
        const { runWorkflow } = await import('../../../ai-workflow/engine.js');
        const outcome = await runWorkflow({
          workflowKey: 'review_active_etf_v1',
          userId,
          triggerType: 'API',
          input: { userId, reviewId },
          bizKey: `review_active_etf:${reviewId}`,
        });
        const output = (outcome?.output ?? null) as ActiveEtfAggregateResult | null;
        if ((outcome?.status === 'SUCCESS' || outcome?.status === 'PARTIAL') && output && Array.isArray(output.etfs)) {
          await this.persistSnapshots(userId, output.etfs);
          await this.writeCheck(userId, reviewId, {
            status: 'DONE',
            updatedAt: nowIso(),
            workflowRunId: Number(outcome.runId) || undefined,
            progress: {
              total: output.summary.etfCount + output.failures.length,
              done: output.summary.etfCount,
              failed: output.failures.length,
              message: '采集完成',
            },
            summary: output.summary,
            etfs: output.etfs,
            stocks: output.stocks,
            industries: output.industries,
            failures: output.failures,
          });
          return;
        }
        const message = String(outcome?.errorMessage || '主动ETF采集工作流未返回有效结果');
        await this.writeCheck(userId, reviewId, {
          status: 'FAILED',
          updatedAt: nowIso(),
          workflowRunId: outcome?.runId ? Number(outcome.runId) : undefined,
          message: message.slice(0, 300),
        });
      } catch (error: any) {
        const message = String(error?.message || '主动ETF采集失败');
        logger.warn(`主动ETF采集失败: reviewId=${reviewId}, error=${message}`);
        try {
          await this.writeCheck(userId, reviewId, {
            status: 'FAILED',
            updatedAt: nowIso(),
            message: message.slice(0, 300),
          });
        } catch (writeError: any) {
          logger.error(`主动ETF失败状态落库失败: reviewId=${reviewId}, error=${writeError?.message || writeError}`);
        }
      } finally {
        runningReviews.delete(reviewId);
      }
    })();

    return { status: 'RUNNING', alreadyRunning: false };
  },
};
