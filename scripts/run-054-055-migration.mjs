// 独立执行 054 + 055 迁移：新增 DK 状态字典 + 三张表新增 dk_status 字段
// 054: 在 data_dicts 表中新增 dk_status 字典（D状态 / K状态）
// 055: 为 stock_pool / holding_snapshots / review_holdings 新增 dk_status 字段
// 直接从环境变量读取数据库配置，避免依赖编译后的模块
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseSqlFile(filePath) {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(s => s.length > 0);
}

async function runMigration(fileName, description) {
  const statements = parseSqlFile(join(__dirname, '..', 'migrations', fileName));
  for (const stmt of statements) {
    await connection.execute(stmt);
    console.log(`[${fileName}] 执行语句成功`);
  }
  console.log(`✓ ${fileName} 迁移完成（${description}）`);
}

let connection;

async function main() {
  console.log('开始执行 054 + 055 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    // 054: 新增 DK 状态字典
    await runMigration('054AddDkStatusDict.sql', 'DK状态数据字典（D状态 / K状态）');

    // 055: 三张表新增 dk_status 字段
    await runMigration('055AddDkStatusToTables.sql', 'stock_pool / holding_snapshots / review_holdings 新增 dk_status 字段');

    // 验证字典数据
    const [dicts] = await connection.execute(
      "SELECT dict_row_type, dict_label, dict_value, sort, enabled FROM data_dicts WHERE dict_key = 'dk_status' ORDER BY sort"
    );
    console.log('\n[字典验证] dk_status 字典数据:');
    console.table(dicts);

    // 验证三张表的字段
    const [stockPoolCols] = await connection.execute(
      "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'stock_pool' AND COLUMN_NAME = 'dk_status'"
    );
    console.log('\n[字段验证] stock_pool.dk_status:');
    console.table(stockPoolCols);

    const [snapshotCols] = await connection.execute(
      "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'holding_snapshots' AND COLUMN_NAME = 'dk_status'"
    );
    console.log('\n[字段验证] holding_snapshots.dk_status:');
    console.table(snapshotCols);

    const [reviewCols] = await connection.execute(
      "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'review_holdings' AND COLUMN_NAME = 'dk_status'"
    );
    console.log('\n[字段验证] review_holdings.dk_status:');
    console.table(reviewCols);

    console.log('\n✅ 054 + 055 迁移全部完成');
  } catch (error) {
    console.error('❌ 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

main();
