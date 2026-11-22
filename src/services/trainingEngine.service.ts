import {
  TRAINING_COMMISSION_RATE,
  TRAINING_FLAT_TOLERANCE,
  TRAINING_LOT_SIZE,
  TRAINING_MIN_COMMISSION,
  TRAINING_STAMP_TAX_RATE,
} from '../constants/trainingParams.js';
import { roundPriceByType } from '../utils/securityType.js';
import type {
  EngineOrder,
  EngineRecorder,
  EngineTradeRecord,
  TrainingAccount,
  TrainingBar,
  TrainingStats,
} from '../types/training.js';

/** 金额/百分比保留 2 位 */
export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 成本价保留 3 位（与 DB decimal(12,3) 一致） */
export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** 按证券类型取整价格（股票 2 位 / ETF、转债 3 位），返回 number 便于继续计算 */
export function roundPrice(value: number, code: string): number {
  return Number(roundPriceByType(value, code));
}

/** 引擎单日执行上下文 */
export interface EngineRunContext {
  bar: TrainingBar;
  /** 当前游标在整段 bars 中的索引 */
  index: number;
  /** 股票代码（价格取整口径） */
  code: string;
  account: TrainingAccount;
  recorder: EngineRecorder;
}

/**
 * 股感训练撮合引擎
 *
 * 为什么独立成类且不碰 DB：六模式规则多、边界多（同日冲突、重复武装、部分跳过），
 * 抽成纯函数后可以直接用 scripts/training-engine-check.ts 断言，不必起库。
 * 所有方法原地修改传入的 account/order，成交通过 recorder 回调交给 service 落库。
 */
export class TrainingEngine {
  /** 费用：佣金 max(5, 成交额×0.03%)，卖出另收 0.05% 印花税 */
  feeOf(side: 'buy' | 'sell', amount: number): number {
    const commission = Math.max(TRAINING_MIN_COMMISSION, amount * TRAINING_COMMISSION_RATE);
    const stamp = side === 'sell' ? amount * TRAINING_STAMP_TAX_RATE : 0;
    return round2(commission + stamp);
  }

  /** 可卖数量 = 可卖持仓 − 条件单预留 */
  maxSellable(account: TrainingAccount): number {
    return Math.max(0, account.availablePosition - account.reservedPosition);
  }

  /** 预留持仓（卖出类一次性单创建时占用） */
  reserve(account: TrainingAccount, order: EngineOrder, qty: number): boolean {
    const free = account.availablePosition - account.reservedPosition;
    if (qty <= 0 || qty > free) return false;
    order.reservedQty = qty;
    account.reservedPosition += qty;
    return true;
  }

  /** 释放预留（撤单/过期/失败/结束） */
  release(account: TrainingAccount, order: EngineOrder): void {
    if (!order.reservedQty) return;
    account.reservedPosition = Math.max(0, account.reservedPosition - order.reservedQty);
    order.reservedQty = 0;
  }

  /** 买入：成本含费用，便于止盈止损按真实成本换算 */
  tryBuy(ctx: EngineRunContext, price: number, qty: number, source: string, orderId: number | null): boolean {
    if (!(qty > 0) || qty % TRAINING_LOT_SIZE !== 0) return false;
    const account = ctx.account;
    const amount = price * qty;
    const fee = this.feeOf('buy', amount);
    const total = amount + fee;
    if (total > account.cash + 1e-6) return false;

    const newQty = account.position + qty;
    account.avgCost = round3((account.avgCost * account.position + amount + fee) / newQty);
    account.cash = round2(account.cash - total);
    account.position = newQty;

    ctx.recorder.onTrade({ side: 'buy', price, qty, fee, realizedPnl: 0, source, orderId });
    if (orderId !== null) {
      ctx.recorder.onFill({ orderId, side: 'buy', price, qty, fee, reason: source });
    }
    return true;
  }

  /** 卖出：按加权平均成本结转已实现盈亏 */
  trySell(ctx: EngineRunContext, price: number, qty: number, source: string, orderId: number | null): boolean {
    if (!(qty > 0) || qty % TRAINING_LOT_SIZE !== 0) return false;
    const account = ctx.account;
    if (qty > this.maxSellable(account) + 1e-6) return false;

    const amount = price * qty;
    const fee = this.feeOf('sell', amount);
    const realized = round2((price - account.avgCost) * qty - fee);

    account.cash = round2(account.cash + amount - fee);
    account.position -= qty;
    account.availablePosition -= qty;
    account.realizedPnl = round2(account.realizedPnl + realized);
    if (account.position === 0) account.avgCost = 0;

    ctx.recorder.onTrade({ side: 'sell', price, qty, fee, realizedPnl: realized, source, orderId });
    if (orderId !== null) {
      ctx.recorder.onFill({ orderId, side: 'sell', price, qty, fee, reason: source });
    }
    return true;
  }

