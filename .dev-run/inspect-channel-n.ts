/** 临时脚本：统计渠道商持仓检查的实际 N 与历史区间（不入库、跑完退出） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

const conn = await mysql.createConnection(CONFIG.databaseUrl);

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}

// 1) 当前各用户启用渠道商下的候选股票数（与 buildChannelHoldingCandidates 同口径）
const perUser = await q<any>(`
  SELECT c.user_id AS userId, COUNT(cs.id) AS n
  FROM channel_stocks cs
  JOIN channels c ON c.id = cs.channel_id
  WHERE cs.deleted_at IS NULL AND c.enabled = 1 AND c.deleted_at IS NULL
  GROUP BY c.user_id
  ORDER BY n DESC
`);

// 2) 历史：已落库的 channel_holding_check.items 长度分布
const hist = await q<any>(`
  SELECT user_id AS userId, JSON_LENGTH(JSON_EXTRACT(channel_holding_check, '$.items')) AS n, updated_at
  FROM review_records
  WHERE deleted_at IS NULL AND channel_holding_check IS NOT NULL
  ORDER BY n DESC
`);

const ns = hist.map((r) => Number(r.n || 0)).filter((n) => n > 0);
const sum = ns.reduce((a, b) => a + b, 0);
console.log('[perUser]', JSON.stringify(perUser.map((r) => ({ userId: Number(r.userId), n: Number(r.n) }))));
console.log('[history]', JSON.stringify({
  rows: hist.length,
  max: ns.length ? Math.max(...ns) : 0,
  min: ns.length ? Math.min(...ns) : 0,
  avg: ns.length ? Number((sum / ns.length).toFixed(2)) : 0,
  top: ns.slice(0, 10),
  // 同日跨用户峰值：按 updated_at 日期汇总
}));

const daily = await q<any>(`
  SELECT DATE(updated_at) AS d, SUM(JSON_LENGTH(JSON_EXTRACT(channel_holding_check, '$.items'))) AS n
  FROM review_records
  WHERE deleted_at IS NULL AND channel_holding_check IS NOT NULL
  GROUP BY DATE(updated_at)
  ORDER BY n DESC
  LIMIT 5
`);
console.log('[dailyPeak]', JSON.stringify(daily.map((r) => ({ date: String(r.d), n: Number(r.n) }))));

// 3) 当前启用的渠道商/股票量级
const [agg] = await q<any>(`
  SELECT COUNT(DISTINCT c.id) AS channels, COUNT(cs.id) AS stocks
  FROM channels c LEFT JOIN channel_stocks cs ON cs.channel_id = c.id AND cs.deleted_at IS NULL
  WHERE c.deleted_at IS NULL AND c.enabled = 1
`);
console.log('[agg]', JSON.stringify({ channels: Number(agg.channels), stocks: Number(agg.stocks) }));

await conn.end();
process.exit(0);
