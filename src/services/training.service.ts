import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  trainingFill,
  trainingOrder,
  trainingSession,
  trainingSnapshot,
  trainingTrade,
} from '../db/schema.js';
import { dataFetch } from '../modules/data-fetch/index.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { round2, round3, roundPrice, trainingEngine } from './trainingEngine.service.js';
import {
  TRAINING_DEFAULT_CASH,
  TRAINING_DEFAULT_LOSS_LIMIT,
  TRAINING_LEAD_BARS,
  TRAINING_LOT_SIZE,
  TRAINING_MAX_BARS,
  TRAINING_MAX_DAYS,
  TRAINING_MIN_CASH,
  TRAINING_MIN_DAYS,
} from '../constants/trainingParams.js';
import type {
  CreateTrainingOrderDto,
  CreateTrainingSessionDto,
  EngineFillRecord,
  EngineOrder,
  EngineTradeRecord,
  ManualTradeDto,
  TrainingAccount,
  TrainingBar,
  TrainingMode,
  TrainingOrderStatus,
  TrainingSessionSummary,
  TrainingSessionView,
} from '../types/training.js';

/** 六种合法模式 */
const VALID_MODES: TrainingMode[] = ['grid', 'tp_sl', 'dip_buy', 'rise_sell', 'time', 'daily_change'];

/** decimal 列返回字符串，统一转 number */
function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** date/datetime 列统一转 YYYY-MM-DD */
function toDateStr(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

/** 业务校验错误（controller 按 4001 返回） */
export class TrainingBizError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrainingBizError';
  }
}

/**
 * 股感训练服务
 *
 * 职责：行情准备、会话生命周期、条件单 CRUD、逐日推进的事务编排。
 * 撮合规则全部委托 trainingEngine（无 DB 依赖），本类只负责：
 *   1) 把 DB 行转成引擎对象；
 *   2) 把引擎产生的成交/成交明细/快照落库；
 *   3) 保证「只下发 ≤ cursor_date 的K线」。
 */
export class TrainingService {
  /* ============================================================
   * 行情准备
   * ============================================================ */

  /** 拉真实日K并补齐 prevClose；返回 bars + 股票名称 */
  private async loadMarket(stockCode: string): Promise<{
    stockCode: string;
    stockName: string;
    bars: TrainingBar[];
  }> {
    const code = String(stockCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) throw new TrainingBizError('证券代码需为 6 位数字');

    const res = await dataFetch.kline.getDaily({ code, limit: TRAINING_MAX_BARS });
    if (!res.success || !Array.isArray(res.data) || res.data.length === 0) {
      throw new TrainingBizError(res.message || '获取历史行情失败，请稍后重试');
    }

    const bars: TrainingBar[] = res.data.map((row, index) => {
      const prevClose = index > 0 ? Number(res.data![index - 1].close) : Number(row.open);
      return {
        date: toDateStr(row.date),
        open: roundPrice(Number(row.open), code),
        high: roundPrice(Number(row.high), code),
        low: roundPrice(Number(row.low), code),
        close: roundPrice(Number(row.close), code),
        volume: Number(row.volume) || 0,
        prevClose: roundPrice(prevClose, code),
      };
    });

    // 名称拿不到不阻断训练，回落为代码
    let stockName = code;
    try {
      const lookup = await dataFetch.lookup.search(code, 5);
      if (lookup.success && lookup.data?.length) {
        const hit = lookup.data.find((item) => item.code === code);
        if (hit?.name) stockName = hit.name;
      }
    } catch (error: any) {
      logger.warn(`股感训练：解析 ${code} 名称失败，回落为代码：${error?.message}`);
    }

    return { stockCode: code, stockName, bars };
  }

  /**
   * 训练开始页用：可选起始日 = 第 8 根之后、且留够 20 个交易日的位置
   * 只返回交易日列表，不下发任何价格，避免提前看到未来
   */
  async prepareMarket(stockCode: string): Promise<{
    stockCode: string;
    stockName: string;
    availableStartDates: string[];
    lastClose: number;
    totalBars: number;
  }> {
    const market = await this.loadMarket(stockCode);
    const bars = market.bars;
    const startDates: string[] = [];
    for (let i = TRAINING_LEAD_BARS; i <= bars.length - TRAINING_MIN_DAYS; i++) {
      startDates.push(bars[i].date);
    }
    return {
      stockCode: market.stockCode,
      stockName: market.stockName,
      availableStartDates: startDates,
      lastClose: bars[bars.length - 1].close,
      totalBars: bars.length,
    };
  }

  /* ============================================================
   * 会话
   * ============================================================ */

