/** 临时：检查关注股购入检查的模式/模型配置 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

async function main() {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [m] = await c.query<any>(
    "SELECT id, mode_name, enabled FROM ai_modes WHERE deleted_at IS NULL AND (mode_name LIKE '%关注股%' OR mode_name LIKE '%股票AI测评%') ORDER BY id",
  );
  console.log('modes=' + JSON.stringify(m));
  const [cfg] = await c.query<any>(
    "SELECT config_key, config_value FROM sys_configs WHERE config_key IN ('watchlist_purchase_ai_mode_id','watchlist_purchase_ai_model_id','stock_ai_mode_id','stock_eval_ai_model_id') AND deleted_at IS NULL",
  );
  console.log('cfg=' + JSON.stringify(cfg));
  const [mm] = await c.query<any>('SELECT id, model_name, enabled FROM ai_models WHERE deleted_at IS NULL AND enabled=1 LIMIT 5');
  console.log('models=' + JSON.stringify(mm));
  await c.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
