/**
 * M2 缺口 1 修复取证：配额预检 / 配额不回落 / 普通失败仍回落 / claims 清理
 *
 * 覆盖用户点名的四项：
 *   1) maxLlmCalls 临时调到 5（< 实测 21）→ 期望 0 次调用、run 创建、无 legacy 回落
 *   2) 恢复 maxLlmCalls=48 → 正常通过，21 次调用
 *   3) 普通失败（节点超时）→ 仍然回落 legacy 并给出结果
 *   4) claims 清理：造历史行 + 新行，跑清理，验证只删过期行
 *
 * 运行：npx tsx .dev-run/verify-quota-guard.ts
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import { updateWorkflowConfig } from '../src/modules/ai-workflow/rollout.service.js';
import {
  purgeExpiredWriteClaims,
  resolveWriteClaimsRetentionDays,
} from '../src/modules/ai-workflow/writeClaims.service.js';
import { generateUuid } from '../src/utils/uuid.js';

const PERIOD = 'week';
const WF_KEY = 'hotspot_query_v1';
const SWITCH_KEYS = [
  'ai_workflow_enabled',
  'ai_workflow_rollout_user_ids',
  'ai_workflow_hotspot_query_enabled',
  'ai_workflow_hotspot_query_v1_write_enabled',
  'ai_workflow_node_timeout_ms',
];

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function check(name: string, pass: boolean, detail: any = '') {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  results.push({ name, pass, detail: text });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${text ? `（${text}）` : ''}`);
}

async function main() {
  await initDatabase();
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const q = async <T = any>(sql: string, params: any[] = []): Promise<T[]> => {
    const [rows] = await conn.query(sql, params);
    return rows as T[];
  };
  const one = async (sql: string, params: any[] = []): Promise<number> => {
    const rows = await q(sql, params);
    return Number(Object.values(rows[0] as any)[0] ?? 0);
  };
  const latestRun = async () => {
    const rows = await q(
      `SELECT r.id, r.run_no, r.status, r.total_steps, r.llm_calls, r.cost_yuan, r.error_code, r.error_message
       FROM ai_workflow_runs r JOIN ai_workflows w ON w.id = r.workflow_id
       WHERE w.workflow_key = ? ORDER BY r.id DESC LIMIT 1`,
      [WF_KEY],
    );
    return rows[0] as any;
  };

  // 上一轮异常中断的兜底：先清掉同前缀测试用户/股池，并把开关复位，避免污染基线
  await conn.execute("DELETE FROM concept_board_stocks WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'QUOTA\\_verify\\_%')");
  await conn.execute("DELETE FROM concept_boards WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'QUOTA\\_verify\\_%')");
  await conn.execute("DELETE FROM stock_pool WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'QUOTA\\_verify\\_%')");
  await conn.execute("DELETE FROM users WHERE username LIKE 'QUOTA\\_verify\\_%'");
  await updateWorkflowConfig('ai_workflow_enabled', 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
  await updateWorkflowConfig('ai_workflow_hotspot_query_enabled', 'false');
  await updateWorkflowConfig('ai_workflow_hotspot_query_v1_write_enabled', 'false');
  await updateWorkflowConfig('ai_workflow_node_timeout_ms', '60000');

  // ---------- 0. 基线 + 定义快照 ----------
  console.log('\n===== 0. 基线 =====');
  const wfRow = (await q(`SELECT id, current_version_id, enabled FROM ai_workflows WHERE workflow_key = ? AND deleted_at IS NULL`, [WF_KEY]))[0] as any;
  const verRow = (await q(`SELECT id, version_no, definition, definition_hash FROM ai_workflow_versions WHERE id = ?`, [wfRow.current_version_id]))[0] as any;
  // definition 是 JSON 列，mysql2 读回来是对象；统一转成规范文本，恢复时按同一口径写回
  const originalDefinitionValue = verRow.definition;
  const originalDefinition = typeof verRow.definition === 'string'
    ? verRow.definition
    : JSON.stringify(verRow.definition);
  const originalHash = String(verRow.definition_hash);
  // 防呆：定义里的配额必须是 180 号迁移 seed 的 48，否则说明上一轮没复原，拒绝继续
  const currentMaxLlm = Number((originalDefinition.match(/"maxLlmCalls":(\d+)/) ?? [])[1]);
  if (currentMaxLlm !== 48) {
    throw new Error(`定义里的 maxLlmCalls 不是 48（当前 ${currentMaxLlm}），拒绝继续以免污染基线`);
  }
  const basePool = await one('SELECT COUNT(*) c FROM stock_pool');
  const baseRunsMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_runs');
  const baseModeRunsMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_mode_runs');
  const baseClaims = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
  console.log(`  workflow=${wfRow.id} version=${verRow.version_no}(${verRow.id}) enabled=${wfRow.enabled}`);
  console.log(`  stock_pool=${basePool} runsMax=${baseRunsMax} modeRunsMax=${baseModeRunsMax} claims=${baseClaims}`);
  check('基线：hotspot_query_v1 版本仍为 180 号迁移 seed 的 v1', Number(verRow.version_no) === 1, verRow.version_no);

  // 测试用户
  await conn.execute(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'not-a-real-password', 'QUOTA 取证用户', 'ADMIN', NOW(), NOW())`,
    [generateUuid(), `QUOTA_verify_${Date.now()}`],
  );
  const userId = await one('SELECT LAST_INSERT_ID() c');

  const setSwitch = async (key: string, value: string) => updateWorkflowConfig(key, value);
  const openSwitches = async () => {
    await setSwitch('ai_workflow_enabled', 'true');
    await setSwitch('ai_workflow_rollout_user_ids', String(userId));
    await setSwitch('ai_workflow_hotspot_query_enabled', 'true');
    await setSwitch('ai_workflow_hotspot_query_v1_write_enabled', 'false');
  };
  const closeSwitches = async () => {
    await setSwitch('ai_workflow_hotspot_query_v1_write_enabled', 'false');
    await setSwitch('ai_workflow_hotspot_query_enabled', 'false');
    await setSwitch('ai_workflow_rollout_user_ids', '');
    await setSwitch('ai_workflow_enabled', 'false');
  };
  /** 临时把定义里的 maxLlmCalls 改成指定值（结束后必须 restoreDefinition） */
  const patchMaxLlmCalls = async (value: number) => {
    const patched = originalDefinition.replace(/"maxLlmCalls":\d+/, `"maxLlmCalls":${value}`);
    if (patched === originalDefinition) throw new Error('定义里找不到 maxLlmCalls，无法临时降配额');
    await conn.execute('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [patched, verRow.id]);
  };
  const restoreDefinition = async () => {
    await conn.execute('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [originalDefinition, verRow.id]);
  };
  try {
    await openSwitches();

    // ---------- 1. 预检：maxLlmCalls=5 ----------
    console.log('\n===== 1. maxLlmCalls=5（<< 实测 21）=====');
    await patchMaxLlmCalls(5);
    const modeBefore1 = await one('SELECT COUNT(*) c FROM ai_mode_runs');
    const poolBefore1 = await one('SELECT COUNT(*) c FROM stock_pool');
    const runBefore1 = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_runs');
    let err1: any = null;
    try {
      await hotspotService.query(userId, { period: PERIOD });
    } catch (e: any) {
      err1 = e;
    }
    const run1 = await latestRun();
    const modeDelta1 = (await one('SELECT COUNT(*) c FROM ai_mode_runs')) - modeBefore1;
    const poolDelta1 = (await one('SELECT COUNT(*) c FROM stock_pool')) - poolBefore1;
    console.log(`  threw=${err1 ? String(err1.message).slice(0, 220) : '否'}`);
    console.log(`  run=${JSON.stringify(run1)} modeRuns+${modeDelta1} pool+${poolDelta1}`);
    check('预检不足：run 已创建且 FAILED', !!run1 && Number(run1.id) > runBefore1 && run1.status === 'FAILED',
      { runNo: run1?.run_no, status: run1?.status });
    check('预检不足：错误码=QUOTA_PREFLIGHT_EXCEEDED', String(run1?.error_message || '').includes('QUOTA_PREFLIGHT_EXCEEDED'), run1?.error_message);
    check('预检不足：LLM 调用 0 次（llm_calls=0 且 ai_mode_runs 无增量）',
      Number(run1?.llm_calls ?? -1) === 0 && modeDelta1 === 0, { llm_calls: run1?.llm_calls, modeRuns: modeDelta1 });
    check('预检不足：未回落 legacy（无 legacy 调用、股池无写入）', modeDelta1 === 0 && poolDelta1 === 0,
      { pool: `+${poolDelta1}` });
    check('预检不足：API 直接报错且标记 quota_preflight', !!err1 && String(err1.message).includes('quota_preflight'), err1?.message);

    // ---------- 2. 恢复 maxLlmCalls=48 ----------
    console.log('\n===== 2. 恢复 maxLlmCalls=48 → 正常通过 =====');
    await restoreDefinition();
    const runBefore2 = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_runs');
    const ok2 = (await hotspotService.query(userId, { period: PERIOD })) as any;
    const run2 = await latestRun();
    console.log(`  run=${JSON.stringify(run2)}`);
    console.log(`  stockAnalysis=${JSON.stringify(ok2.stockAnalysis)} workflow=${JSON.stringify(ok2.workflow)}`);
    check('恢复后：run SUCCESS/PARTIAL', ['SUCCESS', 'PARTIAL'].includes(String(run2?.status)), run2?.status);
    check('恢复后：run 是本次新建', Number(run2?.id) > runBefore2, `${runBefore2} → ${run2?.id}`);
    check('恢复后：LLM 调用 21 次（N=20 逐股 + 1 主查询）', Number(run2?.llm_calls) === 21, run2?.llm_calls);
    check('恢复后：返回含 workflow 与 recommends', Object.keys(ok2).includes('workflow') && Array.isArray(ok2.recommends), Object.keys(ok2).sort());

    // ---------- 3. 普通失败仍回落 ----------
    console.log('\n===== 3. 普通失败（节点超时）→ 仍回落 legacy =====');
    await setSwitch('ai_workflow_node_timeout_ms', '1');
    const modeBefore3 = await one('SELECT COUNT(*) c FROM ai_mode_runs');
    const runBefore3 = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_runs');
    let legacy3: any = null;
    let err3: any = null;
    try {
      legacy3 = await hotspotService.query(userId, { period: PERIOD });
    } catch (e: any) {
      err3 = e;
    } finally {
      await setSwitch('ai_workflow_node_timeout_ms', '60000');
    }
    const run3 = await latestRun();
    const modeDelta3 = (await one('SELECT COUNT(*) c FROM ai_mode_runs')) - modeBefore3;
    const keys3 = legacy3 ? Object.keys(legacy3).sort() : [];
    console.log(`  run=${JSON.stringify(run3)}`);
    console.log(`  threw=${err3 ? String(err3.message).slice(0, 160) : '否'} keys=${JSON.stringify(keys3)} modeRuns+${modeDelta3}`);
    check('普通失败：run FAILED 且错误码=NODE_TIMEOUT',
      !!run3 && Number(run3.id) > runBefore3 && run3.status === 'FAILED' && String(run3.error_message || '').includes('NODE_TIMEOUT'),
      { status: run3?.status, error: run3?.error_message });
    check('普通失败：仍回落 legacy 并返回结果（无 workflow 键 + 有 recommends）',
      !!legacy3 && !keys3.includes('workflow') && Array.isArray(legacy3.recommends) && !err3,
      { keys: keys3, error: err3?.message });
    check('普通失败：legacy 确实执行了（ai_mode_runs 有增量）', modeDelta3 > 0, `+${modeDelta3}`);

    // ---------- 4. claims 清理 ----------
    console.log('\n===== 4. claims 清理策略 =====');
    const retention = await resolveWriteClaimsRetentionDays();
    const stamp = Date.now();
    const mk = async (daysAgo: number, tag: string) => {
      await conn.execute(
        `INSERT INTO ai_workflow_write_claims
          (uuid, batch_key, node_key, write_key, target_table, run_id, action, row_id, created_at, updated_at)
         VALUES (?, ?, 'writePool', ?, 'stock_pool', NULL, 'CREATED', NULL, DATE_SUB(NOW(), INTERVAL ? DAY), DATE_SUB(NOW(), INTERVAL ? DAY))`,
        [generateUuid(), `quota_verify:${stamp}:${tag}`, tag, daysAgo, daysAgo],
      );
    };
    await mk(90, `old90_${stamp}`);
    await mk(60, `old60_${stamp}`);
    await mk(45, `old45_${stamp}`);
    await mk(0, `fresh_${stamp}`);
    const beforePurge = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
    const purge = await purgeExpiredWriteClaims();
    const oldLeft = await one(
      `SELECT COUNT(*) c FROM ai_workflow_write_claims WHERE write_key IN (?,?,?)`,
      [`old90_${stamp}`, `old60_${stamp}`, `old45_${stamp}`],
    );
    const freshLeft = await one(`SELECT COUNT(*) c FROM ai_workflow_write_claims WHERE write_key = ?`, [`fresh_${stamp}`]);
    console.log(`  retention=${retention}天 purge=${JSON.stringify(purge)} 过期残留=${oldLeft} 新行保留=${freshLeft}`);
    check('清理：保留期配置可读（默认 30 天）', purge.retentionDays === retention, `${purge.retentionDays}/${retention}`);
    check('清理：45/60/90 天前的行被删', oldLeft === 0, `残留 ${oldLeft}`);
    check('清理：当天的新行被保留', freshLeft === 1, `保留 ${freshLeft}`);
    check('清理：before-after = deleted', purge.before - purge.after === purge.deleted,
      { before: purge.before, after: purge.after, deleted: purge.deleted });
  } finally {
    // ---------- 5. 清理与复原 ----------
    console.log('\n===== 5. 清理测试数据 + 开关复原 =====');
    try {
      await restoreDefinition();
    } catch (e: any) {
      console.error('  定义复原失败（需人工介入）:', e?.message);
    }
    await closeSwitches();
    await setSwitch('ai_workflow_node_timeout_ms', '60000');

    const wfId = Number(wfRow.id);
    await conn.execute('DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE workflow_id = ? AND id > ?)', [wfId, baseRunsMax]);
    await conn.execute('DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE workflow_id = ? AND id > ?)', [wfId, baseRunsMax]);
    await conn.execute('DELETE FROM ai_workflow_write_ledger WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE workflow_id = ? AND id > ?)', [wfId, baseRunsMax]);
    await conn.execute(
      `DELETE FROM ai_workflow_write_claims
       WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE workflow_id = ? AND id > ?)
          OR batch_key LIKE 'quota_verify:%'`,
      [wfId, baseRunsMax],
    );
    await conn.execute('DELETE FROM ai_workflow_runs WHERE workflow_id = ? AND id > ?', [wfId, baseRunsMax]);
    await conn.execute('DELETE FROM concept_board_stocks WHERE user_id = ?', [userId]);
    await conn.execute('DELETE FROM concept_boards WHERE user_id = ?', [userId]);
    await conn.execute('DELETE FROM stock_pool WHERE user_id = ?', [userId]);
    await conn.execute('DELETE FROM ai_mode_runs WHERE id > ? AND created_at >= NOW() - INTERVAL 2 HOUR', [baseModeRunsMax]);
    await conn.execute('DELETE FROM users WHERE id = ?', [userId]);
    await conn.end();

    const after = await (async () => {
      const c2 = await mysql.createConnection(CONFIG.databaseUrl);
      const [rows] = await c2.query<any>('SELECT (SELECT COUNT(*) FROM stock_pool) pool, (SELECT COUNT(*) FROM ai_workflow_write_ledger) ledger, (SELECT COUNT(*) FROM ai_workflow_runs) runs, (SELECT COUNT(*) FROM ai_workflow_write_claims) claims, (SELECT COUNT(*) FROM users WHERE id = ?) testUser', [userId]);
      await c2.end();
      return rows[0];
    })();
    const defAfter = (await (async () => {
      const c3 = await mysql.createConnection(CONFIG.databaseUrl);
      const [rows] = await c3.query<any>('SELECT definition, definition_hash FROM ai_workflow_versions WHERE id = ?', [verRow.id]);
      await c3.end();
      return rows[0];
    })()) as any;
    const defRestored = JSON.stringify(defAfter.definition) === JSON.stringify(originalDefinitionValue);
    const switchRows = (await (async () => {
      const c4 = await mysql.createConnection(CONFIG.databaseUrl);
      const [rows] = await c4.query<any>(`SELECT config_key, config_value FROM sys_configs WHERE config_key IN (${SWITCH_KEYS.map(() => '?').join(',')})`, SWITCH_KEYS);
      await c4.end();
      return rows;
    })()) as any[];

    console.log(`  after=${JSON.stringify(after)}`);
    console.log(`  switches=${JSON.stringify(switchRows)}`);
    check('收尾：定义逐字复原（hash 未变）',
      defRestored && String(defAfter.definition_hash) === originalHash,
      { restored: defRestored, hashEqual: String(defAfter.definition_hash) === originalHash });
    check('收尾：股池/账本/run/claims 回到基线',
      Number(after.pool) === basePool && Number(after.ledger) === 0 && Number(after.runs) === 0 && Number(after.claims) === 0,
      after);
    check('收尾：测试用户已删除', Number(after.testUser) === 0, after.testUser);
    check('收尾：开关全部复原为关',
      switchRows.every((r: any) => r.config_key === 'ai_workflow_node_timeout_ms'
        ? String(r.config_value) === '60000'
        : (r.config_key === 'ai_workflow_rollout_user_ids' ? String(r.config_value) === '' : String(r.config_value) === 'false')),
      switchRows);
  }

  const passCount = results.filter((r) => r.pass).length;
  console.log(`\n===== SUMMARY: PASS ${passCount} / FAIL ${results.length - passCount} =====`);
  for (const r of results.filter((x) => !x.pass)) console.log(`  FAIL: ${r.name} -> ${r.detail}`);
  process.exit(results.some((r) => !r.pass) ? 1 : 0);
}

main().catch((e) => {
  console.error('取证脚本异常:', e);
  process.exit(1);
});
