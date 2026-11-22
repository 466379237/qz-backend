/**
 * 买入计划 / 条件单服务
 *
 * P0 边界：只做「记录 + 成交匹配」，不做行情触发判定（quoteScheduler 无当日高低价），
 * 状态只会因 operation_records 成交数量推进到 PARTIAL_FILLED / FILLED，或用户手动取消。
 */
import { and, desc, eq, gte, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { buyPlans, reviewRecords } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { addTradingDays, nextTradingDay } from '../utils/tradingDays.js';
import { tickOf, DOT_SECURITY_TYPES, type DoTSecurityType } from '../constants/doTParams.js';
import {
  BUY_PLAN_CONDITION_STATUS,
  BUY_PLAN_EXECUTION_STATUS,
  BUY_PLAN_TRIGGER_TYPE,
  type BuyPlanTriggerType,
} from '../constants/buyPlanParams.js';
import { loadBuyPlanConfig } from './buyPlanConfig.service.js';

/** 计划行（drizzle 推导类型别名） */
export type BuyPlanRow = typeof buyPlans.$inferSelect;

export interface CreateBuyPlanInput {
  stockCode: string;
  stockName: string;
  securityType?: string;
  reviewId?: number | null;
  reviewUuid?: string | null;
  planDate?: string;
  /** 有效交易日数，缺省读配置 */
  validTradingDays?: number;
  triggerType?: string;
  triggerPrice: number;
  planQty: number;
  planAmount?: number | null;
  note?: string | null;
}

function todayKey(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function normalizeSecurityType(raw: unknown): DoTSecurityType {
  const value = String(raw ?? 'STOCK').toUpperCase();
  return (DOT_SECURITY_TYPES as readonly string[]).includes(value)
    ? (value as DoTSecurityType)
    : 'STOCK';
}

function normalizeTriggerType(raw: unknown): BuyPlanTriggerType {
  const value = String(raw ?? BUY_PLAN_TRIGGER_TYPE.PRICE_BELOW).toUpperCase();
  if (value !== BUY_PLAN_TRIGGER_TYPE.PRICE_BELOW && value !== BUY_PLAN_TRIGGER_TYPE.PRICE_ABOVE) {
    throw new Error('触发类型仅支持「低于触发价」或「高于触发价」');
  }
  return value as BuyPlanTriggerType;
}

/** 解析 review_id：前端传的数字 id 直接用，uuid 则按用户查库 */
async function resolveReviewId(
  userId: number,
  reviewId?: number | null,
  reviewUuid?: string | null,
): Promise<number | null> {
  if (reviewId && Number.isInteger(Number(reviewId))) return Number(reviewId);
  const uuid = String(reviewUuid ?? '').trim();
  if (!uuid) return null;
  const db = getDb();
  const [row] = await db
    .select({ id: reviewRecords.id })
    .from(reviewRecords)
    .where(and(
      eq(reviewRecords.userId, userId),
      eq(reviewRecords.uuid, uuid),
      isNull(reviewRecords.deletedAt),
    ))
    .limit(1);
  return row ? Number(row.id) : null;
}

export const buyPlanService = {
  /** 创建买入计划（同日同股已有待执行计划则拒绝，避免双击/重复提交） */
  async create(userId: number, input: CreateBuyPlanInput): Promise<BuyPlanRow> {
    const cfg = await loadBuyPlanConfig();
    if (!cfg.enabled) throw new Error('买入计划功能未开启');

    const stockCode = String(input.stockCode ?? '').trim();
    if (!/^\d{6}$/.test(stockCode)) throw new Error('股票代码需为 6 位数字');
    const stockName = String(input.stockName ?? '').trim() || stockCode;
    const securityType = normalizeSecurityType(input.securityType);

    const triggerPrice = Number(input.triggerPrice);
    if (!Number.isFinite(triggerPrice) || triggerPrice <= 0) throw new Error('请填写有效的触发价');
    const tick = tickOf(securityType);
    const steps = triggerPrice / tick;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) {
      throw new Error('触发价不符合最小价位（股票 0.01 元、ETF/可转债 0.001 元）');
    }

    const planQty = Number(input.planQty);
    if (!Number.isInteger(planQty) || planQty <= 0) throw new Error('计划数量必须为正整数');
    if (securityType === 'STOCK' && planQty % 100 !== 0) {
      throw new Error('股票计划数量必须为 100 的整数倍');
    }

    const planDate = String(input.planDate ?? '').trim() || todayKey();
    // 复盘日可能落在周末/节假日，这里只校验格式；生效日由 nextTradingDay 自动顺延到下一交易日
    if (!/^\d{4}-\d{2}-\d{2}$/.test(planDate)) {
      throw new Error('计划日期格式无效，应为 YYYY-MM-DD');
    }
    const days = Math.max(1, Number(input.validTradingDays) || cfg.validTradingDays);
    const validFrom = nextTradingDay(planDate);
    // days=1 时截止日就是起始日，不能调用 addTradingDays(…, 0)（该函数要求 n 为正整数）
    const validUntil = days <= 1 ? validFrom : addTradingDays(validFrom, days - 1);

    const db = getDb();
    const [duplicated] = await db
      .select({ id: buyPlans.id })
      .from(buyPlans)
      .where(and(
        eq(buyPlans.userId, userId),
        eq(buyPlans.stockCode, stockCode),
        eq(buyPlans.planDate, planDate),
        eq(buyPlans.conditionStatus, BUY_PLAN_CONDITION_STATUS.PENDING),
        isNull(buyPlans.deletedAt),
      ))
      .limit(1);
    if (duplicated) throw new Error('该股票当日已有待执行的买入计划');

    const reviewId = await resolveReviewId(userId, input.reviewId, input.reviewUuid);
    const inserted = await db.insert(buyPlans).values({
      uuid: generateUuid(),
      userId,
      stockCode,
      stockName,
      securityType,
      reviewId,
      planDate,
      validFrom,
      validUntil,
      triggerType: normalizeTriggerType(input.triggerType),
      triggerPrice: String(triggerPrice),
      planQty,
      planAmount: input.planAmount == null ? null : String(input.planAmount),
      conditionStatus: BUY_PLAN_CONDITION_STATUS.PENDING,
      executedQty: 0,
      executionStatus: BUY_PLAN_EXECUTION_STATUS.NO_FILL,
      note: input.note ?? null,
    }).$returningId();

    const created = await this.getById(userId, Number(inserted[0]?.id));
    if (!created) throw new Error('买入计划创建失败');
    return created;
  },

  /** 列表：按状态/标的筛选，默认只返回未删除 */
  async list(userId: number, filter: { stockCode?: string; status?: string } = {}) {
    const db = getDb();
    const conditions = and(
      eq(buyPlans.userId, userId),
      isNull(buyPlans.deletedAt),
      filter.stockCode ? eq(buyPlans.stockCode, filter.stockCode) : undefined,
      filter.status ? eq(buyPlans.conditionStatus, filter.status) : undefined,
    );
    return db
      .select()
      .from(buyPlans)
      .where(conditions)
      .orderBy(desc(buyPlans.planDate), desc(buyPlans.id));
  },

  /** 单条（按用户隔离） */
  async getById(userId: number, id: number): Promise<BuyPlanRow | null> {
    const db = getDb();
    const [row] = await db
      .select()
      .from(buyPlans)
      .where(and(
        eq(buyPlans.userId, userId),
        eq(buyPlans.id, Number(id)),
        isNull(buyPlans.deletedAt),
      ))
      .limit(1);
    return row ?? null;
  },

  /** 修改：P0 只支持撤销与改备注 */
  async update(userId: number, id: number, body: { conditionStatus?: string; note?: string | null }) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('买入计划不存在');

    const nextStatus = body.conditionStatus ? String(body.conditionStatus).toUpperCase() : null;
    if (nextStatus && nextStatus !== BUY_PLAN_CONDITION_STATUS.CANCELLED) {
      throw new Error('P0 仅支持撤销计划');
    }
    if (nextStatus === BUY_PLAN_CONDITION_STATUS.CANCELLED
      && existing.conditionStatus !== BUY_PLAN_CONDITION_STATUS.PENDING
      && existing.conditionStatus !== BUY_PLAN_CONDITION_STATUS.PARTIAL_FILLED) {
      throw new Error('当前计划状态不可撤销');
    }

    const db = getDb();
    await db.update(buyPlans).set({
      conditionStatus: nextStatus ?? existing.conditionStatus,
      note: body.note === undefined ? existing.note : body.note,
      updatedAt: new Date(),
    }).where(eq(buyPlans.id, existing.id));

    return this.getById(userId, existing.id);
  },

  /** 检测用：指定成交日内处于有效窗口的待执行计划 */
  async listActivePlans(userId: number, tradeDate: string): Promise<BuyPlanRow[]> {
    const db = getDb();
    return db
      .select()
      .from(buyPlans)
      .where(and(
        eq(buyPlans.userId, userId),
        eq(buyPlans.conditionStatus, BUY_PLAN_CONDITION_STATUS.PENDING),
        lte(buyPlans.validFrom, tradeDate),
        gte(buyPlans.validUntil, tradeDate),
        isNull(buyPlans.deletedAt),
      ))
      .orderBy(buyPlans.id);
  },

  /** 检测用：按成交数量推进计划状态（不做行情触发） */
  async applyExecution(userId: number, plan: BuyPlanRow, executedQty: number): Promise<void> {
    const planQty = Number(plan.planQty) || 0;
    const executionStatus = executedQty > planQty
      ? BUY_PLAN_EXECUTION_STATUS.EXCEEDED
      : executedQty === planQty
        ? BUY_PLAN_EXECUTION_STATUS.FULL
        : BUY_PLAN_EXECUTION_STATUS.PARTIAL;
    const conditionStatus = executedQty >= planQty
      ? BUY_PLAN_CONDITION_STATUS.FILLED
      : BUY_PLAN_CONDITION_STATUS.PARTIAL_FILLED;

    const db = getDb();
    await db.update(buyPlans).set({
      executedQty,
      executionStatus,
      conditionStatus,
      updatedAt: new Date(),
    }).where(and(eq(buyPlans.id, plan.id), eq(buyPlans.userId, userId)));
  },
};
