import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { scheduledPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { scheduledPlanExecutor } from './scheduledPlanExecutor.service.js';
import type { ScheduledRecurType, ScheduledRunStatus } from '../types/index.js';

/**
 * 格式化本地日期为 YYYY-MM-DD
 */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 格式化本地时分为 HH:mm
 */
function formatHm(date: Date): string {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

/** JS getDay(): 0=周日…6=周六 → 业务：周一=1…周日=7 */
function toBusinessWeekday(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

function nextWorkday(date: Date): Date {
  const result = new Date(date);
  while (isWeekend(result)) {
    result.setDate(result.getDate() + 1);
  }
  return result;
}

function normalizeStatusDate(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') return raw.slice(0, 10);
  return formatDate(new Date(raw as string | number | Date));
}

type ScheduledPlanRule = typeof scheduledPlans.$inferSelect;

/**
 * 定时计划触发器 — 判日 / 判时 / 判状态，调执行器
 */
export class ScheduledPlanTriggerService {
  /**
   * 跨日懒重置：status_date 不是今天则回到 PENDING
   */
  async ensureTodayStatus(rule: ScheduledPlanRule, today: Date = new Date()) {
    const todayStr = formatDate(today);
    const statusDate = normalizeStatusDate(rule.statusDate);
    const runStatus = (rule.runStatus || 'PENDING') as ScheduledRunStatus;

    if (statusDate === todayStr && runStatus) {
      return rule;
    }

    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({
        runStatus: 'PENDING',
        statusDate: todayStr,
        updatedAt: new Date(),
      } as any)
      .where(eq(scheduledPlans.id, rule.id));

    return {
      ...rule,
      runStatus: 'PENDING' as ScheduledRunStatus,
      statusDate: todayStr,
    };
  }

  /**
   * 列表展示前：刷新当前用户全部规则的今日状态
   */
  async refreshTodayStatusForUser(userId: number) {
    const db = getDb();
    const rules = await db
      .select()
      .from(scheduledPlans)
      .where(and(eq(scheduledPlans.userId, userId), isNull(scheduledPlans.deletedAt)));

    for (const rule of rules) {
      await this.ensureTodayStatus(rule);
    }
  }

  /** 判断规则今天是否应执行（不含 run_time / run_status） */
  isDueToday(rule: { recurType: string; recurValue: string }, today: Date = new Date()): boolean {
    const type = rule.recurType as ScheduledRecurType;
    if (type === 'WORKDAY') {
      return !isWeekend(today);
    }
    if (type === 'DELIVERY') {
      return today.getDate() === 1;
    }
    if (type === 'WEEKLY') {
      const weekday = toBusinessWeekday(today);
      const days = (rule.recurValue || '')
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => !Number.isNaN(n));
      return days.includes(weekday);
    }
    if (type === 'MONTHLY') {
      const dayNum = parseInt(rule.recurValue || '', 10);
      if (!dayNum) return false;
      const year = today.getFullYear();
      const month = today.getMonth();
      const lastDay = new Date(year, month + 1, 0).getDate();
      const targetDay = Math.min(dayNum, lastDay);
      let target = new Date(year, month, targetDay);
      if (isWeekend(target)) {
        target = nextWorkday(target);
      }
      return formatDate(target) === formatDate(today);
    }
    return false;
  }

  /** 是否到达执行时刻（无 run_time 则全天可跑；有则当前时刻 >= 配置时刻） */
  isRunTimeReached(rule: { runTime?: string | null }, now: Date = new Date()): boolean {
    const rt = rule.runTime ? String(rule.runTime).trim() : '';
    if (!rt) return true;
    return formatHm(now) >= rt;
  }

  private async markRunStatus(id: number, status: ScheduledRunStatus, dateStr: string) {
    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({
        runStatus: status,
        statusDate: dateStr,
        updatedAt: new Date(),
      } as any)
      .where(eq(scheduledPlans.id, id));
  }

  /**
   * 扫描全部启用规则并触发到期项（调度器调用）
   */
  async scanAndRun() {
    const db = getDb();
    const rules = await db
      .select()
      .from(scheduledPlans)
      .where(and(eq(scheduledPlans.enabled, true), isNull(scheduledPlans.deletedAt)));

    const summary = { scanned: rules.length, ran: 0, skipped: 0, failed: 0 };
    const today = new Date();
    const todayStr = formatDate(today);

    for (const rawRule of rules) {
      try {
        const rule = await this.ensureTodayStatus(rawRule, today);

        if (!this.isDueToday(rule, today)) {
          summary.skipped += 1;
          continue;
        }
        if (!this.isRunTimeReached(rule, today)) {
          summary.skipped += 1;
          continue;
        }
        if ((rule.runStatus || 'PENDING') !== 'PENDING') {
          summary.skipped += 1;
          continue;
        }

        const out = await scheduledPlanExecutor.execute(rule.userId, rule);
        await this.markRunStatus(rule.id, 'DONE', todayStr);
        await scheduledPlanExecutor.markLastRunDate(rule.id, todayStr);

        if (out.taskType === 'HOTSPOT_REFRESH') {
          logger.info(`定时热点刷新已执行: id=${rule.id}, date=${todayStr}`);
        }

        summary.ran += 1;
      } catch (err: any) {
        summary.failed += 1;
        logger.error(`定时计划执行失败 id=${rawRule.id}: ${err.message}`);
      }
    }

    return summary;
  }
}

export const scheduledPlanTrigger = new ScheduledPlanTriggerService();
