/**
 * 股感训练撮合引擎回归校验（可重复运行，断言即失败退出）
 *
 * 为什么必须调用真实引擎：规则细节（同日冲突、重复武装、触发线动态重算）很容易在复制示例时走样，
 * 脚本若自己写一份公式就失去对账意义，因此直接 import trainingEngine.service.ts。
 *
 * 覆盖方案 §11 的四种触发与生命周期：
 *   G1 网格买入：跳空时按 min(open, 买线) 成交，锚点停在网格触发价
 *   G2 网格同日双触及：固定先买后卖
 *   G3 网格倍数委托：跨 n 格按 n 倍委托量
 *   G4 网格价格区间：越界侧休眠
 *   G5 网格按日涨跌幅：锚点取昨收
 *   G6 网格按价格差：买线 = 锚点 − 格距
 *   G7 网格买卖分离：股价每涨/每跌步长与买卖数量独立
 *   G8 网格委托价方式：收盘价委托按 close 成交
 *   T1 止盈止损同日双触发：先止损，按 min(open, 止损价) 成交
 *   T2 止盈止损自定义委托价
 *   T3 止盈回落卖出：未配置独立回落幅度时回退止盈涨幅
 *   T3b 止盈回落卖出：配置独立回落幅度后按该幅度跟踪最高价
 *   P1 回落卖出：未达监控价只等待
 *   P2 回落卖出：跟踪最高价，回落达幅度按 min(open, 回落线) 成交
 *   P3 回落卖出：收盘价口径与重复单重置
 *   D1 下跌买入（反弹买入）：未跌破监控价不监控
 *   D2 下跌买入：跌破监控价后跟踪最低价，反弹达幅度按 max(open, 触发价) 成交
 *   D3 下跌买入：收盘价口径按 close 成交
 *   D4 下跌买入：重复单成交后重置监控，可再次触发
 *   D5 下跌买入：旧版目标价/回撤参数失效
 *   R1 上涨卖出：最高价触及，按 max(open, 目标价) 成交
 *   L1 预留持仓：创建后 maxSellable 下降，释放后恢复
 *   G9 网格资金不足：暂停买入并记录原因/时间，卖出仍正常成交
 *   G10 网格买入暂停后不再重复尝试买入
 *   G11 非网格条件单即使传入重复策略也只成交一次后结束
 *
 * 运行：npm run test:training
 */
import { strict as assert } from 'node:assert';
import { trainingEngine } from '../src/services/trainingEngine.service.js';
import type {
  EngineOrder,
  EngineRecorder,
  EngineTradeRecord,
  TrainingAccount,
  TrainingBar,
} from '../src/types/training.js';

let passed = 0;

function check(label: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`✔ ${label}`);
}

function createAccount(overrides: Partial<TrainingAccount> = {}): TrainingAccount {
  return {
    cash: 100000,
    position: 0,
    availablePosition: 0,
    reservedPosition: 0,
    avgCost: 0,
    realizedPnl: 0,
    ...overrides,
  };
}

function createBar(overrides: Partial<TrainingBar>): TrainingBar {
  return {
    date: '2025-01-02',
    open: 10,
    high: 10,
    low: 10,
    close: 10,
    volume: 100000,
    prevClose: 10,
    ...overrides,
  };
}

function createOrder(overrides: Partial<EngineOrder>): EngineOrder {
  return {
    id: 1,
    mode: 'grid',
    side: 'buy',
    qtyMode: 'fixed',
    qty: 100,
    params: {},
    fillPriceRule: '',
    repeatPolicy: 'once',
    maxFills: 1,
    dailyFillLimit: 1,
    sameBarPolicy: 'skip',
    reservedQty: 0,
    validDays: 0,
    remainingDays: 0,
    status: 'pending',
    statusReason: '',
    fills: 0,
    lastFillDate: null,
    armed: true,
    buyPaused: false,
    buyPausedAt: null,
    buyPausedReason: '',
    buyResumedAt: null,
    anchorPrice: 0,
    tpPrice: 0,
    slPrice: 0,
    targetPrice: 0,
    createdIndex: 0,
    createdDate: '2025-01-02',
    createdSeq: 1,
    ...overrides,
  };
}

