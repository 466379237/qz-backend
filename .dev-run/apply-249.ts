/** 临时：按 migrate.ts 的口径执行 249 迁移（两遍，验证幂等），只新建 stock_strategy_runs，不改现有表 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

async function main() {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const statements = parseSqlFile(join(process.cwd(), 'migrations', '249CreateStockStrategyRuns.sql'));
  for (let round = 1; round <= 2; round++) {
    let executed = 0;
    for (const stmt of statements) {
      await conn.execute(stmt);
      executed += 1;
    }
    const [cols] = await conn.query<any>(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_strategy_runs'
       ORDER BY ORDINAL_POSITION`,
    );
    const [idx] = await conn.query<any>(`SHOW INDEX FROM stock_strategy_runs`);
    const uniq = [...new Set(idx.map((r: any) => r.Key_name))] as string[];
    console.log(`round ${round}: executed=${executed} 列数=${cols.length} 索引=${JSON.stringify(uniq)}`);
    if (round === 1) console.log('  columns=' + cols.map((c: any) => c.COLUMN_NAME).join(','));
  }
  const [cnt] = await conn.query<any>(`SELECT COUNT(*) AS n FROM stock_strategy_runs`);
  console.log('rows=' + cnt[0].n);
  await conn.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
