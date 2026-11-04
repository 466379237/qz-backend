import { and, asc, desc, eq, gte, isNull, lte, ne } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { intradayTRecords, intradayTFills, intradayTConditionLogs, stockPool } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { loadDoTConfig } from './doTConfig.service.js';
import {
  DoTError,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatDoTFill,
  formatDoTRecord,
  formatLocalDateTime,
  isDuplicateKeyError,
  isInTradingWindow,
  moneyStr,
  num,
  priceStr,
  rateStr,
} from '../utils/doTCommon.js';
import {
  DOT_CONDITION_ORDER_STATUS,
  DOT_DIRECTION,
  DOT_STATUS,
  DOT_TARGET_MODE,
  closeSideOf,
  tickOf,
  openSideOf,
} from '../constants/doTParams.js';
import type { DoTDirection, DoTFeeParams, DoTSecurityType } from '../constants/doTParams.js';
import {
  calcFee,
  calcOpenLeg,
  calcSettlement,
  roundMoney,
  roundTo,
  solveBreakevenClosePrice,
  solveTargetClosePrice,
} from '../modules/data-analysis/providers/business/doT.provider.js';
import { buildIdempotencyKey, normalizeDateTime, validateDoTDraft } from '../types/doT.js';
import type { NormalizedDoTDraft } from '../types/doT.js';

/**
 * 日内做T 记录写入服务（P0）
 *
 * 分层约定：
 *   - 算价/费用全部走 doT.provider 纯函数，本服务不做第二套公式；
 *   - 校验入口唯一：validateDoTDraft（表单/聊天/接口共用）；
 *   - 只读持仓：本服务只 SELECT stock_pool，绝不 UPDATE（上传快照是唯一事实源）；
 *   - 主表累计字段与 intraday_t_fills 必须同事务写出，recalc 以 fills 为事实源。
 */

/** 创建/编辑时的业务上下文（校验通过后用于落库） */
interface PreparedRecord {
  draft: NormalizedDoTDraft;
  direction: DoTDirection;
  openTime: string;
  tradeDate: Date;
  openPrice: number;
  openQty: number;
  securityType: DoTSecurityType;
  stockName: string;
  openAmount: number;
  openFee: { commission: number; stamp: number; transfer: number; other: number; total: number };
  breakevenPrice: number;
  targetPrice: number;
  targetAmount: number;
  targetAutoRaised: boolean;
  feeOverride: boolean;
  holdingQty: number;
  frozenQty: number;
  sellableQty: number;
  availableCash: number | null;
  positionRatio: number | null;
  idempotencyKey: string;
}

/** 第二腿方向必须与首腿相反：反T 回买、正T 回卖 */
function expectedCloseSide(direction: DoTDirection): string {
  return closeSideOf(direction);
}

export class DoTRecordService {
  /** 读取持仓（只读，供校验与审计快照） */
  private async getHolding(userId: number, stockCode: string) {
    const db = getDb();
    const [row] = await db
      .select({
        id: stockPool.id,
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        quantity: stockPool.quantity,
        costPrice: stockPool.costPrice,
        latestPrice: stockPool.latestPrice,
        gridFrozenQty: stockPool.gridFrozenQty,
        stockLock: stockPool.stockLock,
        marketStatus: stockPool.marketStatus,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        eq(stockPool.stockCode, stockCode),
        isNull(stockPool.deletedAt),
      ))
      .limit(1);
    return row ?? null;
  }

