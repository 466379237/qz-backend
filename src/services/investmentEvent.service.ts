import { eq, and, isNull, like, desc, count, or, inArray, notInArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { investmentEvents, investmentEventStocks, aiModes, aiModels } from '../db/schema.js';
import { aiModeService } from '../modules/data-analysis/providers/aiMode.provider.js';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import { stockPriceService } from '../modules/data-fetch/providers/stockPrice.provider.js';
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
  InvestmentEventAiEvalStatus,
  InvestmentEventItem,
  InvestmentEventStock,
  InvestmentEventStockSource,
} from '../types/index.js';

/** 配置为空时按名称回退的模式名 */
const LEGACY_EVENT_MODE_NAME = '关注事件影响分析';

/** AI 结构化输出 */
export interface InvestmentEventAiParsed {
  summary: string;
  suggest: string;
  themes: Array<{ name: string; reason?: string }>;
  affectedStocks: Array<{
    code: string;
    name: string;
    impact?: string;
    reason?: string;
    price?: number | null;
    changePct?: number | null;
    dataDate?: string | null;
  }>;
  affectedSectors: Array<{ name: string; reason?: string }>;
}

/**
 * 投资关注事件服务 — CRUD + AI 影响评估
 */
export class InvestmentEventService {
  /** 解析关注事件 AI 模式 */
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
            throw new Error(`关注事件AI模式「${mode.modeName}」已停用，请在常用设置中切换为启用中的模式`);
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
      throw new Error('未配置关注事件AI模式，请在常用设置中选择，或先运行 create-event-ai-mode.mjs 种子脚本');
    }
    if (requireEnabled && !legacy.enabled) {
      throw new Error(`关注事件AI模式「${legacy.modeName}」已停用，请在常用设置中切换为启用中的模式`);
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
    if (query.keyword) {
      const kw = `%${String(query.keyword).trim()}%`;
      conditions.push(or(like(investmentEvents.title, kw), like(investmentEvents.content, kw)));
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

    // 附带关联股票（手动 + AI 自动）
    // 注：DB 行的 Date 字段与 DTO 的 string 声明不一致（历史设计），经 unknown 显式双转保持原行为
    const listWithStocks = await this.attachStocks(rows as unknown as InvestmentEventItem[]);

    return {
      list: listWithStocks,
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** 按 ID 获取详情 */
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
    const [withStocks] = await this.attachStocks([row as unknown as InvestmentEventItem]);
    return withStocks;
  }

  /** 创建事件并异步触发 AI 评估 */
  async create(data: CreateInvestmentEventDto, userId: number) {
    const db = getDb();
    const title = String(data.title || '').trim();
    if (!title) throw new Error('事件标题不能为空');
    if (!data.occurredAt) throw new Error('发生时间不能为空');

    const now = new Date();
    const result = await db
      .insert(investmentEvents)
      .values({
        uuid: generateUuid(),
        userId,
        title,
        content: data.content?.trim() || null,
        occurredAt: new Date(data.occurredAt),
        followedAt: now,
        // 关注到期时间：传入则按传入值，否则不限期
        followExpireAt: data.followExpireAt ? new Date(data.followExpireAt) : null,
        level: data.level || 'MEDIUM',
        status: data.status || 'FOLLOWING',
        aiEvalStatus: 'PENDING',
        note: data.note?.trim() || null,
      })
      .$returningId();

    const id = result[0]?.id;
    if (!id) throw new Error('创建关注事件失败');

    // 手动关联股票（MANUAL source，全量覆盖式保存）
    if (Array.isArray(data.stockCodes) && data.stockCodes.length > 0) {
      await this.syncEventStocks(userId, id, data.stockCodes, 'MANUAL');
    }

    logger.info(`关注事件已创建: id=${id}, title=${title}`);
    void this.triggerAiEval(id, userId).catch((err) => {
      logger.error(`关注事件自动 AI 评估失败: id=${id}, error=${err?.message || err}`);
    });

    return this.getById(userId, id);
  }

  /** 批量创建关注事件（每条独立触发 AI 评估） */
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
        const row = await this.create(item, userId);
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

  /** 更新事件 */
  async update(userId: number, id: number, data: UpdateInvestmentEventDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('关注事件不存在');

    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (data.title !== undefined) {
      const title = String(data.title).trim();
      if (!title) throw new Error('事件标题不能为空');
      updateData.title = title;
    }
    if (data.content !== undefined) updateData.content = data.content?.trim() || null;
    if (data.occurredAt !== undefined) updateData.occurredAt = new Date(data.occurredAt);
    if (data.level !== undefined) updateData.level = data.level;
    if (data.status !== undefined) updateData.status = data.status;
    if (data.note !== undefined) updateData.note = data.note?.trim() || null;
    // 关注到期时间：undefined=不改，null=改为不限期
    if (data.followExpireAt !== undefined) {
      updateData.followExpireAt = data.followExpireAt ? new Date(data.followExpireAt) : null;
    }

    const db = getDb();
    await db
      .update(investmentEvents)
      .set(updateData)
      .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));

    // 手动关联股票全量覆盖（传空数组表示清空手动关联）
    if (data.stockCodes !== undefined) {
      await this.syncEventStocks(userId, id, data.stockCodes, 'MANUAL');
    }

    return this.getById(userId, id);
  }

  /** 软删除 */
  async remove(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('关注事件不存在');

    const db = getDb();
    await db
      .update(investmentEvents)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(investmentEvents.id, id), eq(investmentEvents.userId, userId)));
  }

  /**
   * 按股票代码查询关联事件（个人复盘展示「事件最新进展」用）
   * 返回事件主表字段 + 该股在此事件中的影响方向/来源，按关注时间倒序
   */
  async getEventsByStock(userId: number, stockCode: string) {
    const db = getDb();
    const code = this.normalizeStockCode(String(stockCode || ''));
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
      ...r.event,
      impact: r.impact || undefined,
      linkSource: r.linkSource,
    }));
  }

  /**
   * 关联股票全量覆盖/合并保存
   * 合并策略（对齐需求「AI 自动同步不删除手动关联」）：
   * - 同一 source 全量覆盖：删除该 source 下已不在新列表中的记录；
   * - 不同 source 追加：已存在（任意 source）的股票不重复插入，AI 同步不覆盖手动关联；
   * - 空列表表示清空该 source 的全部关联。
   */
  async syncEventStocks(
    userId: number,
    eventId: number,
    stocks: Array<{ stockCode: string; stockName?: string; impact?: string; reason?: string }>,
    source: InvestmentEventStockSource,
  ) {
    const db = getDb();
    const valid = (stocks || [])
      .map((s) => ({
        stockCode: this.normalizeStockCode(String(s?.stockCode || '')),
        stockName: String(s?.stockName || '').trim(),
        impact: String(s?.impact || '').trim(),
        reason: String(s?.reason || '').trim(),
      }))
      .filter((s) => s.stockCode);
    const codes = Array.from(new Set(valid.map((s) => s.stockCode)));

    // 删除该 source 下已不在新列表中的旧关联
    if (codes.length > 0) {
      const notIn = notInArray(investmentEventStocks.stockCode, codes);
      await db
        .delete(investmentEventStocks)
        .where(and(
          eq(investmentEventStocks.eventId, eventId),
          eq(investmentEventStocks.userId, userId),
          eq(investmentEventStocks.source, source),
          notIn,
        ));
    } else {
      await db
        .delete(investmentEventStocks)
        .where(and(
          eq(investmentEventStocks.eventId, eventId),
          eq(investmentEventStocks.userId, userId),
          eq(investmentEventStocks.source, source),
        ));
    }

    if (codes.length === 0) return;

    // 已存在的关联（任意 source）不再重复插入，避免同事件同股票多行
    const existingRows = await db
      .select({ stockCode: investmentEventStocks.stockCode })
      .from(investmentEventStocks)
      .where(and(
        eq(investmentEventStocks.eventId, eventId),
        eq(investmentEventStocks.userId, userId),
        inArray(investmentEventStocks.stockCode, codes),
      ));
    const existingSet = new Set(existingRows.map((r) => r.stockCode));

    const toInsert = valid
      .filter((s) => !existingSet.has(s.stockCode))
      .filter((s, idx, arr) => arr.findIndex((x) => x.stockCode === s.stockCode) === idx);

    if (toInsert.length > 0) {
      await db.insert(investmentEventStocks).values(toInsert.map((s) => ({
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
  async triggerAiEval(eventId: number, userId: number, options?: { awaitResult?: boolean }) {
    const event = await this.getById(userId, eventId);
    if (!event) throw new Error('关注事件不存在');
    if (event.aiEvalStatus === 'AI_RUNNING') {
      throw new Error('AI 评估正在运行中，请稍候');
    }

    if (options?.awaitResult) {
      return this.runAiEval(eventId, userId);
    }

    void this.runAiEval(eventId, userId).catch((err) => {
      logger.error(`关注事件 AI 评估失败: id=${eventId}, error=${err?.message || err}`);
    });
    return event;
  }

  /** @deprecated 请使用 triggerAiEval */
  runAiEvalAsync(eventId: number, userId: number) {
    return this.triggerAiEval(eventId, userId);
  }

  /** 执行 AI 评估 */
  async runAiEval(eventId: number, userId: number) {
    const event = await this.getById(userId, eventId);
    if (!event) throw new Error('关注事件不存在');
    if (event.aiEvalStatus === 'AI_RUNNING') {
      throw new Error('AI 评估正在运行中，请稍候');
    }

    const db = getDb();
    await db
      .update(investmentEvents)
      .set({ aiEvalStatus: 'AI_RUNNING', updatedAt: new Date() })
      .where(and(eq(investmentEvents.id, eventId), eq(investmentEvents.userId, userId)));

    try {
      const mode = await this.resolveEventAiMode();
      const model = await this.resolveEventAiModel();
      const input = this.buildUserInput(event);
      const result = await aiModeService.run(mode.id, {
        modelId: model.id,
        input,
      });

      const parsed = await this.parseAndEnrichResult(result);
      const aiSuggest = this.buildAiSuggest(parsed, result);
      const aiRaw = JSON.stringify(parsed, null, 2);

      await db
        .update(investmentEvents)
        .set({
          aiEvalStatus: 'AI_DONE',
          aiSuggest,
          aiRaw,
          evaluatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(investmentEvents.id, eventId), eq(investmentEvents.userId, userId)));

      // AI 评估完成后自动同步受影响股票为关联（AI source，追加不覆盖手动关联）
      const affectedStocks = (parsed.affectedStocks || [])
        .filter((s) => this.normalizeStockCode(String(s?.code || '')))
        .map((s) => ({
          stockCode: String(s.code),
          stockName: s.name || '',
          impact: s.impact || '',
          reason: s.reason || '',
        }));
      if (affectedStocks.length > 0) {
        await this.syncEventStocks(userId, eventId, affectedStocks, 'AI');
      }

      logger.info(`关注事件 AI 评估完成: id=${eventId}`);
      return this.getById(userId, eventId);
    } catch (error: any) {
      const errMsg = String(error?.message || error || 'AI 评估失败').slice(0, 480);
      await db
        .update(investmentEvents)
        .set({
          aiEvalStatus: 'AI_ERROR',
          aiSuggest: errMsg,
          updatedAt: new Date(),
        })
        .where(and(eq(investmentEvents.id, eventId), eq(investmentEvents.userId, userId)));
      throw error;
    }
  }

  /** 构造 AI 用户输入 */
  private buildUserInput(event: {
    title: string;
    content?: string | null;
    occurredAt: Date | string;
    level: string;
    status: string;
  }): string {
    const occurred = event.occurredAt instanceof Date
      ? event.occurredAt.toISOString()
      : String(event.occurredAt);
    return [
      '【关注事件影响分析】',
      `事件标题：${event.title}`,
      `发生时间：${occurred}`,
      `等级：${event.level}`,
      `当前状态：${event.status}`,
      event.content ? `事件详情：\n${event.content}` : '事件详情：（无补充）',
      '',
      '请分析：',
      '1. 该事件可能影响的 A 股板块/主题（提前预判投资主题）；',
      '2. 可能受影响的个股（代码、名称、影响方向与理由）；',
      '3. 给出综合建议（关注/观望/忽略等）与一两句摘要。',
      '请在回复末尾输出约定 JSON 结构（summary、suggest、themes、affectedStocks、affectedSectors）。',
      '行情字段未知时填 null，禁止编造 price/changePct/dataDate。',
    ].join('\n');
  }

  /** 解析 AI 结果并补充权威行情 */
  private async parseAndEnrichResult(result: { parseResult?: unknown; responseLog?: string }): Promise<InvestmentEventAiParsed> {
    const raw = this.extractJsonObject(result.parseResult, result.responseLog);
    const parsed: InvestmentEventAiParsed = {
      summary: this.pickString(raw, ['summary', 'assessment', '分析', '结论']),
      suggest: this.pickString(raw, ['suggest', 'advice', '建议']),
      themes: this.normalizeThemes(raw),
      affectedStocks: this.normalizeStocks(raw),
      affectedSectors: this.normalizeSectors(raw),
    };

    if (!parsed.summary && !parsed.suggest) {
      const text = String(result.responseLog || '').trim();
      if (text) parsed.summary = text.slice(0, 500);
    }

    for (let i = 0; i < parsed.affectedStocks.length; i++) {
      const stock = parsed.affectedStocks[i];
      const code = this.normalizeStockCode(stock.code);
      if (!code) continue;
      stock.code = code;
      try {
        const quote = await stockPriceService.getRealtimeQuote(code);
        stock.price = quote.price;
        stock.changePct = quote.changePct;
        stock.dataDate = quote.dataDate || null;
        if (quote.name) stock.name = quote.name;
      } catch {
        stock.price = stock.price ?? null;
        stock.changePct = stock.changePct ?? null;
        stock.dataDate = stock.dataDate ?? null;
      }
      parsed.affectedStocks[i] = stock;
    }

    return parsed;
  }

  private buildAiSuggest(parsed: InvestmentEventAiParsed, result: { parseResult?: unknown; responseLog?: string }) {
    const text = parsed.summary || parsed.suggest;
    if (text) return text.slice(0, 500);
    const fallback = String(result.responseLog || '').trim();
    return fallback ? fallback.slice(0, 500) : null;
  }

  private extractJsonObject(parseResult: unknown, responseLog?: string): Record<string, any> {
    if (parseResult && typeof parseResult === 'object' && !Array.isArray(parseResult)) {
      return parseResult as Record<string, any>;
    }
    const text = String(responseLog || '').trim();
    if (!text) return {};
    try {
      const direct = JSON.parse(text);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
    } catch { /* continue */ }
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence?.[1]) {
      try {
        const block = JSON.parse(fence[1].trim());
        if (block && typeof block === 'object' && !Array.isArray(block)) return block;
      } catch { /* continue */ }
    }
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        const sliced = JSON.parse(text.slice(first, last + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) return sliced;
      } catch { /* continue */ }
    }
    return {};
  }

  private pickString(raw: Record<string, any>, keys: string[]): string {
    for (const key of keys) {
      const v = raw[key];
      if (v === null || v === undefined) continue;
      const s = String(v).trim();
      if (s) return s;
    }
    return '';
  }

  private normalizeThemes(raw: Record<string, any>) {
    const arr = raw.themes || raw.topics || raw.主题;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item) => {
        if (typeof item === 'string') return { name: item.trim(), reason: '' };
        if (!item || typeof item !== 'object') return null;
        const name = String(item.name || item.theme || item.主题 || '').trim();
        if (!name) return null;
        return {
          name,
          reason: String(item.reason || item.理由 || '').trim() || undefined,
        };
      })
      .filter(Boolean) as Array<{ name: string; reason?: string }>;
  }

  private normalizeStocks(raw: Record<string, any>) {
    const arr = raw.affectedStocks || raw.stocks || raw.受影响股票;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const code = this.normalizeStockCode(String(item.code || item.stockCode || ''));
        const name = String(item.name || item.stockName || '').trim();
        if (!code && !name) return null;
        return {
          code: code || '',
          name,
          impact: String(item.impact || item.direction || item.影响 || '').trim() || undefined,
          reason: String(item.reason || item.理由 || '').trim() || undefined,
          price: item.price ?? null,
          changePct: item.changePct ?? null,
          dataDate: item.dataDate ? String(item.dataDate) : null,
        };
      })
      .filter(Boolean) as InvestmentEventAiParsed['affectedStocks'];
  }

  private normalizeSectors(raw: Record<string, any>) {
    const arr = raw.affectedSectors || raw.sectors || raw.板块;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item) => {
        if (typeof item === 'string') return { name: item.trim(), reason: '' };
        if (!item || typeof item !== 'object') return null;
        const name = String(item.name || item.sectorName || item.板块 || '').trim();
        if (!name) return null;
        return {
          name,
          reason: String(item.reason || item.理由 || '').trim() || undefined,
        };
      })
      .filter(Boolean) as Array<{ name: string; reason?: string }>;
  }

  private normalizeStockCode(code: string): string {
    const m = String(code || '').match(/(?<!\d)(\d{6})(?!\d)/);
    return m?.[1] || '';
  }
}

export const investmentEventService = new InvestmentEventService();