/** 执行一天并收集成交 */
function runDay(
  order: EngineOrder,
  bar: TrainingBar,
  account: TrainingAccount,
  index = 1,
): { trades: EngineTradeRecord[]; fills: number } {
  const trades: EngineTradeRecord[] = [];
  let fills = 0;
  const recorder: EngineRecorder = {
    onTrade: (trade) => trades.push(trade),
    onFill: () => {
      fills += 1;
    },
  };
  trainingEngine.runOrder(order, { bar, index, code: '600000', account, recorder });
  return { trades, fills };
}

/* ---------------- G1 网格买入 ---------------- */
check('G1 网格：跳空买入按 min(open, 买线) 成交，锚点停在网格触发价', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'pct', stepValue: 3, lower: 8, upper: 12, multipleOrder: false },
  });
  const bar = createBar({ open: 9.4, high: 10.1, low: 9.3, close: 9.6 });
  const { trades, fills } = runDay(order, bar, account);

  assert.equal(trades.length, 1, '应产生 1 笔买入');
  assert.equal(trades[0].side, 'buy');
  assert.equal(trades[0].price, 9.4, '买线 = 10×(1-3%) = 9.7，跳空 open 9.4 更优，按 9.4 成交');
  assert.equal(trades[0].qty, 100, '未开启倍数委托时只买 1 格');
  assert.equal(fills, 1, '应写 1 条成交明细');
  assert.equal(account.position, 100);
  assert.equal(order.fills, 1);
  assert.equal(order.anchorPrice, 9.7, '锚点应移动到网格触发价 9.7，而不是成交价 9.4');
  assert.equal(order.status, 'working');
});

/* ---------------- G2 网格同日双触及 ---------------- */
check('G2 网格：同日买卖线都触及，固定先买后卖', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'pct', stepValue: 3, lower: 8, upper: 12, multipleOrder: false },
  });
  const bar = createBar({ open: 10, high: 10.5, low: 9.5, close: 10 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1, '固定先买后卖，当日只成交买入');
  assert.equal(trades[0].side, 'buy');
  assert.equal(trades[0].price, 9.7, '买线 9.7 触发买入');
  assert.equal(account.position, 100);
  assert.equal(order.fills, 1);
});

/* ---------------- G3 网格倍数委托 ---------------- */
check('G3 网格：倍托开启时跨 3 格按 3 倍股数成交，锚点落到最后一格', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'price', stepValue: 0.5, lower: 8, upper: 12, multipleOrder: true },
  });
  const bar = createBar({ open: 9, high: 9.2, low: 8.4, close: 8.6 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].qty, 300, '跨 3 格（9.5/9.0/8.5）按 3×100 股委托');
  assert.equal(trades[0].price, 9, '成交价取 min(open 9, 买线 9.5) = 9');
  assert.equal(order.anchorPrice, 8.5, '锚点移动到第 3 格 8.5');
  assert.equal(account.position, 300);
});

/* ---------------- G4 网格价格区间休眠 ---------------- */
check('G4 网格：下一买价低于下边界时买入休眠，卖出仍可触发', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 9.5 });
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 9,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'price', stepValue: 0.5, lower: 9, upper: 12, multipleOrder: false },
  });
  const bar = createBar({ open: 9, high: 9.6, low: 8.0, close: 9.4 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].side, 'sell', '买线 8.5 低于下边界 9，只允许卖出');
  assert.equal(trades[0].price, 9.5, '卖线 = 9+0.5 = 9.5');
  assert.equal(account.position, 0);
});

