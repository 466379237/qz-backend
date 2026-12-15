/**
 * 通用迁移单跑脚本
 *
 * 为什么需要：全量 `npm run db:migrate` 一旦在某个编号处报错就会 throw，
 * 其后所有迁移被静默跳过（历史事故：234 因往 int 列插 uuid 中断，235~245 全部未执行）。
 * 这里支持指定单个迁移文件单独、可重复地执行，便于逐个排查与补齐。
 *
 * 幂等：只负责执行，幂等性由迁移文件自身保证（CREATE IF NOT EXISTS / ON DUPLICATE KEY UPDATE）。
 *
 * 用法：
 *   npx tsx scripts/run-migration.ts 234SeedPeriodReviewWorkflow.sql
 *   npx tsx scripts/run-migration.ts migrations/234SeedPeriodReviewWorkflow.sql
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../src/config/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 按分号拆分语句，去掉纯注释行与空片段（与 migrate.ts 的 parseSqlFile 同口径） */
function parseSql(raw: string): string[] {
  return raw
    .split(/;\s*(?:\r?\n|$)/)
    .map((chunk) => chunk
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim())
    .filter((stmt) => stmt.length > 0);
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (!arg) {
    console.error('用法: npx tsx scripts/run-migration.ts <迁移文件名>');
    process.exit(1);
  }
  const fileName = basename(arg);
  const filePath = join(__dirname, '..', 'migrations', fileName);
  const statements = parseSql(readFileSync(filePath, 'utf8'));
  console.log(`\n执行 ${fileName}（${statements.length} 条语句）\n`);

  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  try {
    let index = 0;
    for (const stmt of statements) {
      index += 1;
      try {
        await connection.execute(stmt);
      } catch (error: any) {
        // 幂等重跑：列/索引/表已存在视为已落地，继续执行后续语句（与 migrate.ts 历史口径一致）
        if ([1050, 1060, 1061].includes(Number(error?.errno))) {
          console.log(`  ↷ 第 ${index} 条跳过（已存在 errno=${error.errno}）`);
          continue;
        }
        console.error(`  ❌ 第 ${index} 条失败: ${error?.sqlMessage ?? error?.message}`);
        console.error(`     语句片段: ${stmt.slice(0, 160).replace(/\s+/g, ' ')}...`);
        throw error;
      }
    }
    console.log(`✅ ${fileName} 全部 ${statements.length} 条执行成功\n`);
  } finally {
    await connection.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('迁移失败:', error?.message ?? error);
    process.exit(1);
  });
