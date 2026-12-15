import { and, desc, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool, stockStrategyRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import {
  planV9, resolveV9Params, stepV9,
  V9Bar, V9Params, V9Signal, V9State,
} from './strategyV9.engine.js';

/**
 * 三号战法 v9 信号服务（个人复盘「交易与风控」卡片的数据外壳）
 *
 * 职责边界：
 *   - 引擎（strategyV9.engine.ts）是纯函数，本服务负责取数、推进、落库；
 *   - 一律只读：只产出「今天该做什么」和建议挂单价，不下单、不改股池、不阻断复盘流程；
 *   - 状态按（用户 + 股票 + 战法 + 信号日）落库，同一信号日重复运行覆盖，天然幂等。
 *
 * 与回测的两点差异（都是因为实盘由人操作、信号不保证成交）：
 *   1. 网格信号发出后基准价先不动（state.pending）；次日持仓数量按信号方向变化，才把基准价推进到触发价。
 *      次日没动则作废，收盘仍满足条件会再次提示。
 *   2. 中间几天没打开页面时，从上次状态逐日补算到最新一根 K 线，补算日按当前持仓数量处理。
 */

/**
 * 战法标识保持 'GRID_TREND_V9' 不变（历史落库数据都挂在这个 id 上，改 id 需要迁移全部历史行）；
 * 口径以 version 字段区分：version=9 是旧口径，version=11 是 A 股合规 + 全卖按收盘价口径。
 */
export const V9_STRATEGY_ID = 'GRID_TREND_V9';
export const V9_VERSION = 11;
/** 指标最长窗口 26 + 信号 9，再留足趋势 / 波动率预热 */
const KLINE_LIMIT = 320;
const MIN_BARS = 40;
/**
 * 允许从接口覆盖的参数（其余键一律丢弃）：只放行「金额 / 比例」这类不会改变判定结构的项。
 * 网格步长、均线周期、时间成本等规则参数不接受请求覆盖，要改走战法升级（v10）。
 */
export const V9_USER_PARAM_KEYS = ['initialStockValue', 'armProfitMin', 'armProfitPct', 'lockBaseRatio'] as const;

/** 只保留允许覆盖的键；数值越界由 resolveV9Params 回退默认值 */
function pickUserParams(raw?: Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const k of V9_USER_PARAM_KEYS) if (k in raw) out[k] = raw[k];
  return Object.keys(out).length ? out : undefined;
}

export interface StrategyV9RunInput {
  userId: number;
  stockCode: string;
  stockName?: string;
  /** 参数覆盖项（只接受引擎认识的键，见 resolveV9Params） */
  params?: Record<string, unknown> | null;
  /** true = 丢弃旧状态，以最新一根 K 线重新建立初始状态 */
  reset?: boolean;
}

export interface StrategyV9RunResult {
  error?: string;
  recordId?: number | null;
  strategy: string;
  version: number;
  stockCode: string;
  stockName?: string;
  /** 信号日 = 所用 K 线最后一根的日期 */
  tradeDate?: string;
  klineBars?: number;
  klineSource?: string | null;
  position?: number;
  avgCost?: number | null;
  close?: number;
  signal?: V9Signal;
  state?: V9State;
  meta?: Record<string, any>;
  plan?: Record<string, any>;
  params?: V9Params;
  /** 本次是否新建了初始状态 */
  initialized?: boolean;
  /** 本次是否做了复权因子校正 */
  adjusted?: boolean;
  /** 上次落库之后补算了多少个交易日 */
  catchUpDays?: number;
  /** 上一交易日的网格信号是否被识别为已成交 */
  pendingFilled?: boolean;
}

