/**
 * 修复 watchlist 中乱码/问号股票名称：优先从 stock_prices / stock_pool 回填
 * 运行：node scripts/repair-watchlist-names.mjs
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';
const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });

function looksBroken(name) {
  if (!name) return true;
  const s = String(name);
  return s.includes('?') || /^[\x00-\x7F]+$/.test(s) === false && /�/.test(s);
}

try {
  const [rows] = await conn.query(
    `SELECT id, user_id, stock_code, stock_name, deleted_at
     FROM watchlist
     ORDER BY id ASC`,
  );

  let fixed = 0;
  for (const row of rows) {
    if (!looksBroken(row.stock_name) && !String(row.stock_name).includes('?')) continue;
    // 仅修复含 ? 或空名称
    if (!row.stock_name || !String(row.stock_name).includes('?')) continue;

    const [pool] = await conn.query(
      `SELECT stock_name FROM stock_pool
       WHERE stock_code = ? AND deleted_at IS NULL AND stock_name IS NOT NULL AND stock_name <> ''
       LIMIT 1`,
      [row.stock_code],
    );
    const [price] = await conn.query(
      `SELECT stock_name FROM stock_prices
       WHERE stock_code = ? AND stock_name IS NOT NULL AND stock_name <> ''
       LIMIT 1`,
      [row.stock_code],
    );
    const newName = pool[0]?.stock_name || price[0]?.stock_name;
    if (!newName || String(newName).includes('?')) {
      console.warn(`跳过 id=${row.id} ${row.stock_code}：未找到可用名称`);
      continue;
    }
    await conn.query(
      'UPDATE watchlist SET stock_name = ?, updated_at = NOW() WHERE id = ?',
      [newName, row.id],
    );
    console.log(`✔ id=${row.id} ${row.stock_code}: ${row.stock_name} → ${newName}`);
    fixed += 1;
  }

  // 同用户同代码未删除重复项：保留最新一条，其余软删除
  const [dups] = await conn.query(
    `SELECT user_id, stock_code, GROUP_CONCAT(id ORDER BY id DESC) AS ids, COUNT(*) AS cnt
     FROM watchlist
     WHERE deleted_at IS NULL
     GROUP BY user_id, stock_code
     HAVING cnt > 1`,
  );
  let softDeleted = 0;
  for (const d of dups) {
    const ids = String(d.ids).split(',').map((x) => parseInt(x, 10)).filter(Boolean);
    const keep = ids[0];
    const remove = ids.slice(1);
    if (!remove.length) continue;
    await conn.query(
      `UPDATE watchlist
       SET deleted_at = NOW(), deleted_by = 'repair', updated_at = NOW()
       WHERE id IN (${remove.map(() => '?').join(',')})`,
      remove,
    );
    console.log(`✔ 去重 ${d.stock_code}: 保留 id=${keep}，软删除 [${remove.join(',')}]`);
    softDeleted += remove.length;
  }

  console.log(`完成：修复名称 ${fixed} 条，软删除重复 ${softDeleted} 条`);
} finally {
  await conn.end();
}
