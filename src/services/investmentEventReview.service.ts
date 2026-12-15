import { createHash } from 'node:crypto';
import { and, eq, isNull, inArray, desc, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  reviewRecords,
  reviewHoldings,
  investmentEvents,
  investmentEventStocks,
  investmentEventRevisions,
  investmentEventStatusHistory,
  investmentEventAnalysisVersions,
  conceptBoards,
  stockPool,
  monthlySectorSelections,
  sectorMa38Score,
} from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { stockSectorService } from '../modules/data-fetch/providers/stockSector.provider.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../modules/ai-workflow/llmCallFactor.js';
import { INVESTMENT_EVENT_REVIEW_SCREEN_WORKFLOW_KEY } from '../modules/ai-workflow/rollout.service.js';
import { EVENT_SECTOR_SYSTEM_USER_ID, normalizeSectorName } from './investmentEventSector.service.js';
import type {
  ReviewEventContext,
  ReviewEventItem,
  ReviewEventScopeSector,
  ReviewEventStockScope,
  ReviewEventView,
  InvestmentEventAnalysisResultV2,
  InvestmentEventImpactDirection,
  InvestmentEventImpactStrength,
  InvestmentEventFactStatus,
  InvestmentEventSectorSummary,
  ReviewEventScopeSector as ScopeSector,
} from '../types/index.js';

const MAX_CANDIDATES = 50;
const MA38_VALID_DAYS = 9;

const REASON_LABELS: Record<string, string> = {
  NOT_KNOWN_AT_CUTOFF: '复盘日尚不可知（事件/信息在复盘日后才出现）',
  DELETED_AT_CUTOFF: '复盘日时已删除',
  STATUS_EXCLUDED: '已不关注或押后',
  FOLLOW_EXPIRED: '关注期限已到期',
  FACT_HISTORY_INCOMPLETE: '缺少当时的事实原文历史',
  STATE_HISTORY_INCOMPLETE: '缺少当时的状态历史',
  LEGACY_INCOMPLETE: '旧版分析结果不完整',
  NO_MATCHING_ANALYSIS_AT_CUTOFF: '缺少复盘日时匹配的分析版本',
  EVIDENCE_DATE_UNKNOWN: '证据发布时间不可确认',
  UNKNOWN_PERIOD: '影响有效期未知',
  NOT_STARTED: '影响尚未开始',
  EXPIRED: '影响已过期',
  NO_SCOPE_MATCH: '未命中本次板块/持仓范围',
  AI_NOT_RELATED: 'AI 语义判断与本次板块不相关',
  PENDING_SEMANTIC: '待 AI 语义复核',
  AI_UNCERTAIN: 'AI 语义无法确定',
  SCREEN_DEGRADED: 'AI 语义复核不可用（仅规则命中的纳入）',
  CANDIDATE_TRUNCATED: '候选超过 50 条被截断',
  DIRECT_STOCK: '持仓股票直接关联',
  SECTOR_EXACT: '板块精确命中',
  SECTOR_ALIAS: '板块别名命中',
  SECTOR_AI: 'AI 语义判断相关',
};

function reasonLabel(code: string, extra?: string): string {
  const base = REASON_LABELS[code] || code;
  return extra ? `${base}；${extra}` : base;
}

function toDateStr(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return formatLocalDate(d);
  }
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return '';
  return formatLocalDate(d);
}

function formatLocalDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseJsonSafe(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return null; }
}

function daysBetween(a: string, b: string): number {
  const da = new Date(`${a}T00:00:00`).getTime();
  const db = new Date(`${b}T00:00:00`).getTime();
  return Math.round(Math.abs(da - db) / 86400000);
}

function parseView(raw: unknown): ReviewEventView {
  return String(raw || '').toUpperCase() === 'LATEST' ? 'LATEST' : 'AS_OF';
}

/** 事件所属时期硬规则结果 */
interface PeriodResult {
  ok: boolean;
  reasonCode?: string;
}

export function evaluateEventImpactPeriod(item: { startDate: string | null; endDate: string | null; longTerm: boolean }, reviewDate: string): PeriodResult {
  if (!reviewDate) return { ok: false, reasonCode: 'UNKNOWN_PERIOD' };
  const start = item.startDate ? toDateStr(item.startDate) : '';
  const end = item.endDate ? toDateStr(item.endDate) : '';
  if (!start && !end && !item.longTerm) return { ok: false, reasonCode: 'UNKNOWN_PERIOD' };
  if (item.longTerm) {
    if (start && reviewDate < start) return { ok: false, reasonCode: 'NOT_STARTED' };
    return { ok: true };
  }
  if (!start || !end) return { ok: false, reasonCode: 'UNKNOWN_PERIOD' };
  if (reviewDate < start) return { ok: false, reasonCode: 'NOT_STARTED' };
  if (reviewDate > end) return { ok: false, reasonCode: 'EXPIRED' };
  return { ok: true };
}

type BuiltCandidate = ReviewEventItem & {
  analysisVersion: any;
  result: InvestmentEventAnalysisResultV2;
  publishedAtIssues?: boolean;
};

export interface ReviewAiConfig {
  modeId: number;
  modelId: number;
}

/**
 * 个人复盘事件上下文服务
 * - 合并板块范围（持仓行业/概念 + 当前投资板块 + 板块评分 + 手动板块）
 * - AS_OF / LATEST 两视图，严格按时间点选择修订/状态/分析版本
 * - 规则硬筛 + 一次批量 AI 语义复核 + 快照保存到 ai_review_result.eventContext
 */
export class InvestmentEventReviewService {
  /** 内存缓存个股板块归属（减少重复外部请求，10 分钟过期） */
  private holdingSectorCache = new Map<string, { at: number; sectors: Array<{ code: string | null; name: string }> }>();

  private async loadReviewBasics(userId: number, reviewId: number) {
    const db = getDb();
    const [review] = await db
      .select()
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    if (!review) return null;
    const holdings = await db
      .select({ stockCode: reviewHoldings.stockCode, stockName: reviewHoldings.stockName })
      .from(reviewHoldings)
      .where(eq(reviewHoldings.reviewId, reviewId));
    return {
      review,
      holdings: holdings.map((h) => ({ stockCode: String(h.stockCode || '').trim(), stockName: String(h.stockName || '').trim() })),
      reviewDate: toDateStr(review.reviewTime),
    };
  }

