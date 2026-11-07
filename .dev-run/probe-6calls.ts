/** 6 次调用成因取证：模式 4 里 steps=6 的 run，看第 6 条 step 是什么 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);

  const [cols]: any = await c.query(`SHOW COLUMNS FROM ai_mode_runs`);
  console.log('[ai_mode_runs 列]', cols.map((x: any) => x.Field).join(','));

  const [rows]: any = await c.query(
    `SELECT id, status, created_at, JSON_LENGTH(JSON_EXTRACT(request_log,'$.steps')) n,
            request_log
       FROM ai_mode_runs
      WHERE mode_id = 4 AND status IN ('success','SUCCESS')
        AND COALESCE(JSON_LENGTH(JSON_EXTRACT(request_log,'$.steps')),1) = 6
      ORDER BY id DESC LIMIT 4`,
  );
  for (const r of rows) {
    const log = typeof r.request_log === 'string' ? JSON.parse(r.request_log) : r.request_log;
    const steps = log?.steps ?? [];
    console.log(`\n=== run ${r.id} @ ${r.created_at} steps=${steps.length} ===`);
    steps.forEach((s: any, i: number) => {
      console.log(
        `  #${i + 1} role=${s.role ?? s.roleName ?? s.name ?? '-'} type=${s.type ?? '-'} ` +
          `err=${s.error ? String(s.error).slice(0, 80) : '-'} retry=${s.retry ?? s.isRetry ?? '-'} ` +
          `keys=${Object.keys(s).join('|')}`,
      );
    });
  }
  await c.end();
  process.exit(0);
})();
