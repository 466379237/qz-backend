import { eq, and, isNull, like, desc, count, or, inArray, notInArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { investmentEvents, investmentEventStocks, aiModes, aiModels, aiModeRuns } from '../db/schema.js';
import { aiModeService } from '../modules/data-analysis/providers/aiMode.provider.js';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../modules/ai-workflow/llmCallFactor.js';
import {
  INVESTMENT_EVENT_WORKFLOW_KEY,
  resolveInvestmentEventRollout,
} from '../modules/ai-workflow/rollout.service.js';
import {
  buildInvestmentEventAiSuggest,
  buildInvestmentEventPrompt,
  normalizeInvestmentEventStockCode,
  parseAndEnrichInvestmentEventResult,
  type InvestmentEventAiParsed,
} from '../modules/data-analysis/providers/business/investmentEventNormalize.js';
import {
  EVENT_AI_MODE_CONFIG_KEY,
  EVENT_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from './sysConfig.service.js';
import { logger } from '../utils/logger.js';
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';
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

/**
 * 投资关注事件服务 — CRUD + AI 影响评估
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
        stockCode: normalizeInvestmentEventStockCode(String(s?.stockCode || '')),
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
      // 提示词组装与解析归一化都走共享纯函数，legacy 与工作流两条路径逐字段一致
      const prompt = buildInvestmentEventPrompt(event);
      const { parsed, result } = await this.runEventAiEval({
        eventId,
        userId,
        prompt,
        modeId: Number(mode.id),
        modelId: Number(model.id),
      });

      const aiSuggest = buildInvestmentEventAiSuggest(parsed, result);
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
        .filter((s) => normalizeInvestmentEventStockCode(String(s?.code || '')))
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

  /**
   * 执行事件解读：命中工作流走工作流，否则走旧路径；工作流失败按 fallbackPolicy 处理。
   *
   * 两条路径返回同一形状 `{ parsed, result }`，后续落库（event 回写 + syncEventStocks）
   * 完全共用，因此「开关只切执行路径，不改业务结果」。
   * 工作流内没有写副作用节点，影子执行天然零写业务表。
   */
  private async runEventAiEval(params: {
    eventId: number;
    userId: number;
    prompt: string;
    modeId: number;
    modelId: number;
  }): Promise<{ parsed: InvestmentEventAiParsed; result: { parseResult?: unknown; responseLog?: string } }> {
    const rollout = await resolveInvestmentEventRollout(params.userId);

    if (!rollout.useWorkflow) {
      const result = await aiModeService.run(params.modeId, {
        modelId: params.modelId,
        input: params.prompt,
      });
      return { parsed: await parseAndEnrichInvestmentEventResult(result), result };
    }

    let fallbackBlocked: 'quota_exceeded' | 'quota_preflight' | null = null;
    // 回落到 legacy 前要标记 fallback_used，runId 必须块外可见
    let workflowRunId: number | null = null;
    try {
      // 1 个 llm 节点按模式真实调用次数（多角色 = 角色数+1）预检
      const modeFactor = await resolveModeLlmCallFactor(params.modeId);
      const outcome = await runWorkflow({
        workflowKey: INVESTMENT_EVENT_WORKFLOW_KEY,
        userId: params.userId,
        // 模式/模型沿用 service 的解析结果（等价于 legacy 的 mode.id / model.id）
        input: {
          prompt: params.prompt,
          aiModeId: params.modeId,
          aiModelId: params.modelId,
          eventId: params.eventId,
        },
        bizKey: `investment_event:${params.eventId}`,
        triggerType: 'API',
        expectedLlmCalls: modeFactor.factor,
      });
      fallbackBlocked = outcome.fallbackBlocked ?? null;
      workflowRunId = outcome.runId ?? null;

      const output = (outcome.output ?? {}) as Record<string, any>;
      if (outcome.status !== 'SUCCESS' || !output.parsed || typeof output.parsed !== 'object') {
        throw new Error(
          `投资事件解读工作流未产出可用结果: status=${outcome.status}, error=${outcome.errorMessage || '-'}`,
        );
      }

      // 摘要回退需要完整 responseLog，从 ai_mode_runs 回读（llm 节点只留 2000 字摘要）
      const responseLog = await this.loadAiModeRunResponseLog(output.aiModeRunId);
      return {
        parsed: output.parsed as InvestmentEventAiParsed,
        result: { parseResult: output.parsed, responseLog },
      };
    } catch (error: any) {
      // 配额类失败不回落：legacy 会再花一整轮，等于双倍付费
      if (rollout.fallbackPolicy === 'fail_fast' || fallbackBlocked) throw error;
      // 回落前先给 run 打 fallback_used，否则回落次数在库上不可见
      if (workflowRunId) {
        await aiWorkflowRunService.markFallbackUsed(workflowRunId).catch((markError: any) => {
          logger.warn(`[ai-workflow] 标记 fallback_used 失败: runId=${workflowRunId}, error=${markError?.message || markError}`);
        });
      }
      logger.warn(
        `[ai-workflow] 投资事件解读工作流失败，回落旧路径: eventId=${params.eventId}, error=${error?.message || error}`,
      );
      const result = await aiModeService.run(params.modeId, {
        modelId: params.modelId,
        input: params.prompt,
      });
      return { parsed: await parseAndEnrichInvestmentEventResult(result), result };
    }
  }

  /** 按 run id 回读 LLM 原始响应（工作流路径的摘要回退需要完整文本） */
  private async loadAiModeRunResponseLog(aiModeRunId: unknown): Promise<string> {
    const id = Number(aiModeRunId);
    if (!Number.isFinite(id) || id <= 0) return '';
    const db = getDb();
    const [row] = await db
      .select({ responseLog: aiModeRuns.responseLog })
      .from(aiModeRuns)
      .where(eq(aiModeRuns.id, id))
      .limit(1);
    return String(row?.responseLog ?? '');
  }
}

export const investmentEventService = new InvestmentEventService();
