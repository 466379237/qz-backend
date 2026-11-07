/** 打印 ai_modes 的 run_mode / roles / 实测每 run 调用次数 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [modes]: any = await c.query(
    `SELECT id, mode_name, enabled, run_mode, agent_config FROM ai_modes WHERE deleted_at IS NULL ORDER BY id`,
  );
  for (const m of modes) {
    let roles: any[] = [];
    let parseErr = '';
    try {
      const cfg = m.agent_config ? JSON.parse(m.agent_config) : null;
      roles = Array.isArray(cfg?.roles) ? cfg.roles : [];
    } catch (e: any) { parseErr = e?.message || 'parse error'; }
    console.log(JSON.stringify({
      id: m.id,
      name: m.mode_name,
      enabled: m.enabled,
      runMode: m.run_mode,
      roleCount: roles.length,
      roleNames: roles.map((r: any) => r.name || r.role),
      parseErr,
    }));
  }
  await c.end();
  process.exit(0);
})();