  /** 当日已登记的该股反T 卖出数量（编辑时排除自身；按股票隔离，避免跨股票误扣可卖量） */
  private async sumTodaySellQty(userId: number, tradeDateKey: string, stockCode: string, excludeId?: number) {
    const db = getDb();
    const rows = await db
      .select({ qty: intradayTRecords.openQty })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.direction, DOT_DIRECTION.SELL_FIRST),
        eq(intradayTRecords.stockCode, stockCode),
        // 当天口径统一为 [00:00:00, 23:59:59] 区间：DATE 列比较时被提升为 00:00:00，不能用正午做等值比较
        gte(intradayTRecords.tradeDate, dateKeyToDayStart(tradeDateKey)),
        lte(intradayTRecords.tradeDate, dateKeyToDayEnd(tradeDateKey)),
        isNull(intradayTRecords.deletedAt),
        excludeId ? ne(intradayTRecords.id, excludeId) : undefined,
      ));
    return rows.reduce((sum, row) => sum + num(row.qty), 0);
  }

  /** 当前用户总持仓市值（正T 单股仓位上限估算；latest_price 缺失回退成本价） */
  private async getTotalMarketValue(userId: number) {
    const db = getDb();
    const rows = await db
      .select({ quantity: stockPool.quantity, latestPrice: stockPool.latestPrice, costPrice: stockPool.costPrice })
      .from(stockPool)
      .where(and(eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));
    return rows.reduce((sum, row) => {
      const price = num(row.latestPrice) > 0 ? num(row.latestPrice) : num(row.costPrice);
      return sum + num(row.quantity) * price;
    }, 0);
  }

  /** 首腿登记硬校验 + 算价（创建与编辑共用） */
  private async prepareRecord(userId: number, draft: NormalizedDoTDraft, excludeId?: number): Promise<PreparedRecord> {
    const cfg = await loadDoTConfig();
    const direction = draft.direction as DoTDirection;
    const openTime = draft.openTime as string;
    const openPrice = draft.openPrice as number;
    const openQty = draft.openQty as number;
    const tradeDateKey = openTime.slice(0, 10);

    if (!isTradingDay(tradeDateKey)) {
      throw new DoTError(2001, `${tradeDateKey} 不是交易日，无法登记做 T`);
    }
    if (!isInTradingWindow(openTime)) {
      throw new DoTError(2001, '首腿成交时间需在 09:30-11:30 或 13:00-15:00 之间');
    }

    const holding = await this.getHolding(userId, draft.stockCode);
    if (!holding || num(holding.quantity) <= 0) {
      throw new DoTError(2001, '该股票不在当前持仓中（或持仓为 0），无法做 T');
    }
    // 注意：P0 没有实时行情，停牌只能依据上游标注拦截；涨跌停判定依赖 P1 行情
    if (String(holding.marketStatus ?? '').includes('停牌')) {
      throw new DoTError(2001, '该股票处于停牌状态，无法做 T');
    }

    const holdingQty = num(holding.quantity);
    const frozenQty = num(holding.gridFrozenQty) + num(holding.stockLock);
    const todaySellQty = await this.sumTodaySellQty(userId, tradeDateKey, draft.stockCode, excludeId);
    const sellableQty = Math.max(0, holdingQty - frozenQty - todaySellQty);
    if (openQty > sellableQty) {
      throw new DoTError(2001, direction === DOT_DIRECTION.SELL_FIRST
        ? `可卖底仓不足：可用 ${sellableQty} 股（持仓 ${holdingQty}，冻结 ${frozenQty}，今日已卖 ${todaySellQty}）`
        : `正T 可回卖底仓不足：T+1 下当日买入不可卖，原底仓可卖 ${sellableQty} 股`);
    }

    const securityType = draft.securityType as DoTSecurityType;
    const openFeeOverride = draft.fees
      ? {
          commission: num(draft.fees.commission),
          stamp: num(draft.fees.stamp),
          transfer: num(draft.fees.transfer),
          other: num(draft.fees.other),
        }
      : undefined;
    const openInput = {
      direction,
      openPrice,
      openQty,
      securityType,
      params: cfg.fee,
      openFeeOverride,
    };
    const openLeg = calcOpenLeg(openInput);
    const breakeven = solveBreakevenClosePrice(openInput);
    const target = solveTargetClosePrice({
      ...openInput,
      targetMode: draft.targetMode === DOT_TARGET_MODE.AMOUNT ? 'AMOUNT' : 'RATE',
      targetRate: draft.targetRate,
      targetAmount: draft.targetAmount,
    });

    let availableCash: number | null = null;
    let positionRatio: number | null = null;
    if (direction === DOT_DIRECTION.BUY_FIRST) {
      const cash = draft.availableCash as number;
      const totalCost = roundMoney(openLeg.openAmount + openLeg.fee.total);
      const reserve = roundMoney(cash * cfg.threshold.cashReserveRatio);
      if (cash - totalCost < reserve) {
        throw new DoTError(2001,
          `可用资金不足：买入需 ${totalCost.toFixed(2)} 元，且买入后需保留 ${reserve.toFixed(2)} 元现金`);
      }
      const totalMarketValue = await this.getTotalMarketValue(userId);
      if (totalMarketValue <= 0) {
        throw new DoTError(2001, '缺少持仓市值数据，无法校验单股仓位上限');
      }
      const afterValue = roundMoney((holdingQty + openQty) * openPrice);
      const limit = roundMoney(totalMarketValue * cfg.threshold.maxPositionRatio);
      if (afterValue > limit) {
        throw new DoTError(2001,
          `超出单股仓位上限：买入后该股约 ${afterValue.toFixed(2)} 元，上限 ${limit.toFixed(2)} 元`);
      }
      availableCash = cash;
      positionRatio = roundTo(afterValue / totalMarketValue, 4);
    }

    return {
      draft,
      direction,
      openTime,
      tradeDate: dateKeyToDayStart(tradeDateKey),
      openPrice,
      openQty,
      securityType,
      stockName: draft.stockName || holding.stockName,
      openAmount: openLeg.openAmount,
      openFee: openLeg.fee,
      breakevenPrice: breakeven.price,
      targetPrice: target.price,
      targetAmount: target.targetAmount,
      targetAutoRaised: target.autoRaised,
      feeOverride: Boolean(openFeeOverride),
      holdingQty,
      frozenQty,
      sellableQty,
      availableCash,
      positionRatio,
      idempotencyKey: buildIdempotencyKey({
        userId,
        stockCode: draft.stockCode,
        direction,
        openPrice,
        openQty,
        openTime,
      }),
    };
  }

  /** 查询一条未删除记录（按用户隔离） */
  private async findRecord(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.id, id),
        eq(intradayTRecords.userId, userId),
        isNull(intradayTRecords.deletedAt),
      ))
      .limit(1);
    return row ?? null;
  }

  /** 事务内锁定记录（SELECT ... FOR UPDATE），并发第二腿串行化 */
  private async lockRecord(tx: any, userId: number, id: number) {
    const [row] = await tx
      .select()
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.id, id),
        eq(intradayTRecords.userId, userId),
        isNull(intradayTRecords.deletedAt),
      ))
      .limit(1)
      .for('update');
    if (!row) throw new DoTError(1005, '做T 记录不存在');
    return row;
  }

  /** 详情（首腿 + 成交明细 + 条件单流水） */
  async getRecordDetail(userId: number, id: number, duplicated = false) {
    const row = await this.findRecord(userId, id);
    if (!row) throw new DoTError(1005, '做T 记录不存在');

    const db = getDb();
    const fills = await db
      .select()
      .from(intradayTFills)
      .where(and(eq(intradayTFills.tRecordId, id), isNull(intradayTFills.deletedAt)))
      .orderBy(asc(intradayTFills.filledAt), asc(intradayTFills.id));
    const conditionLogs = await db
      .select()
      .from(intradayTConditionLogs)
      .where(eq(intradayTConditionLogs.recordId, id))
      .orderBy(desc(intradayTConditionLogs.operatedAt), desc(intradayTConditionLogs.id))
      .limit(20);

    return {
      duplicated,
      record: formatDoTRecord(row),
      fills: fills.map((fill) => formatDoTFill(fill)),
      conditionLogs: conditionLogs.map((log) => ({
        fromStatus: log.fromStatus,
        toStatus: log.toStatus,
        note: log.note ?? null,
        batchId: log.batchId ?? null,
        operatedBy: log.operatedBy,
        operatedAt: formatLocalDateTime(log.operatedAt),
      })),
    };
  }

  /**
   * 聊天预览：与 createRecord 完全同一套 validateDoTDraft + prepareRecord 内核，
   * 只算不落库；业务拒绝（非交易日/底仓不足等）转成 feasible:false + 中文原因，
   * 由前端确认卡片展示，而不是抛错断流。
   */
  async previewRecord(userId: number, body: unknown) {
    const validation = validateDoTDraft(body);
    if (!validation.ok) {
      return { feasible: false, code: 1001, reason: validation.errors[0], errors: validation.errors };
    }
    try {
      const prepared = await this.prepareRecord(userId, validation.draft);
      return {
        feasible: true,
        code: 0,
        stockCode: prepared.draft.stockCode,
        stockName: prepared.stockName,
        securityType: prepared.securityType,
        direction: prepared.direction,
        openPrice: prepared.openPrice,
        openQty: prepared.openQty,
        openTime: prepared.openTime,
        targetMode: prepared.draft.targetMode,
        targetRate: prepared.draft.targetMode === DOT_TARGET_MODE.RATE ? num(prepared.draft.targetRate) : null,
        targetAmount: prepared.targetAmount,
        openAmount: prepared.openAmount,
        openFee: prepared.openFee,
        breakevenClosePrice: prepared.breakevenPrice,
        targetClosePrice: prepared.targetPrice,
        holdingQty: prepared.holdingQty,
        sellableQty: prepared.sellableQty,
      };
    } catch (error) {
      if (error instanceof DoTError) {
        return { feasible: false, code: error.code, reason: error.message };
      }
      throw error;
    }
  }

  /** 创建首腿记录（主表 + OPEN 明细同事务；幂等键冲突返回 duplicated） */
  async createRecord(userId: number, body: unknown) {
    // 来源渠道：表单（默认）或聊天确认卡片；validateDoTDraft 会丢弃未知字段，须在规范化前取出
    const sourceChannel = (body as any)?.source === 'CHAT' ? 'CHAT' : 'FORM';
    const validation = validateDoTDraft(body);
    if (!validation.ok) {
      throw new DoTError(1001, validation.errors[0], { errors: validation.errors });
    }
    const prepared = await this.prepareRecord(userId, validation.draft);

    const db = getDb();
    const [existing] = await db
      .select({ id: intradayTRecords.id })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.idempotencyKey, prepared.idempotencyKey),
        isNull(intradayTRecords.deletedAt),
      ))
      .limit(1);
    if (existing) return this.getRecordDetail(userId, existing.id, true);

    let recordId: number;
    try {
      recordId = await db.transaction(async (tx) => {
        const inserted = await tx.insert(intradayTRecords).values({
          uuid: generateUuid(),
          userId,
          stockCode: prepared.draft.stockCode,
          stockName: prepared.stockName,
          securityType: prepared.securityType,
          tradeDate: prepared.tradeDate,
          direction: prepared.direction,
          openSide: openSideOf(prepared.direction),
          openPrice: priceStr(prepared.openPrice),
          openQty: prepared.openQty,
          openAmount: moneyStr(prepared.openAmount),
          openTime: new Date(prepared.openTime),
          openSource: 'MANUAL',
          openFeeCommission: moneyStr(prepared.openFee.commission),
          openFeeStamp: moneyStr(prepared.openFee.stamp),
          openFeeTransfer: moneyStr(prepared.openFee.transfer),
          openFeeOther: moneyStr(prepared.openFee.other),
          feeOverride: prepared.feeOverride,
          targetMode: prepared.draft.targetMode,
          targetRate: prepared.draft.targetMode === DOT_TARGET_MODE.RATE
            ? rateStr(num(prepared.draft.targetRate))
            : null,
          targetAmount: moneyStr(prepared.targetAmount),
          breakevenClosePrice: priceStr(prepared.breakevenPrice),
          targetClosePrice: priceStr(prepared.targetPrice),
          holdingQtyAtOpen: prepared.holdingQty,
          frozenQtyAtOpen: prepared.frozenQty,
          availableQtyAtOpen: prepared.sellableQty,
          availableCashAtOpen: prepared.availableCash === null ? null : moneyStr(prepared.availableCash),
          positionRatioAfterOpen: prepared.positionRatio === null ? null : rateStr(prepared.positionRatio),
          status: DOT_STATUS.OPEN,
          idempotencyKey: prepared.idempotencyKey,
          forcedByUser: prepared.draft.force,
          sourceChannel,
          conditionOrderStatus: DOT_CONDITION_ORDER_STATUS.NONE,
          note: prepared.draft.note,
        }).$returningId();
        const id = inserted[0]?.id;
        if (!id) throw new Error('写入做 T 记录失败');

        await tx.insert(intradayTFills).values({
          uuid: generateUuid(),
          userId,
          tRecordId: id,
          stockCode: prepared.draft.stockCode,
          leg: 'OPEN',
          side: openSideOf(prepared.direction),
          price: priceStr(prepared.openPrice),
          qty: prepared.openQty,
          amount: moneyStr(prepared.openAmount),
          feeCommission: moneyStr(prepared.openFee.commission),
          feeStamp: moneyStr(prepared.openFee.stamp),
          feeTransfer: moneyStr(prepared.openFee.transfer),
          feeOther: moneyStr(prepared.openFee.other),
          filledAt: new Date(prepared.openTime),
          source: 'MANUAL',
        });
        return id;
      });
    } catch (err) {
      // 唯一键冲突（双击/网络重试）→ 返回原记录，不报错、不重复写
      if (isDuplicateKeyError(err)) {
        const [dup] = await db
          .select({ id: intradayTRecords.id })
          .from(intradayTRecords)
          .where(and(
            eq(intradayTRecords.userId, userId),
            eq(intradayTRecords.idempotencyKey, prepared.idempotencyKey),
            isNull(intradayTRecords.deletedAt),
          ))
          .limit(1);
        if (dup) return this.getRecordDetail(userId, dup.id, true);
      }
      throw err;
    }

    return this.getRecordDetail(userId, recordId, false);
  }

  /** 编辑首腿（重算不亏/目标价；已回补数量不得小于新首腿数量） */
  async updateRecord(userId: number, id: number, body: unknown) {
    const validation = validateDoTDraft(body);
    if (!validation.ok) {
      throw new DoTError(1001, validation.errors[0], { errors: validation.errors });
    }
    const existing = await this.findRecord(userId, id);
    if (!existing) throw new DoTError(1005, '做T 记录不存在');
    if (existing.status === DOT_STATUS.FILLED || existing.status === DOT_STATUS.ABANDONED
      || existing.status === DOT_STATUS.EXPIRED) {
      throw new DoTError(2001, '已结束或已完成的记录不可编辑');
    }

    const prepared = await this.prepareRecord(userId, validation.draft, existing.id);
    if (prepared.openQty < num(existing.closeQty)) {
      throw new DoTError(2001, `首腿数量不能小于已回补数量 ${num(existing.closeQty)} 股`);
    }

    const db = getDb();
    const [conflict] = await db
      .select({ id: intradayTRecords.id })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.idempotencyKey, prepared.idempotencyKey),
        isNull(intradayTRecords.deletedAt),
        ne(intradayTRecords.id, existing.id),
      ))
      .limit(1);
    if (conflict) throw new DoTError(2001, '已存在相同的做T 成交记录');

    const cfg = await loadDoTConfig();
    try {
      await db.transaction(async (tx) => {
        const record = await this.lockRecord(tx, userId, id);
        await tx.update(intradayTRecords).set({
          stockName: prepared.stockName,
          securityType: prepared.securityType,
          tradeDate: prepared.tradeDate,
          direction: prepared.direction,
          openSide: openSideOf(prepared.direction),
          openPrice: priceStr(prepared.openPrice),
          openQty: prepared.openQty,
          openAmount: moneyStr(prepared.openAmount),
          openTime: new Date(prepared.openTime),
          openFeeCommission: moneyStr(prepared.openFee.commission),
          openFeeStamp: moneyStr(prepared.openFee.stamp),
          openFeeTransfer: moneyStr(prepared.openFee.transfer),
          openFeeOther: moneyStr(prepared.openFee.other),
          feeOverride: prepared.feeOverride,
          targetMode: prepared.draft.targetMode,
          targetRate: prepared.draft.targetMode === DOT_TARGET_MODE.RATE
            ? rateStr(num(prepared.draft.targetRate))
            : null,
          targetAmount: moneyStr(prepared.targetAmount),
          breakevenClosePrice: priceStr(prepared.breakevenPrice),
          targetClosePrice: priceStr(prepared.targetPrice),
          holdingQtyAtOpen: prepared.holdingQty,
          frozenQtyAtOpen: prepared.frozenQty,
          availableQtyAtOpen: prepared.sellableQty,
          availableCashAtOpen: prepared.availableCash === null ? null : moneyStr(prepared.availableCash),
          positionRatioAfterOpen: prepared.positionRatio === null ? null : rateStr(prepared.positionRatio),
          idempotencyKey: prepared.idempotencyKey,
          note: prepared.draft.note,
          updatedAt: new Date(),
        }).where(eq(intradayTRecords.id, record.id));

        await tx.update(intradayTFills).set({
          side: openSideOf(prepared.direction),
          price: priceStr(prepared.openPrice),
          qty: prepared.openQty,
          amount: moneyStr(prepared.openAmount),
          feeCommission: moneyStr(prepared.openFee.commission),
          feeStamp: moneyStr(prepared.openFee.stamp),
          feeTransfer: moneyStr(prepared.openFee.transfer),
          feeOther: moneyStr(prepared.openFee.other),
          filledAt: new Date(prepared.openTime),
        }).where(and(
          eq(intradayTFills.tRecordId, record.id),
          eq(intradayTFills.leg, 'OPEN'),
          isNull(intradayTFills.deletedAt),
        ));

        const [fresh] = await tx.select().from(intradayTRecords)
          .where(eq(intradayTRecords.id, record.id)).limit(1);
        await this.recalcWithRecord(tx, fresh, cfg.fee);
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new DoTError(2001, '已存在相同的做T 成交记录');
      }
      throw err;
    }

    return this.getRecordDetail(userId, id, false);
  }

  /** 软删除（列表/详情不可见；不触碰持仓表） */
  async deleteRecord(userId: number, id: number) {
    const existing = await this.findRecord(userId, id);
    if (!existing) throw new DoTError(1005, '做T 记录不存在');
    const db = getDb();
    const now = new Date();
    await db.update(intradayTRecords)
      .set({ deletedAt: now, deletedBy: userId, updatedAt: now })
      .where(eq(intradayTRecords.id, id));
    return { id, deletedAt: formatLocalDateTime(now) };
  }

  /** 以 fills 为事实源重算主表累计字段（调用方必须已持有事务/行锁） */
  private async recalcWithRecord(tx: any, record: any, feeParams: DoTFeeParams) {
    const closes = await tx
      .select({
        price: intradayTFills.price,
        qty: intradayTFills.qty,
        filledAt: intradayTFills.filledAt,
      })
      .from(intradayTFills)
      .where(and(
        eq(intradayTFills.tRecordId, record.id),
        eq(intradayTFills.leg, 'CLOSE'),
        isNull(intradayTFills.deletedAt),
      ))
      .orderBy(asc(intradayTFills.filledAt), asc(intradayTFills.id));

    const settlement = calcSettlement({
      direction: record.direction as DoTDirection,
      openPrice: num(record.openPrice),
      openQty: num(record.openQty),
      securityType: record.securityType as DoTSecurityType,
      params: feeParams,
      openFeeOverride: record.feeOverride
        ? {
            commission: num(record.openFeeCommission),
            stamp: num(record.openFeeStamp),
            transfer: num(record.openFeeTransfer),
            other: num(record.openFeeOther),
          }
        : undefined,
      closes: closes.map((row: any) => ({
        price: num(row.price),
        qty: num(row.qty),
        filledAt: row.filledAt as Date,
      })),
      holdingQtyAtOpen: num(record.holdingQtyAtOpen),
    });

    const hasClose = settlement.closeQty > 0;
    const status = record.status === DOT_STATUS.ABANDONED ? DOT_STATUS.ABANDONED : settlement.status;
    await tx.update(intradayTRecords).set({
      closeQty: settlement.closeQty,
      closeAvgPrice: settlement.closeAvgPrice === null ? null : priceStr(settlement.closeAvgPrice),
      closeAmount: moneyStr(settlement.closeAmount),
      closeFee: moneyStr(settlement.closeFee),
      closeTime: settlement.closeTime ?? null,
      status,
      realizedProfit: hasClose ? moneyStr(settlement.netProfit) : null,
      realizedProfitRate: hasClose ? rateStr(settlement.profitRate) : null,
      costDilution: hasClose ? rateStr(settlement.costDilution) : null,
      updatedAt: new Date(),
    }).where(eq(intradayTRecords.id, record.id));
  }

  /**
   * 登记第二腿（分笔成交）
   * 并发：事务内 SELECT ... FOR UPDATE 锁定主记录，天然串行化同一记录的并发回补，
   * 确保 closeQty 累计不会超过首腿（比条件更新更直观，且后续重算都在锁内完成）。
   */
  async addFill(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const price = Number(payload.price);
    const qty = Number(payload.qty);
    const side = String(payload.side ?? '').toUpperCase();
    if (!Number.isFinite(price) || price <= 0) throw new DoTError(1001, '请填写有效的第二腿成交价');
    if (!Number.isInteger(qty) || qty <= 0) throw new DoTError(1001, '第二腿成交数量必须为正整数');
    const filledAt = normalizeDateTime(payload.filledAt) ?? formatLocalDateTime(new Date());
    if (!filledAt) throw new DoTError(1001, '第二腿成交时间格式无效');

    const cfg = await loadDoTConfig();
    const db = getDb();

    const recordId = await db.transaction(async (tx) => {
      const record = await this.lockRecord(tx, userId, id);
      if (record.status !== DOT_STATUS.OPEN && record.status !== DOT_STATUS.PARTIAL) {
        throw new DoTError(2001, '当前状态不可继续登记第二腿');
      }
      const expectSide = expectedCloseSide(record.direction as DoTDirection);
      if (side && side !== expectSide) {
        throw new DoTError(2001, `第二腿方向必须为 ${expectSide}（${record.direction} 方向）`);
      }

      const securityType = record.securityType as DoTSecurityType;
      const tick = tickOf(securityType);
      const steps = price / tick;
      if (Math.abs(steps - Math.round(steps)) > 1e-6) {
        throw new DoTError(1001, '第二腿成交价不符合最小价位（股票 0.01 元、ETF/可转债 0.001 元）');
      }
      if (securityType === 'STOCK' && qty % 100 !== 0) {
        throw new DoTError(1001, '股票成交数量必须为 100 的整数倍');
      }
      const closeQty = num(record.closeQty);
      const openQty = num(record.openQty);
      if (closeQty + qty > openQty) {
        throw new DoTError(2001,
          `累计回补数量不能超过首腿数量（已回补 ${closeQty}，本次 ${qty}，首腿 ${openQty}）`);
      }

      const amount = roundMoney(price * qty);
      const fee = calcFee(amount, expectSide as any, securityType, cfg.fee);
      await tx.insert(intradayTFills).values({
        uuid: generateUuid(),
        userId,
        tRecordId: record.id,
        stockCode: record.stockCode,
        leg: 'CLOSE',
        side: expectSide,
        price: priceStr(price),
        qty,
        amount: moneyStr(amount),
        feeCommission: moneyStr(fee.commission),
        feeStamp: moneyStr(fee.stamp),
        feeTransfer: moneyStr(fee.transfer),
        feeOther: moneyStr(fee.other),
        filledAt: new Date(filledAt),
        source: 'MANUAL',
        note: typeof payload.note === 'string' ? payload.note.slice(0, 255) : null,
      });

      const [fresh] = await tx.select().from(intradayTRecords)
        .where(eq(intradayTRecords.id, record.id)).limit(1);
      await this.recalcWithRecord(tx, fresh, cfg.fee);
      return record.id as number;
    });

    return this.getRecordDetail(userId, recordId, false);
  }

  /** 删除某笔第二腿（软删后以剩余明细重算） */
  async removeFill(userId: number, id: number, fillId: number) {
    const cfg = await loadDoTConfig();
    const db = getDb();
    await db.transaction(async (tx) => {
      const record = await this.lockRecord(tx, userId, id);
      const [fill] = await tx
        .select()
        .from(intradayTFills)
        .where(and(
          eq(intradayTFills.id, fillId),
          eq(intradayTFills.tRecordId, record.id),
          eq(intradayTFills.userId, userId),
          isNull(intradayTFills.deletedAt),
        ))
        .limit(1);
      if (!fill) throw new DoTError(1005, '成交明细不存在');
      if (fill.leg !== 'CLOSE') throw new DoTError(2001, '首腿成交不可单独删除');

      await tx.update(intradayTFills)
        .set({ deletedAt: new Date() })
        .where(eq(intradayTFills.id, fill.id));
      const [fresh] = await tx.select().from(intradayTRecords)
        .where(eq(intradayTRecords.id, record.id)).limit(1);
      await this.recalcWithRecord(tx, fresh, cfg.fee);
    });
    return this.getRecordDetail(userId, id, false);
  }

  /** 结束未完成记录（P0 仅支持 ABANDONED，不自动 EXPIRED） */
  async closeRecord(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const mode = String(payload.mode ?? DOT_STATUS.ABANDONED).toUpperCase();
    if (mode !== DOT_STATUS.ABANDONED) {
      throw new DoTError(1001, 'P0 仅支持 ABANDONED（主动结束）方式');
    }
    let closePrice: number | null = null;
    if (payload.price !== undefined && payload.price !== null && payload.price !== '') {
      closePrice = Number(payload.price);
      if (!Number.isFinite(closePrice) || closePrice <= 0) throw new DoTError(1001, '收盘价必须大于 0');
    }

    const db = getDb();
    await db.transaction(async (tx) => {
      const record = await this.lockRecord(tx, userId, id);
      if (record.status === DOT_STATUS.FILLED) throw new DoTError(2001, '已完成回补，无需结束');
      if (record.status === DOT_STATUS.ABANDONED) throw new DoTError(2001, '记录已结束');
      if (closePrice !== null) {
        const tick = tickOf(record.securityType as DoTSecurityType);
        const steps = closePrice / tick;
        if (Math.abs(steps - Math.round(steps)) > 1e-6) {
          throw new DoTError(1001, '收盘价不符合最小价位');
        }
      }
      await tx.update(intradayTRecords).set({
        status: DOT_STATUS.ABANDONED,
        closePrice: closePrice === null ? null : priceStr(closePrice),
        updatedAt: new Date(),
      }).where(eq(intradayTRecords.id, record.id));
    });
    return this.getRecordDetail(userId, id, false);
  }
}

export const doTRecordService = new DoTRecordService();
