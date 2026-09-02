import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { scheduledPlans, weeklyPlans, scheduledAiRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { hotspotService } from './hotspot.service.js';
import { hotspotSnapshotService } from './hotspotSnapshot.service.js';
import { hotspotFetchService } from './hotspotFetch.service.js';
import { aiModeService } from './aiMode.service.js';
import { isTradingDay } from '../utils/tradingDays.js';
import type { ScheduledRecurType, ScheduledTaskType } from '../types/index.js';
import type { HotspotPeriod } from './hotspot.service.js';

/** 定时计划行（执行层入参） */
export type ScheduledPlanRow = typeof scheduledPlans.$inferSelect;

/**
 * 格式化本地日期为 YYYY-MM-DD
 */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/** 前一个工作日（跳过周末） */
function prevWorkday(date: Date): Date {
  const result = new Date(date);
  do {
    result.setDate(result.getDate() - 1);
  } while (isWeekend(result));
  return result;
}

export interface ScheduledPlanExecuteResult {
  taskType: ScheduledTaskType;
  skipped?: boolean;
  reason?: string;
  planId?: number;
  result?: unknown;
}

/**
 * 定时计划执行器 — 纯业务逻辑，不读写 run_status
 */
export class ScheduledPlanExecutorService {
  /**
   * 执行单条规则（热点刷新 / 写周计划）
   * @param role TASK=到期任务；REMIND=到期日前一个工作日提醒（仅 MONTHLY 启用提前提醒时）
   * @param dateStr 指定生成日期 YYYY-MM-DD（预生成用）；缺省为今天
   */
  async execute(
    userId: number,
    rule: ScheduledPlanRow,
    role: 'TASK' | 'REMIND' = 'TASK',
    dateStr?: string,
  ): Promise<ScheduledPlanExecuteResult> {
    const taskType = ((rule as { taskType?: string }).taskType || 'PLAN') as ScheduledTaskType;
    if (taskType === 'HOTSPOT_REFRESH') {
      const result = await this.executeHotspotRefresh(userId, rule.recurValue || 'today');
      return { taskType, result };
    }
    if (taskType === 'AI_ANALYSIS') {
      const result = await this.executeAiAnalysis(userId, rule);
      return { taskType, result };
    }
    return this.executePlan(userId, rule, role, dateStr);
  }

  /**
   * 更新上次执行日期（仅展示，不参与调度）
   */
  async markLastRunDate(id: number, dateStr?: string) {
    const todayStr = dateStr || formatDate(new Date());
    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({ lastRunDate: todayStr, updatedAt: new Date() } as any)
      .where(eq(scheduledPlans.id, id));
  }

  /** 热点刷新（完整 AI 查询链路） */
  private async executeHotspotRefresh(userId: number, recurValue: string) {
    const periodRaw = (recurValue || 'today').toLowerCase();
    const periods: HotspotPeriod[] =
      periodRaw === 'all' ? ['today', 'week', 'month'] : [periodRaw as HotspotPeriod];
    const results: unknown[] = [];
    for (const period of periods) {
      const out = await hotspotService.query(userId, { period });
      results.push({
        period,
        dataFetchedAt: out.dataFetchedAt,
        dataSource: out.dataSource,
        stockAnalysis: out.stockAnalysis,
      });
    }
    return results;
  }

  /** 写周计划 / 交割提醒 */
  private async executePlan(
    userId: number,
    rule: ScheduledPlanRow,
    role: 'TASK' | 'REMIND' = 'TASK',
    dateStr?: string,
  ): Promise<ScheduledPlanExecuteResult> {
    const today = new Date();
    // 预生成时使用指定日期；缺省为今天
    const todayStr = dateStr || formatDate(today);
    const type = rule.recurType as ScheduledRecurType;
    const id = rule.id;

    if (type === 'DELIVERY') {
      const result = await weeklyPlanService.generateReminderPlans(
        userId,
        today.getFullYear(),
        today.getMonth() + 1,
      );
      return { taskType: 'PLAN', result };
    }

    const db = getDb();
    const existing = await db
      .select({ id: weeklyPlans.id })
      .from(weeklyPlans)
      .where(
        and(
          eq(weeklyPlans.userId, userId),
          eq(weeklyPlans.scheduledPlanId, id),
          eq(weeklyPlans.planDate, todayStr as any),
        ),
      )
      .limit(1);

    // 判重含软删记录：保证「日历删除单条后不复活」以及「规则修改/重启重新预生成时跳过已删除日期」
    if (existing.length > 0) {
      return {
        taskType: 'PLAN',
        skipped: true,
        reason: '今日计划已存在',
        planId: existing[0].id,
      };
    }

    // 提醒计划：内容加前缀、颜色用警示橙，便于在日历中区分
    const isRemind = role === 'REMIND';
    const result = await weeklyPlanService.createWeeklyPlan(userId, {
      action: rule.action as 'BUY' | 'SELL' | 'WATCH',
      stockCode: rule.stockCode || '',
      stockName: rule.stockName || '',
      // 标题取规则名称，避免日历列表中无标题
      title: rule.name || rule.stockName || '',
      content: isRemind
        ? `【提前提醒】明日执行「${rule.name}」${rule.content ? '\n' + rule.content : ''}`
        : (rule.content || undefined),
      color: isRemind ? '#e6a23c' : (rule.color || '#409eff'),
      note: rule.note || undefined,
      priority: (rule.priority as 1 | 2 | 3) || 2,
      planDate: todayStr,
      source: 'SCHEDULE',
      scheduledPlanId: id,
    });

    logger.info(`定时计划已执行: id=${id}, type=${type}, date=${todayStr}, role=${role}`);
    return { taskType: 'PLAN', result };
  }

  /**
   * AI 盯盘分析（情绪/方向/变化/信号 四方向，仅 A 股交易日执行，结果落库展示）
   * - 交易日门禁：非交易日（周末+法定节假日）直接 skipped，不落库
   * - 同一规则同一天仅执行一次（判重）
   */
  private async executeAiAnalysis(userId: number, rule: ScheduledPlanRow) {
    const db = getDb();
    const todayStr = formatDate(new Date());
    const aiTemplate = ((rule as { aiTemplate?: string | null }).aiTemplate || '').trim();

    // 交易日门禁（A 股开盘才执行）
    if (!isTradingDay(todayStr)) {
      return { status: 'SKIP', reason: '非交易日' };
    }

    // 判重：同一规则同一天只跑一次
    const existed = await db
      .select({ id: scheduledAiRuns.id })
      .from(scheduledAiRuns)
      .where(
        and(
          eq(scheduledAiRuns.userId, userId),
          eq(scheduledAiRuns.ruleId, rule.id),
          eq(scheduledAiRuns.planDate, todayStr as any),
          isNull(scheduledAiRuns.deletedAt),
        ),
      )
      .limit(1);
    if (existed.length > 0) {
      return { status: 'SKIP', reason: '今日已分析' };
    }
    if (!aiTemplate) {
      return { status: 'ERROR', errorMessage: '未配置AI提示词模板' };
    }

    const now = new Date();
    const nowHm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const datetimeStr = `${todayStr} ${nowHm}`;

    // 解析大模型（复用热点风向默认模型，缺失则记录失败）
    let model: any;
    try {
      model = await hotspotService.resolveHotspotAiModel();
    } catch (e: any) {
      const msg = e?.message || String(e);
      await this.insertAiRun(userId, rule, rule.name, null, null, null, 'ERROR', msg);
      return { status: 'ERROR', errorMessage: msg };
    }

    // 组装输入：注入当日热点权威块（板块方向 top + 大盘广度），无快照则注入禁止编造提示
    const question = [
      `当前时间：${datetimeStr}`,
      `分析方向：${rule.name}`,
      '请按本方向模板完成 A 股盯盘分析，并严格返回约定 JSON 信封。',
      '重要判断规则：必须综合【大盘广度】（涨跌家数/涨停跌停/指数/成交额）与【板块热度】综合判断 viewpoint。',
      '若跌家数显著多于涨家数（或涨跌比 < 1、跌停明显增多、主要指数下跌），即便存在领涨板块，',
      'viewpoint 也不得为「看多」，应判「中性/震荡」或「看空」，并在 summary 中注明结构性行情/赚钱效应差等特征。',
      '禁止仅凭涨幅榜领涨板块判定「看多」；无大盘广度数据时标注「暂无权威数据」。',
    ].join('\n');

    // ① 大盘广度实时刷新（轻量，东财盘中接口；失败保留旧 market.json 并继续分析）
    try {
      await hotspotFetchService.refreshMarketBreadth();
    } catch (e: any) {
      logger.warn(`[scheduledPlanExecutor] 大盘广度刷新失败，降级旧快照: ${e?.message || e}`);
    }

    // ② 今日板块/推荐快照保鲜：仅当今日快照缺失或非今日数据时刷新（失败降级旧快照）
    if (!hotspotFetchService.isTodaySnapshotFresh()) {
      try {
        await hotspotFetchService.refreshForAiQuery('today');
      } catch (e: any) {
        logger.warn(`[scheduledPlanExecutor] 今日热点刷新失败，降级旧快照: ${e?.message || e}`);
      }
    }

    const userInput = hotspotSnapshotService.enrichUserInput(question, 'today');

    try {
      const { content, parsed } = await aiModeService.runDirectLlmJson(model, aiTemplate, userInput);
      const text = String(content || '').trim();
      const status = text ? 'DONE' : 'ERROR';
      const direction = (parsed && typeof parsed === 'object' && parsed.direction)
        ? String(parsed.direction)
        : rule.name;
      await this.insertAiRun(
        userId,
        rule,
        direction,
        userInput,
        text,
        parsed || null,
        status,
        status === 'ERROR' ? 'AI 返回为空' : null,
      );
      return { status, parseResult: parsed || null };
    } catch (e: any) {
      const msg = e?.message || String(e);
      await this.insertAiRun(userId, rule, rule.name, userInput, null, null, 'ERROR', msg);
      return { status: 'ERROR', errorMessage: msg };
    }
  }

  /** 写入 AI 盯盘分析结果 */
  private async insertAiRun(
    userId: number,
    rule: ScheduledPlanRow,
    direction: string,
    input: string | null,
    result: string | null,
    parseResult: Record<string, any> | null,
    status: string,
    errorMessage: string | null,
  ) {
    const db = getDb();
    const todayStr = formatDate(new Date());
    await db.insert(scheduledAiRuns).values({
      uuid: generateUuid(),
      userId,
      ruleId: rule.id,
      planDate: todayStr as any,
      runTime: (rule as { runTime?: string | null }).runTime || null,
      name: rule.name,
      direction,
      template: (rule as { aiTemplate?: string | null }).aiTemplate || null,
      input: input || null,
      result: result || null,
      parseResult: parseResult || null,
      status,
      errorMessage: errorMessage || null,
    } as any);
    logger.info(`AI盯盘分析已落库: ruleId=${rule.id}, status=${status}, direction=${direction}, date=${todayStr}`);
  }
}

export const scheduledPlanExecutor = new ScheduledPlanExecutorService();