/* ---------------- G5 网格按日涨跌幅 ---------------- */
check('G5 网格：按日涨跌幅时锚点取昨收，忽略创建时的基准价', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 99,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'dayPct', stepValue: 3, lower: 8, upper: 12, multipleOrder: false },
  });
  const bar = createBar({ open: 10, high: 10.1, low: 9.6, close: 9.8, prevClose: 10 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1, '锚点应为昨收 10，买线 9.7 被触及');
  assert.equal(trades[0].price, 9.7);
  assert.equal(order.anchorPrice, 9.7);
});

/* ---------------- G6 网格按价格差 ---------------- */
check('G6 网格：按价格差时买线 = 锚点 − 格距', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: { stepType: 'price', stepValue: 0.5, lower: 8, upper: 12, multipleOrder: false },
  });
  const bar = createBar({ open: 10, high: 10.05, low: 9.5, close: 9.6 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].price, 9.5, '买线 = 10−0.5 = 9.5');
  assert.equal(order.anchorPrice, 9.5);
});

/* ---------------- T1 止盈止损同日双触发 ---------------- */
check('T1 止盈止损：同日双触发先止损，按 min(open, 止损价) 成交', () => {
  const account = createAccount({
    cash: 50000,
    position: 200,
    availablePosition: 200,
    avgCost: 10,
  });
  const order = createOrder({
    mode: 'tp_sl',
    side: 'sell',
    qty: 200,
    tpPrice: 11,
    slPrice: 9.3,
  });
  const bar = createBar({ open: 9.5, high: 11.2, low: 9.1, close: 10.5 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].side, 'sell');
  assert.equal(trades[0].price, 9.3, '先止损：min(open 9.5, 止损价 9.3) = 9.3');
  assert.equal(account.position, 0);
  assert.equal(order.status, 'filled');
});

/* ---------------- D1-D5 下跌买入（反弹买入） ---------------- */
check('D1 反弹买入：未跌破监控价时只等待，不记录最低价', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    targetPrice: 9.5,
    params: { bouncePct: 3, priceMode: 'trigger' },
  });

  const day = runDay(order, createBar({ open: 9.7, high: 9.9, low: 9.6, close: 9.8 }), account);
  assert.equal(day.trades.length, 0, '未跌破监控价不应成交');
  assert.equal(order.anchorPrice, 0, '未进入监控时不应记录最低价');
  assert.match(order.statusReason, /等待跌到监控价/);
});

check('D2 反弹买入：跟踪最低价，反弹达幅度按 max(open, 触发价) 成交', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    targetPrice: 9.5,
    params: { bouncePct: 3, priceMode: 'trigger' },
  });

  // 跌破监控价但反弹不足：只更新最低价
  const first = runDay(order, createBar({ open: 9.6, high: 9.65, low: 9.4, close: 9.45 }), account, 1);
  assert.equal(first.trades.length, 0, '反弹未达 3% 不应成交');
  assert.equal(order.anchorPrice, 9.4, '应记录监控期最低价');
  assert.match(order.statusReason, /监控中：最低 ¥9\.4，反弹触发价 ¥9\.68/);

  // 最低价未刷新，最高价触及 9.4×1.03=9.68
  const second = runDay(order, createBar({ open: 9.5, high: 9.9, low: 9.45, close: 9.85 }), account, 2);
  assert.equal(second.trades.length, 1, '反弹达幅度应成交');
  assert.equal(second.trades[0].price, 9.68, '触发价高于开盘价时按触发价成交');
  assert.equal(second.trades[0].source, '反弹买入');
  assert.equal(order.status, 'filled');
});

check('D3 反弹买入：收盘价口径按 close 成交', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    targetPrice: 9.5,
    params: { bouncePct: 3, priceMode: 'close' },
  });

  const first = runDay(order, createBar({ open: 9.6, high: 9.65, low: 9.4, close: 9.5 }), account, 1);
  assert.equal(first.trades.length, 0, '收盘价未达触发价不应成交');

  const second = runDay(order, createBar({ open: 9.5, high: 9.9, low: 9.5, close: 9.8 }), account, 2);
  assert.equal(second.trades.length, 1, '收盘价达到触发价应成交');
  assert.equal(second.trades[0].price, 9.8, '收盘价口径按 close 成交');
});

