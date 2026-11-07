/** 配额复核取数：七条链路定义里的 llm/batch 结构 + 使用模式的 K（单/多角色） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const keys = [
    'stock_eval_v1',
    'investment_event_v1',
    'hotspot_weekly_review_v1',
    'hotspot_query_v1',
    'watchlist_purchase_v1',
    'channel_holding_v1',
    'review_overview_v1',
  ];
  const [rows]: any = await c.query(
    `SELECT w.workflow_key, w.enabled, v.id AS version_id, v.version_no, v.definition_hash, v.definition
     FROM ai_workflows w
     JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.id = w.current_version_id
     WHERE w.workflow_key IN (?) AND w.deleted_at IS NULL
     ORDER BY w.workflow_key`,
    [keys],
  );
  for (const r of rows) {
    const def = typeof r.definition === 'string' ? JSON.parse(r.definition) : r.definition;
    const nodes = (def.nodes || []).map((n: any) => ({
      key: n.nodeKey,
      type: n.nodeType,
      handler: n.handlerKey ?? null,
      parentBatchKey: n.parentBatchKey ?? null,
      modeId: n.config?.modeId ?? null,
      modeFromInput: n.config?.modeFromInput ?? null,
      directModel: n.config?.directModel ?? null,
    }));
    const batches = (def.nodes || []).filter((n: any) => n.nodeType === 'batch').map((n: any) => ({
      key: n.nodeKey,
      config: n.config,
    }));
    console.log(`\n===== ${r.workflow_key} v${r.version_no} (id=${r.version_id}) enabled=${r.enabled} =====`);
    console.log('hash=', String(r.definition_hash).slice(0, 16));
    console.log('limits=', JSON.stringify(def.limits || {}));
    console.log('nodes=', JSON.stringify(nodes));
    console.log('batches=', JSON.stringify(batches));
  }

  const [modes]: any = await c.query(
    `SELECT id, mode_name, enabled, run_mode, agent_config FROM ai_modes WHERE deleted_at IS NULL ORDER BY id`,
  );
  console.log('\n===== ai_modes =====');
  for (const m of modes) {
    let roles: any[] = [];
    try {
      const cfg = m.agent_config ? JSON.parse(m.agent_config) : null;
      roles = Array.isArray(cfg?.roles) ? cfg.roles : [];
    } catch {}
    console.log(JSON.stringify({
      id: m.id,
      name: m.mode_name,
      enabled: m.enabled,
      runMode: m.run_mode,
      roles: roles.length,
      K: m.run_mode === 'multi_agent' ? roles.length + 1 : 1,
    }));
  }

  const [cfgRows]: any = await c.query(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_max_llm_calls','ai_workflow_max_cost_yuan','stock_eval_ai_mode_id','review_ai_mode_id','hotspot_ai_mode_id')
       AND (deleted_at IS NULL)
     ORDER BY config_key`,
  );
  console.log('\n===== sys_configs =====', JSON.stringify(cfgRows));
  await c.end();
  process.exit(0);
})();
