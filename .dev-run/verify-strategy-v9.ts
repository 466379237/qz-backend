/** 临时：用真实持仓跑一遍三号战法 v9 信号服务，核对信号、落库、幂等与补算（只写 stock_strategy_runs） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { strategyV9Service } from '../src/services/strategyV9.service.js';

const f = (v: any, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');

async function main() {
  await initDatabase();
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [holders] = await conn.query<any>(
    `SELECT user_id, COUNT(*) AS n FROM stock_pool
     WHERE quantity > 0 AND deleted_at IS NULL GROUP BY user_id ORDER BY n DESC`,
  );
  if (!holders.length) { console.log('股池里没有持仓数量大于 0 的股票'); await conn.end(); return; }
  const userId = Number(holders[0].user_id);
  const [holdings] = await conn.query<any>(
    `SELECT stock_code, stock_name, quantity, cost_price, latest_price FROM stock_pool
     WHERE user_id = ? AND quantity > 0 AND deleted_at IS NULL ORDER BY stock_code`,
    [userId],
  );
  console.log(`userId=${userId}，持仓 ${holdings.length} 只\n`);

  console.log(['代码', '名称', '持仓/成本', '收盘', '趋势', '偏离', '基准价', '今日信号', '触发价', '数量', '下一买', '下一卖', '锁定/可卖', '浮盈/峰值/门槛', '备注'].join(' | '));
  let errors = 0;
  for (const h of holdings) {
    try {
      const r = await strategyV9Service.run({ userId, stockCode: h.stock_code });
      if (r.error) { errors++; console.log(`${h.stock_code} | ${h.stock_name} | ERROR: ${r.error}`); continue; }
      const m = r.meta!, p = r.plan!;
      const notes = [
        r.initialized ? '新建' : '',
        r.adjusted ? '除权校正' : '',
        r.catchUpDays ? `补算${r.catchUpDays}日` : '',
        m.buyPaused ? '暂停买入' : '',
        m.dormant ? '休眠' : '',
      ].filter(Boolean).join(',');
      console.log([
        r.stockCode, r.stockName,
        `${r.position}/${f(r.avgCost, 3)}`, f(r.close),
        m.trendLabel, `${(m.dev * 100).toFixed(2)}%`, f(m.basePrice, 3),
        r.signal!.action, f(r.signal!.triggerPrice, 3), r.signal!.qty,
        `${f(p.nextBuy.triggerPrice, 3)}×${p.nextBuy.qty}`,
        `${f(p.nextSell.triggerPrice, 3)}×${p.nextSell.qty}`,
        `${m.lockedQty}/${m.sellable}`,
        `${f(m.profit, 0)}/${f(m.peakProfit, 0)}/${f(m.arm, 0)}`,
        notes || '-',
        r.signal!.reason.slice(0, 34),
      ].join(' | '));
    } catch (e: any) {
      errors++;
      console.log(`${h.stock_code} | ${h.stock_name} | EXCEPTION: ${e?.message || e}`);
    }
  }

  // 幂等：同一信号日重复运行只保留一行
  const first = holdings[0].stock_code;
  const again = await strategyV9Service.run({ userId, stockCode: first });
  const [rows] = await conn.query<any>(
    `SELECT trade_date, COUNT(*) AS n FROM stock_strategy_runs
     WHERE user_id = ? AND stock_code = ? GROUP BY trade_date ORDER BY trade_date`,
    [userId, first],
  );
  // 用本地时区格式化，避免 toISOString 把 +08:00 的零点转成前一天
  const day = (d: any) => (d instanceof Date
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : String(d).slice(0, 10));
  console.log(`\n幂等检查 ${first}：信号日 ${again?.tradeDate}，各信号日行数 ${JSON.stringify(rows.map((x: any) => [day(x.trade_date), Number(x.n)]))}`);

  const [total] = await conn.query<any>(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT stock_code) AS stocks FROM stock_strategy_runs WHERE user_id = ?`,
    [userId],
  );
  console.log(`落库合计：${total[0].n} 行，覆盖 ${total[0].stocks} 只股票；错误 ${errors} 个`);
  await conn.end();
  process.exit(errors ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
