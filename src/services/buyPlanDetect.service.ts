/**
 * 买入计划检测服务（P0：检测 + 登记 + 提醒）
 *
 * 为什么放在「快照上传之后」：
 *   doTRecordService.prepareRecord() 要求标的已在 stock_pool 且数量 > 0，
 *   预览阶段新股票还不存在，若此时建做T记录必然失败，也会误判违纪。
 *   因此本服务只读 operation_records / holding_snapshots，由前端在上传快照成功后调用。
 *
 * 口径：
 *   - 新增股票：首次成交数量即基数（FIRST_TRADE），只发 INFO 提示，不记违纪；
 *   - 存量持仓：上一复盘持仓即基数（CARRY），净增仓且无法被已登记做T解释时记 WARN；
 *   - 正T/倒T：不改基数，按未完成做T的 (openQty - closeQty) 动态折算（见基线服务）。
 */
import { and, count, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { disciplineViolations } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { generateUuid } from '../utils/uuid.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { operationRecordService } from './operationRecord.service.js';
import { buyPlanBaselineService, type StockBaselineRow } from './buyPlanBaseline.service.js';
import { buyPlanService } from './buyPlan.service.js';
import { loadBuyPlanConfig } from './buyPlanConfig.service.js';
import {
  BASELINE_SOURCE,
  BASELINE_STATUS,
  DISCIPLINE_SEVERITY,
  DISCIPLINE_STATUS,
  DISCIPLINE_VIOLATION_TYPE,
  type DisciplineSeverity,
  type DisciplineViolationType,
} from '../constants/buyPlanParams.js';

interface PreviewRecord {
  id: number;
  tradeTime: string;
  stockCode: string;
  stockName: string;
  direction: string;
  quantity: number;
  avgPrice: string;
  shareBalance: number | null;
}

const BUY_DIRECTION = '证券买入';

export interface DetectResult {
  skipped: boolean;
  reason?: string;
  tradeDate: string;
  baselineCreated: number;
  violations: Array<{ stockCode: string; violationType: string; severity: string; deltaQty: number | null }>;
}

/** 取该股当日最后一条非空股份余额（与 buildMergedHoldings 的口径一致） */
function lastShareBalance(records: PreviewRecord[]): number | null {
  let last: number | null = null;
  for (const record of records) {
    if (record.shareBalance != null) last = record.shareBalance;
  }
  return last;
}

/** 组装操作内容：标的 / 方向 / 数量 / 价格 / 余额 / 较基数增量 */
function buildDetail(
  record: PreviewRecord,
  deltaQty: number,
  balance: number | null,
): string {
  const balanceText = balance == null ? '未知' : String(balance);
  const sign = deltaQty > 0 ? '+' : '';
  return `${record.stockName} ${record.stockCode} 买入 ${record.quantity} 股 @ ${record.avgPrice}，`
    + `股份余额 ${balanceText}（较基数 ${sign}${deltaQty}）`;
}

/** 幂等写入违纪：唯一键 (user_id, trade_date, stock_code, violation_type) 冲突时只刷新内容 */
async function upsertViolation(input: {
  userId: number;
  tradeDate: string;
  reviewId: number | null;
  stockCode: string;
  stockName: string;
  violationType: DisciplineViolationType;
  severity: DisciplineSeverity;
  operationTime: string | null;
  operationDetail: string;
  deltaQty: number | null;
  deltaAmount: number | null;
  baselineId: number | null;
  operationRecordIds: number[];
}): Promise<void> {
  const db = getDb();
  const [existing] = await db
    .select({ id: disciplineViolations.id })
    .from(disciplineViolations)
    .where(and(
      eq(disciplineViolations.userId, input.userId),
      eq(disciplineViolations.tradeDate, input.tradeDate),
      eq(disciplineViolations.stockCode, input.stockCode),
      eq(disciplineViolations.violationType, input.violationType),
      isNull(disciplineViolations.deletedAt),
    ))
    .limit(1);

  if (existing) {
    // 只刷新检测事实，不回退用户已处理的状态（ACKNOWLEDGED/DISMISSED/WAIVED）
    await db.update(disciplineViolations).set({
      severity: input.severity,
      operationTime: input.operationTime,
      operationDetail: input.operationDetail,
      deltaQty: input.deltaQty,
      deltaAmount: input.deltaAmount == null ? null : String(input.deltaAmount),
      baselineId: input.baselineId,
      operationRecordIds: input.operationRecordIds,
      reviewId: input.reviewId ?? undefined,
      updatedAt: new Date(),
    }).where(eq(disciplineViolations.id, existing.id));
    return;
  }

  const [countRow] = await db
    .select({ total: count() })
    .from(disciplineViolations)
    .where(and(
      eq(disciplineViolations.userId, input.userId),
      eq(disciplineViolations.tradeDate, input.tradeDate),
      isNull(disciplineViolations.deletedAt),
    ));

  await db.insert(disciplineViolations).values({
    uuid: generateUuid(),
    userId: input.userId,
    tradeDate: input.tradeDate,
    detectedAt: new Date(),
    reviewId: input.reviewId,
    stockCode: input.stockCode,
    stockName: input.stockName,
    violationType: input.violationType,
    severity: input.severity,
    operationType: 'BUY',
    operationTime: input.operationTime,
    operationDetail: input.operationDetail,
    deltaQty: input.deltaQty,
    deltaAmount: input.deltaAmount == null ? null : String(input.deltaAmount),
    baselineId: input.baselineId,
    importBatchId: '',
    operationRecordIds: input.operationRecordIds,
    occurrenceNo: Number(countRow?.total ?? 0) + 1,
    status: DISCIPLINE_STATUS.PENDING,
  });
}

export const buyPlanDetectService = {
  async detect(userId: number, tradeDate: string, reviewId?: number | null): Promise<DetectResult> {
    const result: DetectResult = {
      skipped: false,
      tradeDate,
      baselineCreated: 0,
      violations: [],
    };

    const cfg = await loadBuyPlanConfig();
    if (!cfg.enabled || !cfg.autoCheck) {
      return { ...result, skipped: true, reason: '功能开关已关闭' };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || !isTradingDay(tradeDate)) {
      return { ...result, skipped: true, reason: '非交易日' };
    }

    const prevReviewDate = await operationRecordService.getLatestReviewDateBefore(userId, tradeDate);
    const preview = await operationRecordService.buildOpsMergePreview(userId, tradeDate, { prevReviewDate });
    if (!preview.continuityOk) {
      return { ...result, skipped: true, reason: preview.message || '交易日连续性校验未通过' };
    }
    if (preview.records.length === 0) {
      return { ...result, skipped: true, reason: '当日没有操作记录' };
    }

    const records = preview.records as PreviewRecord[];
    const tradesByStock = new Map<string, PreviewRecord[]>();
    for (const record of records) {
      const list = tradesByStock.get(record.stockCode) || [];
      list.push(record);
      tradesByStock.set(record.stockCode, list);
    }
    const prevHoldings = await operationRecordService.loadBaselineHoldingsForDate(userId, prevReviewDate);

    // A. 计划成交 → 建基线（仅当该股尚无有效基线；已有基线时只推进计划成交量）
    const plans = await buyPlanService.listActivePlans(userId, tradeDate);
    for (const plan of plans) {
      const list = tradesByStock.get(plan.stockCode) || [];
      const buys = list.filter((t) => t.direction === BUY_DIRECTION);
      if (buys.length === 0) continue;

      const executedQty = buys.reduce((sum, t) => sum + Math.abs(Number(t.quantity) || 0), 0);
      const balance = lastShareBalance(list);
      const hasBaseline = await buyPlanBaselineService.hasSetBaseline(userId, plan.stockCode);
      if (!hasBaseline && balance != null) {
        await buyPlanBaselineService.upsertBaseline({
          userId,
          stockCode: plan.stockCode,
          stockName: plan.stockName,
          securityType: plan.securityType,
          baselineQty: executedQty,
          baselineShareBalance: balance,
          baselineTradeDate: tradeDate,
          baselineSource: BASELINE_SOURCE.PLAN_FILL,
          planId: plan.id,
        });
        result.baselineCreated += 1;
      }
      await buyPlanService.applyExecution(userId, plan, executedQty);
    }

    // B. 无基线补充：上一复盘已持有 → CARRY；真正新增 → FIRST_TRADE（只提示，不记违纪）
    for (const [stockCode, list] of tradesByStock) {
      if (await buyPlanBaselineService.hasSetBaseline(userId, stockCode)) continue;
      const prev = prevHoldings.get(stockCode);
      const firstBuy = list.find((t) => t.direction === BUY_DIRECTION);
      if (prev && prev.qty > 0 && prevReviewDate) {
        await buyPlanBaselineService.upsertBaseline({
          userId,
          stockCode,
          stockName: prev.stockName || list[0]?.stockName || stockCode,
          baselineQty: prev.qty,
          baselineShareBalance: prev.qty,
          baselineTradeDate: prevReviewDate,
          baselineSource: BASELINE_SOURCE.CARRY,
        });
        result.baselineCreated += 1;
        continue;
      }
      if (!firstBuy) continue;

      const balance = lastShareBalance(list);
      const baseline = await buyPlanBaselineService.upsertBaseline({
        userId,
        stockCode,
        stockName: firstBuy.stockName || stockCode,
        baselineQty: Math.abs(Number(firstBuy.quantity) || 0),
        baselineShareBalance: balance ?? Math.abs(Number(firstBuy.quantity) || 0),
        baselineTradeDate: tradeDate,
        baselineSource: BASELINE_SOURCE.FIRST_TRADE,
      });
      result.baselineCreated += 1;

      const deltaQty = Math.abs(Number(firstBuy.quantity) || 0);
      const operationRecordIds = list
        .filter((t) => t.direction === BUY_DIRECTION)
        .map((t) => t.id);
      const deltaAmount = list
        .filter((t) => t.direction === BUY_DIRECTION)
        .reduce((sum, t) => sum + (Number(t.avgPrice) || 0) * Math.abs(Number(t.quantity) || 0), 0);
      await upsertViolation({
        userId,
        tradeDate,
        reviewId: reviewId ?? null,
        stockCode,
        stockName: firstBuy.stockName || stockCode,
        violationType: DISCIPLINE_VIOLATION_TYPE.UNRECORDED_BUY,
        severity: DISCIPLINE_SEVERITY.INFO,
        operationTime: firstBuy.tradeTime,
        operationDetail: buildDetail(firstBuy, deltaQty, balance),
        deltaQty,
        deltaAmount: Math.round(deltaAmount * 100) / 100,
        baselineId: baseline.id,
        operationRecordIds,
      });
      result.violations.push({
        stockCode,
        violationType: DISCIPLINE_VIOLATION_TYPE.UNRECORDED_BUY,
        severity: DISCIPLINE_SEVERITY.INFO,
        deltaQty,
      });
    }

    // C. 增量检测：持仓 -（基数 + 未完成做T折算）
    for (const holding of preview.holdings) {
      const baseline: StockBaselineRow | null = await buyPlanBaselineService.getBaseline(userId, holding.stockCode);
      if (!baseline || baseline.status !== BASELINE_STATUS.SET) continue;

      const expected = await buyPlanBaselineService.getExpectedBalance(userId, baseline, tradeDate);
      const delta = Number(holding.quantity) - expected;
      if (delta <= cfg.qtyTolerance) {
        if (delta < 0) {
          logger.info(`[buy-plan-detect] ${holding.stockCode} 持仓低于基数折算值 ${delta} 股，P0 不登记`);
        }
        continue;
      }

      const list = tradesByStock.get(holding.stockCode) || [];
      const buys = list.filter((t) => t.direction === BUY_DIRECTION);
      const reference = buys[0];
      if (!reference) continue;
      const balance = lastShareBalance(list);
      const operationRecordIds = buys.map((t) => t.id);
      const deltaAmount = buys.reduce(
        (sum, t) => sum + (Number(t.avgPrice) || 0) * Math.abs(Number(t.quantity) || 0),
        0,
      );
      await upsertViolation({
        userId,
        tradeDate,
        reviewId: reviewId ?? null,
        stockCode: holding.stockCode,
        stockName: holding.stockName,
        violationType: DISCIPLINE_VIOLATION_TYPE.UNRECORDED_T,
        severity: DISCIPLINE_SEVERITY.WARN,
        operationTime: reference.tradeTime,
        operationDetail: buildDetail(reference, delta, balance),
        deltaQty: delta,
        deltaAmount: Math.round(deltaAmount * 100) / 100,
        baselineId: baseline.id,
        operationRecordIds,
      });
      result.violations.push({
        stockCode: holding.stockCode,
        violationType: DISCIPLINE_VIOLATION_TYPE.UNRECORDED_T,
        severity: DISCIPLINE_SEVERITY.WARN,
        deltaQty: delta,
      });
    }

    logger.info(
      `[buy-plan-detect] userId=${userId} tradeDate=${tradeDate} `
      + `baselineCreated=${result.baselineCreated} violations=${result.violations.length}`,
    );
    return result;
  },
};
