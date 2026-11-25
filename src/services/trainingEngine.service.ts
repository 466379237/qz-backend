import {
  TRAINING_COMMISSION_RATE,
  TRAINING_FLAT_TOLERANCE,
  TRAINING_GRID_MAX_CROSS,
  TRAINING_LOT_SIZE,
  TRAINING_MIN_COMMISSION,
  TRAINING_STAMP_TAX_RATE,
} from '../constants/trainingParams.js';
import { priceDigitsOf, roundPriceByType } from '../utils/securityType.js';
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

    // 有效期检查
    if (order.validDays > 0 && order.remainingDays <= 0) {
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
      case 'pullback_sell':
        this.runPullbackSell(order, ctx);
        break;
      case 'dip_buy':
        this.runDipBuy(order, ctx);
        break;
      case 'rise_sell':
        this.runRiseSell(order, ctx);
        break;
      default:
        break;
    }

    // 有效期递减（触发后已转非活跃状态则不递减）
    if (
      order.validDays > 0 &&
      (order.status === 'pending' || order.status === 'working')
    ) {
      order.remainingDays -= 1;
      if (order.remainingDays <= 0) {
        this.finish(order, ctx.account, 'expired', '有效期结束未触发');
      }
    }
  }

  /**
   * 01 网格：以基准价为锚点，跌一格买、涨一格卖
   * 与参考产品一致的关键口径：
   * 1. 触发后锚点移动为「网格触发价」（格子价格），不是成交价；
   * 2. 按日涨跌幅时，每天开盘前锚点重置为上一交易日收盘价；
   * 3. 触发价超出价格区间时对应方向休眠，不触发；
   * 4. 倍数委托开启时，价格一次跨越 n 格按 n 倍委托量成交；
   * 5. 日线无法分辨同日先后，固定先买后卖。
   */
  private runGrid(order: EngineOrder, ctx: EngineRunContext): void {
    const bar = ctx.bar;
    const p = order.params || {};
    const stepType = p.stepType === 'price' ? 'price' : p.stepType === 'dayPct' ? 'dayPct' : 'pct';
    // 兼容旧订单：历史参数只有 stepValue；新订单拆成股价每涨/每跌
    const legacyStep = Number(p.stepValue ?? p.stepPct);
    const riseStepValue = Number(p.riseStepValue ?? legacyStep);
    const fallStepValue = Number(p.fallStepValue ?? legacyStep);
    const lower = Number(p.lower);
    const upper = Number(p.upper);
    const multipleOrder = p.multipleOrder === true;
    // 买卖分离数量：旧订单只有 order.qty
    const buyQty = Number(p.buyQty) || order.qty;
    const sellQty = Number(p.sellQty) || order.qty;
    const buyPriceType = p.buyPriceType === 'close' ? 'close' : 'trigger';
    const sellPriceType = p.sellPriceType === 'close' ? 'close' : 'trigger';

    if (!(riseStepValue > 0) || !(fallStepValue > 0) || !(lower > 0) || !(upper > 0)) {
      order.statusReason = '网格参数缺失或非法，订单无法执行';
      return;
    }

    // 按日涨跌幅：基准价每天自动取上一交易日收盘价
    if (stepType === 'dayPct') order.anchorPrice = roundPrice(bar.prevClose, ctx.code);
    const anchor = order.anchorPrice;
    if (!(anchor > 0)) {
      order.statusReason = '基准价无效，订单无法执行';
      return;
    }

    /** 相对锚点的第 n 格价格：n>0 上方卖出用每涨步长、n<0 下方买入用每跌步长 */
    const lineOf = (n: number): number => {
      const step = n >= 0 ? riseStepValue : fallStepValue;
      const raw = stepType === 'price'
        ? anchor + n * step
        : n >= 0
          ? anchor * Math.pow(1 + step / 100, n)
          : anchor * Math.pow(1 - step / 100, -n);
      return roundPrice(raw, ctx.code);
    };

    /** 从锚点向指定方向数，价格实际跨过的网格数（未跨越返回 0） */
    const crossedCount = (target: number, direction: 1 | -1): number => {
      let count = 0;
      for (let n = 1; n <= TRAINING_GRID_MAX_CROSS; n += 1) {
        const line = lineOf(n * direction);
        const reached = direction === -1 ? target <= line + 1e-9 : target >= line - 1e-9;
        if (!reached) break;
        count = n;
      }
      return count;
    };

    const nextBuy = lineOf(-1);
    const nextSell = lineOf(1);
    // 触发价不超出价格区间：越界侧休眠
    const buyAsleep = nextBuy < lower - 1e-9;
    const sellAsleep = nextSell > upper + 1e-9;
    if (buyAsleep && sellAsleep) {
      order.statusReason = `双向休眠：触发价已超出价格区间 ¥${lower}–¥${upper}`;
      return;
    }

    const buyHit = !buyAsleep && bar.low <= nextBuy + 1e-9;
    // 日线拿不到分时，同日双触及固定先买后卖
    const sellHit = !buyHit && !sellAsleep && bar.high >= nextSell - 1e-9;

    if (buyHit) {
      const crossed = multipleOrder ? Math.max(1, crossedCount(bar.low, -1)) : 1;
      const price = buyPriceType === 'close'
        ? bar.close
        : roundPrice(Math.min(bar.open, nextBuy), ctx.code);
      if (this.tryBuy(ctx, price, buyQty * crossed, '网格买入', order.id)) {
        order.fills += 1;
        // 锚点 = 本次网格触发价；倍数委托时移动到最后一格
        order.anchorPrice = multipleOrder ? lineOf(-crossed) : nextBuy;
        order.lastFillDate = bar.date;
        this.markWorking(order);
        if (crossed > 1) order.statusReason = `本日跨越 ${crossed} 格买入`;
        return;
      }
      // 资金不足只跳过本格，不整体作废
      order.statusReason = '本格资金不足，已跳过，订单继续有效';
      return;
    }

    if (sellHit) {
      const crossed = multipleOrder ? Math.max(1, crossedCount(bar.high, 1)) : 1;
      const price = sellPriceType === 'close'
        ? bar.close
        : roundPrice(Math.max(bar.open, nextSell), ctx.code);
      if (this.trySell(ctx, price, sellQty * crossed, '网格卖出', order.id)) {
        order.fills += 1;
        order.anchorPrice = multipleOrder ? lineOf(crossed) : nextSell;
        order.lastFillDate = bar.date;
        this.markWorking(order);
        if (crossed > 1) order.statusReason = `本日跨越 ${crossed} 格卖出`;
        return;
      }
      order.statusReason = '本格可卖不足，已跳过，订单继续有效';
      return;
    }

    // 未触发时保留休眠原因，供前端订单列表提示
    if (buyAsleep) order.statusReason = `买入休眠：下一买价 ¥${nextBuy} 低于下边界 ¥${lower}`;
    else if (sellAsleep) order.statusReason = `卖出休眠：下一卖价 ¥${nextSell} 高于上边界 ¥${upper}`;
    else order.statusReason = '';
  }

  /** 02 止盈止损：基准价换算的两条线，同日双触发先止损；可选止盈回落卖出与自定义委托价 */
  private runTpSl(order: EngineOrder, ctx: EngineRunContext): void {
    const bar = ctx.bar;
    const p = order.params || {};
    const tpTrailing = p.tpTrailing === true;
    const tpPct = Number(p.tpPct) || 0;
    // 回落幅度独立于止盈涨幅；旧单没有该字段时回退用止盈涨幅
    const tpTrailingPct = Number(p.tpTrailingPct) || 0;
    const trailingPct = tpTrailingPct > 0 ? tpTrailingPct : tpPct;
    const orderPriceType = p.orderPriceType === 'custom' ? 'custom' : 'trigger';
    const tpOrderPrice = Number(p.tpOrderPrice) || 0;
    const slOrderPrice = Number(p.slOrderPrice) || 0;

    // 止损优先：同日双触发固定先止损
    const slHit = order.slPrice > 0 && bar.low <= order.slPrice;
    let tpHit = false;
    let tpFillPrice = 0;

    if (tpTrailing && trailingPct > 0) {
      if (order.anchorPrice > 0) {
        // 已启动回落卖出：跟踪最高价，从最高点回落 trailingPct% 时卖出
        order.anchorPrice = Math.max(order.anchorPrice, bar.high);
        const trailingLine = roundPrice(order.anchorPrice * (1 - trailingPct / 100), ctx.code);
        if (bar.low <= trailingLine + 1e-9) {
          tpHit = true;
          tpFillPrice = round2(Math.min(bar.open, trailingLine));
        }
      } else if (order.tpPrice > 0 && bar.high >= order.tpPrice) {
        // 当日只启动跟踪，不卖出（日线无法判断盘中先后）
        order.anchorPrice = bar.high;
        order.statusReason = `止盈跟踪中：最高 ¥${round2(bar.high)}，回落 ${trailingPct}% 触发卖出`;
      }
    } else {
      tpHit = order.tpPrice > 0 && bar.high >= order.tpPrice;
      tpFillPrice = orderPriceType === 'custom' && tpOrderPrice > 0
        ? round2(Math.max(bar.open, tpOrderPrice))
        : round2(Math.max(bar.open, order.tpPrice));
    }

    if (!tpHit && !slHit) return;

    const useSl = slHit;
    const price = useSl
      ? round2(Math.min(bar.open, orderPriceType === 'custom' && slOrderPrice > 0 ? slOrderPrice : order.slPrice))
      : tpFillPrice;
    const source = useSl ? '止盈止损-止损' : (tpTrailing ? '止盈止损-回落卖出' : '止盈止损-止盈');

    this.release(ctx.account, order);
    if (this.trySell(ctx, price, order.qty, source, order.id)) {
      this.finish(order, ctx.account, 'filled', useSl ? '止损触发' : (tpTrailing ? '回落卖出触发' : '止盈触发'));
    } else {
      this.finish(order, ctx.account, 'rejected', '触发但可卖持仓不足');
    }
  }

  /**
   * 04 反弹买入（dip_buy）
   * 与「回落卖出」镜像：股价跌到监控价后开始监控并记录最低价，
   * 从最低点累计反弹达设定幅度时买入；重复单成交后重置监控，等下次跌回监控价。
   */
  private runDipBuy(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交次数');
      return;
    }
    const p = order.params || {};
    const monitorPrice = Number(order.targetPrice);
    const bouncePct = Number(p.bouncePct);
    const priceMode = p.priceMode === 'close' ? 'close' : 'trigger';

    // 旧版「目标价/回撤」参数没有 monitorPrice/bouncePct，全量替换后直接失效
    if (!(monitorPrice > 0) || !(bouncePct > 0)) {
      this.finish(order, ctx.account, 'rejected', '旧版下跌买入参数已停用，请撤销后重建');
      return;
    }

    const bar = ctx.bar;
    if (!(order.anchorPrice > 0)) {
      // 尚未进入监控：跌破监控价才开始，当日即可记录最低价
      if (bar.low > monitorPrice + 1e-9) {
        order.statusReason = `等待跌到监控价 ¥${monitorPrice}`;
        return;
      }
      order.anchorPrice = roundPrice(bar.low, ctx.code);
    } else if (bar.low < order.anchorPrice) {
      order.anchorPrice = roundPrice(bar.low, ctx.code);
    }

    // 日线无法分辨盘中先后：先按当日最低价更新跟踪低点，再判断反弹
    const line = roundPrice(order.anchorPrice * (1 + bouncePct / 100), ctx.code);
    const hit = priceMode === 'close' ? bar.close >= line : bar.high >= line;
    if (!hit) {
      order.statusReason = `监控中：最低 ¥${order.anchorPrice}，反弹触发价 ¥${line}`;
      return;
    }

    // 触发价委托：跳空高开时按更优开盘价；收盘价成交按当日收盘价
    const price = priceMode === 'close'
      ? bar.close
      : roundPrice(Math.max(bar.open, line), ctx.code);
    if (this.tryBuy(ctx, price, order.qty, '反弹买入', order.id)) {
      order.fills += 1;
      order.lastFillDate = bar.date;
      if (order.repeatPolicy === 'repeat') {
        // 重置监控，等下次跌回监控价再开启新一轮跟踪
        order.anchorPrice = 0;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交次数');
        }
      } else {
        this.finish(order, ctx.account, 'filled', '反弹触发买入');
      }
      return;
    }
    if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但资金不足');
    else order.statusReason = '资金不足，跳过本日，订单继续有效';
  }

  /**
   * 03 回落卖出（与反弹买入镜像）
   * 涨到监控价后跟踪最高价，从最高点累计回落达设定幅度时卖出；
   * 重复单成交后重置监控，等下次涨回监控价再开启新一轮跟踪。
   */
  private runPullbackSell(order: EngineOrder, ctx: EngineRunContext): void {
    if (order.fills >= order.maxFills) {
      this.finish(order, ctx.account, 'completed', '达到最大成交次数');
      return;
    }
    const p = order.params || {};
    const monitorPrice = Number(order.targetPrice);
    const pullbackPct = Number(p.pullbackPct);
    const priceMode = p.priceMode === 'close' ? 'close' : 'trigger';

    if (!(monitorPrice > 0) || !(pullbackPct > 0)) {
      this.finish(order, ctx.account, 'rejected', '回落卖出参数缺失或非法');
      return;
    }

    const bar = ctx.bar;
    if (!(order.anchorPrice > 0)) {
      // 尚未进入监控：涨到监控价才开始，当日即可记录最高价
      if (bar.high < monitorPrice - 1e-9) {
        order.statusReason = `等待涨到监控价 ¥${monitorPrice}`;
        return;
      }
      order.anchorPrice = roundPrice(bar.high, ctx.code);
    } else if (bar.high > order.anchorPrice) {
      order.anchorPrice = roundPrice(bar.high, ctx.code);
    }

    // 日线无法分辨盘中先后：先按当日最高价更新跟踪高点，再判断回落
    const line = roundPrice(order.anchorPrice * (1 - pullbackPct / 100), ctx.code);
    const hit = priceMode === 'close' ? bar.close <= line : bar.low <= line;
    if (!hit) {
      order.statusReason = `监控中：最高 ¥${order.anchorPrice}，回落触发价 ¥${line}`;
      return;
    }

    // 触发价委托：跳空低开时按更优开盘价；收盘价成交按当日收盘价
    const price = priceMode === 'close'
      ? bar.close
      : roundPrice(Math.min(bar.open, line), ctx.code);
    const qty = Math.min(order.qty, this.maxSellable(ctx.account) + order.reservedQty);
    this.release(ctx.account, order);
    if (qty > 0 && this.trySell(ctx, price, qty, '回落卖出', order.id)) {
      order.fills += 1;
      order.lastFillDate = bar.date;
      if (order.repeatPolicy === 'repeat') {
        // 重置监控，等下次涨回监控价再开启新一轮跟踪
        order.anchorPrice = 0;
        this.markWorking(order);
        if (order.fills >= order.maxFills) {
          this.finish(order, ctx.account, 'completed', '达到最大成交次数');
        }
      } else {
        this.finish(order, ctx.account, 'filled', '回落触发卖出');
      }
      return;
    }
    if (order.repeatPolicy === 'once') this.finish(order, ctx.account, 'rejected', '触发但可卖持仓不足');
    else order.statusReason = '可卖不足，跳过本日，订单继续有效';
  }

  /** 05 上涨卖出：只有单边目标，不设止损 */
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
