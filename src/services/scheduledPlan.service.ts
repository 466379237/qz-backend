import { eq, and, desc, isNull, count } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { scheduledPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { scheduledPlanTrigger } from './scheduledPlanTrigger.service.js';
import type {
  CreateScheduledPlanDto,
  UpdateScheduledPlanDto,
  ScheduledRecurType,
  ScheduledTaskType,
} from '../types/index.js';

/**
 * 格式化本地日期为 YYYY-MM-DD
 */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 校验 HH:mm */
function normalizeRunTime(runTime?: string | null): string | null {
  if (runTime == null || String(runTime).trim() === '') return null;
  const raw = String(runTime).trim();
  if (!/^\d{2}:\d{2}$/.test(raw)) {
    throw new Error('执行时刻格式须为 HH:mm');
  }
  const [hh, mm] = raw.split(':').map((s) => parseInt(s, 10));
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error('执行时刻超出有效范围');
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * 定时计划服务 — CRUD（调度与执行见 trigger / executor）
 */
export class ScheduledPlanService {
  /**
   * 用户无任何规则时，幂等补种默认「交易日10点 / 14点刷新热点风向」
   */
  private async ensureDefaultHotspotRule(userId: number) {
    const db = getDb();
    const totalResult = await db
      .select({ total: count() })
      .from(scheduledPlans)
      .where(and(eq(scheduledPlans.userId, userId), isNull(scheduledPlans.deletedAt)));
    if ((totalResult[0]?.total || 0) > 0) return;

    await this.create(userId, {
      name: '交易日10点刷新热点风向',
      enabled: true,
      taskType: 'HOTSPOT_REFRESH',
      recurType: 'WORKDAY',
      recurValue: 'today',
      runTime: '10:00',
    });
    await this.create(userId, {
      name: '交易日14点刷新热点风向',
      enabled: true,
      taskType: 'HOTSPOT_REFRESH',
      recurType: 'WORKDAY',
      recurValue: 'today',
      runTime: '14:00',
    });
    logger.info(`已为用户 ${userId} 种子默认热点定时规则（10:00 / 14:00）`);
  }

  /**
   * 列表（当前用户）；首次为空时自动补种默认热点规则
   */
  async list(userId: number, params: { enabled?: boolean; recurType?: string; taskType?: string } = {}) {
    await this.ensureDefaultHotspotRule(userId);
    await scheduledPlanTrigger.refreshTodayStatusForUser(userId);

    const db = getDb();
    const conditions = [eq(scheduledPlans.userId, userId), isNull(scheduledPlans.deletedAt)];
    if (params.enabled !== undefined) {
      conditions.push(eq(scheduledPlans.enabled, params.enabled));
    }
    if (params.recurType) {
      conditions.push(eq(scheduledPlans.recurType, params.recurType));
    }
    if (params.taskType) {
      conditions.push(eq(scheduledPlans.taskType, params.taskType));
    }
    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(scheduledPlans).where(where);
    const list = await db
      .select()
      .from(scheduledPlans)
      .where(where)
      .orderBy(desc(scheduledPlans.createdAt));
    return { list, total: totalResult[0]?.total || 0 };
  }

  /**
   * 按 ID 查询（校验归属）
   */
  async getById(userId: number, id: number) {
    const db = getDb();
    const rows = await db
      .select()
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.id, id),
          eq(scheduledPlans.userId, userId),
          isNull(scheduledPlans.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] || null;
  }

  /**
   * 校验并规范化 recurValue
   */
  private normalizeRecur(
    taskType: ScheduledTaskType,
    recurType: ScheduledRecurType,
    recurValue?: string,
  ): string {
    if (taskType === 'HOTSPOT_REFRESH') {
      if (recurType !== 'WORKDAY') {
        throw new Error('刷新热点风向仅支持交易日周期');
      }
      const period = (recurValue || 'today').trim().toLowerCase();
      if (!['today', 'week', 'month', 'all'].includes(period)) {
        throw new Error('热点周期须为 today / week / month / all');
      }
      return period;
    }

    if (recurType === 'DELIVERY') return '';
    if (recurType === 'WORKDAY') return '';
    if (recurType === 'WEEKLY') {
      const raw = (recurValue || '').trim();
      if (!raw) throw new Error('每周计划须选择至少一个星期');
      const days = raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => n >= 1 && n <= 7);
      if (days.length === 0) throw new Error('每周计划星期取值无效（1-7）');
      return [...new Set(days)].sort((a, b) => a - b).join(',');
    }
    if (recurType === 'MONTHLY') {
      const day = parseInt((recurValue || '').trim(), 10);
      if (!day || day < 1 || day > 31) throw new Error('每月计划日号须为 1-31');
      return String(day);
    }
    throw new Error('不支持的周期类型');
  }

  /**
   * 新建
   */
  async create(userId: number, data: CreateScheduledPlanDto) {
    const db = getDb();
    const taskType: ScheduledTaskType = data.taskType || 'PLAN';
    const recurType = data.recurType;
    const recurValue = this.normalizeRecur(taskType, recurType, data.recurValue);
    const runTime = normalizeRunTime(data.runTime);
    if (taskType === 'HOTSPOT_REFRESH' && !runTime) {
      throw new Error('刷新热点风向须指定执行时刻');
    }
    const action = data.action || 'WATCH';
    const todayStr = formatDate(new Date());

    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      userId,
      name: data.name,
      enabled: data.enabled !== false,
      taskType,
      recurType,
      recurValue,
      runTime,
      action: taskType === 'HOTSPOT_REFRESH' ? 'WATCH' : action,
      stockCode: taskType === 'HOTSPOT_REFRESH' ? '' : (data.stockCode || ''),
      stockName: taskType === 'HOTSPOT_REFRESH' ? '' : (data.stockName || ''),
      content: taskType === 'HOTSPOT_REFRESH' ? null : (data.content || null),
      priority: data.priority || 2,
      color: data.color || '#409eff',
      note: data.note || null,
      runStatus: 'PENDING',
      statusDate: todayStr,
    };

    const result = await db.insert(scheduledPlans).values(insertData as any).$returningId();
    const id = result[0]?.id;
    logger.info(`定时计划已创建: id=${id}, name=${data.name}, task=${taskType}, type=${recurType}`);
    return this.getById(userId, id);
  }

  /**
   * 更新
   */
  async update(userId: number, id: number, data: UpdateScheduledPlanDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('定时计划不存在');

    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.name !== undefined) updateData.name = data.name;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.action !== undefined) updateData.action = data.action;
    if (data.stockCode !== undefined) updateData.stockCode = data.stockCode || '';
    if (data.stockName !== undefined) updateData.stockName = data.stockName || '';
    if (data.content !== undefined) updateData.content = data.content;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.runTime !== undefined) updateData.runTime = normalizeRunTime(data.runTime);

    const nextTask = (data.taskType || (existing as any).taskType || 'PLAN') as ScheduledTaskType;
    const nextType = (data.recurType || existing.recurType) as ScheduledRecurType;
    if (
      data.taskType !== undefined
      || data.recurType !== undefined
      || data.recurValue !== undefined
    ) {
      updateData.taskType = nextTask;
      updateData.recurType = nextType;
      updateData.recurValue = this.normalizeRecur(
        nextTask,
        nextType,
        data.recurValue !== undefined ? data.recurValue : existing.recurValue,
      );
      if (nextTask === 'HOTSPOT_REFRESH') {
        updateData.action = 'WATCH';
        updateData.stockCode = '';
        updateData.stockName = '';
        const finalRunTime = data.runTime !== undefined
          ? normalizeRunTime(data.runTime)
          : normalizeRunTime((existing as any).runTime);
        if (!finalRunTime) throw new Error('刷新热点风向须指定执行时刻');
        updateData.runTime = finalRunTime;
      }
    }

    await db.update(scheduledPlans).set(updateData as any).where(eq(scheduledPlans.id, id));
    logger.info(`定时计划已更新: id=${id}`);
    return this.getById(userId, id);
  }

  /**
   * 启停
   */
  async setEnabled(userId: number, id: number, enabled: boolean) {
    return this.update(userId, id, { enabled });
  }

  /**
   * 软删
   */
  async softDelete(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('定时计划不存在');
    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({ deletedAt: new Date(), deletedBy: String(userId), updatedAt: new Date() } as any)
      .where(eq(scheduledPlans.id, id));
    logger.info(`定时计划已删除: id=${id}`);
    return { id, deleted: true };
  }
}

export const scheduledPlanService = new ScheduledPlanService();