/** 落库的状态缺字段 / 被改坏时返回 null，让调用方重新建立初始状态，而不是带着 NaN 往下算 */
function sanitizeState(raw: unknown): V9State | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, any>;
  const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const basePrice = num(s.basePrice);
  const effCost = num(s.effCost);
  const sellUnit = num(s.sellUnit);
  const peakProfit = num(s.peakProfit);
  if (basePrice == null || basePrice <= 0 || effCost == null || !(sellUnit != null && sellUnit > 0) || peakProfit == null) return null;
  if (s.trend !== 'UP' && s.trend !== 'DOWN' && s.trend !== 'NEUTRAL') return null;
  const pending = s.pending && typeof s.pending === 'object' ? s.pending : null;
  if (pending) {
    const pp = pending as Record<string, any>;
    if ((pp.action !== 'BUY' && pp.action !== 'SELL') || !(num(pp.newBase) != null && num(pp.oldBase) != null)) return null;
  }
  return {
    basePrice,
    sellUnit,
    effCost,
    carryDays: num(s.carryDays) ?? 0,
    timeCostTotal: num(s.timeCostTotal) ?? 0,
    prevPos: num(s.prevPos),
    prevAvgCost: num(s.prevAvgCost) ?? 0,
    peakProfit,
    dormant: s.dormant === true,
    lockedQty: num(s.lockedQty) ?? 0,
    gridSellQty: num(s.gridSellQty) ?? 0,
    trend: s.trend,
    prevClose: num(s.prevClose),
    prevDate: typeof s.prevDate === 'string' ? s.prevDate : null,
    since: typeof s.since === 'string' ? s.since : null,
    pending: pending as V9State['pending'],
  };
}

class StrategyV9Service {
  /**
   * 按最新日 K 推进一次信号并落库。
   * 业务上不可计算的情况（股池无此股 / 缺成本价 / K 线不足）返回 { error }，不抛错；卡片区据此显示原因。
   */
  async run(input: StrategyV9RunInput): Promise<StrategyV9RunResult> {
    const { userId, stockCode } = input;
    const base: StrategyV9RunResult = { strategy: V9_STRATEGY_ID, version: V9_VERSION, stockCode };
    const db = getDb();
    const params = resolveV9Params(pickUserParams(input.params));

    // 1. 实际持仓：数量与成本以股池为准（做T、手动买卖都会体现在这里）
    const [holding] = await db
      .select({
        stockName: stockPool.stockName,
        quantity: stockPool.quantity,
        costPrice: stockPool.costPrice,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        eq(stockPool.stockCode, stockCode),
        isNull(stockPool.deletedAt),
      ))
      .limit(1);
    if (!holding) return { ...base, error: '股池中没有该股票，无法计算' };

    const position = Math.max(0, Math.floor(Number(holding.quantity) || 0));
    const avgCost = Number(holding.costPrice) || 0;
    if (position > 0 && !(avgCost > 0)) return { ...base, error: '该股票缺少成本价，无法计算浮盈与锁仓' };
    const stockName = String(input.stockName || holding.stockName || '');

    // 2. 日 K（前复权）：统一走行情编排器，带缓存与多源回退
    const { dataFetchOrchestrator } = await import('./dataFetchOrchestrator.service.js');
    const kline = await dataFetchOrchestrator.getDailyKline({ code: stockCode, limit: KLINE_LIMIT });
    if (!kline.success || !kline.data?.length) {
      return { ...base, error: kline.message || '日K数据暂时不可用' };
    }
    const bars: V9Bar[] = [];
    for (const row of kline.data) {
      const close = Number(row?.close);
      const open = Number(row?.open);
      if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(open)) continue;
      bars.push({
        date: String(row.date || '').slice(0, 10),
        open, close,
        high: Number(row.high) || Math.max(open, close),
        low: Number(row.low) || Math.min(open, close),
        volume: Number(row.volume) || 0,
        amount: Number(row.amount) || 0,
      });
    }
    bars.sort((a, b) => a.date.localeCompare(b.date));
    if (bars.length < MIN_BARS) {
      return { ...base, error: `日K只有 ${bars.length} 根，至少需要 ${MIN_BARS} 根才能算指标` };
    }
    const lastIdx = bars.length - 1;
    const last = bars[lastIdx];

