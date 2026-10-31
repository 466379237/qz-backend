/**
 * QA-01 算价回归校验脚本（可重复运行，断言即失败退出）
 *
 * 为什么必须调用真实内核：如果脚本自己复制一份公式，改内核时脚本仍会"通过"，
 * 失去对账意义。因此这里直接 import doT.provider.ts。
 *
 * 覆盖 6 个固定用例（数值与方案 5.4 / 拆解文档 7.1 完全一致）：
 *   C1 反T 最低佣金段 1000 股 @10.00
 *   C2 反T 比例佣金段 5000 股 @10.00
 *   C3 正T 最低佣金段 1000 股 @10.00
 *   C4 正T 比例佣金段 + 向上取整边界 5000 股 @10.00（精确 10.0102 必须输出 10.02）
 *   C5 反T 结算（回买 9.90 → 净收益 84.80、摊薄 0.0283）
 *   C6 正T 结算（回卖 10.02 → 净收益 4.79、摊薄 0.0016）
 *
 * 运行：npm run test:dot（等价于 npx tsx scripts/do-t-calc-check.ts）
 */
import { strict as assert } from 'node:assert';
import { DOT_FEE_DEFAULTS } from '../src/constants/doTParams.js';
import {
  calcOpenLeg,
  calcSettlement,
  solveBreakevenClosePrice,
  solveTargetClosePrice,
} from '../src/modules/data-analysis/providers/business/doT.provider.js';

const params = DOT_FEE_DEFAULTS;
let passed = 0;

/** 逐项断言并计数（失败时 assert 会抛出并中断，退出码非 0） */
function check(label: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`✔ ${label}`);
}

