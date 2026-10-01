/* eslint-disable */
// 一次性脚本：仅执行迁移 146AddGridTradingMonitor.sql（用完即删）
// 用途：migrate.ts 全量迁移在更早的迁移处因既有问题受阻（Field 'uuid' doesn't have a default value），
//       本脚本单独补齐本需求的 ALTER，避免破坏现有数据。
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { logger } from '../src/utils/logger.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

async function main() {
  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  logger.info('已连接到数据库，开始执行迁移 146AddGridTradingMonitor.sql');
  const statements = parseSqlFile(join(__dirname, '..', 'migrations', '146AddGridTradingMonitor.sql'));
  for (const stmt of statements) {
    await connection.execute(stmt);
  }
  logger.info('迁移 146 完成，正在校验列是否已添加');
  const [rows] = await connection.query<any>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_pool' AND COLUMN_NAME IN ('grid_next_buy_price','grid_next_sell_price','grid_monitor_price','grid_monitor_buy_trigger','grid_monitor_sell_trigger','grid_monitor_at')`,
  );
  logger.info(`校验命中列: ${(rows as any[]).map((r) => r.COLUMN_NAME).join(', ')}`);
  await connection.end();
}

main().catch((err) => {
  logger.error('迁移 146 执行失败:', err.message);
  process.exit(1);
});