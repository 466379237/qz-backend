import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT id, user_id, status, watchlist_purchase_check
     FROM review_records WHERE id = 186`,
  );
  const rec = rows[0];
  const check = typeof rec.watchlist_purchase_check === 'string'
    ? JSON.parse(rec.watchlist_purchase_check)
    : rec.watchlist_purchase_check;
  console.log('review status:', rec.status);
  console.log('check.status:', check?.status);
  for (const item of check?.items ?? []) {
    console.log(JSON.stringify({
      stockCode: item.stockCode,
      stockName: item.stockName,
      aiSuggest: item.aiSuggest,
      aiOutcome: item.aiOutcome,
      keys: Object.keys(item),
    }));
  }
  await c.end();
  process.exit(0);
})();
