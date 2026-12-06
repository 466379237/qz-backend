import { and, asc, desc, eq, gte, isNull, lte, ne } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { intradayTRecords, intradayTFills, intradayTConditionLogs, stockPool } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { isTradingDay, latestTradingDay } from '../utils/tradingDays.js';
import { isWithinExpiry, resolveExpiryDate } from '../utils/doTExpiry.js';
import { loadDoTConfig } from './doTConfig.service.js';
import {
  DoTError,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatDoTFill,
  formatDoTRecord,
  formatLocalDateTime,
  isDuplicateKeyError,
  moneyStr,
  num,
  priceStr,
  rateStr,
  toDateKey,
} from '../utils/doTCommon.js';
import {
  DOT_BATCH_MAX_RECORDS,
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

/** 正T 可用资金覆盖倍数（与 dotRecordWrite.handler / newTradeInquiry.handler 同口径 1.2） */
const BUY_CASH_COVER_RATIO = 1.2;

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
    const openPrice = draft.openPrice as number;
    const openQty = draft.openQty as number;
    // 首腿只登记日期：open_time 统一写当天 00:00:00（保留 DATETIME 列，不新增迁移）
    const tradeDateKey = (draft.openTime as string).slice(0, 10);
    const openTime = `${tradeDateKey} 00:00:00`;

    if (!isTradingDay(tradeDateKey)) {
      throw new DoTError(2001, `${tradeDateKey} 不是交易日，无法登记做 T`);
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
      // 持股变动聊天提示登记的是「已经发生的买入」：当前持仓已包含这笔，
      // 再叠加 openQty 会重复计入，因此不再做事前风控（现金预留 / 单股仓位上限），只留痕。
      const skipRiskCheck = draft.alreadyExecuted === true;
      if (!skipRiskCheck && cash - totalCost < reserve) {
        throw new DoTError(2001,
          `可用资金不足：买入需 ${totalCost.toFixed(2)} 元，且买入后需保留 ${reserve.toFixed(2)} 元现金`);
      }
      const totalMarketValue = await this.getTotalMarketValue(userId);
      if (!skipRiskCheck && totalMarketValue <= 0) {
        throw new DoTError(2001, '缺少持仓市值数据，无法校验单股仓位上限');
      }
      const afterValue = roundMoney((holdingQty + openQty) * openPrice);
      if (totalMarketValue > 0) {
        const limit = roundMoney(totalMarketValue * cfg.threshold.maxPositionRatio);
        if (!skipRiskCheck && afterValue > limit) {
          throw new DoTError(2001,
            `超出单股仓位上限：买入后该股约 ${afterValue.toFixed(2)} 元，上限 ${limit.toFixed(2)} 元`);
        }
        positionRatio = roundTo(afterValue / totalMarketValue, 4);
      }
      availableCash = cash;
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

  /**
   * 批量预览（聊天一句话多笔）：逐笔 validateDoTDraft + prepareRecord，只算不落库。
   * 单笔不可行只标记该行；笔数超过上限整体 feasible=false 并给明确原因（不静默截断）。
   */
  async previewRecords(userId: number, records: unknown[]) {
    const list = Array.isArray(records) ? records : [];
    if (!list.length) throw new DoTError(1001, '批量预览至少需要 1 笔记录');

    const items: Array<Record<string, unknown>> = [];
    const cumulative = new Map<string, number>();
    let totalQty = 0;
    let totalAmount = 0;
    let totalFee = 0;

    for (let i = 0; i < list.length; i += 1) {
      const index = i + 1;
      const validation = validateDoTDraft(list[i]);
      if (!validation.ok) {
        items.push({ index, feasible: false, code: 1001, reason: validation.errors[0], errors: validation.errors });
        continue;
      }
      // 已登记的幂等键不再参与底仓/资金校验：重复确认要能原样回显，而不是误报「底仓不足」
      const existingId = await this.findByKey(userId, this.keyOf(userId, validation.draft));
      if (existingId) {
        const record = (await this.getRecordDetail(userId, existingId, true)).record;
        items.push({
          index,
          feasible: true,
          duplicated: true,
          code: 0,
          reason: '该笔已登记，无需重复提交',
          stockCode: record.stockCode,
          stockName: record.stockName,
          securityType: record.securityType,
          direction: record.direction,
          openPrice: record.openPrice,
          openQty: record.openQty,
          openTime: record.openTime,
          targetMode: record.targetMode,
          targetRate: record.targetRate,
          targetAmount: record.targetAmount,
          openAmount: record.openAmount,
          openFee: record.openFee,
          breakevenClosePrice: record.breakevenClosePrice,
          targetClosePrice: record.targetClosePrice,
          holdingQty: null,
          sellableQty: null,
        });
        continue;
      }
      try {
        const prepared = await this.prepareRecord(userId, validation.draft);
        // 同股累计卖出不得超过可卖底仓（与 createBatch 同一口径，避免逐笔都通过、合计超卖）
        if (prepared.direction === DOT_DIRECTION.SELL_FIRST) {
          const sum = (cumulative.get(prepared.draft.stockCode) ?? 0) + prepared.openQty;
          cumulative.set(prepared.draft.stockCode, sum);
          if (sum > prepared.sellableQty) {
            items.push({
              index,
              feasible: false,
              code: 2001,
              reason: `批量累计卖出 ${sum} 股超过可卖底仓 ${prepared.sellableQty} 股`,
            });
            continue;
          }
        }
        totalQty += prepared.openQty;
        totalAmount += prepared.openAmount;
        totalFee += prepared.openFee.total;
        items.push({
          index,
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
        });
      } catch (error) {
        if (error instanceof DoTError) {
          items.push({ index, feasible: false, code: error.code, reason: error.message });
          continue;
        }
        throw error;
      }
    }

    const overLimit = list.length > DOT_BATCH_MAX_RECORDS;
    const feasibleCount = items.filter((item) => item.feasible === true).length;
    const feasible = !overLimit && feasibleCount === list.length;
    return {
      feasible,
      code: feasible ? 0 : (overLimit ? 1001 : 2001),
      reason: overLimit
        ? `一次最多登记 ${DOT_BATCH_MAX_RECORDS} 笔（当前 ${list.length} 笔），请拆分后再提交`
        : (feasible ? undefined : '存在不可行的行，请调整后再确认'),
      items,
      summary: {
        count: list.length,
        feasibleCount,
        totalQty,
        totalAmount: roundMoney(totalAmount),
        totalFee: roundMoney(totalFee),
      },
    };
  }

  /**
   * 批量预检（只校验、不落库）
   *
   * 为什么需要：聊天确认卡一旦「消费审批」就作废，之后写节点再报错（可卖底仓不足 /
   * 重复笔 / 非交易日），用户改完也没法重提，卡片和输入一起废掉（run 1961/2305 即此因）。
   * 所以确认接口在 decide 之前先跑这一遍，错误原样抛给前端，审批保持 PENDING。
   *
   * 与 createBatch 共用 planBatch，保证「预检通过 = 落库不会再因校验失败」。
   */
  async precheckBatch(userId: number, body: unknown) {
    const plan = await this.planBatch(userId, body);
    return {
      ok: true,
      total: plan.drafts.length,
      toCreate: plan.preparedByIndex.size,
      duplicated: plan.preparedByIndex.size === 0,
      rows: plan.drafts.map((draft, i) => ({
        index: i + 1,
        stockCode: draft.stockCode,
        direction: draft.direction,
        openPrice: Number(draft.openPrice),
        openQty: Number(draft.openQty),
        alreadyExists: plan.existingIds.has(plan.keys[i]),
        sellableQty: plan.preparedByIndex.get(i)?.sellableQty ?? null,
      })),
    };
  }

  /**
   * 批量校验内核：草稿校验 → 同批重复键 → 逐笔算价与累计可卖底仓（不写库）
   * 创建与预检共用，任一步报错都带「第几笔」。
   */
  private async planBatch(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const sourceChannel: 'FORM' | 'CHAT' = payload.source === 'CHAT' ? 'CHAT' : 'FORM';
    const rawRecords = Array.isArray(payload.records) ? payload.records : [];
    if (!rawRecords.length) throw new DoTError(1001, '批量登记至少需要 1 笔记录');
    if (rawRecords.length > DOT_BATCH_MAX_RECORDS) {
      throw new DoTError(1001, `一次最多登记 ${DOT_BATCH_MAX_RECORDS} 笔（当前 ${rawRecords.length} 笔），请拆分后再提交`);
    }
    // 隐藏字段（登记日期/目标口径/可用资金）与单笔 createRecord 同口径补齐：
    // 否则预检会报「请填写目标收益率」，而真正落库时却因为补了默认值能过——两边不一致
    const records = await Promise.all(rawRecords.map((row) => this.applyHiddenDefaults(row)));

    // 1) 逐笔校验：错误必须指出第几笔
    const drafts: NormalizedDoTDraft[] = [];
    for (let i = 0; i < records.length; i += 1) {
      const validation = validateDoTDraft(records[i]);
      if (!validation.ok) {
        throw new DoTError(1001, `第 ${i + 1} 笔：${validation.errors[0]}`, {
          index: i + 1,
          errors: validation.errors,
        });
      }
      drafts.push(validation.draft);
    }

    // 2) 先算幂等键：同批内重复直接拒绝；已登记的笔跳过算价（重复确认不应被底仓规则误拒）
    const keys = drafts.map((draft) => this.keyOf(userId, draft));
    const seen = new Map<string, number>();
    for (let i = 0; i < keys.length; i += 1) {
      const first = seen.get(keys[i]);
      if (first) {
        throw new DoTError(1001, `第 ${i + 1} 笔与第 ${first} 笔的价格、数量、成交时间完全相同，请调整后再提交`, {
          index: i + 1,
          duplicateOf: first,
        });
      }
      seen.set(keys[i], i + 1);
    }
    const existingIds = new Map<string, number>();
    for (const key of keys) {
      const id = await this.findByKey(userId, key);
      if (id) existingIds.set(key, id);
    }

    // 3) 仅对未登记的笔逐笔算价 + 累计底仓校验（与 previewRecords 同一口径）
    const preparedByIndex = new Map<number, PreparedRecord>();
    const cumulative = new Map<string, number>();
    for (let i = 0; i < drafts.length; i += 1) {
      if (existingIds.has(keys[i])) continue;
      let prepared: PreparedRecord;
      try {
        prepared = await this.prepareRecord(userId, drafts[i]);
      } catch (error) {
        if (error instanceof DoTError) {
          throw new DoTError(error.code, `第 ${i + 1} 笔：${error.message}`, { index: i + 1 });
        }
        throw error;
      }
      if (prepared.direction === DOT_DIRECTION.SELL_FIRST) {
        const sum = (cumulative.get(prepared.draft.stockCode) ?? 0) + prepared.openQty;
        cumulative.set(prepared.draft.stockCode, sum);
        if (sum > prepared.sellableQty) {
          throw new DoTError(2001, `第 ${i + 1} 笔：批量累计卖出 ${sum} 股超过可卖底仓 ${prepared.sellableQty} 股`, {
            index: i + 1,
          });
        }
      }
      preparedByIndex.set(i, prepared);
    }

    return { drafts, keys, existingIds, preparedByIndex, sourceChannel };
  }

  /**
   * 批量创建首腿记录（聊天一句话多笔）
   *
   * 为什么单独开接口而不是前端循环调 POST /records：
   *   循环调用每笔各自一个事务，中途失败会留下「写了一半」；这里把 N 笔放进同一事务，
   *   任一笔校验/写入失败整批回滚。幂等按每笔独立键判断：已存在的复用原记录，
   *   全部已存在时返回 duplicated=true。
   */
  async createBatch(userId: number, body: unknown) {
    const { drafts, keys, existingIds, preparedByIndex, sourceChannel } = await this.planBatch(userId, body);
    const db = getDb();

    // 4) 未登记的笔整批一个事务写入（任一笔失败全部回滚）
    const createdIds = new Map<number, number>();
    if (preparedByIndex.size) {
      try {
        await db.transaction(async (tx) => {
          for (const [index, prepared] of preparedByIndex) {
            const id = await this.insertRecordTx(tx, userId, prepared, sourceChannel);
            createdIds.set(index, id);
          }
        });
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          throw new DoTError(2001, '提交冲突：有记录已被并发登记，请刷新列表确认后再试');
        }
        throw err;
      }
    }

    // 5) 组装每笔结果（新建/已存在 + 详情）
    const items: Array<{ index: number; duplicated: boolean; detail: unknown }> = [];
    for (let i = 0; i < drafts.length; i += 1) {
      const createdId = createdIds.get(i);
      const id = createdId ?? existingIds.get(keys[i]);
      if (!id) throw new DoTError(5000, `第 ${i + 1} 笔写入后未取到记录 ID`);
      items.push({
        index: i + 1,
        duplicated: !createdId,
        detail: await this.getRecordDetail(userId, id, !createdId),
      });
    }

    return {
      duplicated: createdIds.size === 0,
      created: createdIds.size,
      total: drafts.length,
      items,
    };
  }

  /** 由草稿生成幂等键（与 prepareRecord 内部同一规则），用于落库前预判「已存在」 */
  private keyOf(userId: number, draft: NormalizedDoTDraft): string {
    return buildIdempotencyKey({
      userId,
      stockCode: draft.stockCode,
      direction: draft.direction as DoTDirection,
      openPrice: Number(draft.openPrice),
      openQty: Number(draft.openQty),
      openTime: draft.openTime as string,
    });
  }

  /** 查已存在的幂等键（软删记录不算存在） */
  private async findByKey(userId: number, key: string): Promise<number | null> {
    const db = getDb();
    const [row] = await db
      .select({ id: intradayTRecords.id })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.idempotencyKey, key),
        isNull(intradayTRecords.deletedAt),
      ))
      .limit(1);
    return row?.id ?? null;
  }

  /** 事务内写入主表 + OPEN 明细（单笔与批量共用，避免两套字段口径漂移） */
  private async insertRecordTx(
    tx: any,
    userId: number,
    prepared: PreparedRecord,
    sourceChannel: 'FORM' | 'CHAT',
  ): Promise<number> {
    // 条件单摘要列：完整参数存 trigger_params，旧三列继续回填供列表/历史逻辑使用
    const cond = (prepared.draft.triggerParams ?? {}) as Record<string, any>;
    const condMode = prepared.draft.triggerMode;
    const condNum = (value: unknown) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const condMonitor: number | null = condMode === 'DIP_BUY' || condMode === 'PULLBACK_SELL'
      ? condNum(cond.monitorPrice)
      : (condMode === 'GRID' || condMode === 'TP_SL' ? condNum(cond.basePrice) : null);
    let condPct: number | null = null;
    if (condMode === 'DIP_BUY') condPct = condNum(cond.bouncePct);
    else if (condMode === 'PULLBACK_SELL') condPct = condNum(cond.pullbackPct);
    else if (condMode === 'GRID' && cond.stepType === 'pct') condPct = condNum(cond.riseStepValue);
    const condTarget: number | null = condMode === 'RISE_SELL'
      ? condNum(cond.targetPrice)
      : (condMode === 'TP_SL' ? condNum(cond.tpPrice) : null);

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
      // 条件单：可选记录项，不参与算价/风控；完整参数见 trigger_params
      triggerMode: condMode,
      triggerParams: prepared.draft.triggerParams ?? null,
      triggerMonitorPrice: condMonitor === null ? null : priceStr(condMonitor),
      triggerPct: condPct === null ? null : condPct.toFixed(2),
      triggerTargetPrice: condTarget === null ? null : priceStr(condTarget),
      trainingOrderId: prepared.draft.trainingOrderId,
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
  }

  /**
   * 补齐确认卡/表单不再收集的隐藏字段默认值（openTime / targetMode / targetRate / availableCash）。
   * 与 dotRecordWrite.handler.fillHiddenDefaults 同口径：有值不覆盖，缺省才补。
   * 为什么下沉到 service：直接 POST /records（表单/条件单录入）不走工作流写节点，
   * 历史上会因 openTime / availableCash 缺失被 validateDoTDraft 拒绝；统一在此补全让所有入口安全。
   * 登记日默认取最近交易日；前端传入复盘日（openTime）时优先使用，不覆盖。
   */
  private async applyHiddenDefaults(body: unknown): Promise<unknown> {
    if (!body || typeof body !== 'object') return body;
    const row = body as Record<string, any>;
    const cfg = await loadDoTConfig();
    const openPrice = Number(row.openPrice) || 0;
    const openQty = Number(row.openQty) || 0;
    const cash = Number(row.availableCash);
    const hasOpenTime = row.openTime !== undefined && row.openTime !== null && String(row.openTime).trim() !== '';
    const defaultOpenTime = `${latestTradingDay()} 00:00:00`;
    return {
      ...row,
      openTime: hasOpenTime ? row.openTime : defaultOpenTime,
      targetMode: row.targetMode ?? DOT_TARGET_MODE.RATE,
      targetRate: Number(row.targetRate) > 0 ? Number(row.targetRate) : cfg.threshold.targetRateDefault,
      availableCash: cash > 0
        ? cash
        : (row.direction === DOT_DIRECTION.BUY_FIRST && openPrice > 0 && openQty > 0
          ? roundMoney(openPrice * openQty * BUY_CASH_COVER_RATIO)
          : null),
    };
  }

  /** 创建首腿记录（主表 + OPEN 明细同事务；幂等键冲突返回 duplicated） */
  async createRecord(userId: number, body: unknown) {
    // 来源渠道：表单（默认）或聊天确认卡片；validateDoTDraft 会丢弃未知字段，须在规范化前取出
    const sourceChannel = (body as any)?.source === 'CHAT' ? 'CHAT' : 'FORM';
    // 直接接口入口不走工作流写节点，先补齐隐藏字段默认值再校验
    const filledBody = await this.applyHiddenDefaults(body);
    const validation = validateDoTDraft(filledBody);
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
      recordId = await db.transaction(async (tx) => this.insertRecordTx(tx, userId, prepared, sourceChannel));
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

  /**
   * 软删除（列表/详情不可见；不触碰持仓表）
   *
   * 返回 affected：这条记录对应的（股票 + 交易日）。
   * 调用方必须拿它去重跑对账——删掉的是「已经发生过的买入/卖出」，
   * 不重算的话对账行还停在「已解决」，持股差额和再次询问都会失真。
   */
  async deleteRecord(userId: number, id: number) {
    const existing = await this.findRecord(userId, id);
    if (!existing) throw new DoTError(1005, '做T 记录不存在');
    const db = getDb();
    const now = new Date();
    await db.update(intradayTRecords)
      .set({ deletedAt: now, deletedBy: userId, updatedAt: now })
      .where(eq(intradayTRecords.id, id));
    return {
      id,
      deletedAt: formatLocalDateTime(now),
      affected: [{
        stockCode: String(existing.stockCode ?? ''),
        tradeDate: toDateKey(existing.tradeDate),
      }],
    };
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

  /**
   * 条件单延期：把 trigger_params.validDays 往后加，不碰成交腿/持仓/风控。
   * 有效期 = 开仓交易日 + validDays 个交易日（见 utils/doTExpiry.ts），
   * 所以加 N 天等价于把到期日往后推 N 个交易日。
   *
   * 复活：有效期收紧后，超期记录会被自动收敛成 EXPIRED（见 listStockShareQuantity）。
   * 用户点延期就是想把这条救回来，所以延期后若新到期日已覆盖当前交易日，
   * 必须把状态从 EXPIRED 恢复成 OPEN/PARTIAL，否则做T数永远是 0、白延期。
   */
  async extendValidity(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const extraDays = Number(payload.extraDays);
    if (!Number.isInteger(extraDays) || extraDays <= 0 || extraDays > 365) {
      throw new DoTError(1001, '延期天数必须是 1~365 的整数');
    }

    const db = getDb();
    const result = await db.transaction(async (tx) => {
      const record = await this.lockRecord(tx, userId, id);
      // EXPIRED 允许延期（延期即复活）；FILLED / ABANDONED 是终结态，不再受理
      if (record.status === DOT_STATUS.FILLED || record.status === DOT_STATUS.ABANDONED) {
        throw new DoTError(2001, '已结束或已完成的条件单不能延期');
      }
      if (record.conditionOrderStatus === DOT_CONDITION_ORDER_STATUS.CANCELLED) {
        throw new DoTError(2001, '已撤销的条件单不能延期');
      }
      if (!record.triggerMode) throw new DoTError(2001, '这不是条件单，不能延期');

      const params = (record.triggerParams ?? {}) as Record<string, any>;
      const current = Number(params.validDays);
      if (!Number.isInteger(current) || current <= 0) {
        throw new DoTError(2001, '这笔条件单没有有效期，不能延期');
      }
      const validDaysAfter = current + extraDays;
      if (validDaysAfter > 3650) throw new DoTError(1001, '延期后有效期不能超过 10 年');

      // 复活判定：新到期日是否已覆盖当前交易日（基准用最近交易日，周末不推进）
      const today = latestTradingDay();
      const newExpiry = resolveExpiryDate(toDateKey(record.tradeDate), validDaysAfter);
      const revived = record.status === DOT_STATUS.EXPIRED && isWithinExpiry(newExpiry, today);
      // 按成交进度还原未完成态：一笔第二腿都没成交是 OPEN，部分成交是 PARTIAL
      const restoredStatus = Number(record.closeQty) > 0 ? DOT_STATUS.PARTIAL : DOT_STATUS.OPEN;

      await tx.update(intradayTRecords).set({
        triggerParams: { ...params, validDays: validDaysAfter },
        ...(revived ? { status: restoredStatus } : {}),
        updatedAt: new Date(),
      }).where(eq(intradayTRecords.id, record.id));

      return {
        id: record.id,
        validDaysBefore: current,
        validDaysAfter,
        extraDays,
        expiryBefore: resolveExpiryDate(toDateKey(record.tradeDate), current),
        expiryAfter: newExpiry,
        /** 是否从 EXPIRED 复活成未完成态 */
        revived,
        statusAfter: revived ? restoredStatus : record.status,
      };
    });
    return result;
  }
}

export const doTRecordService = new DoTRecordService();
