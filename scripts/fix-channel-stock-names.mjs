/**
 * 一次性修复脚本：扫描 channel_stocks 表中 stock_name 为脏值（空/等于代码/纯数字/乱码）
 * 的记录，从 stock_prices 表反查真实中文名称并 UPDATE 回库。
 *
 * 运行：node scripts/fix-channel-stock-names.mjs
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';
const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });

/** 与 channel.service.needsStockNameResolve 规则保持一致 */
function needsResolve(name, stockCode) {
  const s = String(name || '').trim();
  if (!s) return true;
  if (s === stockCode) return true;
  if (/^\d+$/.test(s)) return true;
  return s.includes('?') || s.includes('�');
}

try {
  // 1. 读取全部未删渠道商股票
  const [all] = await conn.query(
    `SELECT id, stock_code, stock_name FROM channel_stocks WHERE deleted_at IS NULL`,
  );
  console.log(`✔ 共扫描 ${all.length} 条渠道商股票记录`);

  // 2. 过滤出需修复行
  const candidates = all.filter((r) => needsResolve(r.stock_name, r.stock_code));
  console.log(`✔ 命中需修复：${candidates.length} 条`);

  if (!candidates.length) {
    console.log('✔ 无脏数据，直接退出');
    process.exit(0);
  }

  // 3. 按 stock_code 批量在 stock_prices 查询名称（去重减少查询量）
  const codes = [...new Set(candidates.map((r) => r.stock_code))];
  const nameMap = new Map();
  // 为避免 IN 过长，分批 100
  const BATCH = 100;
  for (let i = 0; i < codes.length; i += BATCH) {
    const slice = codes.slice(i, i + BATCH);
    const placeholders = slice.map(() => '?').join(',');
    const [rows] = await conn.query(
      `SELECT stock_code, stock_name FROM stock_prices WHERE stock_code IN (${placeholders})`,
      slice,
    );
    for (const r of rows) {
      const nm = String(r.stock_name || '').trim();
      if (nm && !needsResolve(nm, r.stock_code)) {
        nameMap.set(r.stock_code, nm);
      }
    }
  }
  console.log(`✔ stock_prices 命中 ${nameMap.size} / ${codes.length} 个代码的名称`);

  // 4. 逐条 UPDATE 修复（对 stock_prices 中未命中的记为 skipped）
  let fixed = 0;
  let skipped = 0;
  let failed = 0;
  const skippedCodes = [];

  for (const r of candidates) {
    const resolved = nameMap.get(r.stock_code);
    if (!resolved) {
      skipped += 1;
      skippedCodes.push(r.stock_code);
      continue;
    }
    try {
      const [res] = await conn.query(
        `UPDATE channel_stocks SET stock_name = ?, updated_at = NOW() WHERE id = ?`,
        [resolved, r.id],
      );
      if (res.affectedRows > 0) {
        console.log(`  ✔ id=${r.id} ${r.stock_code}: "${r.stock_name}" -> "${resolved}"`);
        fixed += 1;
      } else {
        failed += 1;
      }
    } catch (e) {
      console.error(`  ✘ id=${r.id} ${r.stock_code} 更新失败: ${e.message}`);
      failed += 1;
    }
  }

  console.log(`\n完成：修复 ${fixed} 条，跳过（无行情名称）${skipped} 条，失败 ${failed} 条`);
  if (skippedCodes.length) {
    console.log(`⚠ 跳过的代码（需人工在渠道商详情编辑名称）：${skippedCodes.join(', ')}`);
  }

  // 5. 抽样验证 601890、601336
  console.log('\n===== 抽样验证 =====');
  const [samples] = await conn.query(
    `SELECT stock_code, stock_name FROM channel_stocks
     WHERE stock_code IN ('601890','601336') AND deleted_at IS NULL`,
  );
  for (const s of samples) {
    const ok = !needsResolve(s.stock_name, s.stock_code);
    console.log(`${ok ? '✔' : '✘'} ${s.stock_code} => ${s.stock_name}  [${ok ? '合法' : '仍是脏值'}]`);
  }
} finally {
  await conn.end();
}
