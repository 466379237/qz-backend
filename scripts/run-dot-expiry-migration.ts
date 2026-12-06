/**
 * 做T 有效期配置项迁移 · 单跑脚本（只执行 246，绝不重跑全量 db:migrate）
 *
 * 为什么单独提供：全量 `npm run db:migrate` 目前在 234SeedPeriodReviewWorkflow.sql
 * 处会因「往 int 列插 uuid」报错中断（历史遗留问题，与本次改动无关），
 * 后续迁移会被静默跳过。这里只针对本次新增的配置项单独、幂等地执行，
 * 并在结束时用 information_schema 校验三个配置是否真的落地。
 *
 * 幂等：246 本身用 WHERE NOT EXISTS 判重，重复执行安全。
 *
 * 运行：npm run migrate:dot-expiry
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../src/config/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_FILE = '246AddDoTExpiryConfig.sql';
const EXPECTED_KEYS = ['do_t_expire_enabled', 'do_t_expire_default_days', 'do_t_expire_max_days'];

/** 按分号拆分语句，去掉纯注释与空片段 */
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
  const filePath = join(__dirname, '..', 'migrations', MIGRATION_FILE);
  const statements = parseSql(readFileSync(filePath, 'utf8'));
  console.log(`\n执行 ${MIGRATION_FILE}（${statements.length} 条语句）\n`);

  const connection = await mysql.createConnection(CONFIG.databaseUrl);

  try {
    for (const stmt of statements) {
      await connection.execute(stmt);
    }
    console.log(`✅ ${MIGRATION_FILE} 执行完成`);

    const [rows] = await connection.execute(
      `SELECT config_key, config_value FROM sys_configs
       WHERE config_group = 'do_t' AND deleted_at IS NULL
         AND config_key IN (${EXPECTED_KEYS.map(() => '?').join(',')})`,
      EXPECTED_KEYS,
    );
    const got = new Map((rows as Array<{ config_key: string; config_value: string }>)
      .map((r) => [r.config_key, r.config_value]));

    let missing = 0;
    for (const key of EXPECTED_KEYS) {
      if (got.has(key)) {
        console.log(`  ✅ ${key} = ${got.get(key)}`);
      } else {
        console.log(`  ❌ ${key} 未落地`);
        missing += 1;
      }
    }
    if (missing > 0) {
      throw new Error(`有 ${missing} 个配置项未写入，请检查迁移语句`);
    }
    console.log('\n配置校验通过。\n');
  } finally {
    await connection.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('迁移失败:', error);
    process.exit(1);
  });
