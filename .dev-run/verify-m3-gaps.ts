/**
 * M3 缺口 A/B 验收（不提交）
 * A：run 详情 lean 投影新增 iterationNo / iterationKey / parentStepId
 *     - batch run：容器父步骤 parentStepId=null，子步骤 parentStepId 指向父、iterationNo 递增
 *     - 无 batch run：三个字段均为 null
 * B：关注股购入检查 aiOutcome（成功 / 取数失败 / 配额拦截）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { aiWorkflowRunService } from '../src/services/aiWorkflowRun.service.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';

const TAG = `m3gap_${Date.now()}`;
let conn: mysql.Connection;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}
async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}
async function count(sql: string, params: any[] = []): Promise<number> {
  const [row] = await q<any>(sql, params);
  return Number(row.n);
}
async function getConfig(key: string): Promise<string | null> {
  const rows = await q<any>(`SELECT config_value FROM sys_configs WHERE config_key = ? AND deleted_at IS NULL LIMIT 1`, [key]);
  return rows[0]?.config_value ?? null;
}
async function setConfig(key: string, value: string) {
  await exec(
    `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
     VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())
     ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), deleted_at = NULL, enabled = 1`,
    [key, value, key],
  );
}

async function insertWorkflow(key: string, definition: string) {
  const wf = await exec(
    `INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled)
     VALUES (UUID(), ?, ?, 'gap verify temp', 'VERIFY', 'PUBLISHED', 0)`,
    [key, key],
  );
  const workflowId = Number(wf.insertId);
  const ver = await exec(
    `INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, remark)
     VALUES (UUID(), ?, 1, ?, SHA2(?, 256), 'PUBLISHED', NOW(), 'gap verify')`,
    [workflowId, definition, definition],
  );
  const versionId = Number(ver.insertId);
  await exec(`UPDATE ai_workflows SET current_version_id = ? WHERE id = ?`, [versionId, workflowId]);
  return { workflowId, versionId };
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);

  const baseline = {
    users: await count('SELECT COUNT(*) AS n FROM users'),
    watchlist: await count('SELECT COUNT(*) AS n FROM watchlist'),
    reviews: await count('SELECT COUNT(*) AS n FROM review_records'),
    workflowRuns: await count('SELECT COUNT(*) AS n FROM ai_workflow_runs'),
    modeRuns: await count('SELECT COUNT(*) AS n FROM ai_mode_runs'),
    strategyDirection: await count('SELECT COUNT(*) AS n FROM stock_strategy_direction'),
    maDiffHistory: await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history'),
  };
  console.log('[基线-前]', JSON.stringify(baseline));

  const maxModeRunIdBefore = await count('SELECT COALESCE(MAX(id),0) AS n FROM ai_mode_runs');
  const userRes = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  const userId = Number(userRes.insertId);
  const tempWorkflowKeys: string[] = [];

  // ===================== 缺口 A =====================
  // A-1 有 batch：start → b(batch) → p(rule) → end
  const batchKey = `${TAG}_batch`;
  tempWorkflowKeys.push(batchKey);
  const batchDef = JSON.stringify({
    schemaVersion: 2,
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'b', nodeType: 'batch', nodeName: '验证批次', seq: 2, outputs: ['bResults'], config: { sourceVar: 'input.items', itemVar: 'item', concurrency: 2, onItemError: 'continue', aggregate: { type: 'array' }, maxItems: 8 } },
      { nodeKey: 'p', nodeType: 'rule', nodeName: '逐项透传', handlerKey: 'channelHoldingPrompt', seq: 3, parentBatchKey: 'b', config: {} },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 4 },
    ],
    edges: [{ from: 'start', to: 'b' }, { from: 'b', to: 'p' }, { from: 'p', to: 'end' }],
    limits: { maxSteps: 20, maxLlmCalls: 1, maxConcurrency: 2, batchMaxItems: 8 },
  });
  await insertWorkflow(batchKey, batchDef);
  const batchRun = await runWorkflow({
    workflowKey: batchKey,
    userId,
    input: {
      items: [
        { stockCode: '600519', stockName: '贵州茅台', prompt: 'p1' },
        { stockCode: '000651', stockName: '格力电器', prompt: 'p2' },
      ],
    },
    bizKey: `${TAG}:batch`,
    triggerType: 'API',
  });
  const batchSteps = await aiWorkflowRunService.getRunStepsLean(batchRun.runId);

  // A-2 无 batch：start → c(rule) → end
  const plainKey = `${TAG}_plain`;
  tempWorkflowKeys.push(plainKey);
  const plainDef = JSON.stringify({
    schemaVersion: 2,
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'c', nodeType: 'rule', nodeName: '上下文校验', handlerKey: 'reviewOverviewBuildContext', seq: 2, config: {} },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [{ from: 'start', to: 'c' }, { from: 'c', to: 'end' }],
    limits: { maxSteps: 8, maxLlmCalls: 1, maxConcurrency: 1, batchMaxItems: 1 },
  });
  await insertWorkflow(plainKey, plainDef);
  const plainRun = await runWorkflow({
    workflowKey: plainKey,
    userId,
    input: { input: 'hello', modeId: 1, modelId: 1 },
    bizKey: `${TAG}:plain`,
    triggerType: 'API',
  });
  const plainSteps = await aiWorkflowRunService.getRunStepsLean(plainRun.runId);

  console.log('[缺口A]', JSON.stringify({
    batchRun: {
      runId: batchRun.runId,
      status: batchRun.status,
      steps: batchSteps.map((s) => ({
        nodeKey: s.nodeKey,
        nodeType: s.nodeType,
        parentStepId: s.parentStepId,
        iterationNo: s.iterationNo,
        iterationKey: s.iterationKey,
        hasInputJson: Object.prototype.hasOwnProperty.call(s as any, 'inputJson'),
        hasOutputJson: Object.prototype.hasOwnProperty.call(s as any, 'outputJson'),
      })),
    },
    plainRun: {
      runId: plainRun.runId,
      status: plainRun.status,
      steps: plainSteps.map((s) => ({
        nodeKey: s.nodeKey,
        parentStepId: s.parentStepId,
        iterationNo: s.iterationNo,
        iterationKey: s.iterationKey,
      })),
    },
  }));

  // ===================== 缺口 B =====================
  // 保存并临时打开灰度三键（配额不再写全局：下面按定义级 limits 覆盖验证）
  const saved: Record<string, string | null> = {};
  for (const key of ['ai_workflow_enabled', 'ai_workflow_rollout_user_ids', 'ai_workflow_watchlist_purchase_enabled']) {
    saved[key] = await getConfig(key);
  }
  await setConfig('ai_workflow_enabled', 'true');
  await setConfig('ai_workflow_rollout_user_ids', String(userId));
  await setConfig('ai_workflow_watchlist_purchase_enabled', 'true');

  // 关注股：成功项 + 取数失败注入项
  await exec(
    `INSERT INTO watchlist (uuid, user_id, stock_code, stock_name, source, status, watch_score, watch_level, created_at, updated_at)
     VALUES (UUID(), ?, '600519', '贵州茅台', 'MANUAL', 'WATCHING', 0, 'NORMAL', NOW(), NOW()),
            (UUID(), ?, 'BAD000', '不存在的票', 'MANUAL', 'WATCHING', 0, 'NORMAL', NOW(), NOW())`,
    [userId, userId],
  );
  const reviewRes = await exec(
    `INSERT INTO review_records (uuid, user_id, title, review_time, status, created_at, updated_at)
     VALUES (UUID(), ?, ?, NOW(), 'PENDING', NOW(), NOW())`,
    [userId, TAG],
  );
  const reviewId = Number(reviewRes.insertId);

  // AI 完成后会自动置 CONFIRMED（见 finalizeWatchlistPurchaseCheckConfirmed），
  // 因此终态要同时接受 AI_DONE / CONFIRMED，只等 AI_DONE 会必然超时
  const poll = async (label: string, timeoutMs = 240000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const rows = await q<any>(`SELECT watchlist_purchase_check AS c FROM review_records WHERE id = ?`, [reviewId]);
      const raw = rows[0]?.c;
      const check = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (check && (check.status === 'AI_DONE' || check.status === 'CONFIRMED')) return check;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`${label} 轮询超时`);
  };

  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewId);
  const check1 = await poll('成功/取数失败');
  // 等后台任务 finally 清理 runningAiTasks，否则紧接着的第二次调用会被幂等短路
  await new Promise((r) => setTimeout(r, 1500));
  const b1Items = (check1.items || []).map((it: any) => ({
    stockCode: it.stockCode,
    aiSuggest: it.aiSuggest,
    aiReasonLen: String(it.aiReason || '').length,
    aiOutcome: it.aiOutcome ?? null,
    hasLegacyFields: ['aiSuggest', 'aiReason', 'aiAssessment'].every((k) => Object.prototype.hasOwnProperty.call(it, k)),
  }));

  // 配额拦截：版本定义级 limits 优先于全局配置，且全局 maxLlmCalls=0 会被 loadEngineConfig
  // 的 `|| 默认值(4)` 兜底，所以只能临时把 watchlist_purchase_v1 定义里的 maxLlmCalls 降到 0，
  // 测完立刻还原并核对 definition_hash 未变（不改 version/enabled/hash）。
  const versionRows = await q<any>(
    `SELECT v.id, v.definition, v.definition_hash FROM ai_workflow_versions v
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = 'watchlist_purchase_v1' AND v.status = 'PUBLISHED' AND w.deleted_at IS NULL
     ORDER BY v.version_no DESC LIMIT 1`,
  );
  const targetVersion = versionRows[0];
  // definition 列是 JSON 类型，mysql2 会直接返回对象；统一归一化成字符串再改
  const toDefText = (v: any) => (typeof v === 'string' ? v : JSON.stringify(v));
  const originalDefinition = toDefText(targetVersion.definition);
  const patchedDefinition = originalDefinition.replace(/"maxLlmCalls":\d+/, '"maxLlmCalls":0');
  if (patchedDefinition === originalDefinition) throw new Error('watchlist_purchase_v1 定义里找不到 maxLlmCalls');
  await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [patchedDefinition, targetVersion.id]);
  let check2: any = null;
  try {
    await exec(`UPDATE review_records SET watchlist_purchase_check = NULL WHERE id = ?`, [reviewId]);
    await reviewService.runWatchlistPurchaseCheckAi(userId, reviewId);
    check2 = await poll('配额拦截');
  } finally {
    await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [originalDefinition, targetVersion.id]);
  }
  const versionAfter = (await q<any>(
    `SELECT definition, definition_hash FROM ai_workflow_versions WHERE id = ?`,
    [targetVersion.id],
  ))[0];
  const b2Items = (check2.items || []).map((it: any) => ({
    stockCode: it.stockCode,
    aiSuggest: it.aiSuggest,
    aiReasonLen: String(it.aiReason || '').length,
    aiOutcome: it.aiOutcome ?? null,
  }));

  const wfRuns = await q<any>(
    `SELECT id, status, llm_calls, total_steps, fallback_used FROM ai_workflow_runs WHERE biz_key LIKE ? ORDER BY id`,
    [`watchlist_purchase:${reviewId}`],
  );

  console.log('[缺口B]', JSON.stringify({
    successAndDataFetch: b1Items,
    quotaBlocked: b2Items,
    workflowRuns: wfRuns,
    lockedDefinition: {
      versionId: targetVersion.id,
      hashBefore: targetVersion.definition_hash,
      hashAfter: versionAfter.definition_hash,
      definitionRestored: toDefText(versionAfter.definition) === originalDefinition,
    },
  }));

  // ===================== 清理 =====================
  // ai_workflow_runs 无 user_id，实际列是 trigger_user_id
  const runIds = await q<any>(
    `SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ? OR biz_key LIKE ?`,
    [userId, `%${TAG}%`],
  );
  const ids = runIds.map((r) => Number(r.id));
  if (ids.length) {
    await exec(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${ids.map(() => '?').join(',')})`, ids);
    await exec(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${ids.map(() => '?').join(',')})`, ids);
    await exec(`DELETE FROM ai_workflow_runs WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  }
  for (const key of tempWorkflowKeys) {
    const wfs = await q<any>(`SELECT id FROM ai_workflows WHERE workflow_key = ?`, [key]);
    for (const wf of wfs) {
      await exec(`DELETE FROM ai_workflow_nodes WHERE version_id IN (SELECT id FROM ai_workflow_versions WHERE workflow_id = ?)`, [wf.id]);
      await exec(`DELETE FROM ai_workflow_versions WHERE workflow_id = ?`, [wf.id]);
      await exec(`DELETE FROM ai_workflows WHERE id = ?`, [wf.id]);
    }
  }
  await exec(`DELETE FROM ai_mode_runs WHERE id > ?`, [maxModeRunIdBefore]);
  await exec(`DELETE FROM stock_strategy_direction WHERE user_id = ?`, [userId]);
  await exec(`DELETE FROM stock_ma_diff_history WHERE user_id = ?`, [userId]);
  await exec(`DELETE FROM watchlist WHERE user_id = ?`, [userId]);
  await exec(`DELETE FROM review_records WHERE user_id = ?`, [userId]);
  await exec(`DELETE FROM users WHERE id = ?`, [userId]);

  // 恢复开关原值（缺省 false/空；配额键不在本轮写入范围）
  for (const key of Object.keys(saved)) {
    const original = saved[key];
    if (original == null) {
      await exec(`DELETE FROM sys_configs WHERE config_key = ?`, [key]);
      await exec(
        `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
         VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())`,
        [key, key.includes('user_ids') ? '' : 'false', key],
      );
    } else {
      await setConfig(key, original);
    }
  }

  {
    const after = {
      users: await count('SELECT COUNT(*) AS n FROM users'),
      watchlist: await count('SELECT COUNT(*) AS n FROM watchlist'),
      reviews: await count('SELECT COUNT(*) AS n FROM review_records'),
      workflowRuns: await count('SELECT COUNT(*) AS n FROM ai_workflow_runs'),
      modeRuns: await count('SELECT COUNT(*) AS n FROM ai_mode_runs'),
      strategyDirection: await count('SELECT COUNT(*) AS n FROM stock_strategy_direction'),
      maDiffHistory: await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history'),
    };
    const final = {
      baseline,
      after,
      deltas: Object.fromEntries(Object.keys(baseline).map((k) => [k, (after as any)[k] - (baseline as any)[k]])),
      enabled: await getConfig('ai_workflow_enabled'),
      rolloutUserIds: await getConfig('ai_workflow_rollout_user_ids'),
      watchlistSwitch: await getConfig('ai_workflow_watchlist_purchase_enabled'),
      maxLlmCalls: await getConfig('ai_workflow_max_llm_calls'),
      residueRuns: await count('SELECT COUNT(*) AS n FROM ai_workflow_runs WHERE trigger_user_id = ? OR biz_key LIKE ?', [userId, `%${TAG}%`]),
      residueUsers: await count('SELECT COUNT(*) AS n FROM users WHERE id = ?', [userId]),
      residueWatchlist: await count('SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?', [userId]),
      residueReviews: await count('SELECT COUNT(*) AS n FROM review_records WHERE user_id = ?', [userId]),
      residueModeRuns: await count('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [maxModeRunIdBefore]),
      residueTempWorkflows: await count('SELECT COUNT(*) AS n FROM ai_workflows WHERE workflow_key LIKE ?', [`${TAG}%`]),
    };
    console.log('[清理]', JSON.stringify(final));
  }

  await conn.end();
  process.exit(0);
}

main().catch(async (error) => {
  console.error('verify failed', error);
  try { await conn?.end(); } catch {}
  process.exit(1);
});
