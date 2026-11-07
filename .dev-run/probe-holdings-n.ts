/** 估算复盘总览的 N（提示词持仓行数）历史区间：按用户统计 stock_pool 有持仓的股票数 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT user_id, COUNT(*) n FROM stock_pool
     WHERE deleted_at IS NULL AND quantity > 0 GROUP BY user_id ORDER BY n`,
  );
  const ns = rows.map((r: any) => Number(r.n));
  console.log(JSON.stringify({
    usersWithHoldings: ns.length,
    distribution: ns,
    min: ns.length ? Math.min(...ns) : 0,
    max: ns.length ? Math.max(...ns) : 0,
    median: ns.length ? ns.sort((a: number, b: number) => a - b)[Math.floor(ns.length / 2)] : 0,
  }));
  await c.end();
  process.exit(0);
})();