    // 3. 取上一次落库的状态：最新一行就是今天的 → 用它前一行重算（同一天重复打开）
    const rows = await db
      .select()
      .from(stockStrategyRuns)
      .where(and(
        eq(stockStrategyRuns.userId, userId),
        eq(stockStrategyRuns.stockCode, stockCode),
        eq(stockStrategyRuns.strategy, V9_STRATEGY_ID),
      ))
      .orderBy(desc(stockStrategyRuns.tradeDate))
      .limit(2);
    let prev: V9State | null = null;
    let prevTradeDate: string | null = null;
    let catchUpDays = 0;
    if (!input.reset && rows.length > 0) {
      const anchor = rows[0].tradeDate === last.date ? rows[1] ?? null : rows[0];
      if (anchor && anchor.version === V9_VERSION) {
        const candidate = sanitizeState(anchor.stateJson);
        // 只有「那一天还在当前 K 线窗口里」才接续：否则引擎会把它当成前一根 K 线做复权比对，把状态缩放错
        if (candidate && bars.some((b) => b.date === anchor.tradeDate)) {
          prev = candidate;
          prevTradeDate = anchor.tradeDate;
        }
      }
    }

    const stepCtx = { position, avgCost, execution: 'trigger_price' as const, gridBuyPrice: 'trigger' as const };

    /** 推进一根 K 线：先确认上一交易日的网格信号是否成交，再步进，最后登记新的待确认信号 */
    const advance = (from: V9State | null, k: number): { result: ReturnType<typeof stepV9>; pendingFilled: boolean } => {
      let start: V9State | null = from;
      let pendingFilled = false;
      if (from && from.pending) {
        const pend = from.pending;
        const before = from.prevPos ?? 0;
        const filled = pend.action === 'SELL' ? position < before : position > before;
        if (filled) {
          start = { ...from, basePrice: pend.newBase };
          pendingFilled = true;
        }
      }
      const result = stepV9(start, bars, k, stepCtx, params);
      const sig = result.signal;
      let state = result.state;
      if (sig.want === 'GRID' && sig.oldBase != null && sig.newBase != null && sig.triggerPrice != null) {
        // 实盘：这笔还没成交，基准价先保持原值，等次日按持仓变化确认
        state = {
          ...state,
          basePrice: sig.oldBase,
          pending: { action: sig.action as 'BUY' | 'SELL', triggerPrice: sig.triggerPrice, qty: sig.qty, oldBase: sig.oldBase, newBase: sig.newBase, date: bars[k].date },
        };
      } else if (state.pending) {
        state = { ...state, pending: null };
      }
      return { result: { ...result, state }, pendingFilled };
    };

    // 4. 从上次落库的下一根 K 线逐日补算到最新
    let from: V9State | null = prev;
    let firstIdx = lastIdx;
    if (prevTradeDate) {
      const anchorIdx = bars.findIndex((b) => b.date === prevTradeDate);
      if (anchorIdx >= 0 && anchorIdx < lastIdx) {
        firstIdx = anchorIdx + 1;
        catchUpDays = lastIdx - firstIdx;
      }
    }
    let final: ReturnType<typeof advance> | null = null;
    for (let k = firstIdx; k <= lastIdx; k++) {
      final = advance(from, k);
      from = final.result.state;
    }
    if (!final) return { ...base, error: '信号推进失败，请重试' };
    const { result, pendingFilled } = final;
    const { state, signal, meta } = result;
    const plan = planV9(state, meta, params);

