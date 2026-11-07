/** 模式 1 的 run_mode / 角色数（临时探针，不提交） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT id, mode_name, run_mode, agent_config FROM ai_modes WHERE deleted_at IS NULL ORDER BY id`,
  );
  for (const r of rows) {
    let roles = 0;
    try {
      roles = (JSON.parse(r.agent_config || '{}').roles || []).length;
    } catch {}
    console.log(JSON.stringify({ id: r.id, name: r.mode_name, runMode: r.run_mode, roles }));
  }
  await c.end();
  process.exit(0);
})();
