import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

const KEYS = [
  'u3audit_1793968276983',
  'u3audit_1793968316926',
  'u3audit_1793968349368',
  'u3prompt_1793968316926',
  'u3prompt_1793968349368',
];

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const ph = KEYS.map(() => '?').join(',');
  const [wfs] = await c.query(`select id from ai_workflows where workflow_key in (${ph})`, KEYS) as any;
  for (const wf of wfs) {
    const [vers] = await c.query('select id from ai_workflow_versions where workflow_id = ?', [wf.id]) as any;
    if (vers.length) {
      const vph = vers.map(() => '?').join(',');
      await c.query(`delete from ai_workflow_nodes where version_id in (${vph})`, vers.map((v: any) => v.id));
    }
    await c.query('delete from ai_workflow_versions where workflow_id = ?', [wf.id]);
    await c.query('delete from ai_workflows where id = ?', [wf.id]);
  }
  const [pas] = await c.query(`select id from ai_prompt_assets where asset_key in (${ph})`, KEYS) as any;
  for (const pa of pas) {
    await c.query('delete from ai_prompt_asset_versions where prompt_asset_id = ?', [pa.id]);
    await c.query('delete from ai_prompt_assets where id = ?', [pa.id]);
  }
  const [a] = await c.query(`delete from ai_workflow_audit_logs where target_key in (${ph})`, KEYS) as any;
  console.log('cleaned', { workflows: wfs.length, promptAssets: pas.length, auditDeleted: a.affectedRows });
  const [left] = await c.query("select id, workflow_key from ai_workflows where workflow_key like 'u3%'") as any;
  console.log('left', left);
  await c.end();
})();
