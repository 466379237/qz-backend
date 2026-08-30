/**
 * 批量添加股票到股票池（stock_pool）
 *
 * 用法:
 *   node scripts/add-stockpool-stocks.mjs                 # 默认用户 ljc
 *   node scripts/add-stockpool-stocks.mjs --user=admin    # 指定用户名
 *   node scripts/add-stockpool-stocks.mjs --user=5        # 指定用户ID
 *
 * 修改 STOCKS 数组即可更换要添加的股票。
 * 默认：纯观察（quantity=0，无成本价），来源 SELF_SELECT（自选股）。
 */
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';

/** 待添加的股票：code + name */
const STOCKS = [
  { code: '301071', name: '力量钻石' },
  { code: '300179', name: '四方达' },
  { code: '000519', name: '中兵红箭' },
];

const NOTE = '超硬材料/培育钻石板块';
const STOCK_SOURCE = 'SELF_SELECT'; // 自选股
const WARNING_LINE = 40;
const WITHDRAWAL_LINE = 70;

const userArg = (process.argv.find((a) => a.startsWith('--user=')) || '').split('=')[1] || 'ljc';

const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });

// 解析用户
const [users] = await conn.query(
  'SELECT id, username, display_name FROM users WHERE username = ? OR id = ? LIMIT 1',
  [userArg, /^\d+$/.test(userArg) ? Number(userArg) : -1]
);
if (!users.length) {
  console.error(`未找到用户: ${userArg}`);
  await conn.end();
  process.exit(1);
}
const user = users[0];
console.log(`目标用户: id=${user.id} ${user.username} (${user.display_name})`);

let added = 0;
let skipped = 0;

for (const s of STOCKS) {
  const [exist] = await conn.query(
    'SELECT id, stock_name FROM stock_pool WHERE user_id = ? AND stock_code = ? AND deleted_at IS NULL LIMIT 1',
    [user.id, s.code]
  );
  if (exist.length) {
    console.log(`- 跳过 ${s.code} ${s.name}（已存在，id=${exist[0].id}）`);
    skipped++;
    continue;
  }

  const [res] = await conn.query(
    `INSERT INTO stock_pool
      (uuid, user_id, stock_code, stock_name, security_type, quantity,
       stock_status, stock_source, note,
       warning_line, withdrawal_line, is_profit, danger_level, version, round_holding_cost,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, 'STOCK', 0,
             '持有', ?, ?,
             ?, ?, 0, 'safe', 0, 0,
             NOW(), NOW())`,
    [randomUUID(), user.id, s.code, s.name, STOCK_SOURCE, NOTE, WARNING_LINE, WITHDRAWAL_LINE]
  );
  console.log(`+ 已添加 ${s.code} ${s.name}（id=${res.insertId}）`);
  added++;
}

// 输出结果
const [rows] = await conn.query(
  `SELECT stock_code, stock_name, security_type, quantity, stock_source, note
     FROM stock_pool
    WHERE user_id = ? AND deleted_at IS NULL AND stock_code IN (?)
    ORDER BY id DESC`,
  [user.id, STOCKS.map((s) => s.code)]
);
console.log(`\n完成：新增 ${added} 条，跳过 ${skipped} 条。本次相关记录：`);
console.table(rows);

await conn.end();