  /** 板块范围构建 */
  private async buildScope(
    userId: number,
    review: any,
    holdings: Array<{ stockCode: string; stockName: string }>,
    reviewDate: string,
  ): Promise<{
    sectors: ReviewEventScopeSector[];
    stockScopes: ReviewEventStockScope[];
    scopeHash: string;
    savedScope: { manualSectors: Array<{ sectorCode: string | null; sectorName: string }> };
  }> {
    const db = getDb();
    const savedRaw = parseJsonSafe(review.eventScopeJson) || {};
    const manualSectorsRaw = Array.isArray(savedRaw.manualSectors) ? savedRaw.manualSectors : [];
    const manualSectors = manualSectorsRaw
      .map((s: any) => ({
        sectorCode: s?.sectorCode ? String(s.sectorCode).trim() : null,
        sectorName: String(s?.sectorName || '').trim(),
      }))
      .filter((s: any) => s.sectorName)
      .slice(0, 20);

    const sectorMap = new Map<string, ReviewEventScopeSector>();
    const boardNameToCode = new Map<string, string>();
    try {
      const boards = await db
        .select({ name: conceptBoards.name, boardCode: conceptBoards.boardCode })
        .from(conceptBoards)
        .where(and(eq(conceptBoards.userId, EVENT_SECTOR_SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)));
      for (const b of boards) {
        if (b.name) boardNameToCode.set(normalizeSectorName(b.name), b.boardCode ? String(b.boardCode).toUpperCase() : '');
      }
    } catch { /* ignore */ }

    const addSector = (
      code: string | null | undefined,
      name: string,
      source: string,
      retrospective: boolean,
      tradeDate?: string | null,
    ) => {
      const nameStr = String(name || '').trim();
      if (!nameStr) return;
      const codeStr = code ? String(code).trim().toUpperCase() : (boardNameToCode.get(normalizeSectorName(nameStr)) || null);
      const key = codeStr ? `C:${codeStr}` : `N:${normalizeSectorName(nameStr)}`;
      const existing = sectorMap.get(key);
      if (existing) {
        if (!existing.sectorCode && codeStr) existing.sectorCode = codeStr;
        const dup = existing.sources.some((s) => s.source === source && (s.tradeDate || null) === (tradeDate || null));
        if (!dup) existing.sources.push({ source, retrospective, tradeDate: tradeDate || null });
      } else {
        sectorMap.set(key, {
          sectorCode: codeStr || null,
          sectorName: nameStr,
          sources: [{ source, retrospective, tradeDate: tradeDate || null }],
        });
      }
    };

    // 1) 手动板块
    for (const m of manualSectors) addSector(m.sectorCode, m.sectorName, 'MANUAL', false);

    // 2) 持仓股行业/概念
    const codes = holdings.map((h) => h.stockCode).filter(Boolean);
    const industryByStock = new Map<string, Array<{ code: string | null; name: string }>>();
    if (codes.length) {
      try {
        const rows = await db
          .select({ stockCode: stockPool.stockCode, industry: stockPool.industry })
          .from(stockPool)
          .where(inArray(stockPool.stockCode, codes));
        for (const r of rows) {
          const parts = String(r.industry || '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
          if (!parts.length) continue;
          const arr = industryByStock.get(r.stockCode) || [];
          for (const p of parts) {
            const code = boardNameToCode.get(normalizeSectorName(p)) || null;
            arr.push({ code, name: p });
            addSector(code, p, 'HOLDING_INDUSTRY', true);
          }
          industryByStock.set(r.stockCode, arr);
        }
      } catch { /* ignore */ }

      const missingCodes = codes.filter((c) => !industryByStock.get(c)?.length).slice(0, 20);
      if (missingCodes.length) {
        await Promise.allSettled(missingCodes.map(async (code) => {
          const cached = this.holdingSectorCache.get(code);
          const nowMs = Date.now();
          let sectors = cached && nowMs - cached.at < 10 * 60 * 1000 ? cached.sectors : null;
          if (!sectors) {
            try {
              const fetched = await stockSectorService.fetchSectors(code);
              sectors = fetched.map((f) => ({ code: f.code ? String(f.code).toUpperCase() : null, name: String(f.name || '') })).filter((f) => f.name);
              this.holdingSectorCache.set(code, { at: nowMs, sectors });
            } catch {
              sectors = [];
            }
          }
          if (!sectors.length) return;
          const arr = industryByStock.get(code) || [];
          for (const s of sectors) {
            arr.push(s);
            addSector(s.code, s.name, 'HOLDING_INDUSTRY', true);
          }
          industryByStock.set(code, arr);
        }));
      }
    }

    // 3) 当前投资板块选择
    try {
      const selections = await db
        .select({ conceptId: monthlySectorSelections.conceptId })
        .from(monthlySectorSelections)
        .where(eq(monthlySectorSelections.userId, userId));
      const ids = selections.map((s) => Number(s.conceptId)).filter((id) => id > 0);
      if (ids.length) {
        const boards = await db
          .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
          .from(conceptBoards)
          .where(and(inArray(conceptBoards.id, ids), isNull(conceptBoards.deletedAt)));
        for (const b of boards) addSector(b.boardCode, b.name, 'CURRENT_SELECTION', true);
      }
    } catch { /* ignore */ }

    // 4) 板块38评分（优先复盘当日，否则最近 <= 9 天）
    try {
      const [latest] = await db
        .select({ tradeDate: sectorMa38Score.tradeDate })
        .from(sectorMa38Score)
        .where(and(eq(sectorMa38Score.userId, EVENT_SECTOR_SYSTEM_USER_ID), lte(sectorMa38Score.tradeDate, reviewDate)))
        .orderBy(desc(sectorMa38Score.tradeDate))
        .limit(1);
      const scoreDate = latest?.tradeDate ? String(latest.tradeDate).slice(0, 10) : '';
      if (scoreDate && daysBetween(scoreDate, reviewDate) <= MA38_VALID_DAYS) {
        const scoreRows = await db
          .select({ conceptCode: sectorMa38Score.conceptCode, conceptName: sectorMa38Score.conceptName })
          .from(sectorMa38Score)
          .where(and(eq(sectorMa38Score.userId, EVENT_SECTOR_SYSTEM_USER_ID), eq(sectorMa38Score.tradeDate, scoreDate)));
        for (const r of scoreRows) addSector(r.conceptCode, r.conceptName, 'MA38_SCORE', false, scoreDate);
      }
    } catch { /* ignore */ }

    const sectors = Array.from(sectorMap.values()).sort((a, b) => a.sectorName.localeCompare(b.sectorName, 'zh-CN'));
    const stockScopes: ReviewEventStockScope[] = holdings.map((h) => {
      const arr = industryByStock.get(h.stockCode) || [];
      return {
        stockCode: h.stockCode,
        stockName: h.stockName,
        sectorCodes: Array.from(new Set(arr.map((s) => s.code).filter(Boolean) as string[])),
        sectorNames: Array.from(new Set(arr.map((s) => s.name).filter(Boolean))),
      };
    });

    const scopeHash = createHash('sha1').update(JSON.stringify({
      reviewDate,
      manual: manualSectors.map((s) => `${s.sectorCode || ''}|${normalizeSectorName(s.sectorName)}`).sort(),
      auto: sectors.map((s) => `${s.sectorCode || ''}|${normalizeSectorName(s.sectorName)}`).sort(),
    })).digest('hex');

    return { sectors, stockScopes, scopeHash, savedScope: { manualSectors } };
  }

  /** 构建候选事件（AS_OF/LATEST 统一入口，返回规则分类结果） */
  private async buildCandidates(params: {
    userId: number;
    reviewDate: string;
    cutoff: Date;
    view: ReviewEventView;
    holdings: Array<{ stockCode: string; stockName: string }>;
    sectors: ReviewEventScopeSector[];
    stockScopes: ReviewEventStockScope[];
  }): Promise<{ included: BuiltCandidate[]; pending: BuiltCandidate[]; excluded: ReviewEventItem[]; candidateTotal: number; truncated: boolean }> {
    const { userId, reviewDate, cutoff, view, holdings, sectors } = params;
    const db = getDb();
    const cutoffMs = cutoff.getTime();
    const holdingCodes = new Set(holdings.map((h) => h.stockCode));
    const scopeCodes = new Set(sectors.map((s) => String(s.sectorCode || '').toUpperCase()).filter(Boolean));
    const scopeNames = new Set(sectors.map((s) => normalizeSectorName(s.sectorName)).filter(Boolean));

    const events = await db
      .select()
      .from(investmentEvents)
      .where(eq(investmentEvents.userId, userId));
    if (!events.length) return { included: [], pending: [], excluded: [], candidateTotal: 0, truncated: false };
    const eventIds = events.map((e) => Number(e.id));

    const revisions = await db.select().from(investmentEventRevisions).where(inArray(investmentEventRevisions.eventId, eventIds));
    const histories = await db.select().from(investmentEventStatusHistory).where(inArray(investmentEventStatusHistory.eventId, eventIds));
    const versions = await db.select().from(investmentEventAnalysisVersions).where(inArray(investmentEventAnalysisVersions.eventId, eventIds));
    const currentStockLinks = await db.select().from(investmentEventStocks).where(and(eq(investmentEventStocks.userId, userId), inArray(investmentEventStocks.eventId, eventIds)));

    const byEvent = <T extends { eventId: any; createdAt?: any }>(rows: T[]) => {
      const map = new Map<number, T[]>();
      for (const r of rows) {
        const id = Number(r.eventId);
        const arr = map.get(id) || [];
        arr.push(r);
        map.set(id, arr);
      }
      return map;
    };
    const revMap = byEvent(revisions);
    const histMap = byEvent(histories);
    const verMap = byEvent(versions);
    const currentStockByEvent = new Map<number, string[]>();
    for (const s of currentStockLinks) {
      const id = Number(s.eventId);
      const arr = currentStockByEvent.get(id) || [];
      arr.push(s.stockCode);
      currentStockByEvent.set(id, arr);
    }

    const included: BuiltCandidate[] = [];
    const pending: BuiltCandidate[] = [];
    const excluded: ReviewEventItem[] = [];

    const makeExcluded = (event: any, reasonCode: string, extra?: string): ReviewEventItem => ({
      eventId: Number(event.id),
      title: String(event.title || ''),
      summary: String(event.aiSuggest || '').slice(0, 200),
      factStatus: ((event.factStatus || 'NOT_CHECKED') as InvestmentEventFactStatus),
      impactDirection: ((event.impactDirection || 'UNKNOWN') as InvestmentEventImpactDirection),
      impactStrength: ((event.impactStrength || 'UNKNOWN') as InvestmentEventImpactStrength),
      impactStartDate: event.impactStartDate ? String(event.impactStartDate).slice(0, 10) : null,
      impactEndDate: event.impactEndDate ? String(event.impactEndDate).slice(0, 10) : null,
      longTerm: Boolean(event.longTerm),
      analysisVersionId: event.currentAnalysisVersionId ? Number(event.currentAnalysisVersionId) : null,
      revisionId: event.currentRevisionId ? Number(event.currentRevisionId) : null,
      generatedAt: event.evaluatedAt ? new Date(event.evaluatedAt).toISOString() : null,
      informationCutoffAt: null,
      sectors: [],
      directStockCodes: [],
      matchedSectors: [],
      reasonCode,
      reasonLabel: reasonLabel(reasonCode, extra),
    });

    for (const event of events) {
      const eventId = Number(event.id);
      let statusRow: any = null;
      let revisionRow: any = null;
      let versionRow: any = null;
      let stockCodes = new Set<string>();

      if (view === 'AS_OF') {
        const cutoffRev = (revMap.get(eventId) || [])
          .filter((r: any) => r.createdAt && new Date(r.createdAt).getTime() <= cutoffMs)
          .sort((a: any, b: any) => Number(b.revisionNo) - Number(a.revisionNo))[0] || null;
        const cutoffHist = (histMap.get(eventId) || [])
          .filter((h: any) => h.createdAt && new Date(h.createdAt).getTime() <= cutoffMs)
          .sort((a: any, b: any) => Number(b.statusVersionNo) - Number(a.statusVersionNo))[0] || null;
        const createdMs = new Date(event.createdAt || event.followedAt).getTime();
        if (!cutoffHist || !cutoffRev) {
          const code = createdMs > cutoffMs ? 'NOT_KNOWN_AT_CUTOFF' : (!cutoffHist ? 'STATE_HISTORY_INCOMPLETE' : 'FACT_HISTORY_INCOMPLETE');
          excluded.push(makeExcluded(event, code));
          continue;
        }
        if (Number(cutoffHist.isDeleted || 0) === 1) {
          excluded.push(makeExcluded(event, 'DELETED_AT_CUTOFF'));
          continue;
        }
        statusRow = cutoffHist;
        revisionRow = cutoffRev;
        const candidateVersions = (verMap.get(eventId) || [])
          .filter((v: any) => {
            if (Number(v.revisionId) !== Number(cutoffRev.id)) return false;
            const genMs = v.generatedAt ? new Date(v.generatedAt).getTime() : 0;
            const infoMs = v.informationCutoffAt ? new Date(v.informationCutoffAt).getTime() : genMs;
            return genMs > 0 && genMs <= cutoffMs && infoMs <= cutoffMs && ['SUCCESS', 'PARTIAL'].includes(String(v.status));
          })
          .sort((a: any, b: any) => Number(b.versionNo) - Number(a.versionNo))[0] || null;
        if (!candidateVersions) {
          const allEventVersions = verMap.get(eventId) || [];
          const code = (allEventVersions.length === 0 && event.aiRaw && event.aiEvalStatus === 'AI_DONE')
            ? 'LEGACY_INCOMPLETE'
            : 'NO_MATCHING_ANALYSIS_AT_CUTOFF';
          excluded.push(makeExcluded(event, code));
          continue;
        }
        versionRow = candidateVersions;
        const links = Array.isArray(statusRow.stockLinksJson) ? statusRow.stockLinksJson : parseJsonSafe(statusRow.stockLinksJson) || [];
        stockCodes = new Set((Array.isArray(links) ? links : []).map((s: any) => String(s?.stockCode || '').trim()).filter(Boolean));
      } else {
        if (event.deletedAt) continue;
        statusRow = {
          status: event.status,
          level: event.level,
          followExpireAt: event.followExpireAt,
          stockLinksJson: (currentStockByEvent.get(eventId) || []).map((code) => ({ stockCode: code })),
        };
        stockCodes = new Set(currentStockByEvent.get(eventId) || []);
        const curVerId = Number(event.currentAnalysisVersionId || 0);
        versionRow = curVerId
          ? (verMap.get(eventId) || []).find((v: any) => Number(v.id) === curVerId) || null
          : null;
        revisionRow = event.currentRevisionId ? { id: event.currentRevisionId } : null;
        if (!versionRow) {
          const allEventVersions = verMap.get(eventId) || [];
          const code = (allEventVersions.length === 0 && event.aiRaw && event.aiEvalStatus === 'AI_DONE') ? 'LEGACY_INCOMPLETE' : 'NO_MATCHING_ANALYSIS_AT_CUTOFF';
          excluded.push(makeExcluded(event, code));
          continue;
        }
      }

      // 关注状态规则
      const statusVal = String(statusRow.status || '');
      if (!['FOLLOWING', 'URGENT'].includes(statusVal)) {
        excluded.push(makeExcluded(event, 'STATUS_EXCLUDED'));
        continue;
      }
      const followExpire = statusRow.followExpireAt ? new Date(statusRow.followExpireAt).getTime() : null;
      if (followExpire && followExpire <= cutoffMs) {
        excluded.push(makeExcluded(event, 'FOLLOW_EXPIRED'));
        continue;
      }

      const result = parseJsonSafe(versionRow.resultJson) as InvestmentEventAnalysisResultV2 | null;
      if (!result || !result.impact) {
        excluded.push(makeExcluded(event, 'LEGACY_INCOMPLETE'));
        continue;
      }
      const factStatus = (result.verification?.status || versionRow.factStatus || 'UNVERIFIABLE') as InvestmentEventFactStatus;

      // AS_OF 证据发布时间必须可验证且不晚于截止日
      if (view === 'AS_OF' && ['VERIFIED', 'PARTIALLY_VERIFIED', 'REFUTED', 'DISPUTED'].includes(factStatus)) {
        const evidence = Array.isArray(result.verification?.evidence) ? result.verification.evidence : [];
        const keyEvidence = evidence.filter((e) => e.stance === 'SUPPORT' || e.stance === 'REFUTE');
        const bad = keyEvidence.some((e) => {
          if (!e.publishedAt) return true;
          const t = new Date(`${String(e.publishedAt).slice(0, 10)}T23:59:59`);
          return Number.isNaN(t.getTime()) || t.getTime() > cutoffMs;
        });
        if (bad) {
          excluded.push(makeExcluded(event, 'EVIDENCE_DATE_UNKNOWN'));
          continue;
        }
      }

      // 影响有效期硬规则
      const period = evaluateEventImpactPeriod({
        startDate: result.impact.startDate || null,
        endDate: result.impact.longTerm ? null : (result.impact.endDate || null),
        longTerm: Boolean(result.impact.longTerm),
      }, reviewDate);
      if (!period.ok) {
        excluded.push(makeExcluded(event, period.reasonCode || 'UNKNOWN_PERIOD'));
        continue;
      }

      // 板块匹配 + 直接持股关联
      const resultSectors = Array.isArray(result.impact.sectors) ? result.impact.sectors : [];
      const matchedSectors = resultSectors
        .map((s) => {
          const codeHit = s.sectorCode && scopeCodes.has(String(s.sectorCode).toUpperCase());
          const nameHit = scopeNames.has(normalizeSectorName(s.sectorName || s.rawName));
          if (!codeHit && !nameHit) return null;
          return {
            sectorCode: s.sectorCode || null,
            sectorName: s.sectorName || s.rawName || '',
            matchSource: String(s.matchSource || 'AI'),
          };
        })
        .filter(Boolean) as Array<{ sectorCode: string | null; sectorName: string; matchSource: string }>;
      const directStockCodes = Array.from(stockCodes).filter((code) => holdingCodes.has(code));
      if (!directStockCodes.length && !matchedSectors.length) {
        excluded.push(makeExcluded(event, 'NO_SCOPE_MATCH'));
        continue;
      }

      const sectorSummaries: InvestmentEventSectorSummary[] = resultSectors.map((s) => ({
        sectorCode: s.sectorCode || null,
        sectorName: s.sectorName || s.rawName || '',
        direction: (s.direction || 'UNKNOWN') as InvestmentEventImpactDirection,
        strength: (s.strength || 'UNKNOWN') as InvestmentEventImpactStrength,
        matchSource: s.matchSource || undefined,
      }));

      let reasonCode = 'PENDING_SEMANTIC';
      if (directStockCodes.length) reasonCode = 'DIRECT_STOCK';
      else if (matchedSectors.some((m) => m.matchSource === 'ALIAS')) reasonCode = 'SECTOR_ALIAS';
      else if (matchedSectors.some((m) => m.matchSource === 'EXACT_CODE' || m.matchSource === 'EXACT_NAME')) reasonCode = 'SECTOR_EXACT';

      const item: BuiltCandidate = {
        eventId,
        title: revisionRow?.title ? String(revisionRow.title) : String(event.title || ''),
        summary: String(result.summary || event.aiSuggest || '').slice(0, 300),
        factStatus,
        impactDirection: (result.impact.direction || 'UNKNOWN') as InvestmentEventImpactDirection,
        impactStrength: (result.impact.strength || 'UNKNOWN') as InvestmentEventImpactStrength,
        impactStartDate: result.impact.startDate || null,
        impactEndDate: result.impact.longTerm ? null : (result.impact.endDate || null),
        longTerm: Boolean(result.impact.longTerm),
        analysisVersionId: Number(versionRow.id),
        revisionId: Number(revisionRow?.id || versionRow.revisionId),
        generatedAt: versionRow.generatedAt ? new Date(versionRow.generatedAt).toISOString() : null,
        informationCutoffAt: versionRow.informationCutoffAt ? new Date(versionRow.informationCutoffAt).toISOString() : null,
        sectors: sectorSummaries,
        directStockCodes,
        matchedSectors,
        reasonCode,
        reasonLabel: reasonLabel(reasonCode),
        analysisVersion: versionRow,
        result,
      };

      if (directStockCodes.length) {
        included.push(item);
      } else {
        pending.push(item);
      }
    }

    // 候选排序：直接股票 > 代码精确 > 强度 > 生成时间近
    const strengthRank: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2, UNKNOWN: 3 };
    const sortCandidates = (a: BuiltCandidate, b: BuiltCandidate) => {
      const ad = a.directStockCodes.length ? 0 : 1;
      const bd = b.directStockCodes.length ? 0 : 1;
      if (ad !== bd) return ad - bd;
      const ac = a.matchedSectors.some((m) => m.matchSource === 'EXACT_CODE') ? 0 : 1;
      const bc = b.matchedSectors.some((m) => m.matchSource === 'EXACT_CODE') ? 0 : 1;
      if (ac !== bc) return ac - bc;
      const as = strengthRank[a.impactStrength] ?? 3;
      const bs = strengthRank[b.impactStrength] ?? 3;
      if (as !== bs) return as - bs;
      return String(b.generatedAt || '').localeCompare(String(a.generatedAt || ''));
    };
    included.sort(sortCandidates);
    pending.sort(sortCandidates);
    const allCandidateCount = included.length + pending.length;
    let truncated = false;
    if (allCandidateCount > MAX_CANDIDATES) {
      truncated = true;
      const all = [...included, ...pending].sort(sortCandidates);
      const kept = all.slice(0, MAX_CANDIDATES);
      const dropped = all.slice(MAX_CANDIDATES);
      for (const d of dropped) {
        excluded.push({ ...d, reasonCode: 'CANDIDATE_TRUNCATED', reasonLabel: reasonLabel('CANDIDATE_TRUNCATED') });
      }
      const keptIds = new Set(kept.map((k) => k.eventId));
      included.splice(0, included.length, ...included.filter((i) => keptIds.has(i.eventId)));
      pending.splice(0, pending.length, ...pending.filter((i) => keptIds.has(i.eventId)));
    }

    return { included, pending, excluded, candidateTotal: allCandidateCount, truncated };
  }

