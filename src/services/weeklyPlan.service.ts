import { eq, and, gte, lte, desc, count, isNull, sql, inArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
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
      weekStartDate: `${weekStart.getFullYear()}-${String(weekStart.getMonth() + 1).padStart(2, '0')}-${String(weekStart.getDate()).padStart(2, '0')}`,
      weekEndDate: `${weekEnd.getFullYear()}-${String(weekEnd.getMonth() + 1).padStart(2, '0')}-${String(weekEnd.getDate()).padStart(2, '0')}`,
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
    planDate?: string;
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

    if (params.planDate) conditions.push(eq(weeklyPlans.planDate, params.planDate));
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
      uuid: generateUuid(),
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

    // planType 处理
    if (data.planType) insertData.planType = data.planType;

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
    if (data.planType !== undefined) updateData.planType = data.planType;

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

  /**
   * 获取当月中 15-21 日的周五（股指期货交割日）
   */
  private getIndexFuturesDate(year: number, month: number): Date | null {
    for (let day = 15; day <= 21; day++) {
      const date = new Date(year, month, day);
      if (date.getDay() === 5) return date;
    }
    return null;
  }

  /**
   * 获取当月 22-28 日的周三（ETF 期权交割日）
   */
  private getEtfOptionsDate(year: number, month: number): Date | null {
    for (let day = 22; day <= 28; day++) {
      const date = new Date(year, month, day);
      if (date.getDay() === 3) return date;
    }
    return null;
  }

  /**
   * 获取富时 A50 交割日：当月倒数第 2 个交易日的前 1 天
   */
  private getA50Date(year: number, month: number): Date | null {
    const lastDay = new Date(year, month + 1, 0);
    let lastTradeDay = new Date(lastDay);
    // 找到最后一个交易日（跳过周末）
    while (lastTradeDay.getDay() === 0 || lastTradeDay.getDay() === 6) {
      lastTradeDay.setDate(lastTradeDay.getDate() - 1);
    }
    // 往前推 1 天得到倒数第 2 个交易日
    lastTradeDay.setDate(lastTradeDay.getDate() - 1);
    while (lastTradeDay.getDay() === 0 || lastTradeDay.getDay() === 6) {
      lastTradeDay.setDate(lastTradeDay.getDate() - 1);
    }
    return lastTradeDay;
  }

  /**
   * 计算交割日及前 N 天（默认前 2 天）的日期列表
   */
  private getDeliveryReminderDates(deliveryDate: Date, daysBefore: number = 2): Date[] {
    const dates: Date[] = [];
    for (let i = daysBefore; i >= 0; i--) {
      const copy = new Date(deliveryDate);
      copy.setDate(deliveryDate.getDate() - i);
      dates.push(copy);
    }
    return dates;
  }

  /**
   * 获取指定月的所有交割日及其提醒日
   * 返回: [{ deliveryName, deliveryDate, reminderDates: [{ date, dayOffset }] }]
   */
  private getMonthDeliveryInfo(year: number, month: number) {
    const result: {
      deliveryName: string;
      deliveryDate: Date;
      reminderDates: { date: Date; dayOffset: number }[];
    }[] = [];

    const indexFutures = this.getIndexFuturesDate(year, month);
    if (indexFutures) {
      result.push({
        deliveryName: '股指期货交割日',
        deliveryDate: indexFutures,
        reminderDates: [
          { date: new Date(new Date(indexFutures).setDate(indexFutures.getDate() - 2)), dayOffset: -2 },
          { date: new Date(new Date(indexFutures).setDate(indexFutures.getDate() - 1)), dayOffset: -1 },
        ],
      });
    }

    const etfOptions = this.getEtfOptionsDate(year, month);
    if (etfOptions) {
      result.push({
        deliveryName: 'ETF期权交割日',
        deliveryDate: etfOptions,
        reminderDates: [
          { date: new Date(new Date(etfOptions).setDate(etfOptions.getDate() - 2)), dayOffset: -2 },
          { date: new Date(new Date(etfOptions).setDate(etfOptions.getDate() - 1)), dayOffset: -1 },
        ],
      });
    }

    const a50 = this.getA50Date(year, month);
    if (a50) {
      result.push({
        deliveryName: '富时A50交割日',
        deliveryDate: a50,
        reminderDates: [
          { date: new Date(new Date(a50).setDate(a50.getDate() - 2)), dayOffset: -2 },
          { date: new Date(new Date(a50).setDate(a50.getDate() - 1)), dayOffset: -1 },
        ],
      });
    }

    return result;
  }

  /**
   * 生成指定月的交割日提醒计划
   * 自动去重：同一天已有 source='SYSTEM' + stockCode='POS_CTRL' 的计划则跳过
   * @returns 新创建的计划列表
   */
  async generateReminderPlans(year: number, month: number) {
    const db = getDb();
    // 前端传过来的 month 是 1-based（1-12），JS Date 的 month 是 0-based（0-11）
    // 内部交割日计算方法使用 JS Date，故需转换为 0-based
    const deliveryInfo = this.getMonthDeliveryInfo(year, month - 1);
    const createdPlans: any[] = [];

    // 收集所有提醒日的日期字符串（YYYY-MM-DD）
    const allReminderDates: string[] = [];
    const reminderDateMap = new Map<string, { deliveryName: string; dayOffset: number }>();

    for (const info of deliveryInfo) {
      for (const rd of info.reminderDates) {
        // 使用本地日期格式化（避免 toISOString 的 UTC 偏移导致日期少一天）
        const y = rd.date.getFullYear();
        const m = String(rd.date.getMonth() + 1).padStart(2, '0');
        const d = String(rd.date.getDate()).padStart(2, '0');
        const dateStr = `${y}-${m}-${d}`;
        allReminderDates.push(dateStr);
        // 以第一次遇到为准记录映射
        if (!reminderDateMap.has(dateStr)) {
          reminderDateMap.set(dateStr, { deliveryName: info.deliveryName, dayOffset: rd.dayOffset });
        }
      }
    }

    if (allReminderDates.length === 0) {
      return [];
    }

    // 先软删除当前月的所有旧 SYSTEM 提醒计划，再重新生成
    // 这样可以清理之前因 toISOString 时区偏移创建的日期错误的计划
    const existingPlans = await db
      .select({ id: weeklyPlans.id })
      .from(weeklyPlans)
      .where(
        and(
          eq(weeklyPlans.planYear, year),
          eq(weeklyPlans.planMonth, month),
          eq(weeklyPlans.source, 'SYSTEM'),
          eq(weeklyPlans.stockCode, 'POS_CTRL'),
          isNull(weeklyPlans.deletedAt),
        )
      );

    if (existingPlans.length > 0) {
      const ids = existingPlans.map(p => p.id);
      await db
        .update(weeklyPlans)
        .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
        .where(inArray(weeklyPlans.id, ids));
      logger.info(`已清理 ${existingPlans.length} 条旧提醒计划，准备重新生成`);
    }

    // 逐个创建提醒计划
    for (const dateStr of allReminderDates) {
      const info = reminderDateMap.get(dateStr)!;
      const planDate = new Date(dateStr);
      const weekInfo = this.getWeekInfo(planDate);

      const isT1 = info.dayOffset === -1; // T-1: 仓位控制在70%以下
      const content = isT1
        ? `交割日前1天提醒（${info.deliveryName}）：建议仓位控制在70%以下`
        : `交割日前2天提醒（${info.deliveryName}）：建议仓位控制在80%以下`;

      const insertData: Record<string, any> = {
        uuid: generateUuid(),
        userId: 1,
        stockCode: 'POS_CTRL',
        stockName: '仓位控制',
        action: 'WATCH',
        status: 'PENDING',
        source: 'SYSTEM',
        priority: 1,
        content,
        color: isT1 ? '#f56c6c' : '#e6a23c',
        planDate: dateStr,
        planYear: planDate.getFullYear(),
        planMonth: planDate.getMonth() + 1,
        weekYear: weekInfo.weekYear,
        weekNumber: weekInfo.weekNumber,
        weekStartDate: weekInfo.weekStartDate,
        weekEndDate: weekInfo.weekEndDate,
      };

      const result = await db
        .insert(weeklyPlans)
        .values(insertData as any)
        .$returningId();

      const planId = result[0]?.id;
      logger.info(`交割日提醒计划已创建: id=${planId}, date=${dateStr}, dayOffset=${info.dayOffset}`);
      createdPlans.push(await this.getWeeklyPlanById(planId));
    }

    return createdPlans;
  }
}

export const weeklyPlanService = new WeeklyPlanService();