/** 浮点近似比较（只用于不带取整的中间值，如闭式解原值） */
function assertClose(actual: number, expected: number, tolerance: number, message: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}：期望 ${expected}（容差 ${tolerance}），实际 ${actual}`,
  );
}

console.log('=== 日内做T 算价回归（P0 固定用例） ===');

// ---------------- C1 反T 最低佣金段 ----------------
check('C1 反T 1000 股 @10.00：费用 10.10 → 不亏 9.98 / 目标 9.93', () => {
  const open = calcOpenLeg({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
  });
  assert.equal(open.fee.commission, 5, 'C1 佣金应触底为 5 元');
  assert.equal(open.fee.stamp, 5, 'C1 印花税 10000×0.0005 = 5');
  assert.equal(open.fee.transfer, 0.1, 'C1 过户费 10000×0.00001 = 0.10');
  assert.equal(open.fee.total, 10.1, 'C1 卖出费用合计 10.10');
  assert.equal(open.openCash, 9989.9, 'C1 卖出净额 9989.90');

  const breakeven = solveBreakevenClosePrice({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
  });
  assert.equal(breakeven.price, 9.98, 'C1 不亏回买价向下取整 9.98（9.9848）');
  assert.ok(breakeven.margin >= 0, `C1 回代必须不亏，实际余量 ${breakeven.margin}`);
  assert.equal(breakeven.margin, 4.8, 'C1 按 9.98 回买净赚 4.80');

  const target = solveTargetClosePrice({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
    targetMode: 'RATE', targetRate: 0.005,
  });
  assert.equal(target.targetAmount, 50, 'C1 目标金额 = 10000×0.5% = 50');
  assert.equal(target.price, 9.93, 'C1 目标回买价 9.93（9.9349）');
  assert.ok(target.autoRaised === false, 'C1 目标 50 高于双边费用，不应抬升');
  // 按 9.93 回买：支出 9930+5.10 = 9935.10，相对卖出净额 9989.90 净赚 54.80（目标 50 + 余量 4.80）
  assert.equal(target.margin, 4.8, 'C1 按 9.93 回买净赚 54.80（目标 50 + 余量 4.80）');
});

// ---------------- C2 反T 比例佣金段 ----------------
check('C2 反T 5000 股 @10.00：费用 38.00 → 不亏 9.98 / 目标 9.93', () => {
  const open = calcOpenLeg({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 5000, securityType: 'STOCK', params,
  });
  assert.equal(open.fee.commission, 12.5, 'C2 佣金走比例段 50000×0.00025 = 12.50');
  assert.equal(open.fee.total, 38, 'C2 费用合计 38.00');
  assert.equal(open.openCash, 49962, 'C2 卖出净额 49962.00');

  const breakeven = solveBreakevenClosePrice({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 5000, securityType: 'STOCK', params,
  });
  assert.equal(breakeven.price, 9.98, 'C2 不亏回买价 9.98');

  const target = solveTargetClosePrice({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 5000, securityType: 'STOCK', params,
    targetMode: 'RATE', targetRate: 0.005,
  });
  assert.equal(target.price, 9.93, 'C2 目标回买价 9.93');
});

// ---------------- C3 正T 最低佣金段 ----------------
check('C3 正T 1000 股 @10.00：成本 10005.10 → 不亏 10.02 / 目标 10.07', () => {
  const open = calcOpenLeg({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
  });
  assert.equal(open.fee.commission, 5, 'C3 买入佣金触底 5 元');
  assert.equal(open.fee.stamp, 0, 'C3 买入侧无印花税');
  assert.equal(open.fee.transfer, 0.1, 'C3 买入过户费 0.10');
  assert.equal(open.fee.total, 5.1, 'C3 买入费用 5.10');
  assert.equal(open.openCash, -10005.1, 'C3 买入成本现金流 -10005.10');

  const breakeven = solveBreakevenClosePrice({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
  });
  assert.equal(breakeven.price, 10.02, 'C3 不亏回卖价向上取整 10.02（10.0152）');
  assert.ok(breakeven.margin >= 0, `C3 回代必须不亏，实际余量 ${breakeven.margin}`);
  assert.equal(breakeven.margin, 4.79, 'C3 按 10.02 回卖净赚 4.79');

  const target = solveTargetClosePrice({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
    targetMode: 'RATE', targetRate: 0.005,
  });
  assert.equal(target.price, 10.07, 'C3 目标回卖价 10.07（10.0652）');
});

// ---------------- C4 正T 比例段 + 向上取整边界 ----------------
check('C4 正T 5000 股 @10.00：精确不亏 10.0102 必须输出 10.02（不得 10.01）', () => {
  const open = calcOpenLeg({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 5000, securityType: 'STOCK', params,
  });
  assert.equal(open.fee.commission, 12.5, 'C4 佣金比例段 12.50');
  assert.equal(open.fee.total, 13, 'C4 买入费用 13.00');
  assert.equal(open.openCash, -50013, 'C4 买入成本 50013.00');

  // 闭式解原值（比例段）：50013 / [5000×(1-0.00025-0.0005-0.00001)] = 50013/4996.20
  const rawClosedForm = 50013 / (5000 * (1 - 0.00025 - 0.0005 - 0.00001));
  assertClose(rawClosedForm, 10.0102, 0.0001, 'C4 闭式解原值应为 10.0102');

  const breakeven = solveBreakevenClosePrice({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 5000, securityType: 'STOCK', params,
  });
  assert.equal(breakeven.price, 10.02, 'C4 向上取整必须是 10.02');
  assert.ok(breakeven.price !== 10.01, 'C4 绝不能输出 10.01');
  // 10.01 会亏 1.04 元（卖出净额 50011.96 < 成本 50013.00），必须被拒绝
  const netAt1001 = 50050 - (12.51 + 25.03 + 0.5);
  assert.ok(netAt1001 < 50013, `C4 校验 10.01 会亏 ${50013 - netAt1001} 元`);
});

// ---------------- C5 反T 结算 ----------------
check('C5 反T 结算：回买 1000 股 @9.90 → 净收益 84.80、摊薄 0.0283', () => {
  const settlement = calcSettlement({
    direction: 'SELL_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
    closes: [{ price: 9.9, qty: 1000 }],
    holdingQtyAtOpen: 3000,
  });
  assert.equal(settlement.closeQty, 1000, 'C5 第二腿累计数量 1000');
  assert.equal(settlement.closeAmount, 9900, 'C5 回买金额 9900.00');
  assert.equal(settlement.closeFee, 5.1, 'C5 回买费用 5.10');
  assert.equal(settlement.closeAvgPrice, 9.9, 'C5 回买均价 9.90');
  assert.equal(settlement.netProfit, 84.8, 'C5 本轮净收益 9989.90-9905.10 = 84.80');
  assert.equal(settlement.profitRate, 0.0085, 'C5 净收益率 84.80/10000 → 0.0085');
  assert.equal(settlement.costDilution, 0.0283, 'C5 摊薄 84.80/3000 = 0.0283');
  assert.equal(settlement.status, 'FILLED', 'C5 累计=首腿数量 → FILLED');
});

// ---------------- C6 正T 结算 ----------------
check('C6 正T 结算：回卖 1000 股 @10.02 → 净收益 4.79、摊薄 0.0016', () => {
  const settlement = calcSettlement({
    direction: 'BUY_FIRST', openPrice: 10, openQty: 1000, securityType: 'STOCK', params,
    closes: [{ price: 10.02, qty: 1000 }],
    holdingQtyAtOpen: 3000,
  });
  assert.equal(settlement.closeAmount, 10020, 'C6 回卖金额 10020.00');
  assert.equal(settlement.closeFee, 10.11, 'C6 回卖费用 5.00+5.01+0.10 = 10.11');
  assert.equal(settlement.netProfit, 4.79, 'C6 本轮净收益 10009.89-10005.10 = 4.79');
  assert.equal(settlement.profitRate, 0.0005, 'C6 净收益率 4.79/10000 → 0.0005');
  assert.equal(settlement.costDilution, 0.0016, 'C6 摊薄 4.79/3000 = 0.0016');
  assert.equal(settlement.status, 'FILLED', 'C6 累计=首腿数量 → FILLED');
});

console.log(`\n全部通过：${passed} 个用例，0 失败`);
