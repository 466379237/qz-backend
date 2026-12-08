/**
 * 临时校验：三号战法 v9（项目侧引擎）的信号数量 / 挂单价是否符合 A 股交易规则（只读，不写库）
 *
 * 检查项：
 *   R1 买入数量必须是 100 股整数倍（竞价买入硬性规定）
 *   R2 报价最小变动单位 0.01 元（挂单价不能有 3 位小数）
 *   R3 卖出数量：规则只允许「余额不足 100 股的零股一次性卖出」，稳妥做法是 100 股整数倍
 *   R4 单笔金额不能小到被「最低佣金 5 元」吃掉网格利润
 *   R5 默认建仓金额（1 万）与真实持仓的倍数差
 *   R6 涨跌停 / T+1 结构性检查
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { gridBuyQty, resolveV9Params, roundQty, initialQty, LOT, floorCent, ceilCent } from '../src/services/strategyV9.engine.js';

const p = resolveV9Params();
const COMMISSION_RATE = 0.00025; // 假设：万 2.5
const MIN_COMMISSION = 5;        // A 股：单笔佣金不足 5 元按 5 元收
const STAMP_SELL = 0.0005;       // 2023-08-28 起卖出印花税 0.05%
const TRANSFER = 0.00001;        // 过户费双边 0.001%

const sellFee = (amt: number) => Math.max(MIN_COMMISSION, amt * COMMISSION_RATE) + amt * STAMP_SELL + amt * TRANSFER;
const buyFee = (amt: number) => Math.max(MIN_COMMISSION, amt * COMMISSION_RATE) + amt * TRANSFER;

function engineChecks() {
  console.log('===== 引擎级检查（默认参数）=====');
  console.log(`参数：initialStockValue=${p.initialStockValue} sellDivisor=${p.sellDivisor} buyMin=${p.buyMin} buyMax=${p.buyMax} buyTarget=${p.buyTarget}`);

  // R1 网格买入：扫描 1 ~ 2000 元的两位小数价格
  const badBuy: string[] = [];
  let firstBad = '';
  let zeroBuy = '';
  for (let cents = 100; cents <= 200000; cents++) {
    const price = cents / 100;
    const q = gridBuyQty(price, p);
    if (q > 0 && q % 100 !== 0) { if (!firstBad) firstBad = `${price.toFixed(2)} 元 → ${q} 股`; if (badBuy.length < 8) badBuy.push(`${price.toFixed(2)}→${q}`); }
    if (q === 0 && !zeroBuy) zeroBuy = `${price.toFixed(2)} 元`;
  }
  console.log(`[R1] 网格买入非 100 股整数倍：${badBuy.length ? `存在，最低价 ${firstBad}` : '无'}；样例 ${badBuy.join('，')}`);
  console.log(`[R1] 网格买入数量为 0（买不了）：从 ${zeroBuy || '无'} 起`);

  // R1 重建底仓
  const entryBad: string[] = [];
  for (const price of [5, 15, 27.03, 60, 80, 120, 150, 300, 1500]) {
    const q = initialQty(price, p);
    entryBad.push(`${price}→${q}${q % 100 !== 0 ? '(✗)' : ''}`);
  }
  console.log(`[R1] 重建底仓数量：${entryBad.join('，')}`);

  // R2 报价精度（v11：卖向下取分、买向上取分）
  let threeDec = 0;
  let twoDec = 0;
  for (let cents = 100; cents <= 200000; cents += 7) {
    const base = cents / 100;
    for (const t of [floorCent(base * (1 + p.up)), floorCent(base * (1 + p.upTrend)), ceilCent(base * (1 - p.down)), ceilCent(base * (1 - p.downTrend))]) {
      if (Math.abs(t * 100 - Math.round(t * 100)) > 1e-6) threeDec++; else twoDec++;
    }
  }
  console.log(`[R2] 网格触发价不是 0.01 整数倍的比例：${(threeDec / (threeDec + twoDec) * 100).toFixed(1)}%（抽样 ${threeDec + twoDec} 个）`);
  console.log(`     000063 实例：基准 27.03 → 买 ${ceilCent(27.03 * (1 - p.down))} / 卖 ${floorCent(27.03 * (1 + p.up))}（两位小数，可直接委托）`);

  // R3 卖出份额
  const sells: string[] = [];
  for (const price of [3, 5.5, 8, 12, 15, 20, 27.03, 35, 48, 60, 80, 110, 150]) {
    const raw = p.initialStockValue / price;
    const unit = Math.max(LOT, roundQty(roundQty(raw) / p.sellDivisor));
    sells.push(`${price}→${unit}${unit % 100 !== 0 ? '(✗非整手)' : ''}`);
  }
  console.log(`[R3] 每次网格卖出股数：${sells.join('，')}`);

  // R4 费率
  console.log('[R4] 单笔卖出费用（假设万 2.5、最低 5 元、印花税 0.05%）：');
  for (const amt of [1500, 1934, 3000, 5000, 5525, 8288, 10000, 19338, 40000]) {
    console.log(`     金额 ${String(amt).padStart(6)} 元 → 费用 ${sellFee(amt).toFixed(2)} 元，占 ${(sellFee(amt) / amt * 100).toFixed(2)}%`);
  }
}

async function holdingChecks() {
  console.log('\n===== 持仓级检查（stock_strategy_runs 最新一行 vs stock_pool，只读）=====');
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  // stock_strategy_runs 与 stock_pool 的 stock_code 排序规则不同，不能直接 JOIN，分两次查再在内存里合并
  const [rows] = await conn.query<any>(
    `SELECT r.user_id, r.stock_code, r.stock_name, r.position, r.trade_date, r.state_json, r.meta_json, r.plan_json
       FROM stock_strategy_runs r
      WHERE r.strategy = 'GRID_TREND_V9'
        AND r.trade_date = (SELECT MAX(r2.trade_date) FROM stock_strategy_runs r2
                             WHERE r2.user_id = r.user_id AND r2.stock_code = r.stock_code AND r2.strategy = 'GRID_TREND_V9')
      ORDER BY r.stock_code`,
  );
  const [pool] = await conn.query<any>(
    `SELECT user_id, stock_code, quantity, cost_price, latest_price, security_type FROM stock_pool
      WHERE deleted_at IS NULL AND quantity > 0`,
  );
  const poolMap = new Map(pool.map((x) => [`${x.user_id}:${x.stock_code}`, x]));
  for (const r of rows) {
    const h = poolMap.get(`${r.user_id}:${r.stock_code}`);
    r.pool_qty = h?.quantity ?? null;
    r.pool_cost = h?.cost_price ?? null;
    r.pool_price = h?.latest_price ?? null;
    r.security_type = h?.security_type ?? null;
  }
  // 报价最小变动单位：股票 0.01 元，场内基金（ETF / LOF）0.001 元（深交所《交易规则》3.3.13）
  const tickOf = (type: string) => (String(type).toUpperCase() === 'STOCK' ? 100 : 1000);
  const isOffTick = (x: any, type: string) => typeof x === 'number' && Number.isFinite(x)
    && Math.abs(x * tickOf(type) - Math.round(x * tickOf(type))) > 1e-6;
  const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
  console.log(['代码', '名称', '持仓', '收盘', '市值', '卖/次', '卖出金额', '占持仓', '买入/次', '买金额', '买:卖', '卖出费率', '挂单价不合报价单位', '整手'].join(' | '));
  for (const r of rows) {
    const state = parse(r.state_json), meta = parse(r.meta_json), plan = parse(r.plan_json);
    const close = Number(meta.close);
    const pos = Number(r.position);
    const mv = pos * close;
    const sellQty = plan.nextSell?.qty ?? 0;
    const sellAmt = sellQty * Number(plan.nextSell?.triggerPrice ?? close);
    const buyQty = plan.nextBuy?.qty ?? 0;
    const buyAmt = buyQty * Number(plan.nextBuy?.triggerPrice ?? close);
    const dec3 = [plan.nextBuy?.triggerPrice, plan.nextSell?.triggerPrice].some((x: any) => isOffTick(x, r.security_type));
    const lot = `${sellQty % 100 === 0 ? '卖✓' : '卖✗'}/${buyQty % 100 === 0 ? '买✓' : '买✗'}`;
    console.log([
      r.stock_code, r.stock_name, pos, close.toFixed(2), Math.round(mv),
      sellQty, Math.round(sellAmt), pos > 0 ? `${(sellQty / pos * 100).toFixed(1)}%` : '—',
      buyQty, Math.round(buyAmt),
      buyQty > 0 ? `${(buyQty / sellQty).toFixed(1)}:1` : '—',
      sellAmt > 0 ? `${(sellFee(sellAmt) / sellAmt * 100).toFixed(2)}%` : '—',
      dec3 ? '✗' : '✓',
      lot,
    ].join(' | '));
  }
  console.log(`合计 ${rows.length} 只；买入非整手 ${rows.filter((r) => parse(r.plan_json).nextBuy?.qty % 100 !== 0).length} 只，卖出非整手 ${rows.filter((r) => (parse(r.plan_json).nextSell?.qty ?? 0) % 100 !== 0).length} 只`);
  await conn.end();
}

(async () => {
  engineChecks();
  await holdingChecks();
})().catch((e) => { console.error(e); process.exit(1); });
