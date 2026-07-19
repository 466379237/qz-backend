import { eq, and, gte, lte, desc, count, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { weeklyPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateWeeklyPlanDto, UpdateWeeklyPlanDto, UpdatePlanStatusDto, ReviewPlanDto } from '../types/index.js';

/**
 * 周计划服务 — CRUD + 状态流转 + 复盘
 */
export class WeeklyPlanService {

  /**
   * 获取ISO周数
   */
  private getWeekInfo(date: Date = new Date()) {
    const year = date.getFullYear();
    const oneJan = new Date(year, 0, 1);
    const dayIndex = (date.getDay() + 6) % 7;
    const daysSinceJan1 = Math.floor((date.getTime() - oneJan.getTime()) / 86400000);
    const weekNumber = Math.ceil((daysSinceJan1 + oneJan.getDay() + 1) / 7);

    const weekStart = new Date(date);
    weekStart.setDate(date.getDate() - dayIndex);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);

    return {
      weekYear: year,
      weekNumber,
      weekStartDate: weekStart.toISOString().slice(0, 10),
      weekEndDate: weekEnd.toISOString().slice(0, 10),
    };
  }

  /**
   * 查询周计划列表（支持按月/按周查询）
   */
  async getWeeklyPlans(params: {
    page?: number;
    pageSize?: number;
    weekYear?: number;
    weekNumber?: number;
    planYear?: number;
    planMonth?: number;
    status?: string;
    stockCode?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 100;
    const offset = (page - 1) * pageSize;

    const conditions = [isNull(weeklyPlans.deletedAt)];

    if (params.planYear && params.planMonth) {
      conditions.push(eq(weeklyPlans.planYear, params.planYear));
      conditions.push(eq(weeklyPlans.planMonth, params.planMonth));
    } else if (params.weekYear) {
      conditions.push(eq(weeklyPlans.weekYear, params.weekYear));
      if (params.weekNumber) {
        conditions.push(eq(weeklyPlans.weekNumber, params.weekNumber));
      }
    }

    if (params.status) conditions.push(eq(weeklyPlans.status, params.status as any));
    if (params.stockCode) conditions.push(eq(weeklyPlans.stockCode, params.stockCode));

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(weeklyPlans).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(weeklyPlans)
      .where(where)
      .orderBy(desc(weeklyPlans.planDate), desc(weeklyPlans.createdAt))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 创建周计划（支持单日/按月计划）
   */
  async createWeeklyPlan(data: CreateWeeklyPlanDto) {
    const db = getDb();
    let weekInfo = this.getWeekInfo(new Date());

    const insertData: Record<string, any> = {
      userId: 1,
      stockCode: data.stockCode,
      stockName: data.stockName,
      action: data.action,
      targetPrice: data.targetPrice ? data.targetPrice.toString() : null,
      note: data.note || null,
      priority: data.priority || 2,
      content: data.content || null,
      color: data.color || '#409eff',
      source: 'MANUAL',
    };

    // status 映射：来自日历事件的 'todo' / 'done' / 'cancelled' → 周计划枚举
    if (data.status === 'todo') insertData.status = 'PENDING';
    else if (data.status === 'done') insertData.status = 'EXECUTED';
    else if (data.status === 'cancelled') insertData.status = 'CANCELLED';

    if (data.planDate) {
      insertData.planDate = data.planDate;
      const planDateObj = new Date(data.planDate);
      insertData.planYear = planDateObj.getFullYear();
      insertData.planMonth = planDateObj.getMonth() + 1;
      weekInfo = this.getWeekInfo(planDateObj);
      insertData.weekYear = weekInfo.weekYear;
      insertData.weekNumber = weekInfo.weekNumber;
      insertData.weekStartDate = weekInfo.weekStartDate;
      insertData.weekEndDate = weekInfo.weekEndDate;
    } else if (data.planYear && data.planMonth) {
      insertData.planYear = data.planYear;
      insertData.planMonth = data.planMonth;
      const monthDate = new Date(data.planYear, data.planMonth - 1, 1);
      weekInfo = this.getWeekInfo(monthDate);
      insertData.weekYear = weekInfo.weekYear;
      insertData.weekNumber = weekInfo.weekNumber;
      insertData.weekStartDate = weekInfo.weekStartDate;
      insertData.weekEndDate = weekInfo.weekEndDate;
    } else if (data.weekYear && data.weekNumber) {
      insertData.weekYear = data.weekYear;
      insertData.weekNumber = data.weekNumber;
      const weekDate = new Date(data.weekYear, 0, 1 + (data.weekNumber - 1) * 7);
      weekInfo = this.getWeekInfo(weekDate);
      insertData.weekStartDate = weekInfo.weekStartDate;
      insertData.weekEndDate = weekInfo.weekEndDate;
      insertData.planYear = weekDate.getFullYear();
      insertData.planMonth = weekDate.getMonth() + 1;
    }

    const result = await db
      .insert(weeklyPlans)
      .values(insertData as any)
      .$returningId();

    const planId = result[0]?.id;
    logger.info(`计划已创建: id=${planId}, ${data.stockCode} ${data.action}`);
    return this.getWeeklyPlanById(planId);
  }

  /**
   * 更新周计划
   */
  async updateWeeklyPlan(id: number, data: UpdateWeeklyPlanDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockCode) updateData.stockCode = data.stockCode;
    if (data.stockName) updateData.stockName = data.stockName;
    if (data.action) updateData.action = data.action;
    if (data.targetPrice !== undefined) updateData.targetPrice = data.targetPrice ? data.targetPrice.toString() : null;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.color !== undefined) updateData.color = data.color;

    await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), isNull(weeklyPlans.deletedAt)));

    logger.info(`计划已更新: id=${id}`);
    return this.getWeeklyPlanById(id);
  }

  /**
   * 获取单条周计划
   */
  async getWeeklyPlanById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(weeklyPlans)
      .where(and(eq(weeklyPlans.id, id), isNull(weeklyPlans.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 删除周计划
   */
  async deleteWeeklyPlan(id: number) {
    const db = getDb();
    await db
      .update(weeklyPlans)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(weeklyPlans.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }

  /**
   * 更新周计划状态
   */
  async updateStatus(id: number, data: UpdatePlanStatusDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    updateData.status = data.status;
    if (data.status === 'EXECUTED') {
      updateData.executedAt = new Date();
      if (data.executedTradeId) {
        updateData.executedTradeId = data.executedTradeId;
      }
    }

    await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), isNull(weeklyPlans.deletedAt)));

    logger.info(`计划状态已更新: id=${id}, status=${data.status}`);
    return this.getWeeklyPlanById(id);
  }

  /**
   * 复盘计划
   */
  async reviewPlan(id: number, data: ReviewPlanDto) {
    const db = getDb();
    const existing = await this.getWeeklyPlanById(id);
    if (!existing) {
      throw new Error('计划不存在');
    }

    const updateData: Record<string, any> = {
      status: 'REVIEWED',
      targetReached: data.targetReached ? 1 : 0,
      reviewNote: data.reviewNote || null,
      reviewedAt: new Date(),
      updatedAt: new Date(),
    };

    if (data.actualPrice !== undefined) {
      updateData.actualPrice = data.actualPrice ? data.actualPrice.toString() : null;
    }

    await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), isNull(weeklyPlans.deletedAt)));

    logger.info(`计划已复盘: id=${id}, targetReached=${data.targetReached}`);
    return this.getWeeklyPlanById(id);
  }
}

export const weeklyPlanService = new WeeklyPlanService();