  private computeByStock(
    stockScopes: ReviewEventStockScope[],
    included: ReviewEventItem[],
  ): ReviewEventContext['byStock'] {
    return stockScopes.map((ss) => {
      const scopedCodes = new Set(ss.sectorCodes.map((c) => String(c).toUpperCase()));
      const scopedNames = new Set(ss.sectorNames.map((n) => normalizeSectorName(n)));
      const eventIds = included
        .filter((ev) => {
          if (ev.directStockCodes.includes(ss.stockCode)) return true;
          return ev.matchedSectors.some((m) => {
            if (m.sectorCode && scopedCodes.has(String(m.sectorCode).toUpperCase())) return true;
            return scopedNames.has(normalizeSectorName(m.sectorName));
          });
        })
        .map((ev) => ev.eventId);
      return { stockCode: ss.stockCode, stockName: ss.stockName, eventIds };
    });
  }

  private buildOverviewBlock(included: ReviewEventItem[]): string {
    if (!included.length) return '';
    const lines = included.map((e) => {
      const sectorText = e.matchedSectors.map((s) => s.sectorName).filter(Boolean).join('、') || '无';
      const period = e.longTerm ? `${e.impactStartDate || '未定'} 起长期` : `${e.impactStartDate || '未定'}~${e.impactEndDate || '未定'}`;
      const semantic = e.reasonLabel ? `｜关联依据：${e.reasonLabel}` : '';
      return `- 事件#${e.eventId}｜${e.title}｜核验：${e.factStatus}｜方向：${e.impactDirection}｜强度：${e.impactStrength}｜影响期：${period}｜相关板块：${sectorText}｜摘要：${(e.summary || '').slice(0, 120)}${semantic}`;
    });
    return [
      '【本次纳入事件（已通过复盘日有效期/当时可知/板块相关性筛选；仅供分析参考，禁止编造事件详情、来源、行情或收益，不得输出交易指令）】',
      ...lines,
    ].join('\n');
  }

