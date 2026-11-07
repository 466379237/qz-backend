import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [modes]: any = await conn.query(
    `SELECT id, mode_name, enabled FROM ai_modes WHERE deleted_at IS NULL ORDER BY enabled DESC, id ASC LIMIT 12`,
  );
  const [models]: any = await conn.query(
    `SELECT id, model_name, enabled FROM ai_models WHERE deleted_at IS NULL ORDER BY enabled DESC, id ASC LIMIT 12`,
  );
  const [cfgs]: any = await conn.query(
    `SELECT config_key, config_value, enabled FROM sys_configs
     WHERE config_key LIKE '%ai_mode_id%' OR config_key LIKE '%review%' OR config_key LIKE '%model_id%' ORDER BY config_key`,
  );
  console.log('MODES', JSON.stringify(modes));
  console.log('MODELS', JSON.stringify(models));
  console.log('CONFIGS', JSON.stringify(cfgs));
  await conn.end();
  process.exit(0);
})();