  async createSession(userId: number, dto: CreateTrainingSessionDto): Promise<TrainingSessionView> {
    const days = Number(dto.days);
    if (!Number.isFinite(days) || days < TRAINING_MIN_DAYS || days > TRAINING_MAX_DAYS) {
      throw new TrainingBizError(`训练区间需在 ${TRAINING_MIN_DAYS}–${TRAINING_MAX_DAYS} 个交易日之间`);
    }
    const initialCash = Number(dto.initialCash);
    if (!(initialCash >= TRAINING_MIN_CASH)) {
      throw new TrainingBizError(`初始资金不得低于 ${TRAINING_MIN_CASH} 元`);
    }
    const lossLimit = Number(dto.lossLimit);
    if (!(lossLimit >= 1 && lossLimit <= 100)) {
      throw new TrainingBizError('最大亏损阈值需在 1%–100% 之间');
    }

    const market = await this.loadMarket(dto.stockCode);
    const bars = market.bars;
    const startDate = String(dto.startDate ?? '').slice(0, 10);
    const startIdx = bars.findIndex((bar) => bar.date === startDate);
    if (startIdx < TRAINING_LEAD_BARS) {
      throw new TrainingBizError('起始交易日不在可选范围内（需至少保留前 8 个交易日计算均线）');
    }
    const endIdx = startIdx + days - 1;
    if (endIdx >= bars.length) {
      throw new TrainingBizError('训练区间超出可用行情范围，请缩短交易日数或提前起始日');
    }
    if (initialCash < bars[startIdx].close * TRAINING_LOT_SIZE) {
      throw new TrainingBizError(
        `初始资金不足以买入 1 手（约需 ${round2(bars[startIdx].close * TRAINING_LOT_SIZE)} 元）`,
      );
    }

    const endDate = bars[endIdx].date;
    const uuid = generateUuid();
    const account: TrainingAccount = {
      cash: round2(initialCash),
      position: 0,
      availablePosition: 0,
      reservedPosition: 0,
      avgCost: 0,
      realizedPnl: 0,
    };
    const firstSnap = trainingEngine.computeSnapshot(account, bars[startIdx], initialCash);

    const db = getDb();
    await db.transaction(async (tx: any) => {
      const inserted = await tx
        .insert(trainingSession)
        .values({
          uuid,
          userId,
          stockCode: market.stockCode,
          stockName: market.stockName,
          startDate,
          endDate,
          cursorDate: startDate,
          initialCash: String(round2(initialCash)),
          lossLimit: String(round2(lossLimit)),
          cash: String(account.cash),
          position: 0,
          availablePosition: 0,
          reservedPosition: 0,
          avgCost: '0.000',
          peakEquity: String(firstSnap.peakEquity),
          maxDrawdown: '0.00',
          realizedPnl: '0.00',
          status: 'RUNNING',
          endReason: null,
          barsJson: JSON.stringify(bars),
        })
        .$returningId();

      const sessionId = inserted[0]?.id;
      if (!sessionId) throw new Error('创建训练会话失败');

      await tx.insert(trainingSnapshot).values({
        uuid: generateUuid(),
        sessionId,
        tradeDate: startDate,
        cash: String(account.cash),
        position: 0,
        availablePosition: 0,
        reservedPosition: 0,
        marketValue: String(firstSnap.marketValue),
        equity: String(firstSnap.equity),
        drawdown: '0.00',
      });
    });

    logger.info(`股感训练：用户 ${userId} 创建会话 ${uuid}（${market.stockCode} ${startDate}→${endDate}）`);
    return this.getSessionView(userId, uuid);
  }