check('D4 反弹买入：即使传入重复策略也只成交一次后结束', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    repeatPolicy: 'repeat',
    maxFills: 2,
    targetPrice: 9.5,
    params: { bouncePct: 3, priceMode: 'trigger' },
  });

  const first = runDay(order, createBar({ open: 9.5, high: 9.9, low: 9.4, close: 9.85 }), account, 1);
  assert.equal(first.trades.length, 1, '第一次反弹应成交');
  assert.equal(order.status, 'filled', '非网格单次执行，成交一次后结束');
  assert.equal(order.repeatPolicy, 'once', '运行时强制收敛为单次执行');
  assert.equal(order.maxFills, 1);

  // 规则：已结束的订单不再触发
  const second = runDay(order, createBar({ open: 9.6, high: 9.7, low: 9.3, close: 9.6 }), account, 2);
  assert.equal(second.trades.length, 0, '单次执行结束后不再成交');
  assert.equal(order.fills, 1);
});

check('D5 反弹买入：旧版目标价/回撤参数直接失效', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    targetPrice: 9.5,
    params: { dipType: 'price', basis: 'close' },
  });

  const day = runDay(order, createBar({ open: 9.4, high: 9.5, low: 9.2, close: 9.3 }), account);
  assert.equal(day.trades.length, 0);
  assert.equal(order.status, 'rejected');
  assert.match(order.statusReason, /旧版下跌买入参数已停用/);
});

/* ---------------- R1 上涨卖出 ---------------- */
check('R1 上涨卖出：最高价触及，按 max(open, 目标价) 成交', () => {
  const account = createAccount({
    cash: 50000,
    position: 100,
    availablePosition: 100,
    avgCost: 9,
  });
  const order = createOrder({
    mode: 'rise_sell',
    side: 'sell',
    qty: 100,
    targetPrice: 11,
    params: { riseType: 'price', basis: 'high' },
  });
  const bar = createBar({ open: 10.8, high: 11.1, low: 10.7, close: 11 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].price, 11, 'max(open 10.8, 目标价 11) = 11');
  assert.equal(account.position, 0);
});

/* ---------------- L1 预留持仓 ---------------- */
check('L1 预留持仓：创建后 maxSellable 下降，释放后恢复', () => {
  const account = createAccount({ position: 300, availablePosition: 300, avgCost: 10 });
  const order = createOrder({ mode: 'tp_sl', side: 'sell', qty: 200 });

  assert.equal(trainingEngine.maxSellable(account), 300);
  assert.equal(trainingEngine.reserve(account, order, 200), true);
  assert.equal(trainingEngine.maxSellable(account), 100, '预留 200 股后可卖只剩 100');
  assert.equal(account.reservedPosition, 200);

  trainingEngine.release(account, order);
  assert.equal(trainingEngine.maxSellable(account), 300, '释放后完全恢复');
  assert.equal(order.reservedQty, 0);
});

/* ---------------- G7 网格买卖分离步长/数量 ---------------- */
check('G7 网格：股价每涨/每跌使用不同步长，卖出数量独立于买入数量', () => {
  const account = createAccount({ position: 200, availablePosition: 200, avgCost: 9.5 });
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: {
      stepType: 'pct',
      riseStepValue: 5,
      fallStepValue: 2,
      lower: 8,
      upper: 12,
      multipleOrder: false,
      buyQty: 100,
      sellQty: 200,
    },
  });

  // 跌 2% 到 9.8 触发买入，数量取 buyQty=100
  const buyDay = runDay(order, createBar({ open: 9.6, high: 10.1, low: 9.5, close: 9.7 }), account, 1);
  assert.equal(buyDay.trades.length, 1);
  assert.equal(buyDay.trades[0].side, 'buy');
  assert.equal(buyDay.trades[0].qty, 100, '买入数量取 buyQty');
  assert.equal(order.anchorPrice, 9.8, '锚点移到买入网格触发价 9.8');

  // 从 9.8 涨 5% 到 10.29 触发卖出，数量取 sellQty=200
  const sellDay = runDay(order, createBar({ open: 10, high: 10.4, low: 10, close: 10.3 }), account, 2);
  assert.equal(sellDay.trades.length, 1);
  assert.equal(sellDay.trades[0].side, 'sell');
  assert.equal(sellDay.trades[0].qty, 200, '卖出数量取 sellQty');
  assert.equal(sellDay.trades[0].price, 10.29, '卖线 = 9.8×(1+5%)');
});