    // 5. 落库：同一信号日覆盖
    const values = {
      stockName,
      version: V9_VERSION,
      klineDate: last.date,
      position,
      action: signal.action,
      triggerPrice: signal.triggerPrice ?? null,
      qty: signal.qty,
      reason: String(signal.reason || '').slice(0, 255),
      initialized: Boolean(meta.initialized),
      adjusted: Number(meta.adjFactor) !== 1,
      stateJson: state,
      // triggerLine / fillMode 一并存进 meta，历史回看时才知道“这笔是按收盘价成交的”
      metaJson: { ...meta, triggerLine: signal.triggerLine ?? null, fillMode: signal.fillMode ?? null },
      planJson: plan,
      paramsJson: params,
    };
    const recordId = await this.saveRun(userId, stockCode, last.date, values);
    logger.info(
      `[strategyV9] user=${userId} stock=${stockCode} date=${last.date} action=${signal.action} `
      + `pos=${position} init=${meta.initialized} catchUp=${catchUpDays} pendingFilled=${pendingFilled}`,
    );

    return {
      ...base,
      recordId,
      stockName,
      tradeDate: last.date,
      klineBars: bars.length,
      klineSource: kline.source,
      position,
      avgCost: position > 0 ? avgCost : null,
      close: Number(last.close),
      signal,
      state,
      meta,
      plan,
      params,
      initialized: Boolean(meta.initialized),
      adjusted: Number(meta.adjFactor) !== 1,
      catchUpDays,
      pendingFilled,
    };
  }

  private async saveRun(
    userId: number,
    stockCode: string,
    tradeDate: string,
    values: Record<string, any>,
  ): Promise<number | null> {
    const db = getDb();
    const where = and(
      eq(stockStrategyRuns.userId, userId),
      eq(stockStrategyRuns.stockCode, stockCode),
      eq(stockStrategyRuns.strategy, V9_STRATEGY_ID),
      eq(stockStrategyRuns.tradeDate, tradeDate),
    );
    // 原子 upsert：同一天重复运行 / 并发请求都安全，避免「先查后插」在并发下撞唯一键 1062。
    // set 只包含业务字段，唯一键列（user_id/stock_code/strategy/trade_date）与 uuid 不参与更新。
    await db.insert(stockStrategyRuns).values({
      uuid: generateUuid(),
      userId,
      stockCode,
      strategy: V9_STRATEGY_ID,
      tradeDate,
      ...values,
    } as any).onDuplicateKeyUpdate({ set: values as any });

    // MySQL 重复键时 insertId 不可靠，回查一次唯一键拿记录 id（recordId 允许为空，失败不影响主流程）
    const [row] = await db
      .select({ id: stockStrategyRuns.id })
      .from(stockStrategyRuns)
      .where(where)
      .limit(1);
    return row?.id != null ? Number(row.id) : null;
  }

  /** 最近一次落库的信号（只读查看，不重算） */
  async getLatest(userId: number, stockCode: string, strategy = V9_STRATEGY_ID) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(stockStrategyRuns)
      .where(and(
        eq(stockStrategyRuns.userId, userId),
        eq(stockStrategyRuns.stockCode, stockCode),
        eq(stockStrategyRuns.strategy, strategy),
      ))
      .orderBy(desc(stockStrategyRuns.tradeDate))
      .limit(1);
    return row ?? null;
  }

  /** 最近 N 个信号日的记录（看信号历史） */
  async getHistory(userId: number, stockCode: string, limit = 20, strategy = V9_STRATEGY_ID) {
    const db = getDb();
    const safeLimit = Math.min(120, Math.max(1, Math.floor(Number(limit) || 20)));
    return db
      .select({
        tradeDate: stockStrategyRuns.tradeDate,
        position: stockStrategyRuns.position,
        action: stockStrategyRuns.action,
        triggerPrice: stockStrategyRuns.triggerPrice,
        qty: stockStrategyRuns.qty,
        reason: stockStrategyRuns.reason,
        metaJson: stockStrategyRuns.metaJson,
        updatedAt: stockStrategyRuns.updatedAt,
      })
      .from(stockStrategyRuns)
      .where(and(
        eq(stockStrategyRuns.userId, userId),
        eq(stockStrategyRuns.stockCode, stockCode),
        eq(stockStrategyRuns.strategy, strategy),
      ))
      .orderBy(desc(stockStrategyRuns.tradeDate))
      .limit(safeLimit);
  }
}

export const strategyV9Service = new StrategyV9Service();
