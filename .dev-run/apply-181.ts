/** 临时：按 migrate.ts 的口径执行 181 迁移（两次，验证幂等），不入库 */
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
  const statements = parseSqlFile(join(process.cwd(), 'migrations', '181AddWriteClaimsCleanupConfig.sql'));
  for (let round = 1; round <= 2; round++) {
    let skipped = 0;
    let executed = 0;
    for (const stmt of statements) {
      try {
        await conn.execute(stmt);
        executed += 1;
      } catch (e: any) {
        if (e?.errno === 1060 || e?.errno === 1061) {
          skipped += 1;
          continue;
        }
        throw e;
      }
    }
    console.log(`round ${round}: executed=${executed} skipped(1060/1061)=${skipped}`);
  }
  const [idx] = await conn.query<any>(
    `SELECT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_workflow_write_claims' AND INDEX_NAME = 'idx_ai_wf_claim_created' LIMIT 1`,
  );
  const [cfg] = await conn.query<any>(
    `SELECT config_key, config_value FROM sys_configs WHERE config_key = 'ai_workflow_write_claims_retention_days'`,
  );
  console.log(`index=${JSON.stringify(idx)} config=${JSON.stringify(cfg)}`);
  await conn.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