/* ---------------- G8 网格收盘价委托 ---------------- */
check('G8 网格：买入委托价方式为收盘价时按 close 成交', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: {
      stepType: 'price',
      riseStepValue: 1,
      fallStepValue: 1,
      lower: 5,
      upper: 20,
      buyPriceType: 'close',
      buyQty: 100,
      sellQty: 100,
    },
  });
  const { trades } = runDay(order, createBar({ open: 9, high: 9.5, low: 8.8, close: 9.2 }), account);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].price, 9.2, '收盘价委托应按 close 9.2，而不是更优开盘价 9');
});

/* ---------------- T2 止盈止损自定义委托价 ---------------- */
check('T2 止盈止损：自定义委托价按 max(open, 止盈委托价) 成交', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'tp_sl',
    side: 'sell',
    qty: 100,
    tpPrice: 22,
    slPrice: 19,
    params: { tpMode: 'price', tpPct: 10, slMode: 'pct', slPct: 5, orderPriceType: 'custom', tpOrderPrice: 22.5, slOrderPrice: 19.5 },
  });
  const { trades } = runDay(order, createBar({ open: 21, high: 22.5, low: 20, close: 22 }), account);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].price, 22.5, '自定义止盈委托价高于开盘价时按 22.5 成交');
  assert.equal(order.status, 'filled');
});

/* ---------------- T3 止盈回落卖出（旧单无独立回落幅度） ---------------- */
check('T3 止盈止损：未配置回落幅度时回退止盈涨幅，先跟踪最高价再卖出', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'tp_sl',
    side: 'sell',
    qty: 100,
    tpPrice: 11,
    slPrice: 9,
    params: { tpPct: 5, slPct: 10, tpTrailing: true },
  });

  const activate = runDay(order, createBar({ open: 10.8, high: 11.2, low: 10.5, close: 11 }), account, 1);
  assert.equal(activate.trades.length, 0, '启动当日只记录最高价，不卖出');
  assert.equal(order.anchorPrice, 11.2, '跟踪高点为 11.2');

  const sell = runDay(order, createBar({ open: 11.5, high: 11.8, low: 11.0, close: 11.2 }), account, 2);
  assert.equal(sell.trades.length, 1, '回落 5% 触发卖出');
  assert.equal(sell.trades[0].price, 11.21, '回落线 = 11.8×(1−5%) = 11.21，开盘 11.5 更差按回落线成交');
  assert.equal(order.status, 'filled');
});

/* ---------------- T3b 止盈回落卖出（独立回落幅度） ---------------- */
check('T3b 止盈止损：回落幅度独立于止盈涨幅，达到止盈线后按回落幅度触发', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'tp_sl',
    side: 'sell',
    qty: 100,
    tpPrice: 11,
    slPrice: 9,
    params: { tpPct: 5, tpTrailingPct: 2, slPct: 10, tpTrailing: true },
  });

  const activate = runDay(order, createBar({ open: 10.8, high: 11.2, low: 10.5, close: 11 }), account, 1);
  assert.equal(activate.trades.length, 0, '到线当日只启动跟踪，不卖出');
  assert.equal(order.anchorPrice, 11.2, '跟踪高点为 11.2');

  // 回落 2% 的线为 11.8×0.98 = 11.56；按止盈涨幅 5%（11.21）本日不会触发
  const sell = runDay(order, createBar({ open: 11.5, high: 11.8, low: 11.4, close: 11.6 }), account, 2);
  assert.equal(sell.trades.length, 1, '回落 2% 触发卖出');
  assert.equal(sell.trades[0].price, 11.5, '回落线 11.56 优于开盘 11.5，按开盘价成交');
  assert.equal(sell.trades[0].source, '止盈止损-回落卖出');
  assert.equal(order.status, 'filled');
});