  /**
   * 检测并执行单笔条件单（每个交易日一次）
   * 调用方负责按 createdSeq 顺序逐笔调用
   */
  runOrder(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.status !== 'pending' && order.status !== 'working') return;

    // 有效期检查（时间条件单不设有效期）
    if (order.mode !== 'time' && order.validDays > 0 && order.remainingDays <= 0) {
      this.finish(order, ctx.account, 'expired', '有效期结束未触发');
      return;
    }

    switch (order.mode) {
      case 'grid':
        this.runGrid(order, ctx);
        break;
      case 'tp_sl':
        this.runTpSl(order, ctx);
        break;
      case 'dip_buy':
        this.runDipBuy(order, ctx);
        break;
      case 'rise_sell':
        this.runRiseSell(order, ctx);
        break;
      case 'time':
        this.runTime(order, ctx);
        break;
      case 'daily_change':
        this.runDailyChange(order, ctx);
        break;
      default:
        break;
    }

    // 有效期递减（触发后已转非活跃状态则不递减）
    if (
      order.mode !== 'time' &&
      order.validDays > 0 &&
      (order.status === 'pending' || order.status === 'working')
    ) {
      order.remainingDays -= 1;
      if (order.remainingDays <= 0) {
        this.finish(order, ctx.account, 'expired', '有效期结束未触发');
      }
    }
  }

  /** 01 网格：跌一格买、涨一格卖，成交后锚点移动 */
  private runGrid(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交格数');
      return;
    }
    const bar = ctx.bar;
    const stepPct = Number(order.params.stepPct);
    const lower = Number(order.params.lower);
    const upper = Number(order.params.upper);

    const buyLine = round2(order.anchorPrice * (1 - stepPct / 100));
    const sellLine = round2(order.anchorPrice * (1 + stepPct / 100));
    const inRange = (v: number) => v >= lower - 1e-9 && v <= upper + 1e-9;

    let buyHit = inRange(buyLine) && bar.low <= buyLine;
    let sellHit = inRange(sellLine) && bar.high >= sellLine;

    // 日线拿不到分时，同日双触发按策略处理
    if (buyHit && sellHit) {
      if (order.sameBarPolicy === 'skip') {
        order.statusReason = '同日买卖线同时触及，按保守策略跳过';
        return;
      }
      if (order.sameBarPolicy === 'buy_first') sellHit = false;
      else buyHit = false;
    }

    if (buyHit) {
      const price = round2(Math.min(bar.open, buyLine));
      if (this.tryBuy(ctx, price, order.qty, '网格买入', order.id)) {
        order.fills += 1;
        order.anchorPrice = price;
        order.lastFillDate = bar.date;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交格数');
        }
        return;
      }
      // 资金不足只跳过本格，不整体作废
      order.statusReason = '本格资金不足，已跳过，订单继续有效';
      return;
    }

    if (sellHit) {
      const price = round2(Math.max(bar.open, sellLine));
      if (this.trySell(ctx, price, order.qty, '网格卖出', order.id)) {
        order.fills += 1;
        order.anchorPrice = price;
        order.lastFillDate = bar.date;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交格数');
        }
        return;
      }
      order.statusReason = '本格可卖不足，已跳过，订单继续有效';
    }
  }

  /** 02 止盈止损：绑定成本的两条线，同日双触发先止损 */
  private runTpSl(order: EngineOrder, ctx: EngineRunContext): void {
    const bar = ctx.bar;
    const tpHit = order.tpPrice > 0 && bar.high >= order.tpPrice;
    const slHit = order.slPrice > 0 && bar.low <= order.slPrice;
    if (!tpHit && !slHit) return;

    const useSl = slHit;
    const price = useSl
      ? round2(Math.min(bar.open, order.slPrice))
      : round2(Math.max(bar.open, order.tpPrice));
    const source = useSl ? '止盈止损-止损' : '止盈止损-止盈';

    this.release(ctx.account, order);
    if (this.trySell(ctx, price, order.qty, source, order.id)) {
      this.finish(order, ctx.account, 'filled', useSl ? '止损触发' : '止盈触发');
    } else {
      this.finish(order, ctx.account, 'rejected', '触发但可卖持仓不足');
    }
  }

  /** 03 下跌买入：目标价或回撤口径，重复模式需重新武装 */
  private runDipBuy(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交次数');
      return;
    }
    const bar = ctx.bar;
    const basis = String(order.params.basis || 'low');

    if (!order.armed) {
      if (bar.close > order.targetPrice) order.armed = true;
      else return;
    }

    const hit = basis === 'close' ? bar.close <= order.targetPrice : bar.low <= order.targetPrice;
    if (!hit) return;

    const price = basis === 'close' ? bar.close : round2(Math.min(bar.open, order.targetPrice));
    if (this.tryBuy(ctx, price, order.qty, '下跌买入', order.id)) {
      order.fills += 1;
      order.lastFillDate = bar.date;
      if (order.repeatPolicy === 'repeat') {
        order.armed = false;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交次数');
        }
      } else {
        this.finish(order, ctx.account, 'filled', '触发买入');
      }
      return;
    }
    if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但资金不足');
    else order.statusReason = '资金不足，跳过本日，订单继续有效';
  }

  /** 04 上涨卖出：只有单边目标，不设止损 */
  private runRiseSell(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交次数');
      return;
    }
    const bar = ctx.bar;
    const basis = String(order.params.basis || 'high');

    if (!order.armed) {
      if (bar.close < order.targetPrice) order.armed = true;
      else return;
    }

    const hit = basis === 'close' ? bar.close >= order.targetPrice : bar.high >= order.targetPrice;
    if (!hit) return;

    const price = basis === 'close' ? bar.close : round2(Math.max(bar.open, order.targetPrice));
    const qty = Math.min(order.qty, this.maxSellable(ctx.account) + order.reservedQty);
    this.release(ctx.account, order);

    if (qty > 0 && this.trySell(ctx, price, qty, '上涨卖出', order.id)) {
      order.fills += 1;
      order.lastFillDate = bar.date;
      if (order.repeatPolicy === 'repeat') {
        order.armed = false;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交次数');
        }
      } else {
        this.finish(order, ctx.account, 'filled', '触发卖出');
      }
      return;
    }
    if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但可卖持仓不足');
    else order.statusReason = '可卖不足，跳过本日，订单继续有效';
  }

  /** 05 时间条件单：只看交易日，不看价格 */
  private runTime(order: EngineOrder, ctx: EngineRunContext): void {
    const p = order.params;
    let hit: boolean;
    if (p.timeMode === 'after') {
      hit = ctx.index - order.createdIndex >= Number(p.afterDays);
    } else {
      // 非交易日自然顺延：只在交易日的检测中比较日期
      hit = ctx.bar.date >= String(p.date);
    }
    if (!hit) return;

    const price = p.pricePoint === 'open' ? ctx.bar.open : ctx.bar.close;

    if (order.side === 'sell') {
      const qty =
        order.qtyMode === 'all'
          ? Math.floor(Math.max(0, this.maxSellable(ctx.account)) / TRAINING_LOT_SIZE) * TRAINING_LOT_SIZE
          : order.qty;
      if (qty <= 0) {
        this.finish(order, ctx.account, 'rejected', '到点无可卖持仓');
        return;
      }
      if (this.trySell(ctx, price, qty, '时间条件单-卖出', order.id)) {
        this.finish(order, ctx.account, 'filled', '时间到点执行');
      } else {
        this.finish(order, ctx.account, 'rejected', '到点可卖持仓不足');
      }
      return;
    }

    if (this.tryBuy(ctx, price, order.qty, '时间条件单-买入', order.id)) {
      this.finish(order, ctx.account, 'filled', '时间到点执行');
    } else {
      this.finish(order, ctx.account, 'rejected', '到点资金不足');
    }
  }

  /** 06 日涨跌幅：触发线每天按昨收重算，不能用静态价格 */
  private runDailyChange(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交次数');
      return;
    }
    const bar = ctx.bar;
    const p = order.params;
    const threshold = Number(p.threshold);
    const type = p.type === 'fall' ? 'fall' : 'rise';
    const basis = String(p.basis || 'high');

    const line =
      type === 'rise'
        ? round2(bar.prevClose * (1 + threshold / 100))
        : round2(bar.prevClose * (1 - threshold / 100));

    let hit: boolean;
    if (type === 'rise') {
      hit = basis === 'high' ? bar.high >= line : basis === 'low' ? bar.low >= line : bar.close >= line;
    } else {
      hit = basis === 'high' ? bar.high <= line : basis === 'low' ? bar.low <= line : bar.close <= line;
    }
    if (!hit) return;

    // 重复武装：价格反向越过触发线（收盘确认）后才允许再次触发
    if (!order.armed) {
      const rearm = type === 'rise' ? bar.close < line : bar.close > line;
      if (rearm) order.armed = true;
      return;
    }

    const price =
      basis === 'close'
        ? bar.close
        : type === 'rise'
          ? round2(Math.max(bar.open, line))
          : round2(Math.min(bar.open, line));

    if (order.side === 'buy') {
      if (this.tryBuy(ctx, price, order.qty, type === 'rise' ? '日涨幅买入' : '日跌幅买入', order.id)) {
        order.fills += 1;
        order.lastFillDate = bar.date;
        if (order.repeatPolicy === 'repeat') {
          order.armed = false;
          this.markWorking(order);
          if (order.fills >= order.maxFills) {
            this.finish(order, ctx.account, 'completed', '达到最大成交次数');
          }
        } else {
          this.finish(order, ctx.account, 'filled', '触发买入');
        }
        return;
      }
      if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但资金不足');
      else order.statusReason = '资金不足，跳过本日，订单继续有效';
      return;
    }

    const qty = Math.min(order.qty, this.maxSellable(ctx.account) + order.reservedQty);
    this.release(ctx.account, order);
    if (qty > 0 && this.trySell(ctx, price, qty, type === 'rise' ? '日涨幅卖出' : '日跌幅卖出', order.id)) {
      order.fills += 1;
      order.lastFillDate = bar.date;
      if (order.repeatPolicy === 'repeat') {
        order.armed = false;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交次数');
        }
      } else {
        this.finish(order, ctx.account, 'filled', '触发卖出');
      }
      return;
    }
    if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但可卖持仓不足');
    else order.statusReason = '可卖不足，跳过本日，订单继续有效';
  }

  /** 订单转运行中，并清掉上一日的跳过提示 */
  private markWorking(order: EngineOrder): void {
    if (order.status === 'pending') order.status = 'working';
    order.statusReason = '';
  }

  /** 终态收尾：释放预留 + 记录状态 */
  private finish(
    order: EngineOrder,
    account: TrainingAccount,
    status: EngineOrder['status'],
    reason: string,
  ): void {
    this.release(account, order);
    order.status = status;
    order.statusReason = reason;
  }

  /** 收盘快照（同时推进历史峰值与最大回撤） */
  computeSnapshot(
    account: TrainingAccount,
    bar: TrainingBar,
    peakEquity: number,
  ): { marketValue: number; equity: number; drawdown: number; peakEquity: number } {
    const marketValue = round2(account.position * bar.close);
    const equity = round2(account.cash + marketValue);
    const peak = Math.max(peakEquity, equity);
    const drawdown = peak > 0 ? round2(((peak - equity) / peak) * 100) : 0;
    return { marketValue, equity, drawdown, peakEquity: round2(peak) };
  }

  /** 结束判定：看总资产而不是现金，避免持仓时误判「资金亏完」 */
  checkEnd(params: {
    equity: number;
    initialCash: number;
    lossLimit: number;
    cursorIndex: number;
    endIndex: number;
  }): { ended: boolean; reason?: string } {
    const lossPct = params.initialCash > 0
      ? ((params.initialCash - params.equity) / params.initialCash) * 100
      : 0;
    if (params.equity <= 0 || lossPct >= params.lossLimit) {
      return { ended: true, reason: `累计亏损达到阈值 ${params.lossLimit}%` };
    }
    if (params.cursorIndex >= params.endIndex) {
      return { ended: true, reason: '已到区间最后一个交易日，按末日收盘价结算' };
    }
    return { ended: false };
  }

  /** 统计口径：胜率只看卖出成交，未平仓只计入总资产 */
  computeStats(params: {
    account: TrainingAccount;
    bar: TrainingBar;
    initialCash: number;
    maxDrawdown: number;
    trades: EngineTradeRecord[];
  }): TrainingStats {
    const marketValue = round2(params.account.position * params.bar.close);
    const equity = round2(params.account.cash + marketValue);
    const sells = params.trades.filter((t) => t.side === 'sell');

    let win = 0;
    let lose = 0;
    let flat = 0;
    for (const t of sells) {
      if (t.realizedPnl > TRAINING_FLAT_TOLERANCE) win += 1;
      else if (t.realizedPnl < -TRAINING_FLAT_TOLERANCE) lose += 1;
      else flat += 1;
    }

    return {
      equity,
      marketValue,
      cum: round2(equity - params.initialCash),
      retPct: params.initialCash > 0
        ? round2(((equity - params.initialCash) / params.initialCash) * 100)
        : 0,
      winRate: sells.length ? round2((win / sells.length) * 100) : null,
      win,
      lose,
      flat,
      realizedPnl: params.account.realizedPnl,
      maxDrawdown: params.maxDrawdown,
      fills: params.trades.length,
    };
  }
}

export const trainingEngine = new TrainingEngine();
