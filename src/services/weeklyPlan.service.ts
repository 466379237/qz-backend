import { eq, and, gte, lte, desc, count, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { weeklyPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateWeeklyPlanDto, UpdateWeeklyPlanDto, UpdatePlanStatusDto } from '../types/index.js';

/**
 * 周计划服务 — CRUD + 状态流转
 */
export class WeeklyPlanService {

  /**
   * 获取ISO周数
   */
  private getWeekInfo(date: Date = new Date()) {
    const year = date.getFullYear();
    const oneJan = new Date(year, 0, 1);
    const dayIndex = (date.getDay() + 6) % 7; // 周一=0
    const daysSinceJan1 = Math.floor((date.getTime() - oneJan.getTime()) / 86400000);
    const weekNumber = Math.ceil((daysSinceJan1 + oneJan.getDay() + 1) / 7);

    // 周一开始日期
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
   * 查询周计划列表
   */
  async getWeeklyPlans(params: {
    page?: number;
    pageSize?: number;
    weekYear?: number;
    weekNumber?: number;
    status?: string;
    stockCode?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const conditions = [isNull(weeklyPlans.deletedAt)];
    if (params.weekYear) conditions.push(eq(weeklyPlans.weekYear, params.weekYear));
    if (params.weekNumber) conditions.push(eq(weeklyPlans.weekNumber, params.weekNumber));
    if (params.status) conditions.push(eq(weeklyPlans.status, params.status as any));
    if (params.stockCode) conditions.push(eq(weeklyPlans.stockCode, params.stockCode));

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(weeklyPlans).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(weeklyPlans)
      .where(where)
      .orderBy(desc(weeklyPlans.createdAt))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 创建周计划
   * 自动计算 weekStartDate 和 weekEndDate
   */
  async createWeeklyPlan(data: CreateWeeklyPlanDto) {
    const db = getDb();
    const weekInfo = this.getWeekInfo(new Date(data.weekYear, 0, 1 + (data.weekNumber - 1) * 7));

    const result = await db
      .insert(weeklyPlans)
      .values({
        userId: 1, // MVP阶段默认用户ID=1（admin）
        stockCode: data.stockCode,
        stockName: data.stockName,
        action: data.action as any,
        targetPrice: data.targetPrice ? data.targetPrice.toString() : null,
        weekYear: data.weekYear,
        weekNumber: data.weekNumber,
        weekStartDate: data.weekYear ? `${data.weekYear}-01-01` : weekInfo.weekStartDate,
        weekEndDate: data.weekYear ? `${data.weekYear}-12-31` : weekInfo.weekEndDate,
        note: data.note || null,
      } as any)
      .$returningId();

    const planId = result[0]?.id;
    logger.info(`周计划已创建: id=${planId}, ${data.stockCode} ${data.action}`);
    return { id: planId, ...data };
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
    if (data.targetPrice) updateData.targetPrice = data.targetPrice.toString();
    if (data.note) updateData.note = data.note;

    await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), isNull(weeklyPlans.deletedAt)));

    logger.info(`周计划已更新: id=${id}`);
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

    logger.info(`周计划状态已更新: id=${id}, status=${data.status}`);
    return this.getWeeklyPlanById(id);
  }
}

export const weeklyPlanService = new WeeklyPlanService();
