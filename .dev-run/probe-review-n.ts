/** 复盘逐股 N 实测：每次复盘的持仓行数分布 + 历史区间 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT COUNT(*) reviews, MIN(n) min_n, MAX(n) max_n, ROUND(AVG(n),2) avg_n,
            SUM(n) total_holdings
     FROM (SELECT review_id, COUNT(*) n FROM review_holdings GROUP BY review_id) t`,
  );
  console.log('review holdings distribution:', JSON.stringify(rows[0]));
  const [dist]: any = await c.query(
    `SELECT n, COUNT(*) reviews FROM (SELECT review_id, COUNT(*) n FROM review_holdings GROUP BY review_id) t
     GROUP BY n ORDER BY n`,
  );
  console.log('by N:', JSON.stringify(dist));
  const [recent]: any = await c.query(
    `SELECT r.id, r.user_id, COUNT(h.id) n FROM review_records r
     LEFT JOIN review_holdings h ON h.review_id = r.id
     WHERE r.deleted_at IS NULL GROUP BY r.id, r.user_id ORDER BY r.id DESC LIMIT 12`,
  );
  console.log('recent reviews:', JSON.stringify(recent));
  await c.end();
  process.exit(0);
})();
