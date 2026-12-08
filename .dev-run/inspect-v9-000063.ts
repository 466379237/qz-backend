/** 临时只读：查看 000063 的 v9 最近落库状态、持仓和近期日K，核对「每次网格卖出股数」是否合理（不写库） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

const code = process.argv[2] || '000063';
const f = (v: any, d = 3) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : String(v));

async function main() {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows] = await conn.query<any>(
    `SELECT user_id, stock_code, stock_name, trade_date, kline_date, position, action, trigger_price, qty, reason,
            state_json, meta_json, plan_json, params_json
       FROM stock_strategy_runs WHERE stock_code = ? AND strategy = 'GRID_TREND_V9'
      ORDER BY trade_date DESC LIMIT 3`,
    [code],
  );
  if (!rows.length) { console.log('该股还没有 v9 落库记录'); await conn.end(); return; }
  for (const r of rows) {
    const st = typeof r.state_json === 'string' ? JSON.parse(r.state_json) : r.state_json;
    const meta = typeof r.meta_json === 'string' ? JSON.parse(r.meta_json) : r.meta_json;
    const plan = typeof r.plan_json === 'string' ? JSON.parse(r.plan_json) : r.plan_json;
    const params = typeof r.params_json === 'string' ? JSON.parse(r.params_json) : r.params_json;
    console.log('=== 信号日', String(r.trade_date).slice(0, 10), '===');
    console.log('持仓', r.position, '动作', r.action, '触发价', r.trigger_price, '数量', r.qty, '|', r.reason);
    console.log('state:', JSON.stringify(st));
    console.log('meta :', JSON.stringify(meta));
    console.log('plan :', JSON.stringify(plan));
    console.log('params(initialStockValue/sellDivisor/buyMin/buyMax/buyTarget/lockBaseRatio/armProfitMin/armProfitPct):',
      params.initialStockValue, params.sellDivisor, params.buyMin, params.buyMax, params.buyTarget,
      params.lockBaseRatio, params.armProfitMin, params.armProfitPct);
  }
  const userId = rows[rows.length - 1].user_id;
  const [hold] = await conn.query<any>(
    `SELECT stock_code, stock_name, quantity, cost_price, latest_price, security_type FROM stock_pool
      WHERE user_id = ? AND stock_code = ? AND deleted_at IS NULL`,
    [userId, code],
  );
  console.log('\n=== 股池持仓 ===');
  console.log(JSON.stringify(hold));
  const price = Number(hold[0]?.latest_price) || Number(rows[0].meta_json?.close ?? JSON.parse(
    typeof rows[0].meta_json === 'string' ? rows[0].meta_json : JSON.stringify(rows[0].meta_json)).close);
  const quantity = Number(hold[0]?.quantity) || 0;
  const cost = Number(hold[0]?.cost_price) || 0;
  console.log('\n=== 口径测算（现价', f(price), '持仓', quantity, '成本', f(cost), '）===');
  const mv = price * quantity;
  console.log('持仓市值', f(mv, 0), '元；浮盈', f((price - cost) * quantity, 0), '元');
  const initQty = Math.floor(10000 / price / 100) * 100 || (Math.floor(10000 / price / 10) * 10 || 1);
  const sellUnit = Math.floor(initQty / 4 / 100) * 100 || (Math.floor(initQty / 4 / 10) * 10 || Math.floor(initQty / 4));
  console.log('回测口径：1万/价 =', f(10000 / price, 1), '股 → 取整', initQty, '股 → ÷4 =', f(initQty / 4, 1), '→ 每次卖', sellUnit, '股 ≈', f(sellUnit * price, 0), '元');
  console.log('占现持仓比例：每次卖', f(sellUnit / quantity * 100, 1) + '%', '；可卖几份（持仓÷每份）', f(quantity / sellUnit, 1), '；锁定80%后可卖', quantity - Math.min(quantity - 1, Math.floor(quantity * 0.8 / 100) * 100), '股');
  for (const q of [100, 200, 300, 400, 500]) console.log(`  若每次卖 ${q} 股 ≈ ${f(q * price, 0)} 元，占持仓 ${f(q / quantity * 100, 1)}%，可卖 ${f(quantity / q, 1)} 份`);
  await conn.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
