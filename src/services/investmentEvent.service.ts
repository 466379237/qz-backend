import { createHash } from 'node:crypto';
import { eq, and, isNull, like, desc, count, or, inArray, notInArray, ne, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import {
  investmentEvents,
  investmentEventStocks,
  investmentEventRevisions,
  investmentEventStatusHistory,
  investmentEventAnalysisVersions,
  investmentEventSectorLinks,
  aiModes,
  aiModels,
} from '../db/schema.js';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../modules/ai-workflow/llmCallFactor.js';
import { INVESTMENT_EVENT_WORKFLOW_KEY } from '../modules/ai-workflow/rollout.service.js';
import {
  buildCompatFromV2,
  buildInvestmentEventPromptV2,
  directionToLegacyImpact,
  normalizeInvestmentEventStockCode,
  type EventEvidencePack,
} from '../modules/data-analysis/providers/business/investmentEventNormalize.js';
import { investmentEventEvidenceService } from './investmentEventEvidence.service.js';
import { investmentEventSectorService } from './investmentEventSector.service.js';
import {
  EVENT_AI_MODE_CONFIG_KEY,
  EVENT_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from './sysConfig.service.js';
import { logger } from '../utils/logger.js';
import type {
  CreateInvestmentEventDto,
  UpdateInvestmentEventDto,
  InvestmentEventListQuery,
  InvestmentEventItem,
  InvestmentEventStock,
  InvestmentEventStockSource,
  InvestmentEventAnalysisResultV2,
  InvestmentEventAnalysisVersion,
  InvestmentEventImpactDirection,
  InvestmentEventImpactStrength,
  InvestmentEventFactStatus,
  InvestmentEventSectorSummary,
  ImpactAssessmentDto,
} from '../types/index.js';

/** 配置为空时按名称回退的模式名 */
const LEGACY_EVENT_MODE_NAME = '关注事件影响分析';
const IMPACT_DIRECTIONS: InvestmentEventImpactDirection[] = ['POSITIVE', 'NEGATIVE', 'NEUTRAL', 'MIXED', 'UNKNOWN'];
const IMPACT_STRENGTHS: InvestmentEventImpactStrength[] = ['HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

function parseJsonSafe(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function toDateStr(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return formatLocalDate(d);
  }
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return formatLocalDate(d);
}

function formatLocalDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseStrictDateOnly(value: unknown): { ok: boolean; date: string | null } {
  if (value === null || value === undefined || value === '') return { ok: true, date: null };
  const s = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { ok: false, date: null };
  const d = new Date(`${s}T00:00:00`);
  if (Number.isNaN(d.getTime()) || formatLocalDate(d) !== s) return { ok: false, date: null };
  return { ok: true, date: s };
}

function toDbDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function contentHash(title: string, content: string | null, occurredAt: Date): string {
  return createHash('sha256')
    .update(JSON.stringify([title, content || '', occurredAt.toISOString()]))
    .digest('hex');
}

function affectedRowCount(result: any): number {
  return Number(result?.affectedRows ?? result?.[0]?.affectedRows ?? 0);
}

/**
 * 投资关注事件服务 — CRUD + 修订/状态快照 + AI 核验分析版本 + 复盘筛选数据支撑
 */
export class InvestmentEventService {
  /** 解析关注事件 智能体 */
  async resolveEventAiMode(options?: { requireEnabled?: boolean }) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();

    const cfg = await sysConfigService.getByKey(EVENT_AI_MODE_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && cfg.configValue) {
      const modeId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modeId) && modeId > 0) {
        const [mode] = await db
          .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
          .from(aiModes)
          .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
          .limit(1);
        if (mode) {
          if (requireEnabled && !mode.enabled) {
            throw new Error(`关注事件智能体「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
          }
          return mode;
        }
      }
    }

    const [legacy] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, LEGACY_EVENT_MODE_NAME), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!legacy) {
      throw new Error('未配置关注事件智能体，请在常用设置中选择，或先运行 create-event-ai-mode.mjs 种子脚本');
    }
    if (requireEnabled && !legacy.enabled) {
      throw new Error(`关注事件智能体「${legacy.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
    }
    return legacy;
  }

  /** 解析关注事件大模型 */
  async resolveEventAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(EVENT_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('关注事件AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`关注事件AI模型「${model.modelName}」已停用，请在常用设置中切换`);
        }
        return model;
      }
    }

    const fallback = await aiModelService.getDefaultEnabled();
    if (!fallback) {
      throw new Error('未配置可用的AI大模型，请先在 AI 设置中添加并启用默认模型');
    }
    return fallback;
  }

  /** DB 行 → 接口对象（longTerm 0/1 转 boolean，补齐默认值） */
  private serializeEventRow(row: Record<string, any>): InvestmentEventItem {
    return {
      ...row,
      longTerm: Boolean(row.longTerm),
      factStatus: (row.factStatus || 'NOT_CHECKED') as InvestmentEventFactStatus,
      impactDirection: (row.impactDirection || 'UNKNOWN') as InvestmentEventImpactDirection,
      impactStrength: (row.impactStrength || 'UNKNOWN') as InvestmentEventImpactStrength,
    } as unknown as InvestmentEventItem;
  }

  private mapVersionRow(row: Record<string, any>): InvestmentEventAnalysisVersion {
    return {
      ...row,
      id: Number(row.id),
      eventId: Number(row.eventId),
      revisionId: Number(row.revisionId),
      versionNo: Number(row.versionNo),
      parentVersionId: row.parentVersionId != null ? Number(row.parentVersionId) : null,
      workflowRunId: row.workflowRunId != null ? Number(row.workflowRunId) : null,
      aiModeId: row.aiModeId != null ? Number(row.aiModeId) : null,
      aiModelId: row.aiModelId != null ? Number(row.aiModelId) : null,
      longTerm: Boolean(row.longTerm),
      result: parseJsonSafe(row.resultJson) as InvestmentEventAnalysisResultV2 | null,
    } as unknown as InvestmentEventAnalysisVersion;
  }

  /** 分页列表 */
  async getList(userId: number, query: InvestmentEventListQuery = {}) {
    const db = getDb();
    const page = query.page || 1;
    const pageSize = query.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(investmentEvents.userId, userId), isNull(investmentEvents.deletedAt)];
    if (query.status) conditions.push(eq(investmentEvents.status, query.status));
    if (query.level) conditions.push(eq(investmentEvents.level, query.level));
    if (query.aiEvalStatus) conditions.push(eq(investmentEvents.aiEvalStatus, query.aiEvalStatus));
    if (query.factStatus) conditions.push(eq(investmentEvents.factStatus, query.factStatus));
    if (query.impactDirection) conditions.push(eq(investmentEvents.impactDirection, query.impactDirection));
    if (query.keyword) {
      const kw = `%${String(query.keyword).trim()}%`;
      conditions.push(or(like(investmentEvents.title, kw), like(investmentEvents.content, kw)));
    }
    if (query.sector && String(query.sector).trim()) {
      const rawSector = String(query.sector).trim();
      const code = rawSector.toUpperCase();
      const nameLike = `%${rawSector}%`;
      conditions.push(sql`EXISTS (
        SELECT 1 FROM investment_event_sector_links l
        WHERE l.event_id = ${investmentEvents.id}
          AND l.analysis_version_id = ${investmentEvents.currentAnalysisVersionId}
          AND (l.sector_code = ${code} OR l.sector_name LIKE ${nameLike})
      )`);
    }
    if (query.effectiveDate && String(query.effectiveDate).trim()) {
      const d = String(query.effectiveDate).trim();
      conditions.push(sql`${investmentEvents.impactStartDate} IS NOT NULL
        AND ${investmentEvents.impactStartDate} <= ${d}
        AND (${investmentEvents.longTerm} = 1 OR (${investmentEvents.impactEndDate} IS NOT NULL AND ${investmentEvents.impactEndDate} >= ${d}))`);
    }

    const whereClause = and(...conditions);

    const [totalRow] = await db
      .select({ total: count() })
      .from(investmentEvents)
      .where(whereClause);

    const rows = await db
      .select()
      .from(investmentEvents)
      .where(whereClause)
      .orderBy(desc(investmentEvents.followedAt), desc(investmentEvents.id))
      .limit(pageSize)
      .offset(offset);

    const serialized = rows.map((r) => this.serializeEventRow(r as any));
    const listWithStocks = await this.attachStocks(serialized);
    const list = await this.attachListMeta(userId, listWithStocks);

    return {
      list,
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** 列表附加：当前版本 sectors 与 analysisStale */
  private async attachListMeta(userId: number, rows: InvestmentEventItem[]): Promise<InvestmentEventItem[]> {
    if (!rows.length) return rows;
    const db = getDb();
    const versionIds = rows
      .map((r) => Number((r as any).currentAnalysisVersionId || 0))
      .filter((id) => id > 0);
    const versionMap = new Map<number, { revisionId: number }>();
    if (versionIds.length) {
      const versions = await db
        .select({ id: investmentEventAnalysisVersions.id, revisionId: investmentEventAnalysisVersions.revisionId })
        .from(investmentEventAnalysisVersions)
        .where(inArray(investmentEventAnalysisVersions.id, versionIds));
      for (const v of versions) versionMap.set(Number(v.id), { revisionId: Number(v.revisionId) });
    }
    const sectorMap = new Map<number, InvestmentEventSectorSummary[]>();
    if (versionIds.length) {
      const links = await db
        .select()
        .from(investmentEventSectorLinks)
        .where(and(
          eq(investmentEventSectorLinks.userId, userId),
          inArray(investmentEventSectorLinks.analysisVersionId, versionIds),
        ));
      for (const l of links) {
        const arr = sectorMap.get(Number(l.analysisVersionId)) || [];
        arr.push({
          sectorCode: l.sectorCode || null,
          sectorName: l.sectorName || l.rawName || '',
          direction: (l.direction || 'UNKNOWN') as InvestmentEventImpactDirection,
          strength: (l.strength || 'UNKNOWN') as InvestmentEventImpactStrength,
          matchSource: l.matchSource || undefined,
        });
        sectorMap.set(Number(l.analysisVersionId), arr);
      }
    }
    return rows.map((r: any) => {
      const versionId = Number(r.currentAnalysisVersionId || 0);
      const currentRevisionId = Number(r.currentRevisionId || 0);
      const version = versionId ? versionMap.get(versionId) : null;
      return {
        ...r,
        sectors: versionId ? (sectorMap.get(versionId) || []) : [],
        analysisStale: Boolean(version && currentRevisionId && version.revisionId !== currentRevisionId),
      };
    });
  }

  /** 按 ID 获取详情（含关联股票、当前分析版本与板块） */
  async getById(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(investmentEvents)
      .where(and(
        eq(investmentEvents.id, id),
        eq(investmentEvents.userId, userId),
        isNull(investmentEvents.deletedAt),
      ))
      .limit(1);
    if (!row) return null;
    const serialized = this.serializeEventRow(row as any);
    const [withStocks] = await this.attachStocks([serialized]);
    const currentVersionId = Number((row as any).currentAnalysisVersionId || 0);
    let currentAnalysis: InvestmentEventAnalysisVersion | null = null;
    if (currentVersionId) {
      const [v] = await db
        .select()
        .from(investmentEventAnalysisVersions)
        .where(and(
          eq(investmentEventAnalysisVersions.id, currentVersionId),
          eq(investmentEventAnalysisVersions.userId, userId),
        ))
        .limit(1);
      if (v) currentAnalysis = this.mapVersionRow(v as any);
    }
    const sectors = await this.loadSectorSummaries(userId, currentVersionId);
    const analysisStale = Boolean(
      currentAnalysis
      && (row as any).currentRevisionId
      && Number(currentAnalysis.revisionId) !== Number((row as any).currentRevisionId),
    );
    return {
      ...withStocks,
      currentAnalysis,
      sectors,
      analysisStale,
    } as InvestmentEventItem;
  }

  private async loadSectorSummaries(userId: number, versionId: number): Promise<InvestmentEventSectorSummary[]> {
    if (!versionId) return [];
    const db = getDb();
    const links = await db
      .select()
      .from(investmentEventSectorLinks)
      .where(and(
        eq(investmentEventSectorLinks.userId, userId),
        eq(investmentEventSectorLinks.analysisVersionId, versionId),
      ));
    return links.map((l) => ({
      sectorCode: l.sectorCode || null,
      sectorName: l.sectorName || l.rawName || '',
      direction: (l.direction || 'UNKNOWN') as InvestmentEventImpactDirection,
      strength: (l.strength || 'UNKNOWN') as InvestmentEventImpactStrength,
      matchSource: l.matchSource || undefined,
    }));
  }

  /** 分析版本列表 */
  async getAnalyses(userId: number, eventId: number) {
    const db = getDb();
    const [eventRow] = await db
      .select({ id: investmentEvents.id })
      .from(investmentEvents)
      .where(and(eq(investmentEvents.id, eventId), eq(investmentEvents.userId, userId), isNull(investmentEvents.deletedAt)))
      .limit(1);
    if (!eventRow) return null;
    const rows = await db
      .select()
      .from(investmentEventAnalysisVersions)
      .where(and(
        eq(investmentEventAnalysisVersions.eventId, eventId),
        eq(investmentEventAnalysisVersions.userId, userId),
      ))
      .orderBy(desc(investmentEventAnalysisVersions.versionNo));
    return rows.map((r) => this.mapVersionRow(r as any));
  }

  /** 单个分析版本 */
  async getAnalysisVersion(userId: number, eventId: number, versionId: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(investmentEventAnalysisVersions)
      .where(and(
        eq(investmentEventAnalysisVersions.id, versionId),
        eq(investmentEventAnalysisVersions.eventId, eventId),
        eq(investmentEventAnalysisVersions.userId, userId),
      ))
      .limit(1);
    if (!row) return null;
    return this.mapVersionRow(row as any);
  }

  /** 追加事实修订（事务内） */
  private async appendRevisionTx(
    tx: any,
    userId: number,
    eventId: number,
    data: { title: string; content: string | null; occurredAt: Date },
    createdAt: Date,
    backfilled = 0,
  ): Promise<{ id: number; revisionNo: number }> {
    const [maxRow] = await tx
      .select({ maxNo: sql<number>`COALESCE(MAX(${investmentEventRevisions.revisionNo}), 0)` })
      .from(investmentEventRevisions)
      .where(eq(investmentEventRevisions.eventId, eventId));
    const revisionNo = Number(maxRow?.maxNo ?? 0) + 1;
    const inserted = await tx.insert(investmentEventRevisions).values({
      uuid: generateUuid(),
      eventId,
      userId,
      revisionNo,
      title: data.title.slice(0, 200),
      content: data.content,
      occurredAt: data.occurredAt,
      contentHash: contentHash(data.title, data.content, data.occurredAt),
      backfilled,
      createdAt,
    }).$returningId();
    const id = Number(inserted[0]?.id ?? 0);
    return { id, revisionNo };
  }

  /** 追加关注状态快照（事务内） */
  private async appendStatusSnapshotTx(
    tx: any,
    userId: number,
    eventId: number,
    params: {
      factRevisionId?: number | null;
      changeReason: string;
      isDeleted?: boolean;
      createdAt?: Date;
    },
  ): Promise<void> {
    const [eventRow] = await tx
      .select()
      .from(investmentEvents)
      .where(and(eq(investmentEvents.id, eventId), eq(investmentEvents.userId, userId)))
      .limit(1);
    if (!eventRow) return;
    const [maxRow] = await tx
      .select({ maxNo: sql<number>`COALESCE(MAX(${investmentEventStatusHistory.statusVersionNo}), 0)` })
      .from(investmentEventStatusHistory)
      .where(eq(investmentEventStatusHistory.eventId, eventId));
    const statusVersionNo = Number(maxRow?.maxNo ?? 0) + 1;
    const stockRows = await tx
      .select()
      .from(investmentEventStocks)
      .where(and(eq(investmentEventStocks.eventId, eventId), eq(investmentEventStocks.userId, userId)));
    const links = stockRows.map((s: any) => ({
      stockCode: s.stockCode,
      stockName: s.stockName || '',
      impact: s.impact || '',
      reason: s.reason || '',
      source: s.source || 'MANUAL',
    }));
    await tx.insert(investmentEventStatusHistory).values({
      eventId,
      userId,
      statusVersionNo,
      factRevisionId: params.factRevisionId ?? eventRow.currentRevisionId ?? null,
      status: eventRow.status,
      level: eventRow.level,
      followExpireAt: eventRow.followExpireAt ?? null,
      note: eventRow.note ?? null,
      stockLinksJson: links,
      isDeleted: params.isDeleted ? 1 : 0,
      changeReason: params.changeReason,
      backfilled: 0,
      createdAt: params.createdAt ?? new Date(),
    });
  }

  /** 创建事件 + 修订 + 状态快照（可控制是否触发 AI） */
  async create(data: CreateInvestmentEventDto, userId: number, opts?: { triggerAiEval?: boolean }) {
    const title = String(data.title || '').trim();
    if (!title) throw new Error('事件标题不能为空');
    if (!data.occurredAt) throw new Error('发生时间不能为空');
    const occurredAt = new Date(data.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) throw new Error('发生时间无效');

    const now = new Date();
    const db = getDb();
    const createdId = await db.transaction(async (tx: any) => {
      const inserted = await tx
        .insert(investmentEvents)
        .values({
          uuid: generateUuid(),
          userId,
          title: title.slice(0, 200),
          content: data.content?.trim() || null,
          occurredAt,
          followedAt: now,
          followExpireAt: data.followExpireAt ? new Date(data.followExpireAt) : null,
          level: data.level || 'MEDIUM',
          status: data.status || 'FOLLOWING',
          aiEvalStatus: 'PENDING',
          note: data.note?.trim() || null,
          currentRevisionId: null,
          currentAnalysisVersionId: null,
          factStatus: 'NOT_CHECKED',
          impactDirection: 'UNKNOWN',
          impactStrength: 'UNKNOWN',
          impactStartDate: null,
          impactEndDate: null,
          longTerm: 0,
        })
        .$returningId();
      const id = Number(inserted[0]?.id ?? 0);
      if (!id) throw new Error('创建关注事件失败');

      if (Array.isArray(data.stockCodes) && data.stockCodes.length > 0) {
        await this.syncEventStocksWithDb(tx, userId, id, data.stockCodes, 'MANUAL');
      }
      const rev = await this.appendRevisionTx(
        tx, userId, id,
        { title: title.slice(0, 200), content: data.content?.trim() || null, occurredAt },
        now,
      );
      await tx
        .update(investmentEvents)
        .set({ currentRevisionId: rev.id, updatedAt: now })
        .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));
      await this.appendStatusSnapshotTx(tx, userId, id, {
        factRevisionId: rev.id,
        changeReason: 'CREATE',
        isDeleted: false,
        createdAt: now,
      });
      return id;
    });

    logger.info(`关注事件已创建: id=${createdId}, title=${title}`);
    const trigger = opts?.triggerAiEval !== false;
    if (trigger) {
      void this.triggerAiEval(createdId, userId).catch((err) => {
        logger.error(`关注事件自动 AI 评估失败: id=${createdId}, error=${err?.message || err}`);
      });
    }
    return this.getById(userId, createdId);
  }

  /** 批量创建关注事件（只保存事件，不自动触发 AI 评估） */
  async batchCreate(items: CreateInvestmentEventDto[], userId: number) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('导入列表不能为空');
    }
    if (items.length > 100) {
      throw new Error('单次最多导入 100 条事件');
    }

    const results: Awaited<ReturnType<typeof this.getById>>[] = [];
    const errors: Array<{ index: number; title?: string; message: string }> = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        const row = await this.create(item, userId, { triggerAiEval: false });
        results.push(row);
      } catch (error: any) {
        errors.push({
          index: i + 1,
          title: String(item?.title || '').trim() || undefined,
          message: error?.message || '创建失败',
        });
      }
    }

    return {
      successCount: results.length,
      failCount: errors.length,
      errors,
      items: results.filter(Boolean),
    };
  }

  /** 更新事件：事实字段变化生成新修订；状态/股票变化生成状态快照 */
  async update(userId: number, id: number, data: UpdateInvestmentEventDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('关注事件不存在');
    const db = getDb();
    const existingRow: any = existing as any;

    const now = new Date();
    const updateData: Record<string, unknown> = { updatedAt: now };

    let nextTitle = String(existingRow.title || '');
    let nextContent: string | null = existingRow.content ?? null;
    let nextOccurredAt = existingRow.occurredAt instanceof Date ? existingRow.occurredAt : new Date(existingRow.occurredAt);
    let factChanged = false;

    if (data.title !== undefined) {
      const title = String(data.title).trim();
      if (!title) throw new Error('事件标题不能为空');
      nextTitle = title.slice(0, 200);
      if (nextTitle !== String(existingRow.title || '')) factChanged = true;
      updateData.title = nextTitle;
    }
    if (data.content !== undefined) {
      const content = data.content?.trim() || null;
      if (content !== (existingRow.content ?? null)) factChanged = true;
      nextContent = content;
      updateData.content = content;
    }
    if (data.occurredAt !== undefined) {
      const occurred = new Date(data.occurredAt);
      if (Number.isNaN(occurred.getTime())) throw new Error('发生时间无效');
      if (occurred.getTime() !== nextOccurredAt.getTime()) factChanged = true;
      nextOccurredAt = occurred;
      updateData.occurredAt = occurred;
    }
    if (data.level !== undefined) updateData.level = data.level;
    if (data.status !== undefined) updateData.status = data.status;
    if (data.note !== undefined) updateData.note = data.note?.trim() || null;
    if (data.followExpireAt !== undefined) {
      updateData.followExpireAt = data.followExpireAt ? new Date(data.followExpireAt) : null;
    }

    const statusChanged = data.level !== undefined || data.status !== undefined || data.note !== undefined
      || data.followExpireAt !== undefined || data.stockCodes !== undefined;

    await db.transaction(async (tx: any) => {
      await tx
        .update(investmentEvents)
        .set(updateData)
        .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));

      let factRevisionId = existingRow.currentRevisionId ? Number(existingRow.currentRevisionId) : null;
      if (factChanged) {
        const rev = await this.appendRevisionTx(
          tx, userId, id,
          { title: nextTitle, content: nextContent, occurredAt: nextOccurredAt },
          now,
        );
        factRevisionId = rev.id;
        await tx
          .update(investmentEvents)
          .set({ currentRevisionId: rev.id })
          .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));
      }
      if (data.stockCodes !== undefined) {
        await this.syncEventStocksWithDb(tx, userId, id, data.stockCodes, 'MANUAL');
      }
      if (factChanged || statusChanged) {
        await this.appendStatusSnapshotTx(tx, userId, id, {
          factRevisionId,
          changeReason: 'UPDATE',
          isDeleted: false,
          createdAt: now,
        });
      }
    });

    return this.getById(userId, id);
  }

  /** 软删除（追加删除状态快照，AS_OF 历史仍可回放删除前状态） */
  async remove(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('关注事件不存在');
    const db = getDb();
    const now = new Date();
    await db.transaction(async (tx: any) => {
      await tx
        .update(investmentEvents)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));
      await this.appendStatusSnapshotTx(tx, userId, id, {
        factRevisionId: (existing as any).currentRevisionId ?? null,
        changeReason: 'DELETE',
        isDeleted: true,
        createdAt: now,
      });
    });
  }

  /**
   * 按股票代码查询关联事件（兼容旧接口，个人复盘新页面改用统一事件上下文）
   */
  async getEventsByStock(userId: number, stockCode: string) {
    const db = getDb();
    const code = normalizeInvestmentEventStockCode(String(stockCode || ''));
    if (!code) return [];

    const rows = await db
      .select({
        event: investmentEvents,
        impact: investmentEventStocks.impact,
        linkSource: investmentEventStocks.source,
      })
      .from(investmentEventStocks)
      .innerJoin(investmentEvents, eq(investmentEventStocks.eventId, investmentEvents.id))
      .where(and(
        eq(investmentEventStocks.userId, userId),
        eq(investmentEventStocks.stockCode, code),
        isNull(investmentEvents.deletedAt),
      ))
      .orderBy(desc(investmentEvents.followedAt), desc(investmentEvents.id));

    return rows.map((r) => ({
      ...this.serializeEventRow(r.event as any),
      impact: r.impact || undefined,
      linkSource: r.linkSource,
    }));
  }

  /** 关联股票全量覆盖/合并保存（公开入口，内部委托 db 版本） */
  async syncEventStocks(
    userId: number,
    eventId: number,
    stocks: Array<{ stockCode: string; stockName?: string; impact?: string; reason?: string }>,
    source: InvestmentEventStockSource,
  ) {
    await this.syncEventStocksWithDb(getDb(), userId, eventId, stocks, source);
  }

  /** 关联股票合并保存（支持事务 tx） */
  private async syncEventStocksWithDb(
    dbOrTx: any,
    userId: number,
    eventId: number,
    stocks: Array<{ stockCode: string; stockName?: string; impact?: string; reason?: string }>,
    source: InvestmentEventStockSource,
  ) {
    const valid = (stocks || [])
      .map((s) => ({
        stockCode: normalizeInvestmentEventStockCode(String(s?.stockCode || '')),
        stockName: String(s?.stockName || '').trim(),
        impact: String(s?.impact || '').trim(),
        reason: String(s?.reason || '').trim(),
      }))
      .filter((s) => s.stockCode);
    const codes = Array.from(new Set(valid.map((s) => s.stockCode)));

    if (codes.length > 0) {
      const notIn = notInArray(investmentEventStocks.stockCode, codes);
      await dbOrTx
        .delete(investmentEventStocks)
        .where(and(
          eq(investmentEventStocks.eventId, eventId),
          eq(investmentEventStocks.userId, userId),
          eq(investmentEventStocks.source, source),
          notIn,
        ));
    } else {
      await dbOrTx
        .delete(investmentEventStocks)
        .where(and(
          eq(investmentEventStocks.eventId, eventId),
          eq(investmentEventStocks.userId, userId),
          eq(investmentEventStocks.source, source),
        ));
    }

    if (codes.length === 0) return;

    const existingRows = await dbOrTx
      .select({ stockCode: investmentEventStocks.stockCode })
      .from(investmentEventStocks)
      .where(and(
        eq(investmentEventStocks.eventId, eventId),
        eq(investmentEventStocks.userId, userId),
        inArray(investmentEventStocks.stockCode, codes),
      ));
    const existingSet = new Set(existingRows.map((r: any) => r.stockCode));

    const toInsert = valid
      .filter((s) => !existingSet.has(s.stockCode))
      .filter((s, idx, arr) => arr.findIndex((x) => x.stockCode === s.stockCode) === idx);

    if (toInsert.length > 0) {
      await dbOrTx.insert(investmentEventStocks).values(toInsert.map((s) => ({
        uuid: generateUuid(),
        eventId,
        userId,
        stockCode: s.stockCode,
        stockName: s.stockName || '',
        impact: s.impact || null,
        reason: s.reason || null,
        source,
      })));
    }
  }

  /** 为事件列表/详情批量附带关联股票 */
  private async attachStocks(rows: InvestmentEventItem[]): Promise<InvestmentEventItem[]> {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id);
    const db = getDb();
    const stockRows = await db
      .select()
      .from(investmentEventStocks)
      .where(inArray(investmentEventStocks.eventId, ids))
      .orderBy(investmentEventStocks.createdAt);
    const map = new Map<number, InvestmentEventStock[]>();
    for (const s of stockRows) {
      const arr = map.get(s.eventId) || [];
      arr.push({
        id: s.id,
        eventId: s.eventId,
        stockCode: s.stockCode,
        stockName: s.stockName || undefined,
        impact: s.impact || undefined,
        reason: s.reason,
        source: s.source as InvestmentEventStockSource,
      });
      map.set(s.eventId, arr);
    }
    return rows.map((r) => ({ ...r, stocks: map.get(r.id) || [] }));
  }

  /** 触发 AI 评估（默认异步，不阻塞 HTTP） */
  async triggerAiEval(
    eventId: number,
    userId: number,
    options?: { awaitResult?: boolean; preserveManualPeriod?: boolean },
  ) {
    const event = await this.getById(userId, eventId);
    if (!event) throw new Error('关注事件不存在');
    if (event.aiEvalStatus === 'AI_RUNNING') {
      throw new Error('AI 评估正在运行中，请稍候');
    }

    if (options?.awaitResult) {
      return this.runAiEval(eventId, userId, options);
    }

    void this.runAiEval(eventId, userId, options).catch((err) => {
      logger.error(`关注事件 AI 评估失败: id=${eventId}, error=${err?.message || err}`);
    });
    return event;
  }

  /** @deprecated 请使用 triggerAiEval */
  runAiEvalAsync(eventId: number, userId: number) {
    return this.triggerAiEval(eventId, userId);
  }

  /** 执行 AI 评估（v2：证据包 → 工作流 → 写节点版本化落库） */
  async runAiEval(eventId: number, userId: number, options?: { preserveManualPeriod?: boolean }) {
    const event = await this.getById(userId, eventId);
    if (!event) throw new Error('关注事件不存在');
    const db = getDb();
    const now = new Date();

    // 原子抢占 AI_RUNNING，防并发重复跑
    const claimRes = await db
      .update(investmentEvents)
      .set({ aiEvalStatus: 'AI_RUNNING', updatedAt: now })
      .where(and(
        eq(investmentEvents.id, eventId),
        eq(investmentEvents.userId, userId),
        isNull(investmentEvents.deletedAt),
        ne(investmentEvents.aiEvalStatus, 'AI_RUNNING'),
      ));
    if (affectedRowCount(claimRes) === 0) {
      throw new Error('AI 评估正在运行中，请稍候');
    }

    const eventRow: any = event as any;
    const currentRevisionId = Number(eventRow.currentRevisionId || 0);
    let revision: { id: number; title: string; content: string | null; occurredAt: Date } | null = null;
    if (currentRevisionId) {
      const [revRow] = await db
        .select()
        .from(investmentEventRevisions)
        .where(and(eq(investmentEventRevisions.id, currentRevisionId), eq(investmentEventRevisions.eventId, eventId)))
        .limit(1);
      if (revRow) {
        revision = {
          id: Number(revRow.id),
          title: revRow.title,
          content: revRow.content ?? null,
          occurredAt: new Date(revRow.occurredAt),
        };
      }
    }
    if (!revision) {
      revision = {
        id: 0,
        title: event.title,
        content: event.content ?? null,
        occurredAt: new Date(event.occurredAt),
      };
    }

    try {
      const mode = await this.resolveEventAiMode();
      const model = await this.resolveEventAiModel();
      const modeFactor = await resolveModeLlmCallFactor(Number(mode.id));

      let evidencePack: EventEvidencePack;
      try {
        evidencePack = await investmentEventEvidenceService.fetchEvidence({
          event: { title: event.title, occurredAt: event.occurredAt, content: event.content },
          revision,
        });
      } catch (e: any) {
        logger.warn(`事件证据检索异常（降级空证据）: eventId=${eventId}, ${e?.message || e}`);
        evidencePack = {
          fetchedAt: new Date().toISOString(),
          factEvidence: [],
          historyCandidates: [],
          searchErrors: [{ queryType: 'FACT', code: 'MX_ERROR' }],
          queries: [],
        };
      }

      const prompt = buildInvestmentEventPromptV2({
        event: {
          title: revision.title,
          content: revision.content,
          occurredAt: revision.occurredAt,
          level: event.level,
          status: event.status,
        },
        evidencePack,
      });

      const preserveManualPeriod = options?.preserveManualPeriod !== false;
      const outcome = await runWorkflow({
        workflowKey: INVESTMENT_EVENT_WORKFLOW_KEY,
        userId,
        input: {
          prompt,
          evidencePack,
          eventId,
          revisionId: revision.id,
          triggerType: 'AI',
          preserveManualPeriod,
          aiModeId: Number(mode.id),
          aiModelId: Number(model.id),
        },
        bizKey: `investment_event:${eventId}:rev:${revision.id}:${generateUuid()}`,
        triggerType: 'API',
        expectedLlmCalls: modeFactor.factor,
      });

      const output = (outcome.output ?? {}) as Record<string, any>;
      const versionId = Number(output.versionId ?? NaN);
      if ((outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') || !Number.isFinite(versionId) || versionId <= 0) {
        const blocked = Boolean(output.shadowBlocked);
        if (blocked) {
          throw new Error('写开关未开启，分析结果未保存');
        }
        throw new Error(
          `投资事件解读工作流未产出可用结果: status=${outcome.status}, error=${outcome.errorMessage || '-'}`,
        );
      }

      logger.info(`关注事件 AI 评估完成: id=${eventId}, versionId=${versionId}`);
      return this.getById(userId, eventId);
    } catch (error: any) {
      const errMsg = String(error?.message || error || 'AI 评估失败').slice(0, 480);
      await db
        .update(investmentEvents)
        .set({ aiEvalStatus: 'AI_ERROR', aiSuggest: errMsg, updatedAt: new Date() })
        .where(and(
          eq(investmentEvents.id, eventId),
          eq(investmentEvents.userId, userId),
          isNull(investmentEvents.deletedAt),
          eq(investmentEvents.aiEvalStatus, 'AI_RUNNING'),
        ));
      throw error;
    }
  }

  /** 写节点回调：固定事务落库分析版本 + 板块关系 + 事件当前指针/关联股票 */
  async persistAnalysisVersionFromWorkflow(params: {
    userId: number;
    runId: number;
    payload: {
      eventId: number;
      revisionId: number;
      triggerType: 'AI' | 'MANUAL_CORRECTION';
      analysis: InvestmentEventAnalysisResultV2;
      partial: boolean;
      preserveManualPeriod: boolean;
      aiModeId?: number | null;
      aiModelId?: number | null;
    };
  }): Promise<{ versionId: number; versionNo: number }> {
    const { userId, runId, payload } = params;
    const db = getDb();
    const analysis = JSON.parse(JSON.stringify(payload.analysis)) as InvestmentEventAnalysisResultV2;

    return db.transaction(async (tx: any) => {
      const [eventRow] = await tx
        .select()
        .from(investmentEvents)
        .where(and(eq(investmentEvents.id, payload.eventId), eq(investmentEvents.userId, userId)))
        .limit(1);
      if (!eventRow) throw new Error('关注事件不存在');
      if (payload.revisionId > 0) {
        const [revRow] = await tx
          .select({ id: investmentEventRevisions.id })
          .from(investmentEventRevisions)
          .where(and(
            eq(investmentEventRevisions.id, payload.revisionId),
            eq(investmentEventRevisions.eventId, payload.eventId),
            eq(investmentEventRevisions.userId, userId),
          ))
          .limit(1);
        if (!revRow) throw new Error('事件原文修订不存在或不属于该事件');
      }

      // 保留人工有效期修正
      const currentVersionId = Number(eventRow.currentAnalysisVersionId || 0);
      if (payload.preserveManualPeriod && currentVersionId) {
        const [manualVer] = await tx
          .select()
          .from(investmentEventAnalysisVersions)
          .where(eq(investmentEventAnalysisVersions.id, currentVersionId))
          .limit(1);
        if (manualVer && manualVer.triggerType === 'MANUAL_CORRECTION') {
          analysis.impact.startDate = manualVer.impactStartDate ? String(manualVer.impactStartDate).slice(0, 10) : null;
          analysis.impact.endDate = manualVer.impactEndDate ? String(manualVer.impactEndDate).slice(0, 10) : null;
          analysis.impact.longTerm = Boolean(manualVer.longTerm);
          analysis.meta = {
            ...(analysis.meta || {}),
            periodPreservedFromVersionId: Number(manualVer.id),
          };
        }
      }

      const [maxRow] = await tx
        .select({ maxNo: sql<number>`COALESCE(MAX(${investmentEventAnalysisVersions.versionNo}), 0)` })
        .from(investmentEventAnalysisVersions)
        .where(eq(investmentEventAnalysisVersions.eventId, payload.eventId));
      const versionNo = Number(maxRow?.maxNo ?? 0) + 1;

      const factStatus = (analysis.verification?.status || 'UNVERIFIABLE') as InvestmentEventFactStatus;
      const impactDirection = (analysis.impact?.direction || 'UNKNOWN') as InvestmentEventImpactDirection;
      const impactStrength = (analysis.impact?.strength || 'UNKNOWN') as InvestmentEventImpactStrength;
      const startDate = analysis.impact?.startDate || null;
      const endDate = analysis.impact?.longTerm ? null : (analysis.impact?.endDate || null);
      const longTerm = Boolean(analysis.impact?.longTerm);
      const generatedAt = toDbDate(analysis.generatedAt) ?? new Date();
      const informationCutoffAt = toDbDate(analysis.informationCutoffAt) ?? generatedAt;

      const inserted = await tx.insert(investmentEventAnalysisVersions).values({
        uuid: generateUuid(),
        eventId: payload.eventId,
        userId,
        revisionId: payload.revisionId,
        versionNo,
        triggerType: payload.triggerType,
        parentVersionId: payload.triggerType === 'MANUAL_CORRECTION' ? (currentVersionId || null) : null,
        workflowRunId: payload.triggerType === 'AI' ? runId : null,
        aiModeId: payload.aiModeId ?? null,
        aiModelId: payload.aiModelId ?? null,
        schemaVersion: analysis.schemaVersion || 'investment-event-analysis/v2',
        resultJson: analysis,
        factStatus,
        impactDirection,
        impactStrength,
        impactStartDate: startDate,
        impactEndDate: endDate,
        longTerm: longTerm ? 1 : 0,
        informationCutoffAt,
        generatedAt,
        status: payload.partial ? 'PARTIAL' : 'SUCCESS',
        errorCode: analysis.verification?.errorCode ?? null,
      }).$returningId();
      const versionId = Number(inserted[0]?.id ?? 0);

      await this.insertSectorLinksTx(tx, userId, payload.eventId, versionId, analysis.impact?.sectors || []);

      const currentRevisionId = Number(eventRow.currentRevisionId || 0);
      const revisionMatches = payload.revisionId === currentRevisionId;
      if (revisionMatches) {
        const compat = buildCompatFromV2(analysis);
        await tx
          .update(investmentEvents)
          .set({
            currentAnalysisVersionId: versionId,
            aiEvalStatus: payload.partial ? 'AI_PARTIAL' : 'AI_DONE',
            aiSuggest: compat.aiSuggest,
            aiRaw: compat.aiRaw,
            evaluatedAt: generatedAt,
            factStatus,
            impactDirection,
            impactStrength,
            impactStartDate: startDate,
            impactEndDate: endDate,
            longTerm: longTerm ? 1 : 0,
            updatedAt: new Date(),
          })
          .where(and(eq(investmentEvents.id, payload.eventId), eq(investmentEvents.userId, userId)));

        const affectedStocks = (analysis.impact?.stocks || [])
          .map((s) => ({
            stockCode: normalizeInvestmentEventStockCode(String(s?.code || '')),
            stockName: s.name || '',
            impact: directionToLegacyImpact(s.direction || 'UNKNOWN'),
            reason: s.reason || '',
          }))
          .filter((s) => s.stockCode);
        await this.syncEventStocksWithDb(tx, userId, payload.eventId, affectedStocks, 'AI');
        await this.appendStatusSnapshotTx(tx, userId, payload.eventId, {
          factRevisionId: payload.revisionId,
          changeReason: 'AI_STOCK_SYNC',
          isDeleted: false,
        });
      } else {
        // 原文已变更：版本仍绑定旧修订保存，但不覆盖当前指针；解除运行态防轮询卡死
        await tx
          .update(investmentEvents)
          .set({ aiEvalStatus: 'AI_DONE', updatedAt: new Date() })
          .where(and(
            eq(investmentEvents.id, payload.eventId),
            eq(investmentEvents.userId, userId),
            eq(investmentEvents.aiEvalStatus, 'AI_RUNNING'),
          ));
      }

      return { versionId, versionNo };
    });
  }

  /** 写入分析板块关系（事务内；先删同版本旧关系保证幂等） */
  private async insertSectorLinksTx(
    tx: any,
    userId: number,
    eventId: number,
    versionId: number,
    sectors: InvestmentEventAnalysisResultV2['impact']['sectors'],
  ) {
    await tx
      .delete(investmentEventSectorLinks)
      .where(eq(investmentEventSectorLinks.analysisVersionId, versionId));
    if (!Array.isArray(sectors) || sectors.length === 0) return;
    const rows = sectors.slice(0, 20).map((s) => ({
      eventId,
      userId,
      analysisVersionId: versionId,
      rawName: String(s.rawName || s.sectorName || '').slice(0, 128),
      sectorCode: s.sectorCode ? String(s.sectorCode).slice(0, 32) : null,
      sectorName: String(s.sectorName || s.rawName || '').slice(0, 64),
      direction: String(s.direction || 'UNKNOWN'),
      strength: String(s.strength || 'UNKNOWN'),
      relevance: s.relevance === 'INDIRECT' ? 'INDIRECT' : 'DIRECT',
      matchSource: String(s.matchSource || 'AI'),
      reason: s.reason || null,
      confidence: s.confidence != null ? String(s.confidence) : null,
    }));
    await tx.insert(investmentEventSectorLinks).values(rows);
  }

  /** 人工修正影响评估：复制当前版本生成 MANUAL_CORRECTION 新版本 */
  async applyImpactCorrection(userId: number, id: number, dto: ImpactAssessmentDto) {
    const db = getDb();
    const [eventRow] = await db
      .select()
      .from(investmentEvents)
      .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId), isNull(investmentEvents.deletedAt)))
      .limit(1);
    if (!eventRow) throw new Error('关注事件不存在');
    const [sourceVersion] = eventRow.currentAnalysisVersionId
      ? await db
          .select()
          .from(investmentEventAnalysisVersions)
          .where(eq(investmentEventAnalysisVersions.id, Number(eventRow.currentAnalysisVersionId)))
          .limit(1)
      : await db
          .select()
          .from(investmentEventAnalysisVersions)
          .where(and(eq(investmentEventAnalysisVersions.eventId, id), eq(investmentEventAnalysisVersions.userId, userId)))
          .orderBy(desc(investmentEventAnalysisVersions.versionNo))
          .limit(1);
    if (!sourceVersion) throw new Error('尚无分析版本，无法进行人工修正');

    const baseResult = parseJsonSafe(sourceVersion.resultJson) as InvestmentEventAnalysisResultV2 | null;
    if (!baseResult || typeof baseResult !== 'object') throw new Error('当前分析版本结果异常，无法人工修正');
    const analysis: InvestmentEventAnalysisResultV2 = JSON.parse(JSON.stringify(baseResult));
    analysis.impact = analysis.impact || ({} as any);

    if (dto.impactStartDate !== undefined) {
      const r = parseStrictDateOnly(dto.impactStartDate);
      if (!r.ok) throw new Error('影响开始日期格式无效（需 YYYY-MM-DD）');
      analysis.impact.startDate = r.date;
    }
    if (dto.impactEndDate !== undefined) {
      const r = parseStrictDateOnly(dto.impactEndDate);
      if (!r.ok) throw new Error('影响结束日期格式无效（需 YYYY-MM-DD）');
      analysis.impact.endDate = r.date;
    }
    if (dto.longTerm !== undefined) analysis.impact.longTerm = Boolean(dto.longTerm);
    if (analysis.impact.longTerm) analysis.impact.endDate = null;
    if (analysis.impact.startDate && analysis.impact.endDate && analysis.impact.endDate < analysis.impact.startDate) {
      throw new Error('影响结束日期不能早于开始日期');
    }
    if (dto.direction !== undefined) {
      if (!IMPACT_DIRECTIONS.includes(dto.direction)) throw new Error('影响方向参数无效');
      analysis.impact.direction = dto.direction;
    }
    if (dto.strength !== undefined) {
      if (!IMPACT_STRENGTHS.includes(dto.strength)) throw new Error('影响强度参数无效');
      analysis.impact.strength = dto.strength;
    }
    if (dto.sectors !== undefined) {
      if (!Array.isArray(dto.sectors)) throw new Error('板块列表格式无效');
      if (dto.sectors.length > 20) throw new Error('涉及板块最多 20 个');
      const mapped = dto.sectors
        .map((s) => {
          const name = String(s.sectorName || s.rawName || '').trim();
          if (!name) return null;
          const dir = s.direction && IMPACT_DIRECTIONS.includes(s.direction) ? s.direction : (analysis.impact.direction || 'UNKNOWN');
          const str = s.strength && IMPACT_STRENGTHS.includes(s.strength) ? s.strength : (analysis.impact.strength || 'UNKNOWN');
          return {
            rawName: String(s.rawName || name).trim(),
            sectorCode: s.sectorCode ? String(s.sectorCode).trim() || null : null,
            sectorName: name,
            direction: dir,
            strength: str,
            relevance: s.relevance === 'INDIRECT' ? 'INDIRECT' as const : 'DIRECT' as const,
            reason: s.reason ? String(s.reason).slice(0, 200) : undefined,
            confidence: null,
          };
        })
        .filter(Boolean) as any[];
      const resolved = await investmentEventSectorService.resolveSectors(userId, mapped);
      analysis.impact.sectors = resolved.map((s) => ({ ...s, matchSource: 'MANUAL' as const }));
    }

    const now = new Date();
    analysis.generatedAt = now.toISOString();
    analysis.informationCutoffAt = now.toISOString();
    analysis.meta = {
      ...(analysis.meta || {}),
      triggerType: 'MANUAL_CORRECTION',
      correctedAt: now.toISOString(),
      parentVersionId: Number(sourceVersion.id),
    };

    return db.transaction(async (tx: any) => {
      const [maxRow] = await tx
        .select({ maxNo: sql<number>`COALESCE(MAX(${investmentEventAnalysisVersions.versionNo}), 0)` })
        .from(investmentEventAnalysisVersions)
        .where(eq(investmentEventAnalysisVersions.eventId, id));
      const versionNo = Number(maxRow?.maxNo ?? 0) + 1;
      const factStatus = (analysis.verification?.status || 'UNVERIFIABLE') as InvestmentEventFactStatus;
      const direction = (analysis.impact.direction || 'UNKNOWN') as InvestmentEventImpactDirection;
      const strength = (analysis.impact.strength || 'UNKNOWN') as InvestmentEventImpactStrength;
      const startDate = analysis.impact.startDate || null;
      const endDate = analysis.impact.longTerm ? null : (analysis.impact.endDate || null);
      const longTerm = Boolean(analysis.impact.longTerm);

      const inserted = await tx.insert(investmentEventAnalysisVersions).values({
        uuid: generateUuid(),
        eventId: id,
        userId,
        revisionId: Number(sourceVersion.revisionId),
        versionNo,
        triggerType: 'MANUAL_CORRECTION',
        parentVersionId: Number(sourceVersion.id),
        workflowRunId: null,
        aiModeId: null,
        aiModelId: null,
        schemaVersion: analysis.schemaVersion || 'investment-event-analysis/v2',
        resultJson: analysis,
        factStatus,
        impactDirection: direction,
        impactStrength: strength,
        impactStartDate: startDate,
        impactEndDate: endDate,
        longTerm: longTerm ? 1 : 0,
        informationCutoffAt: now,
        generatedAt: now,
        status: 'SUCCESS',
        errorCode: null,
      }).$returningId();
      const versionId = Number(inserted[0]?.id ?? 0);
      await this.insertSectorLinksTx(tx, userId, id, versionId, analysis.impact.sectors || []);
      const compat = buildCompatFromV2(analysis);
      await tx
        .update(investmentEvents)
        .set({
          currentAnalysisVersionId: versionId,
          factStatus,
          impactDirection: direction,
          impactStrength: strength,
          impactStartDate: startDate,
          impactEndDate: endDate,
          longTerm: longTerm ? 1 : 0,
          aiSuggest: compat.aiSuggest,
          aiRaw: compat.aiRaw,
          updatedAt: now,
        })
        .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));
      return versionId;
    }).then(() => this.getById(userId, id));
  }
}

export const investmentEventService = new InvestmentEventService();