/* ---------------- P1 回落卖出等待监控价 ---------------- */
check('P1 回落卖出：最高价未达监控价时只等待，不记录最高价', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'pullback_sell',
    side: 'sell',
    qty: 100,
    targetPrice: 10.5,
    params: { pullbackPct: 3, priceMode: 'trigger' },
  });
  const day = runDay(order, createBar({ open: 10.2, high: 10.4, low: 10.1, close: 10.3 }), account);
  assert.equal(day.trades.length, 0, '未涨到监控价不应成交');
  assert.equal(order.anchorPrice, 0, '未进入监控时不应记录最高价');
  assert.match(order.statusReason, /等待涨到监控价/);
});

/* ---------------- P2 回落卖出跟踪最高价 ---------------- */
check('P2 回落卖出：跟踪最高价，回落达幅度按 min(open, 回落线) 成交', () => {
  const account = createAccount({ position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'pullback_sell',
    side: 'sell',
    qty: 100,
    targetPrice: 10.5,
    params: { pullbackPct: 3, priceMode: 'trigger' },
  });

  const monitor = runDay(order, createBar({ open: 10.6, high: 10.8, low: 10.7, close: 10.75 }), account, 1);
  assert.equal(monitor.trades.length, 0, '回落未达 3% 不应成交');
  assert.equal(order.anchorPrice, 10.8, '记录监控期最高价');

  const sell = runDay(order, createBar({ open: 10.6, high: 10.9, low: 10.45, close: 10.5 }), account, 2);
  assert.equal(sell.trades.length, 1, '回落达幅度应成交');
  assert.equal(sell.trades[0].price, 10.57, '回落线 = 10.9×(1−3%) = 10.57，开盘 10.6 更差按回落线成交');
  assert.equal(sell.trades[0].source, '回落卖出');
  assert.equal(order.status, 'filled');
});

/* ---------------- P3 回落卖出收盘价与单次执行 ---------------- */
check('P3 回落卖出：收盘价口径按 close 成交，单次执行后结束', () => {
  const account = createAccount({ position: 200, availablePosition: 200, avgCost: 10 });
  const order = createOrder({
    mode: 'pullback_sell',
    side: 'sell',
    qty: 100,
    targetPrice: 10.5,
    repeatPolicy: 'repeat',
    maxFills: 2,
    params: { pullbackPct: 3, priceMode: 'close' },
  });
  const day = runDay(order, createBar({ open: 10.6, high: 10.8, low: 10.5, close: 10.4 }), account, 1);
  assert.equal(day.trades.length, 1);
  assert.equal(day.trades[0].price, 10.4, '收盘价口径按 close 10.4 成交');
  assert.equal(order.fills, 1);
  assert.equal(order.status, 'filled', '非网格单次执行，成交一次后结束');
  assert.equal(order.anchorPrice, 10.8, '单次执行不再重置监控最高价');
});

