/**
 * 股感训练撮合引擎回归校验（可重复运行，断言即失败退出）
 *
 * 为什么必须调用真实引擎：规则细节（同日冲突、重复武装、触发线动态重算）很容易在复制示例时走样，
 * 脚本若自己写一份公式就失去对账意义，因此直接 import trainingEngine.service.ts。
 *
 * 覆盖方案 §11 的六种触发与生命周期：
 *   G1 网格买入：最低价触及买线，按 min(open, 买线) 成交
 *   G2 网格同日双触及：默认 skip，不成交
 *   T1 止盈止损同日双触发：先止损，按 min(open, 止损价) 成交
 *   D1 下跌买入：收盘确认口径 + 重复武装
 *   R1 上涨卖出：最高价触及，按 max(open, 目标价) 成交
 *   M1 时间条件单：经过 1 个交易日，按收盘价卖出全部可卖
 *   C1 日涨跌幅：触发线按昨收动态重算
 *   L1 预留持仓：创建后 maxSellable 下降，释放后恢复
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
check('G1 网格：最低价触及买线，按 min(open, 买线) 成交', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 6,
    repeatPolicy: 'repeat',
    params: { stepPct: 3, lower: 8, upper: 12 },
  });
  const bar = createBar({ open: 10, high: 10.1, low: 9.6, close: 9.8 });
  const { trades, fills } = runDay(order, bar, account);

  assert.equal(trades.length, 1, '应产生 1 笔买入');
  assert.equal(trades[0].side, 'buy');
  assert.equal(trades[0].price, 9.7, '买线 = 10×(1-3%) = 9.7，open 10 高于买线，取 9.7');
  assert.equal(fills, 1, '应写 1 条成交明细');
  assert.equal(account.position, 100);
  assert.equal(order.fills, 1);
  assert.equal(order.anchorPrice, 9.7, '成交后锚点移动到成交价');
  assert.equal(order.status, 'working');
});

/* ---------------- G2 网格同日双触及 ---------------- */
check('G2 网格：同日买卖线都触及，默认保守跳过', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'grid',
    side: 'both',
    qty: 100,
    anchorPrice: 10,
    maxFills: 6,
    repeatPolicy: 'repeat',
    sameBarPolicy: 'skip',
    params: { stepPct: 3, lower: 8, upper: 12 },
  });
  const bar = createBar({ open: 10, high: 10.5, low: 9.5, close: 10 });
  const { trades } = runDay(order, bar, account);

  assert.equal(trades.length, 0, 'skip 策略下不应成交');
  assert.equal(account.position, 0);
  assert.equal(order.fills, 0);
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

/* ---------------- D1 下跌买入 + 重复武装 ---------------- */
check('D1 下跌买入：收盘确认成交，需重新武装才会再买', () => {
  const account = createAccount();
  const order = createOrder({
    mode: 'dip_buy',
    side: 'buy',
    qty: 100,
    repeatPolicy: 'repeat',
    maxFills: 3,
    targetPrice: 9.5,
    params: { dipType: 'price', basis: 'close' },
  });

  const first = runDay(order, createBar({ open: 9.8, high: 9.9, low: 9.3, close: 9.4 }), account, 1);
  assert.equal(first.trades.length, 1);
  assert.equal(first.trades[0].price, 9.4, '收盘确认按 close 成交');
  assert.equal(order.armed, false, '重复单成交后应取消武装');

  // 未重新站上触发价，继续下跌不再触发
  const second = runDay(order, createBar({ open: 9.3, high: 9.4, low: 9.0, close: 9.2 }), account, 2);
  assert.equal(second.trades.length, 0, '未重新武装前不应再次成交');

  // 收盘重新站上触发价 → 重新武装
  const third = runDay(order, createBar({ open: 9.3, high: 9.7, low: 9.2, close: 9.6 }), account, 3);
  assert.equal(third.trades.length, 0, '重新武装当天不成交');
  assert.equal(order.armed, true);

  const fourth = runDay(order, createBar({ open: 9.4, high: 9.5, low: 9.1, close: 9.3 }), account, 4);
  assert.equal(fourth.trades.length, 1, '重新武装后再次触发');
  assert.equal(order.fills, 2);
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

/* ---------------- M1 时间条件单 ---------------- */
check('M1 时间条件单：经过 1 个交易日，按收盘价卖出全部可卖', () => {
  const account = createAccount({
    cash: 50000,
    position: 350,
    availablePosition: 350,
    avgCost: 10,
  });
  const order = createOrder({
    mode: 'time',
    side: 'sell',
    qtyMode: 'all',
    qty: 0,
    createdIndex: 5,
    params: { timeMode: 'after', afterDays: 1, pricePoint: 'close' },
  });

  // 当天（index=5）不检测
  const sameDay = runDay(order, createBar({ date: '2025-01-09', close: 10.6 }), account, 5);
  assert.equal(sameDay.trades.length, 0);

  const nextDay = runDay(order, createBar({ date: '2025-01-10', close: 10.6 }), account, 6);
  assert.equal(nextDay.trades.length, 1);
  assert.equal(nextDay.trades[0].price, 10.6);
  assert.equal(nextDay.trades[0].qty, 300, '350 股向下取整到 300 股');
  assert.equal(order.status, 'filled');
});

/* ---------------- C1 日涨跌幅动态触发线 ---------------- */
check('C1 日涨跌幅：触发线按昨收重算，静态阈值第二天不应误触', () => {
  const account = createAccount({
    cash: 50000,
    position: 100,
    availablePosition: 100,
    avgCost: 9,
  });
  const order = createOrder({
    mode: 'daily_change',
    side: 'sell',
    qty: 100,
    params: { type: 'rise', threshold: 5, basis: 'high' },
  });

  // 昨收 10 → 触发线 10.5，最高 10.6 触发
  const day1 = runDay(order, createBar({ prevClose: 10, high: 10.6, open: 10.2, low: 10.1, close: 10.4 }), account, 1);
  assert.equal(day1.trades.length, 1);
  assert.equal(order.fills, 1);

  // 昨收抬到 10.6 → 触发线 11.13，最高 10.8 不应触发（若用静态 10.5 会误触）
  const order2 = createOrder({
    mode: 'daily_change',
    side: 'buy',
    qty: 100,
    params: { type: 'rise', threshold: 5, basis: 'high' },
  });
  const day2 = runDay(order2, createBar({ prevClose: 10.6, high: 10.8, open: 10.7, low: 10.6, close: 10.7 }), account, 2);
  assert.equal(day2.trades.length, 0, '触发线应随昨收抬到 11.13');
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

/* ---------------- 费用口径 ---------------- */
check('F1 费用：佣金最低 5 元，卖出另收 0.05% 印花税', () => {
  assert.equal(trainingEngine.feeOf('buy', 10000), 5, '1 万元买入：佣金按最低 5 元');
  assert.equal(trainingEngine.feeOf('sell', 100000), 80, '10 万元卖出：佣金 30 + 印花税 50');
});

console.log(`\n全部 ${passed} 项通过`);
