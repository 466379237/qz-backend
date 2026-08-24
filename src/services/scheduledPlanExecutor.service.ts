import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { scheduledPlans, weeklyPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { hotspotService } from './hotspot.service.js';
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
}

export const scheduledPlanExecutor = new ScheduledPlanExecutorService();