  /** 历史训练列表（不含 bars_json，避免大字段） */
  async listSessions(userId: number, page = 1, pageSize = 10): Promise<{
    list: TrainingSessionSummary[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const db = getDb();
    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(50, Math.max(1, Number(pageSize) || 10));

    const totalRows = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(trainingSession)
      .where(eq(trainingSession.userId, userId));
    const total = num(totalRows[0]?.count);

    const rows = await db
      .select({
        id: trainingSession.id,
        uuid: trainingSession.uuid,
        stockCode: trainingSession.stockCode,
        stockName: trainingSession.stockName,
        startDate: trainingSession.startDate,
        endDate: trainingSession.endDate,
        cursorDate: trainingSession.cursorDate,
        status: trainingSession.status,
        endReason: trainingSession.endReason,
        initialCash: trainingSession.initialCash,
        createdAt: trainingSession.createdAt,
      })
      .from(trainingSession)
      .where(eq(trainingSession.userId, userId))
      .orderBy(desc(trainingSession.createdAt))
      .limit(safeSize)
      .offset((safePage - 1) * safeSize);

    if (!rows.length) return { list: [], total, page: safePage, pageSize: safeSize };

    const ids = rows.map((row) => row.id);
    // 期末总资产取「游标日快照」，避免为了列表去解析 bars_json
    const snapshotRows = await db
      .select({
        sessionId: trainingSnapshot.sessionId,
        tradeDate: trainingSnapshot.tradeDate,
        equity: trainingSnapshot.equity,
      })
      .from(trainingSnapshot)
      .where(inArray(trainingSnapshot.sessionId, ids));

    // `${sessionId}|${tradeDate}` → equity：期末资产取游标日那条快照
    const equityMap = new Map<string, number>();
    for (const snap of snapshotRows) {
      equityMap.set(`${Number(snap.sessionId)}|${toDateStr(snap.tradeDate)}`, num(snap.equity));
    }

    const tradeRows = await db
      .select({
        sessionId: trainingTrade.sessionId,
        side: trainingTrade.side,
        realizedPnl: trainingTrade.realizedPnl,
      })
      .from(trainingTrade)
      .where(inArray(trainingTrade.sessionId, ids));

    const winMap = new Map<number, { win: number; total: number }>();
    for (const trade of tradeRows) {
      if (trade.side !== 'sell') continue;
      const sid = Number(trade.sessionId);
      const item = winMap.get(sid) || { win: 0, total: 0 };
      item.total += 1;
      if (num(trade.realizedPnl) > 0.005) item.win += 1;
      winMap.set(sid, item);
    }

    const list: TrainingSessionSummary[] = rows.map((row) => {
      const equity = num(equityMap.get(`${row.id}|${toDateStr(row.cursorDate)}`));
      const initialCash = num(row.initialCash);
      const winItem = winMap.get(row.id);
      return {
        uuid: row.uuid,
        stockCode: row.stockCode,
        stockName: row.stockName,
        startDate: toDateStr(row.startDate),
        endDate: toDateStr(row.endDate),
        cursorDate: toDateStr(row.cursorDate),
        status: row.status === 'ENDED' ? 'ENDED' : 'RUNNING',
        endReason: row.endReason ?? null,
        initialCash,
        equity,
        retPct: initialCash > 0 ? round2(((equity - initialCash) / initialCash) * 100) : 0,
        winRate: winItem && winItem.total ? round2((winItem.win / winItem.total) * 100) : null,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      };
    });

    return { list, total, page: safePage, pageSize: safeSize };
  }

  /** 会话详情视图：K 线只返回到 cursor_date */
  async getSessionView(userId: number, uuid: string): Promise<TrainingSessionView> {
    const db = getDb();
    const rows = await db
      .select()
      .from(trainingSession)
      .where(and(eq(trainingSession.uuid, uuid), eq(trainingSession.userId, userId)))
      .limit(1);
    if (!rows.length) throw new TrainingBizError('训练会话不存在');

    const session = rows[0];
    const bars: TrainingBar[] = JSON.parse(session.barsJson);
    const startIdx = bars.findIndex((bar) => bar.date === toDateStr(session.startDate));
    const cursorIdx = bars.findIndex((bar) => bar.date === toDateStr(session.cursorDate));
    const endIdx = bars.findIndex((bar) => bar.date === toDateStr(session.endDate));

    const orderRows = await db
      .select()
      .from(trainingOrder)
      .where(eq(trainingOrder.sessionId, session.id))
      .orderBy(asc(trainingOrder.createdSeq), asc(trainingOrder.id));

    const tradeRows = await db
      .select()
      .from(trainingTrade)
      .where(eq(trainingTrade.sessionId, session.id))
      .orderBy(asc(trainingTrade.tradeDate), asc(trainingTrade.id));

    const snapshotRows = await db
      .select()
      .from(trainingSnapshot)
      .where(eq(trainingSnapshot.sessionId, session.id))
      .orderBy(asc(trainingSnapshot.tradeDate));

    const account: TrainingAccount = {
      cash: num(session.cash),
      position: Number(session.position) || 0,
      availablePosition: Number(session.availablePosition) || 0,
      reservedPosition: Number(session.reservedPosition) || 0,
      avgCost: num(session.avgCost),
      realizedPnl: num(session.realizedPnl),
    };

    const tradeRecords: EngineTradeRecord[] = tradeRows.map((row) => ({
      side: row.side === 'sell' ? 'sell' : 'buy',
      price: num(row.price),
      qty: Number(row.qty) || 0,
      fee: num(row.fee),
      realizedPnl: num(row.realizedPnl),
      source: row.source,
      orderId: row.orderId != null ? Number(row.orderId) : null,
    }));

    const stats = trainingEngine.computeStats({
      account,
      bar: bars[Math.max(0, cursorIdx)],
      initialCash: num(session.initialCash),
      maxDrawdown: num(session.maxDrawdown),
      trades: tradeRecords,
    });

    return {
      session: {
        uuid: session.uuid,
        stockCode: session.stockCode,
        stockName: session.stockName,
        startDate: toDateStr(session.startDate),
        endDate: toDateStr(session.endDate),
        cursorDate: toDateStr(session.cursorDate),
        status: session.status === 'ENDED' ? 'ENDED' : 'RUNNING',
        endReason: session.endReason ?? null,
        initialCash: num(session.initialCash),
        lossLimit: num(session.lossLimit),
        cash: account.cash,
        position: account.position,
        availablePosition: account.availablePosition,
        reservedPosition: account.reservedPosition,
        avgCost: account.avgCost,
      },
      // 只下发已揭晓区间；起始日前 8 根单独给 leadBars，供前端算 MA8
      bars: bars.slice(Math.max(0, startIdx), Math.max(0, cursorIdx) + 1),
      leadBars: bars.slice(Math.max(0, startIdx - TRAINING_LEAD_BARS), Math.max(0, startIdx)),
      snapshots: snapshotRows.map((row) => ({
        tradeDate: toDateStr(row.tradeDate),
        cash: num(row.cash),
        position: Number(row.position) || 0,
        availablePosition: Number(row.availablePosition) || 0,
        reservedPosition: Number(row.reservedPosition) || 0,
        marketValue: num(row.marketValue),
        equity: num(row.equity),
        drawdown: num(row.drawdown),
      })),
      orders: orderRows.map((row) => this.mapOrderRow(row)),
      trades: tradeRows.map((row) => ({
        id: Number(row.id),
        tradeDate: toDateStr(row.tradeDate),
        side: row.side,
        price: num(row.price),
        qty: Number(row.qty) || 0,
        fee: num(row.fee),
        realizedPnl: num(row.realizedPnl),
        source: row.source,
        orderId: row.orderId != null ? Number(row.orderId) : null,
      })),
      stats,
      progress: {
        index: Math.max(0, cursorIdx - startIdx) + 1,
        total: Math.max(0, endIdx - startIdx) + 1,
      },
    };
  }

  /** 逐日推进（1 或 5 日），事务内完成撮合 + 快照 + 结束判定 */
  async advance(userId: number, uuid: string, days: number): Promise<TrainingSessionView> {
    const step = Number(days) === 5 ? 5 : 1;
    const db = getDb();

    await db.transaction(async (tx: any) => {
      const session = await this.lockSession(tx, userId, uuid);
      if (session.status !== 'RUNNING') throw new TrainingBizError('训练已结束');

      const bars: TrainingBar[] = JSON.parse(session.barsJson);
      const code = session.stockCode;
      const account: TrainingAccount = {
        cash: num(session.cash),
        position: Number(session.position) || 0,
        availablePosition: Number(session.availablePosition) || 0,
        reservedPosition: Number(session.reservedPosition) || 0,
        avgCost: num(session.avgCost),
        realizedPnl: num(session.realizedPnl),
      };

      let cursorIdx = bars.findIndex((bar) => bar.date === toDateStr(session.cursorDate));
      const endIdx = bars.findIndex((bar) => bar.date === toDateStr(session.endDate));
      if (cursorIdx < 0) throw new Error('会话游标与行情快照不一致');

      let peakEquity = num(session.peakEquity);
      let maxDrawdown = num(session.maxDrawdown);
      let status: 'RUNNING' | 'ENDED' = 'RUNNING';
      let endReason: string | null = null;

      const orderRows = await tx
        .select()
        .from(trainingOrder)
        .where(eq(trainingOrder.sessionId, session.id))
        .orderBy(asc(trainingOrder.createdSeq), asc(trainingOrder.id));

      const engineOrders: EngineOrder[] = orderRows.map((row: any) => this.mapEngineOrder(row, bars));

      for (let i = 0; i < step; i++) {
        if (status === 'ENDED') break;
        if (cursorIdx >= endIdx) {
          status = 'ENDED';
          endReason = '已到区间最后一个交易日，按末日收盘价结算';
          break;
        }

        cursorIdx += 1;
        // T+1：昨日及以前买入转为可卖
        account.availablePosition = account.position;

        const bar = bars[cursorIdx];
        const dayTrades: EngineTradeRecord[] = [];
        const dayFills: EngineFillRecord[] = [];
        const ctx = {
          bar,
          index: cursorIdx,
          code,
          account,
          recorder: {
            onTrade: (trade: EngineTradeRecord) => dayTrades.push(trade),
            onFill: (fill: EngineFillRecord) => dayFills.push(fill),
          },
        };

        for (const order of engineOrders) {
          trainingEngine.runOrder(order, ctx);
        }

        for (const trade of dayTrades) {
          await tx.insert(trainingTrade).values({
            uuid: generateUuid(),
            sessionId: session.id,
            tradeDate: bar.date,
            side: trade.side,
            price: String(round3(trade.price)),
            qty: trade.qty,
            fee: String(round2(trade.fee)),
            realizedPnl: String(round2(trade.realizedPnl)),
            source: trade.source,
            orderId: trade.orderId,
          });
        }

        for (const fill of dayFills) {
          const engineOrder = engineOrders.find((item) => item.id === fill.orderId);
          await tx.insert(trainingFill).values({
            uuid: generateUuid(),
            sessionId: session.id,
            orderId: fill.orderId,
            tradeDate: bar.date,
            legNo: engineOrder ? engineOrder.fills : 1,
            side: fill.side,
            price: String(round3(fill.price)),
            qty: fill.qty,
            fee: String(round2(fill.fee)),
            statusReason: fill.reason,
          });
        }

        const snapshot = trainingEngine.computeSnapshot(account, bar, peakEquity);
        peakEquity = snapshot.peakEquity;
        maxDrawdown = Math.max(maxDrawdown, snapshot.drawdown);

        await tx.insert(trainingSnapshot).values({
          uuid: generateUuid(),
          sessionId: session.id,
          tradeDate: bar.date,
          cash: String(round2(account.cash)),
          position: account.position,
          availablePosition: account.availablePosition,
          reservedPosition: account.reservedPosition,
          marketValue: String(snapshot.marketValue),
          equity: String(snapshot.equity),
          drawdown: String(snapshot.drawdown),
        });

        const endJudge = trainingEngine.checkEnd({
          equity: snapshot.equity,
          initialCash: num(session.initialCash),
          lossLimit: num(session.lossLimit),
          cursorIndex: cursorIdx,
          endIndex: endIdx,
        });
        if (endJudge.ended) {
          status = 'ENDED';
          endReason = endJudge.reason ?? '训练结束';
        }
      }

      // 结束：把所有未完成单转 terminated 并释放预留
      if (status === 'ENDED') {
        for (const order of engineOrders) {
          if (order.status === 'pending' || order.status === 'working') {
            trainingEngine.release(account, order);
            order.status = 'terminated';
            order.statusReason = '训练结束自动撤销';
          }
        }
      }

      for (const order of engineOrders) {
        await tx
          .update(trainingOrder)
          .set({
            status: order.status,
            statusReason: order.statusReason || null,
            remainingDays: order.remainingDays,
            fills: order.fills,
            lastFillDate: order.lastFillDate,
            armed: order.armed,
            anchorPrice: order.anchorPrice ? String(round3(order.anchorPrice)) : null,
            tpPrice: order.tpPrice ? String(round3(order.tpPrice)) : null,
            slPrice: order.slPrice ? String(round3(order.slPrice)) : null,
            targetPrice: order.targetPrice ? String(round3(order.targetPrice)) : null,
            reservedQty: order.reservedQty,
            updatedAt: new Date(),
          })
          .where(eq(trainingOrder.id, order.id));
      }

      await tx
        .update(trainingSession)
        .set({
          cursorDate: bars[cursorIdx].date,
          cash: String(round2(account.cash)),
          position: account.position,
          availablePosition: account.availablePosition,
          reservedPosition: account.reservedPosition,
          avgCost: String(round3(account.avgCost)),
          peakEquity: String(round2(peakEquity)),
          maxDrawdown: String(round2(maxDrawdown)),
          realizedPnl: String(round2(account.realizedPnl)),
          status,
          endReason,
          updatedAt: new Date(),
        })
        .where(eq(trainingSession.id, session.id));
    });

    return this.getSessionView(userId, uuid);
  }

  /** 手动买卖：按当前交易日收盘价成交 */
  async manualTrade(userId: number, uuid: string, dto: ManualTradeDto): Promise<TrainingSessionView> {
    const side = dto.side === 'sell' ? 'sell' : 'buy';
    const qty = Number(dto.qty);
    if (!(qty > 0) || qty % TRAINING_LOT_SIZE !== 0) {
      throw new TrainingBizError('委托数量必须是 100 股整数倍');
    }

    const db = getDb();
    await db.transaction(async (tx: any) => {
      const session = await this.lockSession(tx, userId, uuid);
      if (session.status !== 'RUNNING') throw new TrainingBizError('训练已结束');

      const bars: TrainingBar[] = JSON.parse(session.barsJson);
      const cursorIdx = bars.findIndex((bar) => bar.date === toDateStr(session.cursorDate));
      const bar = bars[cursorIdx];

      const account: TrainingAccount = {
        cash: num(session.cash),
        position: Number(session.position) || 0,
        availablePosition: Number(session.availablePosition) || 0,
        reservedPosition: Number(session.reservedPosition) || 0,
        avgCost: num(session.avgCost),
        realizedPnl: num(session.realizedPnl),
      };

      const trades: EngineTradeRecord[] = [];
      const ctx = {
        bar,
        index: cursorIdx,
        code: session.stockCode,
        account,
        recorder: {
          onTrade: (trade: EngineTradeRecord) => trades.push(trade),
          onFill: () => undefined,
        },
      };

      const ok = side === 'buy'
        ? trainingEngine.tryBuy(ctx, bar.close, qty, '手动买入', null)
        : trainingEngine.trySell(ctx, bar.close, qty, '手动卖出', null);
      if (!ok) {
        throw new TrainingBizError(side === 'buy' ? '资金不足，无法完成该笔买入' : '可卖不足，无法完成该笔卖出');
      }

      for (const trade of trades) {
        await tx.insert(trainingTrade).values({
          uuid: generateUuid(),
          sessionId: session.id,
          tradeDate: bar.date,
          side: trade.side,
          price: String(round3(trade.price)),
          qty: trade.qty,
          fee: String(round2(trade.fee)),
          realizedPnl: String(round2(trade.realizedPnl)),
          source: trade.source,
          orderId: null,
        });
      }

      // 成交后当日快照会变，按同日唯一键更新，保证回撤曲线是收盘后的真实账户
      const snapshot = trainingEngine.computeSnapshot(account, bar, num(session.peakEquity));
      await tx
        .insert(trainingSnapshot)
        .values({
          uuid: generateUuid(),
          sessionId: session.id,
          tradeDate: bar.date,
          cash: String(round2(account.cash)),
          position: account.position,
          availablePosition: account.availablePosition,
          reservedPosition: account.reservedPosition,
          marketValue: String(snapshot.marketValue),
          equity: String(snapshot.equity),
          drawdown: String(snapshot.drawdown),
        })
        .onDuplicateKeyUpdate({
          set: {
            cash: String(round2(account.cash)),
            position: account.position,
            availablePosition: account.availablePosition,
            reservedPosition: account.reservedPosition,
            marketValue: String(snapshot.marketValue),
            equity: String(snapshot.equity),
            drawdown: String(snapshot.drawdown),
          },
        });

      // 成交后仍可能触发亏损终止（看总资产，不看现金）
      const endIdx = bars.findIndex((item) => item.date === toDateStr(session.endDate));
      const endJudge = trainingEngine.checkEnd({
        equity: snapshot.equity,
        initialCash: num(session.initialCash),
        lossLimit: num(session.lossLimit),
        cursorIndex: cursorIdx,
        endIndex: endIdx,
      });

      let status = session.status as 'RUNNING' | 'ENDED';
      let endReason = session.endReason ?? null;
      if (endJudge.ended) {
        status = 'ENDED';
        endReason = endJudge.reason ?? '训练结束';
        const activeOrders = await tx
          .select()
          .from(trainingOrder)
          .where(eq(trainingOrder.sessionId, session.id));
        for (const row of activeOrders) {
          if (row.status !== 'pending' && row.status !== 'working') continue;
          await tx
            .update(trainingOrder)
            .set({ status: 'terminated', statusReason: '训练结束自动撤销', reservedQty: 0, updatedAt: new Date() })
            .where(eq(trainingOrder.id, row.id));
        }
        account.reservedPosition = 0;
      }

      await tx
        .update(trainingSession)
        .set({
          cash: String(round2(account.cash)),
          position: account.position,
          availablePosition: account.availablePosition,
          reservedPosition: account.reservedPosition,
          avgCost: String(round3(account.avgCost)),
          peakEquity: String(round2(snapshot.peakEquity)),
          maxDrawdown: String(round2(Math.max(num(session.maxDrawdown), snapshot.drawdown))),
          realizedPnl: String(round2(account.realizedPnl)),
          status,
          endReason,
          updatedAt: new Date(),
        })
        .where(eq(trainingSession.id, session.id));
    });

    return this.getSessionView(userId, uuid);
  }

  /* ============================================================
   * 条件单
   * ============================================================ */

  async createOrder(userId: number, uuid: string, dto: CreateTrainingOrderDto): Promise<TrainingSessionView> {
    const db = getDb();

    await db.transaction(async (tx: any) => {
      const session = await this.lockSession(tx, userId, uuid);
      if (session.status !== 'RUNNING') throw new TrainingBizError('训练已结束');

      const bars: TrainingBar[] = JSON.parse(session.barsJson);
      const cursorIdx = bars.findIndex((bar) => bar.date === toDateStr(session.cursorDate));
      const bar = bars[cursorIdx];
      const account: TrainingAccount = {
        cash: num(session.cash),
        position: Number(session.position) || 0,
        availablePosition: Number(session.availablePosition) || 0,
        reservedPosition: Number(session.reservedPosition) || 0,
        avgCost: num(session.avgCost),
        realizedPnl: num(session.realizedPnl),
      };

      const mode = String(dto.mode ?? '') as TrainingMode;
      if (!VALID_MODES.includes(mode)) throw new TrainingBizError('不支持的条件单模式');

      const prepared = this.buildOrderPayload(mode, dto, bar, account, session.stockCode);

      // 同日按创建顺序检测：取当前会话最大序号 +1
      const seqRows = await tx
        .select({ maxSeq: sql<number>`COALESCE(MAX(created_seq), 0)` })
        .from(trainingOrder)
        .where(eq(trainingOrder.sessionId, session.id));
      const createdSeq = num(seqRows[0]?.maxSeq) + 1;

      const orderUuid = generateUuid();
      // 一次性卖出单创建即预留，避免手动卖出把条件单要用的股数卖掉
      let reservedQty = 0;
      if (prepared.shouldReserve) {
        const free = account.availablePosition - account.reservedPosition;
        if (prepared.qty > free) {
          throw new TrainingBizError(`可卖不足，当前可用 ${Math.max(0, free)} 股（另有 ${account.reservedPosition} 股被占用）`);
        }
        reservedQty = prepared.qty;
      }

      const inserted = await tx
        .insert(trainingOrder)
        .values({
          uuid: orderUuid,
          sessionId: session.id,
          userId,
          mode,
          side: prepared.side,
          qtyMode: prepared.qtyMode,
          qty: prepared.qty,
          triggerParams: prepared.params,
          actionParams: prepared.actionParams,
          fillPriceRule: prepared.fillPriceRule,
          repeatPolicy: prepared.repeatPolicy,
          maxFills: prepared.maxFills,
          dailyFillLimit: 1,
          sameBarPolicy: prepared.sameBarPolicy,
          reservedQty,
          validDays: prepared.validDays,
          remainingDays: prepared.validDays,
          status: 'pending',
          statusReason: null,
          fills: 0,
          lastFillDate: null,
          armed: true,
          anchorPrice: prepared.anchorPrice ? String(round3(prepared.anchorPrice)) : null,
          tpPrice: prepared.tpPrice ? String(round3(prepared.tpPrice)) : null,
          slPrice: prepared.slPrice ? String(round3(prepared.slPrice)) : null,
          targetPrice: prepared.targetPrice ? String(round3(prepared.targetPrice)) : null,
          createdDate: bar.date,
          createdSeq,
        })
        .$returningId();

      if (!inserted[0]?.id) throw new Error('创建条件单失败');

      if (reservedQty > 0) {
        await tx
          .update(trainingSession)
          .set({ reservedPosition: account.reservedPosition + reservedQty, updatedAt: new Date() })
          .where(eq(trainingSession.id, session.id));
      }
    });

    return this.getSessionView(userId, uuid);
  }

  async cancelOrder(userId: number, uuid: string, orderId: number): Promise<TrainingSessionView> {
    const db = getDb();
    await db.transaction(async (tx: any) => {
      const session = await this.lockSession(tx, userId, uuid);
      const rows = await tx
        .select()
        .from(trainingOrder)
        .where(and(eq(trainingOrder.id, orderId), eq(trainingOrder.sessionId, session.id)))
        .limit(1);
      if (!rows.length) throw new TrainingBizError('条件单不存在');
      const order = rows[0];
      if (order.status !== 'pending' && order.status !== 'working') {
        throw new TrainingBizError('该条件单已结束，无法撤单');
      }

      const reserved = Number(order.reservedQty) || 0;
      await tx
        .update(trainingOrder)
        .set({ status: 'cancelled', statusReason: '用户主动撤单', reservedQty: 0, updatedAt: new Date() })
        .where(eq(trainingOrder.id, order.id));

      if (reserved > 0) {
        const nextReserved = Math.max(0, (Number(session.reservedPosition) || 0) - reserved);
        await tx
          .update(trainingSession)
          .set({ reservedPosition: nextReserved, updatedAt: new Date() })
          .where(eq(trainingSession.id, session.id));
      }
    });

    return this.getSessionView(userId, uuid);
  }

  /** 放弃训练：置 ENDED + 撤销未完成单 + 释放预留 */
  async abandonSession(userId: number, uuid: string): Promise<{ ok: boolean }> {
    const db = getDb();
    await db.transaction(async (tx: any) => {
      const session = await this.lockSession(tx, userId, uuid);
      if (session.status === 'ENDED') return;
      await tx
        .update(trainingOrder)
        .set({ status: 'terminated', statusReason: '用户放弃训练', reservedQty: 0, updatedAt: new Date() })
        .where(
          and(
            eq(trainingOrder.sessionId, session.id),
            inArray(trainingOrder.status, ['pending', 'working']),
          ),
        );
      await tx
        .update(trainingSession)
        .set({
          status: 'ENDED',
          endReason: '用户放弃训练',
          reservedPosition: 0,
          updatedAt: new Date(),
        })
        .where(eq(trainingSession.id, session.id));
    });
    return { ok: true };
  }

  /* ============================================================
   * 内部工具
   * ============================================================ */

  /** 事务内锁会话行，防双击/多标签并发推进 */
  private async lockSession(tx: any, userId: number, uuid: string): Promise<any> {
    const rows = await tx
      .select()
      .from(trainingSession)
      .where(and(eq(trainingSession.uuid, uuid), eq(trainingSession.userId, userId)))
      .for('update')
      .limit(1);
    if (!rows.length) throw new TrainingBizError('训练会话不存在');
    return rows[0];
  }

  /** DB 行 → 引擎条件单 */
  private mapEngineOrder(row: any, bars: TrainingBar[]): EngineOrder {
    const params = typeof row.triggerParams === 'string'
      ? JSON.parse(row.triggerParams)
      : (row.triggerParams || {});
    const createdDate = toDateStr(row.createdDate);
    const createdIndex = Math.max(0, bars.findIndex((bar) => bar.date === createdDate));
    return {
      id: Number(row.id),
      mode: row.mode as TrainingMode,
      side: row.side as EngineOrder['side'],
      qtyMode: row.qtyMode === 'all' ? 'all' : 'fixed',
      qty: Number(row.qty) || 0,
      params,
      fillPriceRule: row.fillPriceRule || '',
      repeatPolicy: row.repeatPolicy === 'repeat' ? 'repeat' : 'once',
      maxFills: Number(row.maxFills) || 1,
      dailyFillLimit: Number(row.dailyFillLimit) || 1,
      sameBarPolicy: (row.sameBarPolicy || 'skip') as EngineOrder['sameBarPolicy'],
      reservedQty: Number(row.reservedQty) || 0,
      validDays: Number(row.validDays) || 0,
      remainingDays: Number(row.remainingDays) || 0,
      status: row.status as TrainingOrderStatus,
      statusReason: row.statusReason || '',
      fills: Number(row.fills) || 0,
      lastFillDate: row.lastFillDate ? toDateStr(row.lastFillDate) : null,
      armed: row.armed !== false,
      anchorPrice: num(row.anchorPrice),
      tpPrice: num(row.tpPrice),
      slPrice: num(row.slPrice),
      targetPrice: num(row.targetPrice),
      createdIndex,
      createdDate,
      createdSeq: Number(row.createdSeq) || 0,
    };
  }

  /** 条件单视图（前端直接渲染，不再回算） */
  private mapOrderRow(row: any): Record<string, any> {
    return {
      id: Number(row.id),
      mode: row.mode,
      side: row.side,
      qtyMode: row.qtyMode,
      qty: Number(row.qty) || 0,
      params: typeof row.triggerParams === 'string' ? JSON.parse(row.triggerParams) : row.triggerParams,
      fillPriceRule: row.fillPriceRule,
      repeatPolicy: row.repeatPolicy,
      maxFills: Number(row.maxFills) || 1,
      sameBarPolicy: row.sameBarPolicy,
      reservedQty: Number(row.reservedQty) || 0,
      validDays: Number(row.validDays) || 0,
      remainingDays: Number(row.remainingDays) || 0,
      status: row.status,
      statusReason: row.statusReason,
      fills: Number(row.fills) || 0,
      lastFillDate: row.lastFillDate ? toDateStr(row.lastFillDate) : null,
      armed: row.armed !== false,
      anchorPrice: num(row.anchorPrice),
      tpPrice: num(row.tpPrice),
      slPrice: num(row.slPrice),
      targetPrice: num(row.targetPrice),
      createdDate: toDateStr(row.createdDate),
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    };
  }

  /**
   * 构建条件单落库参数（含方案 §7.7 的参数校验）
   * 校验全部在此完成：引擎只负责按参数执行，不做业务合法性判断
   */
  private buildOrderPayload(
    mode: TrainingMode,
    dto: CreateTrainingOrderDto,
    bar: TrainingBar,
    account: TrainingAccount,
    stockCode: string,
  ): {
    side: 'buy' | 'sell' | 'both';
    qtyMode: 'fixed' | 'all';
    qty: number;
    params: Record<string, any>;
    actionParams: Record<string, any>;
    fillPriceRule: string;
    repeatPolicy: 'once' | 'repeat';
    maxFills: number;
    sameBarPolicy: 'skip' | 'buy_first' | 'sell_first';
    validDays: number;
    shouldReserve: boolean;
    anchorPrice?: number;
    tpPrice?: number;
    slPrice?: number;
    targetPrice?: number;
  } {
    const params = dto.params || {};
    const qty = Number(dto.qty);
    const validDays = Number.isFinite(Number(dto.validDays)) ? Number(dto.validDays) : 5;
    const repeatRaw = dto.repeatPolicy === 'repeat' ? 'repeat' : 'once';
    const maxFills = Math.max(1, Number(dto.maxFills) || 1);
    const sameBarPolicy = (['skip', 'buy_first', 'sell_first'].includes(String(dto.sameBarPolicy))
      ? dto.sameBarPolicy
      : 'skip') as 'skip' | 'buy_first' | 'sell_first';

    const assertQty = (value: number) => {
      if (!(value > 0)) throw new TrainingBizError('委托数量必须大于 0');
      if (value % TRAINING_LOT_SIZE !== 0) throw new TrainingBizError('委托数量必须是 100 股整数倍');
    };

    if (mode === 'grid') {
      const base = Number(params.basePrice);
      const stepPct = Number(params.stepPct);
      const lower = Number(params.lower);
      const upper = Number(params.upper);
      if (!(base > 0)) throw new TrainingBizError('基准价必须大于 0');
      if (!(stepPct > 0) || stepPct > 100) throw new TrainingBizError('格距需大于 0 且不超过 100%');
      if (!(lower > 0) || !(upper > 0) || !(lower < base && base < upper)) {
        throw new TrainingBizError('需满足：下边界 < 基准价 < 上边界');
      }
      assertQty(qty);
      return {
        side: 'both',
        qtyMode: 'fixed',
        qty,
        params: { stepPct, lower, upper },
        actionParams: { qty },
        fillPriceRule: 'min(open, 买线) / max(open, 卖线)',
        repeatPolicy: 'repeat',
        maxFills,
        sameBarPolicy,
        validDays,
        shouldReserve: false,
        anchorPrice: base,
      };
    }

    if (mode === 'tp_sl') {
      const tpPct = Number(params.tpPct) || 0;
      const slPct = Number(params.slPct) || 0;
      if (account.avgCost <= 0) throw new TrainingBizError('当前没有持仓成本，无法创建止盈止损');
      if (tpPct < 0 || slPct < 0) throw new TrainingBizError('止盈与止损比例不能为负');
      if (tpPct === 0 && slPct === 0) throw new TrainingBizError('止盈比例与止损比例不能同时为 0');
      assertQty(qty);
      const free = account.availablePosition - account.reservedPosition;
      if (qty > free) throw new TrainingBizError(`可卖不足，当前可用 ${Math.max(0, free)} 股`);
      return {
        side: 'sell',
        qtyMode: 'fixed',
        qty,
        params: { tpPct, slPct },
        actionParams: { qty },
        fillPriceRule: '止损 min(open, 止损价) / 止盈 max(open, 止盈价)',
        repeatPolicy: 'once',
        maxFills: 1,
        sameBarPolicy: 'skip',
        validDays,
        shouldReserve: true,
        tpPrice: tpPct > 0 ? roundPrice(account.avgCost * (1 + tpPct / 100), stockCode) : 0,
        slPrice: slPct > 0 ? roundPrice(account.avgCost * (1 - slPct / 100), stockCode) : 0,
      };
    }

    if (mode === 'dip_buy') {
      const dipType = params.dipType === 'drawdown' ? 'drawdown' : 'price';
      const basis = params.basis === 'close' ? 'close' : 'low';
      let targetPrice: number;
      let refPrice = 0;
      let drawdownPct = 0;
      if (dipType === 'price') {
        targetPrice = roundPrice(Number(params.targetPrice), stockCode);
        if (!(targetPrice > 0)) throw new TrainingBizError('目标价必须大于 0');
        if (targetPrice >= bar.close) throw new TrainingBizError('下跌买入的目标价需低于当前收盘价');
      } else {
        refPrice = Number(params.refPrice);
        drawdownPct = Number(params.drawdownPct);
        if (!(refPrice > 0)) throw new TrainingBizError('参考价必须大于 0');
        if (!(drawdownPct > 0) || drawdownPct >= 100) throw new TrainingBizError('回撤比例需在 0–100% 之间');
        targetPrice = roundPrice(refPrice * (1 - drawdownPct / 100), stockCode);
      }
      assertQty(qty);
      return {
        side: 'buy',
        qtyMode: 'fixed',
        qty,
        params: { dipType, basis, refPrice, drawdownPct },
        actionParams: { qty },
        fillPriceRule: basis === 'close' ? 'close' : 'min(open, 触发价)',
        repeatPolicy: repeatRaw,
        maxFills: repeatRaw === 'repeat' ? maxFills : 1,
        sameBarPolicy: 'skip',
        validDays,
        shouldReserve: false,
        targetPrice,
      };
    }

    if (mode === 'rise_sell') {
      const riseType = params.riseType === 'gain' ? 'gain' : 'price';
      const basis = params.basis === 'close' ? 'close' : 'high';
      let targetPrice: number;
      let gainPct = 0;
      if (riseType === 'price') {
        targetPrice = roundPrice(Number(params.targetPrice), stockCode);
        if (!(targetPrice > 0)) throw new TrainingBizError('目标价必须大于 0');
        if (targetPrice <= bar.close) throw new TrainingBizError('上涨卖出的目标价需高于当前收盘价');
      } else {
        if (account.avgCost <= 0) throw new TrainingBizError('按成本上涨卖出需要先有持仓');
        gainPct = Number(params.gainPct);
        if (!(gainPct > 0)) throw new TrainingBizError('涨幅比例必须大于 0');
        targetPrice = roundPrice(account.avgCost * (1 + gainPct / 100), stockCode);
      }
      assertQty(qty);
      const shouldReserve = repeatRaw === 'once';
      if (shouldReserve) {
        const free = account.availablePosition - account.reservedPosition;
        if (qty > free) throw new TrainingBizError(`可卖不足，当前可用 ${Math.max(0, free)} 股`);
      }
      return {
        side: 'sell',
        qtyMode: 'fixed',
        qty,
        params: { riseType, basis, gainPct },
        actionParams: { qty },
        fillPriceRule: basis === 'close' ? 'close' : 'max(open, 触发价)',
        repeatPolicy: repeatRaw,
        maxFills: repeatRaw === 'repeat' ? maxFills : 1,
        sameBarPolicy: 'skip',
        validDays,
        shouldReserve,
        targetPrice,
      };
    }

    if (mode === 'time') {
      const timeMode = params.timeMode === 'date' ? 'date' : 'after';
      const pricePoint = params.pricePoint === 'open' ? 'open' : 'close';
      const side = dto.side === 'buy' ? 'buy' : 'sell';
      const qtyMode = dto.qtyMode === 'all' ? 'all' : 'fixed';

      if (timeMode === 'after') {
        const afterDays = Number(params.afterDays);
        if (!(afterDays >= 1)) throw new TrainingBizError('经过的交易日数需 ≥ 1');
      } else {
        const date = String(params.date ?? '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new TrainingBizError('请选择执行交易日');
        if (date <= bar.date) throw new TrainingBizError('执行交易日必须晚于当前交易日');
      }

      if (side === 'sell' && qtyMode === 'all') {
        // all 模式不需要 qty，到点按可卖数量向下取整
        return {
          side,
          qtyMode,
          qty: 0,
          params: { ...params, timeMode, pricePoint },
          actionParams: { qtyMode },
          fillPriceRule: pricePoint,
          repeatPolicy: 'once',
          maxFills: 1,
          sameBarPolicy: 'skip',
          validDays: 0,
          shouldReserve: false,
        };
      }

      assertQty(qty);
      if (side === 'sell') {
        const free = account.availablePosition - account.reservedPosition;
        if (qty > free) throw new TrainingBizError(`可卖不足，当前可用 ${Math.max(0, free)} 股`);
      }
      return {
        side,
        qtyMode,
        qty,
        params: { ...params, timeMode, pricePoint },
        actionParams: { qty },
        fillPriceRule: pricePoint,
        repeatPolicy: 'once',
        maxFills: 1,
        sameBarPolicy: 'skip',
        validDays: 0,
        shouldReserve: false,
      };
    }

    // daily_change
    const type = params.type === 'fall' ? 'fall' : 'rise';
    const threshold = Number(params.threshold);
    const basis = ['high', 'low', 'close'].includes(String(params.basis)) ? String(params.basis) : 'high';
    const side = dto.side === 'sell' ? 'sell' : 'buy';
    if (!(threshold > 0) || threshold > 30) throw new TrainingBizError('日涨跌幅阈值需在 0–30% 之间');
    assertQty(qty);

    const shouldReserve = side === 'sell' && repeatRaw === 'once';
    if (shouldReserve) {
      const free = account.availablePosition - account.reservedPosition;
      if (qty > free) throw new TrainingBizError(`可卖不足，当前可用 ${Math.max(0, free)} 股`);
    }

    return {
      side,
      qtyMode: 'fixed',
      qty,
      params: { type, threshold, basis },
      actionParams: { qty },
      fillPriceRule: basis === 'close' ? 'close' : type === 'rise' ? 'max(open, 触发线)' : 'min(open, 触发线)',
      repeatPolicy: repeatRaw,
      maxFills: repeatRaw === 'repeat' ? maxFills : 1,
      sameBarPolicy: 'skip',
      validDays,
      shouldReserve,
    };
  }
}

export const trainingService = new TrainingService();

/** 默认值导出，供 controller 做参数兜底 */
export { TRAINING_DEFAULT_CASH, TRAINING_DEFAULT_LOSS_LIMIT };
