/**
 * 批量添加股票到关注列表（watchlist）
 *
 * 用法:
 *   node scripts/add-watchlist-stocks.mjs                 # 默认用户 ljc
 *   node scripts/add-watchlist-stocks.mjs --user=admin    # 指定用户名
 *   node scripts/add-watchlist-stocks.mjs --user=5        # 指定用户ID
 *
 * 修改 STOCKS 数组即可更换要添加的股票。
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
    'SELECT id, stock_name FROM watchlist WHERE user_id = ? AND stock_code = ? AND deleted_at IS NULL LIMIT 1',
    [user.id, s.code]
  );
  if (exist.length) {
    console.log(`- 跳过 ${s.code} ${s.name}（已存在，id=${exist[0].id}）`);
    skipped++;
    continue;
  }

  const [res] = await conn.query(
    `INSERT INTO watchlist
      (uuid, user_id, stock_code, stock_name, source, note, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'MANUAL', ?, 'WATCHING', NOW(), NOW())`,
    [randomUUID(), user.id, s.code, s.name, NOTE]
  );
  console.log(`+ 已添加 ${s.code} ${s.name}（id=${res.insertId}）`);
  added++;
}

// 输出结果
const [rows] = await conn.query(
  `SELECT stock_code, stock_name, source, status, created_at
     FROM watchlist
    WHERE user_id = ? AND deleted_at IS NULL
    ORDER BY id DESC`,
  [user.id]
);
console.log(`\n完成：新增 ${added} 条，跳过 ${skipped} 条。当前关注列表共 ${rows.length} 条：`);
console.table(rows);

await conn.end();
