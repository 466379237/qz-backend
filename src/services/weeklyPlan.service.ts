import { eq, and, gte, lte, desc, asc, count, isNull, sql, inArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { weeklyPlans, scheduledPlans } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { DELIVERY_TYPE_BY_NAME, type DeliveryType } from '../constants/deliveryCalendars.js';
import { isTradingDay } from '../utils/tradingDays.js';
import type { CreateWeeklyPlanDto, UpdateWeeklyPlanDto, UpdatePlanStatusDto, ReviewPlanDto, DeletePlanBatchDto, DeletePlanBatchResult } from '../types/index.js';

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
   * 将日期值规范化为 YYYY-MM-DD，适配 weekly_plans 的 date 类型列。
   * 前端提交的 planDate/planEndDate 为 ISO 字符串（带 T/Z），直接写 date 列会报
   * "Incorrect date value" 导致编辑/新建保存失败（5000）。此处统一转本地日期格式。
   * 兼容 ISO 字符串、'YYYY-MM-DD'、Date 对象；非法输入原样返回（交由数据库报错）。
   */
  private toLocalDateStr(value: string | Date | null | undefined): string | null {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return value as string;
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  /**
   * 查询周计划列表（支持按月/按周查询）
   */
  async getWeeklyPlans(userId: number, params: {
    page?: number;
    pageSize?: number;
    weekYear?: number;
    weekNumber?: number;
    planYear?: number;
    planMonth?: number;
    planDate?: string;
    /** 起始日期（含，YYYY-MM-DD，按 planDate 范围过滤） */
    startDate?: string;
    /** 结束日期（含，YYYY-MM-DD，按 planDate 范围过滤） */
    endDate?: string;
    status?: string;
    stockCode?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 100;
    const offset = (page - 1) * pageSize;

    const conditions = [eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)];

    if (params.planYear && params.planMonth) {
      conditions.push(eq(weeklyPlans.planYear, params.planYear));
      conditions.push(eq(weeklyPlans.planMonth, params.planMonth));
    } else if (params.weekYear) {
      conditions.push(eq(weeklyPlans.weekYear, params.weekYear));
      if (params.weekNumber) {
        conditions.push(eq(weeklyPlans.weekNumber, params.weekNumber));
      }
    }

    // plan_date 为 date 模式列，直接传 'YYYY-MM-DD' 字符串会触发 TS 重载不匹配，沿用下方 SQL 模板写法
    if (params.planDate) conditions.push(sql`${weeklyPlans.planDate} = ${params.planDate}`);
    // 日期范围过滤（首页待办"未来7天"等场景）：需在无 weekYear/planYear 参数时也能精确圈定区间
    // 用 SQL 模板而非 gte/lte：plan_date 为 date 模式列，直接传 'YYYY-MM-DD' 字符串会触发 TS 重载不匹配
    if (params.startDate && params.endDate) {
      conditions.push(sql`${weeklyPlans.planDate} >= ${params.startDate}`);
      conditions.push(sql`${weeklyPlans.planDate} <= ${params.endDate}`);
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

    // 定时规则计划回填标题，保证列表接口与总览返回一致
    const filledList = await this.fillScheduleTitles(list as any[]);
    return { list: filledList, total, page, pageSize };
  }

  /**
   * 将定时规则计划（source=SCHEDULE）的空标题回填为规则名称。
   * 先仅 getCalendarOverview 做了回填，而 create/update/delete 等操作会触发前端 fetchPlans
   * （走 getWeeklyPlans），导致 store 中该计划标题被覆盖为空 → 保存后日历单元格空白、刷新后才恢复。
   * 此处统一回填，保证两条数据链路返回一致。
   */
  private async fillScheduleTitles(list: Record<string, any>[]): Promise<any[]> {
    const missing = list.filter((p) => !p.title && p.scheduledPlanId != null);
    if (missing.length === 0) return list;
    const db = getDb();
    const ruleIds = Array.from(new Set(missing.map((p) => p.scheduledPlanId)));
    const rules = await db
      .select({ id: scheduledPlans.id, name: scheduledPlans.name })
      .from(scheduledPlans)
      .where(inArray(scheduledPlans.id, ruleIds));
    const nameMap = new Map(rules.map((r) => [r.id, r.name]));
    for (const p of list) {
      if (!p.title && p.scheduledPlanId != null && nameMap.has(p.scheduledPlanId)) {
        p.title = nameMap.get(p.scheduledPlanId) || null;
      }
    }
    return list;
  }

  /**
   * 创建周计划（支持单日/按月计划/多天计划组）
   */
  async createWeeklyPlan(userId: number, data: CreateWeeklyPlanDto) {
    const db = getDb();
    let weekInfo = this.getWeekInfo(new Date());

    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      userId,
      // 股票字段兜底为空字符串，便于「无具体股票」计划（如整体仓位控制）
      stockCode: data.stockCode || '',
      stockName: data.stockName || '',
      // 标题默认取股票名
      title: data.title || data.stockName || '',
      action: data.action,
      targetPrice: data.targetPrice ? data.targetPrice.toString() : null,
      note: data.note || null,
      priority: data.priority || 2,
      content: data.content || null,
      color: data.color || '#409eff',
      source: data.source || 'MANUAL',
    };

    // 定时规则溯源
    if (data.scheduledPlanId != null) insertData.scheduledPlanId = data.scheduledPlanId;

    // planType 处理
    if (data.planType) insertData.planType = data.planType;

    // 多天计划组ID（外部传入时直接使用，否则为 NULL 表示单日计划）
    if (data.groupId) insertData.groupId = data.groupId;

    // 多天计划结束日期：仅组计划首条记录写入，其他展开记录为 NULL
    if (data.planEndDate && !data.groupId) {
      insertData.planEndDate = this.toLocalDateStr(data.planEndDate);
    }

    // status 映射：来自日历事件的 'todo' / 'done' / 'cancelled' → 周计划枚举
    if (data.status === 'todo') insertData.status = 'PENDING';
    else if (data.status === 'done') insertData.status = 'EXECUTED';
    else if (data.status === 'cancelled') insertData.status = 'CANCELLED';

    if (data.planDate) {
      insertData.planDate = this.toLocalDateStr(data.planDate);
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
    logger.info(`计划已创建: id=${planId}, ${data.stockCode || '(无股票)'} ${data.action}`);
    return this.getWeeklyPlanById(userId, planId);
  }

  /**
   * 更新周计划
   */
  async updateWeeklyPlan(userId: number, id: number, data: UpdateWeeklyPlanDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    // 股票字段允许清空（传空字符串时也写入）
    if (data.stockCode !== undefined) updateData.stockCode = data.stockCode || '';
    if (data.stockName !== undefined) updateData.stockName = data.stockName || '';
    if (data.title !== undefined) updateData.title = data.title || '';
    if (data.action) updateData.action = data.action;
    if (data.targetPrice !== undefined) updateData.targetPrice = data.targetPrice ? data.targetPrice.toString() : null;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.planType !== undefined) updateData.planType = data.planType;
    if (data.planEndDate !== undefined) updateData.planEndDate = data.planEndDate ? this.toLocalDateStr(data.planEndDate) : null;

    // 计划日期变更：重新计算 year/month/week 字段
    if (data.planDate) {
      updateData.planDate = this.toLocalDateStr(data.planDate);
      const planDateObj = new Date(data.planDate);
      updateData.planYear = planDateObj.getFullYear();
      updateData.planMonth = planDateObj.getMonth() + 1;
      const weekInfo = this.getWeekInfo(planDateObj);
      updateData.weekYear = weekInfo.weekYear;
      updateData.weekNumber = weekInfo.weekNumber;
      updateData.weekStartDate = weekInfo.weekStartDate;
      updateData.weekEndDate = weekInfo.weekEndDate;
    }

    await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)));

    logger.info(`计划已更新: id=${id}`);
    return this.getWeeklyPlanById(userId, id);
  }

  /**
   * 获取单条周计划
   */
  async getWeeklyPlanById(userId: number, id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(weeklyPlans)
      .where(and(eq(weeklyPlans.id, id), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 删除周计划
   */
  async deleteWeeklyPlan(userId: number, id: number) {
    const db = getDb();
    await db
      .update(weeklyPlans)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(and(eq(weeklyPlans.id, id), eq(weeklyPlans.userId, userId)));
    return { id, deletedAt: new Date().toISOString() };
  }

  /**
   * 更新周计划状态
   */
  async updateStatus(userId: number, id: number, data: UpdatePlanStatusDto) {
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
      .where(and(eq(weeklyPlans.id, id), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)));

    logger.info(`计划状态已更新: id=${id}, status=${data.status}`);
    return this.getWeeklyPlanById(userId, id);
  }

  /**
   * 复盘计划
   * ⭐ FIX: 此前未校验 UPDATE 实际匹配行数，若 WHERE 未命中（软删/越权）会静默 INFO 成功
   *    现在：affectedRows !== 1 时主动抛出 Error，Controller 统一处理为业务失败
   */
  async reviewPlan(userId: number, id: number, data: ReviewPlanDto) {
    const db = getDb();
    const existing = await this.getWeeklyPlanById(userId, id);
    if (!existing) {
      throw new Error('计划不存在');
    }

    const updateData: Record<string, any> = {
      status: 'REVIEWED',
      targetReached: data.targetReached ? 1 : 0,
      // 完成度：未达到目标时必填，已达到时置空
      completionRate: data.completionRate != null ? data.completionRate : null,
      reviewNote: data.reviewNote || null,
      reviewedAt: new Date(),
      updatedAt: new Date(),
    };

    if (data.actualPrice !== undefined) {
      updateData.actualPrice = data.actualPrice ? data.actualPrice.toString() : null;
    }

    // drizzle + mysql2：返回值是 mysql2 的 ResultSetHeader（含 affectedRows/changedRows）
    const updateResult = await db
      .update(weeklyPlans)
      .set(updateData)
      .where(and(eq(weeklyPlans.id, id), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)));

    // ⭐ 核心修复：兜底读取 UPDATE 影响行数
    let affectedRows = 0;
    if (Array.isArray(updateResult)) {
      // drizzle 部分版本返回 [header, undefined] 元组
      const first: any = updateResult[0];
      affectedRows = Number(first?.affectedRows ?? first?.changedRows ?? 0);
    } else {
      const res: any = updateResult;
      affectedRows = Number(res?.affectedRows ?? res?.changedRows ?? res?.[0]?.affectedRows ?? 0);
    }
    if (affectedRows !== 1) {
      logger.error(
        `[REVIEW_PLAN_FAILED] 更新行数异常 id=${id}, userId=${userId}, affectedRows=${affectedRows}` +
          `（可能已软删或用户不匹配）`
      );
      throw new Error('复盘失败：计划不存在、已被删除或无权限修改');
    }

    logger.info(
      `计划已复盘: id=${id}, targetReached=${data.targetReached}, completionRate=${data.completionRate ?? 'null'}, affectedRows=${affectedRows}`
    );
    return this.getWeeklyPlanById(userId, id);
  }

  // ============================================================
  // 多天计划支持（v1.x）
  // ============================================================

  /**
   * 格式化日期为 YYYY-MM-DD（避免 toISOString 的 UTC 偏移导致日期少一天）
   */
  private formatDate(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * 展开日期范围（跳过周末）
   * @returns 日期字符串数组（YYYY-MM-DD）
   */
  private expandDateRange(startDate: string, endDate: string): string[] {
    const result: string[] = [];
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (end < start) {
      throw new Error('结束日期不能早于开始日期');
    }
    const cursor = new Date(start);
    while (cursor <= end) {
      const day = cursor.getDay();
      // 跳过周末（0=周日，6=周六）
      if (day !== 0 && day !== 6) {
        result.push(this.formatDate(cursor));
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    return result;
  }

  /**
   * 批量创建多天计划（按日期范围展开，跳过周末）
   * 单日计划：planEndDate 为空 或 与 planDate 相同 → 直接走单条创建
   * 多天计划：生成 groupId，按日期范围展开为多条记录
   */
  async createBatchPlans(userId: number, data: CreateWeeklyPlanDto) {
    const { planDate, planEndDate } = data;

    if (!planEndDate || planEndDate === planDate) {
      return [await this.createWeeklyPlan(userId, data)];
    }

    // 多天计划：生成 groupId，按日期范围展开
    const groupId = generateUuid();
    const dateList = this.expandDateRange(planDate!, planEndDate);

    if (dateList.length === 0) {
      throw new Error('日期范围内没有工作日（全部为周末）');
    }

    const createdPlans: any[] = [];
    for (const dateStr of dateList) {
      // 组内每条记录使用同一 groupId；planEndDate 仅在首条记录写入（便于回显原始范围）
      const planData: CreateWeeklyPlanDto = {
        ...data,
        planDate: dateStr,
        planEndDate: dateList.length > 1 && dateStr === dateList[0] ? planEndDate : undefined,
        groupId,
      };
      const plan = await this.createWeeklyPlan(userId, planData);
      if (plan) createdPlans.push(plan);
    }

    logger.info(`多天计划已创建: groupId=${groupId}, 共 ${createdPlans.length} 条, ${planDate} ~ ${planEndDate}`);
    return createdPlans;
  }

  /**
   * 同步更新组计划
   * 策略：按新日期范围重新展开，对同 groupId 的所有记录执行「软删除多余 + 更新共享字段 + 新建缺失」
   */
  async updateBatchPlans(userId: number, groupId: string, data: UpdateWeeklyPlanDto) {
    const db = getDb();

    const existing = await db
      .select()
      .from(weeklyPlans)
      .where(and(eq(weeklyPlans.groupId, groupId), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)));

    if (existing.length === 0) {
      throw new Error('组计划不存在或已全部删除');
    }

    // 2. 计算新日期范围（未传 planDate 视为保持原首条日期；未传 planEndDate 视为单日）
    // 注意：drizzle date 字段类型推导为 Date，但实际查询返回的是 YYYY-MM-DD 字符串
    const startDate = data.planDate || String(existing[0].planDate);
    const endDate = data.planEndDate || startDate;
    const newDateSet = this.expandDateRange(startDate, endDate);
    const newDateSetMap = new Set(newDateSet);

    // 3. 找出需要新建/删除/更新的日期
    const existingDates = new Set(existing.map(p => String(p.planDate)));
    const toCreate = newDateSet.filter(d => !existingDates.has(d));
    const toDelete = existing.filter(p => !newDateSetMap.has(String(p.planDate)));
    const toUpdate = existing.filter(p => newDateSetMap.has(String(p.planDate)));

    // 4. 软删除多余记录
    if (toDelete.length > 0) {
      await db
        .update(weeklyPlans)
        .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
        .where(inArray(weeklyPlans.id, toDelete.map(p => p.id)));
    }

    // 5. 更新共享字段（除日期相关字段外的所有字段）
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.stockCode !== undefined) updateData.stockCode = data.stockCode || '';
    if (data.stockName !== undefined) updateData.stockName = data.stockName || '';
    if (data.title !== undefined) updateData.title = data.title || '';
    if (data.action) updateData.action = data.action;
    if (data.targetPrice !== undefined) updateData.targetPrice = data.targetPrice ? data.targetPrice.toString() : null;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.planType !== undefined) updateData.planType = data.planType;
    // planEndDate 同步到所有记录（便于前端展示原始范围）
    if (data.planEndDate !== undefined) updateData.planEndDate = data.planEndDate ? this.toLocalDateStr(data.planEndDate) : null;

    if (toUpdate.length > 0) {
      await db
        .update(weeklyPlans)
        .set(updateData)
        .where(inArray(weeklyPlans.id, toUpdate.map(p => p.id)));
    }

    // 6. 新增缺失日期记录
    for (const dateStr of toCreate) {
      const planData: CreateWeeklyPlanDto = {
        stockCode: data.stockCode,
        stockName: data.stockName,
        title: data.title,
        action: data.action || existing[0].action,
        targetPrice: data.targetPrice,
        planDate: dateStr,
        note: data.note,
        priority: data.priority,
        content: data.content,
        color: data.color,
        planType: data.planType,
        groupId,
      };
      await this.createWeeklyPlan(userId, planData);
    }

    logger.info(`组计划已同步更新: groupId=${groupId}, 新增 ${toCreate.length}, 删除 ${toDelete.length}, 更新 ${toUpdate.length}`);

    return await db
      .select()
      .from(weeklyPlans)
      .where(and(eq(weeklyPlans.groupId, groupId), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)))
      .orderBy(asc(weeklyPlans.planDate));
  }

  /**
   * 批量删除计划（按 groupId 或 ids）
   */
  async deleteBatchPlans(userId: number, data: DeletePlanBatchDto): Promise<DeletePlanBatchResult> {
    const db = getDb();
    let ids: number[] = [];

    if (data.groupId) {
      const list = await db
        .select({ id: weeklyPlans.id })
        .from(weeklyPlans)
        .where(and(eq(weeklyPlans.groupId, data.groupId), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)));
      ids = list.map(p => p.id);
    } else if (data.ids?.length) {
      ids = data.ids;
    }

    if (ids.length === 0) {
      return { count: 0, ids: [] };
    }

    await db
      .update(weeklyPlans)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(inArray(weeklyPlans.id, ids));

    logger.info(`批量删除计划: ${ids.length} 条`);
    return { count: ids.length, ids };
  }

  /**
   * 查询组计划详情（用于编辑回显）
   */
  async getPlansByGroup(userId: number, groupId: string) {
    const db = getDb();
    return await db
      .select()
      .from(weeklyPlans)
      .where(and(eq(weeklyPlans.groupId, groupId), eq(weeklyPlans.userId, userId), isNull(weeklyPlans.deletedAt)))
      .orderBy(asc(weeklyPlans.planDate));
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
   * 计算交割日之前 offset 个交易日（跳过周末与法定节假日）的提醒日期
   * @param deliveryDate 交割日（本地 Date）
   * @param offset 向前取的交易日个数（1 = 交割日前 1 个交易日）
   */
  private getTradingDayBefore(deliveryDate: Date, offset: number): Date {
    const d = new Date(deliveryDate);
    let skipped = 0;
    while (skipped < offset) {
      d.setDate(d.getDate() - 1);
      const dateStr = this.toLocalDateStr(d);
      if (dateStr && isTradingDay(dateStr)) {
        skipped++;
      }
    }
    return new Date(d);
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
          { date: this.getTradingDayBefore(indexFutures, 2), dayOffset: -2 },
          { date: this.getTradingDayBefore(indexFutures, 1), dayOffset: -1 },
        ],
      });
    }

    const etfOptions = this.getEtfOptionsDate(year, month);
    if (etfOptions) {
      result.push({
        deliveryName: 'ETF期权交割日',
        deliveryDate: etfOptions,
        reminderDates: [
          { date: this.getTradingDayBefore(etfOptions, 2), dayOffset: -2 },
          { date: this.getTradingDayBefore(etfOptions, 1), dayOffset: -1 },
        ],
      });
    }

    const a50 = this.getA50Date(year, month);
    if (a50) {
      result.push({
        deliveryName: '富时A50交割日',
        deliveryDate: a50,
        reminderDates: [
          { date: this.getTradingDayBefore(a50, 2), dayOffset: -2 },
          { date: this.getTradingDayBefore(a50, 1), dayOffset: -1 },
        ],
      });
    }

    return result;
  }

  /**
   * 根据用户 DELIVERY 定时规则（3 条内置交割日 + 用户自建“全量交割日提醒”）计算各交割日类型是否启用
   * 规则来自 scheduled_plans：deliveryType 指定某类交割日；空字符串表示“全量交割日提醒”（覆盖三类）
   * 某类型启用的判定：对应内置规则启用 或 任一条全量交割日提醒规则启用，二者任一即可
   */
  private async getDeliveryTypeEnabledMap(userId: number): Promise<Record<DeliveryType, boolean>> {
    const db = getDb();
    const rules = (await db
      .select({ deliveryType: scheduledPlans.deliveryType, enabled: scheduledPlans.enabled })
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.userId, userId),
          eq(scheduledPlans.recurType, 'DELIVERY'),
          isNull(scheduledPlans.deletedAt),
        ),
      )) as { deliveryType: string | null; enabled: boolean | number }[];

    const map: Record<DeliveryType, boolean> = {
      INDEX_FUTURES: false,
      ETF_OPTIONS: false,
      A50: false,
    };

    for (const rule of rules) {
      if (rule.enabled === false || rule.enabled === 0) continue;
      const dt = rule.deliveryType;
      if (dt && dt in map) {
        // 内置交割日规则：仅对应对应类型
        map[dt as DeliveryType] = true;
      } else if (!dt) {
        // 用户自建“全量交割日提醒”规则：三种交割日均启用
        map.INDEX_FUTURES = true;
        map.ETF_OPTIONS = true;
        map.A50 = true;
      }
    }
    return map;
  }

  /**
   * 生成指定月的交割日提醒计划
   * 仅生成「DELIVERY 定时规则已启用」的交割日提醒；未启用（或全部停用）则清理当月旧提醒
   * @returns 新创建的计划列表
   */
  async generateReminderPlans(userId: number, year: number, month: number) {
    const db = getDb();
    // 前端传过来的 month 是 1-based（1-12），JS Date 的 month 是 0-based（0-11）
    // 内部交割日计算方法使用 JS Date，故需转换为 0-based
    const deliveryInfo = this.getMonthDeliveryInfo(year, month - 1);
    const createdPlans: any[] = [];

    // 按 DELIVERY 规则 enabled 过滤：停用的交割日类型不再生成提醒
    const typeEnabled = await this.getDeliveryTypeEnabledMap(userId);
    const enabledDeliveryInfo = deliveryInfo.filter((info) => {
      const type = DELIVERY_TYPE_BY_NAME[info.deliveryName];
      // 无法识别名称或缺省视为停用；已启用类型保留
      return type ? typeEnabled[type] : false;
    });

    // 收集所有提醒日的日期字符串（YYYY-MM-DD）
    const allReminderDates: string[] = [];
    const reminderDateMap = new Map<string, { deliveryName: string; dayOffset: number }>();

    for (const info of enabledDeliveryInfo) {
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

    // 先软删除当前月的所有旧 SYSTEM 提醒计划，再按启用规则重新生成
    // 清理逻辑放在空判断之前，保证「全部交割日规则停用」时也能清空当月遗留提醒
    const existingPlans = await db
      .select({ id: weeklyPlans.id })
      .from(weeklyPlans)
      .where(
        and(
          eq(weeklyPlans.userId, userId),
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
      logger.info(`已清理 ${existingPlans.length} 条旧提醒计划，准备按启用规则重新生成`);
    }

    // 无启用的交割日提醒（或当月无交割日），直接返回
    if (allReminderDates.length === 0) {
      return [];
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
        userId,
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
      createdPlans.push(await this.getWeeklyPlanById(userId, planId));
    }

    return createdPlans;
  }

  /**
   * 日历总览数据：本月完整计划 + 本月交割日 + 交割日前2天控制仓位计划
   * 内部幂等确保提醒计划存在（复用 generateReminderPlans），保证返回数据完整
   * @param status 可选状态过滤，仅影响 plans；交割日与控制仓位计划不受过滤影响
   */
  async getCalendarOverview(userId: number, year: number, month: number, status?: string) {
    // 1. 幂等生成并返回交割日前2天的控制仓位计划（软删旧+重建，与旧前端自动生成行为一致）
    const positionControlPlans = await this.generateReminderPlans(userId, year, month);

    // 2. 本月计划（status 可选过滤；仅影响 plans，不影响交割日与控制仓位计划）
    // 注：getWeeklyPlans 内部已统一回填定时规则计划标题，无需在此重复
    const { list: plans } = await this.getWeeklyPlans(userId, {
      planYear: year,
      planMonth: month,
      ...(status ? { status } : {}),
    });

    // 3. 本月3个交割日（getMonthDeliveryInfo 内部 month 为 0-based，接口传 1-based，需 -1）
    const deliveryDates = this.getMonthDeliveryInfo(year, month - 1).map((info) => ({
      date: this.formatDate(info.deliveryDate), // YYYY-MM-DD
      name: info.deliveryName,
    }));

    return { plans, deliveryDates, positionControlPlans };
  }
}

export const weeklyPlanService = new WeeklyPlanService();
