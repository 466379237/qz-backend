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
   */
  async execute(userId: number, rule: ScheduledPlanRow): Promise<ScheduledPlanExecuteResult> {
    const taskType = ((rule as { taskType?: string }).taskType || 'PLAN') as ScheduledTaskType;
    if (taskType === 'HOTSPOT_REFRESH') {
      const result = await this.executeHotspotRefresh(userId, rule.recurValue || 'today');
      return { taskType, result };
    }
    return this.executePlan(userId, rule);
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
  ): Promise<ScheduledPlanExecuteResult> {
    const today = new Date();
    const todayStr = formatDate(today);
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
          isNull(weeklyPlans.deletedAt),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      return {
        taskType: 'PLAN',
        skipped: true,
        reason: '今日计划已存在',
        planId: existing[0].id,
      };
    }

    const result = await weeklyPlanService.createWeeklyPlan(userId, {
      action: rule.action as 'BUY' | 'SELL' | 'WATCH',
      stockCode: rule.stockCode || '',
      stockName: rule.stockName || '',
      content: rule.content || undefined,
      note: rule.note || undefined,
      priority: (rule.priority as 1 | 2 | 3) || 2,
      color: rule.color || '#409eff',
      planDate: todayStr,
      source: 'SCHEDULE',
      scheduledPlanId: id,
    });

    logger.info(`定时计划已执行: id=${id}, type=${type}, date=${todayStr}`);
    return { taskType: 'PLAN', result };
  }
}

export const scheduledPlanExecutor = new ScheduledPlanExecutorService();