/* ---------------- G9-G11 条件单执行规则 ---------------- */
check('G9 网格资金不足：暂停买入并记录原因/时间，卖出仍正常成交', () => {
  // 现金只够卖不触发，买入 100 股必失败；持仓足够卖出
  const account = createAccount({ cash: 100, position: 200, availablePosition: 200, avgCost: 9.5 });
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    params: {
      stepType: 'pct',
      riseStepValue: 5,
      fallStepValue: 5,
      lower: 8,
      upper: 12,
      multipleOrder: false,
      buyQty: 100,
      sellQty: 100,
    },
  });

  // 同日先买后卖：买入触发但资金不足 → 暂停买入
  const buyDay = runDay(
    order,
    createBar({ date: '2025-01-03', open: 9.6, high: 10.6, low: 9.4, close: 10.5 }),
    account,
    1,
  );
  assert.equal(buyDay.trades.length, 0, '资金不足不应产生买入成交');
  assert.equal(order.buyPaused, true, '应标记买入暂停');
  assert.equal(order.buyPausedAt, '2025-01-03', '记录暂停时间节点');
  assert.match(order.buyPausedReason, /可用资金不足/);
  assert.equal(order.status, 'working');
  assert.match(order.statusReason, /卖出不受影响/);

  // 下一交易日触发卖出：买入暂停不影响卖出
  const sellDay = runDay(
    order,
    createBar({ date: '2025-01-04', open: 10.6, high: 10.7, low: 10.2, close: 10.6 }),
    account,
    2,
  );
  assert.equal(sellDay.trades.length, 1, '买入暂停后卖出仍应成交');
  assert.equal(sellDay.trades[0].side, 'sell');
  assert.equal(sellDay.trades[0].price, 10.6, '跳空高开按开盘价成交');
  assert.equal(order.buyPaused, true, '卖出成交不解除买入暂停');
  assert.equal(order.fills, 1);
});

check('G10 网格买入暂停后不再重复尝试买入', () => {
  const account = createAccount({ cash: 100, position: 100, availablePosition: 100, avgCost: 10 });
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 0,
    repeatPolicy: 'repeat',
    buyPaused: true,
    buyPausedAt: '2025-01-02',
    buyPausedReason: '可用资金不足：本格买入需约 ¥955，当前可用 ¥100',
    params: {
      stepType: 'pct',
      riseStepValue: 5,
      fallStepValue: 5,
      lower: 8,
      upper: 12,
      multipleOrder: false,
      buyQty: 100,
      sellQty: 100,
    },
  });

  // 价格继续下跌到买线以下，但暂停后不再买入
  const day = runDay(
    order,
    createBar({ date: '2025-01-03', open: 9.3, high: 9.4, low: 9.2, close: 9.3 }),
    account,
    1,
  );
  assert.equal(day.trades.length, 0, '暂停后不应再尝试买入');
  assert.equal(order.buyPausedAt, '2025-01-02', '不刷新暂停时间节点');
  assert.equal(order.fills, 0);
  assert.match(order.statusReason, /买入暂停中/);
});

check('G11 上涨卖出：即使传入重复策略也只成交一次后结束', () => {
  const account = createAccount({ position: 200, availablePosition: 200, avgCost: 9 });
  const order = createOrder({
    mode: 'rise_sell',
    side: 'sell',
    qty: 100,
    targetPrice: 11,
    repeatPolicy: 'repeat',
    maxFills: 2,
    params: { riseType: 'price', basis: 'high' },
  });

  const first = runDay(order, createBar({ open: 10.8, high: 11.2, low: 10.7, close: 11.1 }), account, 1);
  assert.equal(first.trades.length, 1);
  assert.equal(order.status, 'filled', '非网格单次执行，成交一次后结束');

  const second = runDay(order, createBar({ open: 11.2, high: 11.6, low: 11.1, close: 11.5 }), account, 2);
  assert.equal(second.trades.length, 0, '结束后不再成交');
  assert.equal(order.fills, 1);
});

/* ---------------- 费用口径 ---------------- */
check('F1 费用：佣金最低 5 元，卖出另收 0.05% 印花税', () => {
  assert.equal(trainingEngine.feeOf('buy', 10000), 5, '1 万元买入：佣金按最低 5 元');
  assert.equal(trainingEngine.feeOf('sell', 100000), 80, '10 万元卖出：佣金 30 + 印花税 50');
});

console.log(`\n全部 ${passed} 项通过`);