  private formatStockEventsContext(items: ReviewEventItem[]): string {
    if (!items.length) return '';
    const lines = items.map((e) => {
      const period = e.longTerm ? `${e.impactStartDate || '未定'} 起长期` : `${e.impactStartDate || '未定'}~${e.impactEndDate || '未定'}`;
      const sectors = e.matchedSectors.map((s) => s.sectorName).filter(Boolean).join('、') || '无';
      return `- 事件#${e.eventId}｜${e.title}｜核验：${e.factStatus}｜方向：${e.impactDirection}｜强度：${e.impactStrength}｜影响期：${period}｜相关板块：${sectors}｜摘要：${(e.summary || '').slice(0, 120)}`;
    });
    return [
      '【本股相关纳入事件（复盘筛选后；仅供分析参考，禁止编造事件详情与行情）】',
      ...lines,
    ].join('\n');
  }

  private async saveEventContext(userId: number, reviewId: number, context: ReviewEventContext): Promise<void> {
    const db = getDb();
    const [row] = await db
      .select({ aiReviewResult: reviewRecords.aiReviewResult })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    const existing = parseJsonSafe(row?.aiReviewResult) || {};
    const merged = { ...existing, eventContext: context };
    await db
      .update(reviewRecords)
      .set({ aiReviewResult: merged, updatedAt: new Date() })
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId)));
  }

  /** 读取已保存且与当前视图/范围匹配的快照 */
  private getSavedContext(review: any, view: ReviewEventView, reviewDate: string, scopeHash: string): ReviewEventContext | null {
    const ai = parseJsonSafe(review.aiReviewResult) || {};
    const saved = ai.eventContext as ReviewEventContext | undefined;
    if (!saved || typeof saved !== 'object') return null;
    if (saved.view !== view) return null;
    if (saved.reviewDate !== reviewDate) return null;
    if (saved.scopeHash !== scopeHash) return null;
    if (!saved.screening || saved.screening.status === 'NOT_RUN') return null;
    return saved;
  }

  private buildDeterministicPreview(params: {
    view: ReviewEventView;
    reviewDate: string;
    cutoffAt: string;
    scopeHash: string;
    sectors: ReviewEventScopeSector[];
    stockScopes: ReviewEventStockScope[];
    candidates: Awaited<ReturnType<InvestmentEventReviewService['buildCandidates']>>;
  }): ReviewEventContext {
    const { view, reviewDate, cutoffAt, scopeHash, sectors, stockScopes, candidates } = params;
    // 预览：直接股票关联纳入；其余规则候选进待确认（待 AI 语义复核）
    const included: ReviewEventItem[] = candidates.included.map((c) => ({
      ...this.stripInternal(c),
      ruleOnly: true,
      reasonLabel: reasonLabel(c.reasonCode),
    }));
    const pending: ReviewEventItem[] = candidates.pending.map((c) => ({
      ...this.stripInternal(c),
      reasonCode: 'PENDING_SEMANTIC',
      reasonLabel: reasonLabel('PENDING_SEMANTIC'),
    }));
    const base: ReviewEventContext = {
      view,
      reviewDate,
      cutoffAt,
      scopeHash,
      scope: { sectors, stockScopes },
      included,
      pending,
      excluded: candidates.excluded,
      byStock: this.computeByStock(stockScopes, included),
      screening: {
        status: 'NOT_RUN',
        runId: null,
        degraded: false,
        warning: null,
        truncated: candidates.truncated,
        candidateTotal: candidates.candidateTotal,
      },
      needsScreen: true,
      generatedAt: new Date().toISOString(),
    };
    return base;
  }

  private stripInternal(item: any): ReviewEventItem {
    const { analysisVersion, result, publishedAtIssues, ...rest } = item;
    return rest;
  }

  /** 获取复盘事件上下文（不触发 LLM；没有可用快照时返回确定性预览并标记 needsScreen） */
  async getContext(userId: number, reviewId: number, rawView?: unknown): Promise<ReviewEventContext | null> {
    const view = parseView(rawView);
    const basics = await this.loadReviewBasics(userId, reviewId);
    if (!basics) return null;
    const { review, holdings, reviewDate } = basics;
    const scope = await this.buildScope(userId, review, holdings, reviewDate);
    const saved = this.getSavedContext(review, view, reviewDate, scope.scopeHash);
    if (saved) return saved;
    const cutoff = view === 'AS_OF' ? new Date(`${reviewDate}T23:59:59.999`) : new Date();
    const candidates = await this.buildCandidates({
      userId, reviewDate, cutoff, view, holdings, sectors: scope.sectors, stockScopes: scope.stockScopes,
    });
    return this.buildDeterministicPreview({
      view, reviewDate, cutoffAt: cutoff.toISOString(), scopeHash: scope.scopeHash,
      sectors: scope.sectors, stockScopes: scope.stockScopes, candidates,
    });
  }

  /** 保存复盘手动板块范围（最多20个） */
  async saveManualScope(
    userId: number,
    reviewId: number,
    manualSectors: Array<{ sectorCode?: string | null; sectorName?: string }>,
  ) {
    if (!Array.isArray(manualSectors)) throw new Error('板块范围格式无效');
    if (manualSectors.length > 20) throw new Error('手动板块最多 20 个');
    const cleaned = manualSectors
      .map((s) => ({
        sectorCode: s?.sectorCode ? String(s.sectorCode).trim().toUpperCase() : null,
        sectorName: String(s?.sectorName || '').trim(),
      }))
      .filter((s) => s.sectorName);
    const db = getDb();
    const [row] = await db
      .select({ eventScopeJson: reviewRecords.eventScopeJson })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    if (!row) return null;
    const existing = parseJsonSafe(row.eventScopeJson) || {};
    const next = { ...existing, manualSectors: cleaned };
    await db
      .update(reviewRecords)
      .set({ eventScopeJson: next, updatedAt: new Date() })
      .where(and(eq(reviewRecords.id, reviewId), eq(reviewRecords.userId, userId)));
    return { manualSectors: cleaned };
  }

  /** 执行一次批量语义筛选并保存快照 */
  async screenAndSave(
    userId: number,
    reviewId: number,
    rawView: unknown,
    aiConfig: ReviewAiConfig,
  ): Promise<ReviewEventContext | null> {
    const view = parseView(rawView);
    const basics = await this.loadReviewBasics(userId, reviewId);
    if (!basics) return null;
    const { review, holdings, reviewDate } = basics;
    const scope = await this.buildScope(userId, review, holdings, reviewDate);
    const cutoff = view === 'AS_OF' ? new Date(`${reviewDate}T23:59:59.999`) : new Date();
    const candidates = await this.buildCandidates({
      userId, reviewDate, cutoff, view, holdings, sectors: scope.sectors, stockScopes: scope.stockScopes,
    });

    const directItems = candidates.included;
    const pendingCandidates = candidates.pending;
    const allCandidates = [...directItems, ...pendingCandidates];
    const baseExcluded = candidates.excluded;

    let context: ReviewEventContext;

    if (!allCandidates.length) {
      context = {
        view,
        reviewDate,
        cutoffAt: cutoff.toISOString(),
        scopeHash: scope.scopeHash,
        scope: { sectors: scope.sectors, stockScopes: scope.stockScopes },
        included: [],
        pending: [],
        excluded: baseExcluded,
        byStock: this.computeByStock(scope.stockScopes, []),
        screening: {
          status: 'NO_CANDIDATES',
          runId: null,
          degraded: false,
          warning: null,
          truncated: candidates.truncated,
          candidateTotal: 0,
          modelId: Number(aiConfig.modelId),
          modeId: Number(aiConfig.modeId),
        },
        needsScreen: false,
        generatedAt: new Date().toISOString(),
      };
      await this.saveEventContext(userId, reviewId, context);
      return context;
    }

    const prompt = this.buildScreenPrompt(scope.sectors, allCandidates);
    const allowedEventIds = allCandidates.map((c) => c.eventId);
    const allowedSectorCodes = scope.sectors.map((s) => s.sectorCode).filter(Boolean) as string[];

    let decisions: Map<number, { decision: string; matchedSectorCodes: string[]; reason: string }> | null = null;
    let runId: number | null = null;
    let degraded = false;
    let warning: string | null = null;
    try {
      const factor = await resolveModeLlmCallFactor(Number(aiConfig.modeId));
      const outcome = await runWorkflow({
        workflowKey: INVESTMENT_EVENT_REVIEW_SCREEN_WORKFLOW_KEY,
        userId,
        input: {
          prompt,
          aiModeId: Number(aiConfig.modeId),
          aiModelId: Number(aiConfig.modelId),
          allowedEventIds,
          allowedSectorCodes,
        },
        bizKey: `review_event_screen:${reviewId}:${generateUuid()}`,
        triggerType: 'API',
        expectedLlmCalls: factor.factor,
      });
      runId = Number(outcome.runId ?? 0) || null;
      const output = (outcome.output ?? {}) as Record<string, any>;
      const items = Array.isArray(output.items) ? output.items : null;
      if ((outcome.status === 'SUCCESS' || outcome.status === 'PARTIAL') && items) {
        decisions = new Map();
        for (const it of items) {
          const eid = Number(it?.eventId);
          if (!eid) continue;
          decisions.set(eid, {
            decision: String(it.decision || 'UNCERTAIN'),
            matchedSectorCodes: Array.isArray(it.matchedSectorCodes) ? it.matchedSectorCodes : [],
            reason: String(it.reason || ''),
          });
        }
      } else {
        degraded = true;
        warning = `AI 语义复核不可用（status=${outcome.status}，${outcome.errorMessage || '未产出结果'}），已降级为规则命中`;
      }
    } catch (error: any) {
      degraded = true;
      warning = `AI 语义复核异常：${String(error?.message || error || '未知错误').slice(0, 120)}，已降级为规则命中`;
      logger.warn(`[investment-event-review] 语义筛选失败 reviewId=${reviewId}: ${error?.message || error}`);
    }

    const included: BuiltCandidate[] = [];
    const pending: BuiltCandidate[] = [];
    const excluded: ReviewEventItem[] = baseExcluded.map((e) => ({ ...e }));

    if (!decisions) {
      // 降级：规则命中（直接股票 + 板块精确/别名）全部纳入；仅标注降级
      for (const item of allCandidates) {
        included.push({ ...item, degraded: true, ruleOnly: true, reasonLabel: reasonLabel(item.reasonCode) });
      }
    } else {
      for (const item of allCandidates) {
        const decision = decisions.get(item.eventId);
        if (!decision) {
          pending.push({ ...item, reasonCode: 'AI_UNCERTAIN', reasonLabel: reasonLabel('AI_UNCERTAIN', '模型未返回判定') });
          continue;
        }
        if (decision.decision === 'RELATED') {
          const reasonCode = item.directStockCodes.length
            ? 'DIRECT_STOCK'
            : (item.reasonCode === 'SECTOR_ALIAS' ? 'SECTOR_ALIAS' : 'SECTOR_EXACT');
          included.push({
            ...item,
            reasonCode: item.directStockCodes.length ? reasonCode : (item.reasonCode === 'SECTOR_ALIAS' ? 'SECTOR_ALIAS' : 'SECTOR_EXACT'),
            reasonLabel: reasonLabel(item.reasonCode, decision.reason || undefined),
          });
        } else if (decision.decision === 'NOT_RELATED') {
          excluded.push({
            ...this.stripInternal(item),
            reasonCode: 'AI_NOT_RELATED',
            reasonLabel: reasonLabel('AI_NOT_RELATED', decision.reason || undefined),
          });
        } else {
          pending.push({ ...item, reasonCode: 'AI_UNCERTAIN', reasonLabel: reasonLabel('AI_UNCERTAIN', decision.reason || undefined) });
        }
      }
    }

    const includedClean = included.map((c) => this.stripInternal(c));
    const pendingClean = pending.map((c) => this.stripInternal(c));
    context = {
      view,
      reviewDate,
      cutoffAt: cutoff.toISOString(),
      scopeHash: scope.scopeHash,
      scope: { sectors: scope.sectors, stockScopes: scope.stockScopes },
      included: includedClean,
      pending: pendingClean,
      excluded,
      byStock: this.computeByStock(scope.stockScopes, includedClean),
      screening: {
        status: degraded ? 'DEGRADED' : 'DONE',
        runId,
        degraded,
        warning,
        truncated: candidates.truncated,
        candidateTotal: candidates.candidateTotal,
        modelId: Number(aiConfig.modelId),
        modeId: Number(aiConfig.modeId),
      },
      needsScreen: false,
      generatedAt: new Date().toISOString(),
    };
    await this.saveEventContext(userId, reviewId, context);
    return context;
  }

  private buildScreenPrompt(sectors: ReviewEventScopeSector[], candidates: BuiltCandidate[]): string {
    const scopeLines = sectors.length
      ? sectors.map((s) => `- ${s.sectorCode ? `[${s.sectorCode}] ` : ''}${s.sectorName}`)
      : ['（本次未提供板块范围，仅依据持仓直接关联判断）'];
    const eventLines = candidates.map((c) => {
      const secs = c.sectors.map((s) => `${s.sectorCode ? `[${s.sectorCode}]` : ''}${s.sectorName}(${s.direction}/${s.strength})`).join('、');
      return `- eventId=${c.eventId}｜标题：${c.title}｜摘要：${(c.summary || '').slice(0, 150)}｜整体方向：${c.impactDirection}/${c.impactStrength}｜事件板块：${secs || '无'}`;
    });
    return [
      '【任务】个人复盘事件筛选：判断下列候选事件是否与“本次复盘板块范围”相关。',
      '【本次复盘板块范围】',
      ...scopeLines,
      '',
      '【候选事件】',
      ...eventLines,
      '',
      '【输出格式】只输出一个 JSON 对象：',
      '{"items":[{"eventId":123,"decision":"RELATED|NOT_RELATED|UNCERTAIN","matchedSectorCodes":["BKxxxx"],"reason":"不超过100字"}]}',
      '要求：',
      '1. eventId 必须来自上方候选；matchedSectorCodes 只能是本次板块范围中的板块代码（没有代码可留空数组）；',
      '2. 仅依据事件标题/摘要/事件板块与本次板块范围的行业逻辑判断相关性，不得编造事件内容、行情或收益；',
      '3. 无法确定时 decision 使用 UNCERTAIN；每个候选事件都必须给出结果。',
    ].join('\n');
  }

  /** 供 review.provider 使用：准备复盘总览/逐股事件上下文（优先复用匹配快照，必要时执行一次筛选） */
  async prepareForAi(params: {
    userId: number;
    reviewId: number;
    view?: ReviewEventView;
    aiConfig?: ReviewAiConfig;
  }): Promise<{
    context: ReviewEventContext | null;
    overviewBlock: string;
    stockEventMap: Map<string, ReviewEventItem[]>;
  }> {
    const { userId, reviewId } = params;
    const view = params.view || 'AS_OF';
    const basics = await this.loadReviewBasics(userId, reviewId);
    if (!basics) return { context: null, overviewBlock: '', stockEventMap: new Map() };
    const scope = await this.buildScope(userId, basics.review, basics.holdings, basics.reviewDate);
    let context = this.getSavedContext(basics.review, view, basics.reviewDate, scope.scopeHash);
    if (!context) {
      if (params.aiConfig) {
        context = await this.screenAndSave(userId, reviewId, view, params.aiConfig).catch((e: any) => {
          logger.warn(`[investment-event-review] prepareForAi 筛选失败降级: reviewId=${reviewId}, ${e?.message || e}`);
          return null;
        });
      }
      if (!context) {
        context = await this.getContext(userId, reviewId, view);
      }
    }
    if (!context) return { context: null, overviewBlock: '', stockEventMap: new Map() };
    const overviewBlock = this.buildOverviewBlock(context.included);
    const byId = new Map(context.included.map((e) => [e.eventId, e]));
    const stockEventMap = new Map<string, ReviewEventItem[]>();
    for (const group of context.byStock || []) {
      stockEventMap.set(group.stockCode, group.eventIds.map((id) => byId.get(id)).filter(Boolean) as ReviewEventItem[]);
    }
    return { context, overviewBlock, stockEventMap };
  }

  /** 手动单股 AI 用：读取当前股票纳入事件（优先已保存快照，否则确定性预览，不调用 LLM） */
  async getStockEventsForReview(userId: number, reviewId: number, stockCode: string, rawView?: unknown): Promise<ReviewEventItem[]> {
    const view = parseView(rawView);
    const basics = await this.loadReviewBasics(userId, reviewId);
    if (!basics) return [];
    const scope = await this.buildScope(userId, basics.review, basics.holdings, basics.reviewDate);
    let context = this.getSavedContext(basics.review, view, basics.reviewDate, scope.scopeHash);
    if (!context) {
      context = await this.getContext(userId, reviewId, view);
    }
    if (!context) return [];
    const group = (context.byStock || []).find((g) => g.stockCode === stockCode);
    const ids = new Set(group?.eventIds || []);
    return context.included.filter((e) => ids.has(e.eventId));
  }

  /** 导出格式化函数供 review.provider 逐股注入复用 */
  formatStockEventContextBlock(items: ReviewEventItem[]): string {
    return this.formatStockEventsContext(items);
  }
}

export const investmentEventReviewService = new InvestmentEventReviewService();
