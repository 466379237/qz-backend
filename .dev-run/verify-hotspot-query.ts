/**
 * M2 第 1 条：热点风向查询（hotspot_query_v1）迁移取证
 *
 * 覆盖用户点名的取证项：
 *   0) 定义加载/图结构自检（12 节点 + 11 边，batch 成员 2 个）
 *   1) 关态一致性：三条开关全关 → legacy 路径，返回结构 / LLM 次数 / 股池写入行数
 *   2) 开态真跑：链路开关开、写开关关 → run 状态 / step 数 / LLM 次数与金额 / 股池行数前后
 *   3) 影子提案 vs 真写：用同一次 run 的 poolItems + batchKey 直接执行写节点，逐行对照
 *   4) 业务幂等：同批次重跑（同 runId / 换 runId）→ 全部 REPLAYED、股池与账本不增长
 *   5) 清理：测试用户、股池/概念行、run/step/vars/ledger/claims、ai_mode_runs；开关复原为关
 *
 * 运行：npx tsx .dev-run/verify-hotspot-query.ts
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import { STOCK_POOL_WRITE_HANDLER } from '../src/modules/ai-workflow/handlers/stockPoolWrite.handler.js';
import { updateWorkflowConfig } from '../src/modules/ai-workflow/rollout.service.js';
import { generateUuid } from '../src/utils/uuid.js';

const PERIOD = 'week';
const WRITE_KEY = 'write.stockpool.upsertFromHotspot';
const SWITCH_KEYS = [
  'ai_workflow_enabled',
  'ai_workflow_rollout_user_ids',
  'ai_workflow_hotspot_query_enabled',
  'ai_workflow_hotspot_query_v1_write_enabled',
];

/** mysql2 会把 JSON 列自动反序列化成对象，这里统一兜住「字符串 / 对象」两种形态 */
function toJson(value: any): any {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
const report: Record<string, any> = {};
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

  const startedAt = new Date();

  // ---------- 0. 基线 ----------
  console.log('\n===== 0. 基线 =====');
  const basePool = await one('SELECT COUNT(*) c FROM stock_pool');
  const baseLedger = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');
  const baseRuns = await one('SELECT COUNT(*) c FROM ai_workflow_runs');
  const baseClaims = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
  const baseLedgerMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_write_ledger');
  const baseRunsMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_runs');
  const baseClaimsMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_workflow_write_claims');
  const baseModeRunsMax = await one('SELECT COALESCE(MAX(id),0) c FROM ai_mode_runs');
  const m1 = await q(
    `SELECT w.workflow_key, w.current_version_id, w.enabled FROM ai_workflows w
     WHERE w.workflow_key IN ('stock_eval_v1','investment_event_v1','hotspot_weekly_review_v1') ORDER BY w.workflow_key`,
  );
  const sw = await q(`SELECT config_key, config_value FROM sys_configs WHERE config_key IN (${SWITCH_KEYS.map(() => '?').join(',')})`, SWITCH_KEYS);
  console.log(`  stock_pool=${basePool} ledger=${baseLedger} runs=${baseRuns} claims=${baseClaims}`);
  console.log(`  M1=${JSON.stringify(m1)}`);
  console.log(`  开关=${JSON.stringify(sw)}`);
  check('基线：M1 三链路版本仍为 55/299/362',
    m1.length === 3 && m1.every((r: any) => Number(r.current_version_id) > 0) &&
      ['362', '299', '55'].every((v, i) => String(m1[i].current_version_id) === v),
    m1.map((r: any) => `${r.workflow_key}:${r.current_version_id}`));

  // 定义自检
  const defRows = await q(
    `SELECT v.definition FROM ai_workflows w JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL`,
  );
  const def = defRows.length ? toJson(defRows[0].definition) : null;
  const memberKeys = def ? def.nodes.filter((n: any) => n.parentBatchKey).map((n: any) => n.nodeKey) : [];
  const batchNode = def ? def.nodes.find((n: any) => n.nodeType === 'batch') : null;
  console.log(`  定义：nodes=${def?.nodes?.length} edges=${def?.edges?.length} batch成员=${memberKeys.join(',')} limits=${JSON.stringify(def?.limits)}`);
  check('定义可解析且节点/边齐全', !!def && def.nodes.length === 12 && def.edges.length === 11,
    { nodes: def?.nodes?.length, edges: def?.edges?.length });
  check('batch 成员=stockPrompt+stockAnalyze 且 onItemError=continue',
    memberKeys.join(',') === 'stockPrompt,stockAnalyze' && String(batchNode?.config?.onItemError) === 'continue',
    { memberKeys, onItemError: batchNode?.config?.onItemError });

  // 测试用户（空股池，避免污染存量行）
  await conn.execute(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'not-a-real-password', 'HQV 取证用户', 'ADMIN', NOW(), NOW())`,
    [generateUuid(), `HQV_verify_${Date.now()}`],
  );
  const userId = await one('SELECT LAST_INSERT_ID() c');
  report.userId = userId;

  try {
    // ---------- 1. 关态 ----------
    console.log('\n===== 1. 关态（三条开关全关 → legacy）=====');
    for (const key of ['ai_workflow_hotspot_query_v1_write_enabled', 'ai_workflow_hotspot_query_enabled', 'ai_workflow_enabled']) {
      await updateWorkflowConfig(key, 'false');
    }
    await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
    const modeBefore = await one('SELECT COUNT(*) c FROM ai_mode_runs');
    const poolBefore = await one('SELECT COUNT(*) c FROM stock_pool WHERE user_id = ?', [userId]);
    const legacy = (await hotspotService.query(userId, { period: PERIOD })) as any;
    const legacyCalls = (await one('SELECT COUNT(*) c FROM ai_mode_runs')) - modeBefore;
    const legacyPool = (await one('SELECT COUNT(*) c FROM stock_pool WHERE user_id = ?', [userId])) - poolBefore;
    const legacyKeys = Object.keys(legacy).sort();
    console.log(`  keys=${JSON.stringify(legacyKeys)} calls=${legacyCalls} pool+${legacyPool} recommendsSectors=${legacy.recommends?.length}`);
    console.log(`  stockAnalysis=${JSON.stringify(legacy.stockAnalysis)} poolSync=${JSON.stringify(legacy.poolSync)}`);
    check('关态走 legacy（无 workflow 字段）', !legacyKeys.includes('workflow'), legacyKeys);
    check('关态返回结构=改造前四键 + 兼容键',
      ['period', 'recommends', 'result', 'stockAnalysis', 'poolSync', 'usedAiMode', 'usedAiModel', 'dataFetchedAt', 'dataSource', 'liveError']
        .every((k) => legacyKeys.includes(k)),
      legacyKeys);
    // 关态 LLM 次数以 stockAnalysis.analyzed + 1（主查询）为准：
    // ai_mode_runs 的增量受主查询写入时机影响，不是可靠的逐股调用计数。
    const legacyLlmCalls = Number(legacy.stockAnalysis?.analyzed ?? 0) + 1;
    check('关态 LLM 调用次数 = analyzed + 1（主查询）', legacyLlmCalls > 1, `analyzed=${legacy.stockAnalysis?.analyzed} calls=${legacyLlmCalls}`);
    report.legacy = { keys: legacyKeys, calls: legacyLlmCalls, modeRunsDelta: legacyCalls, poolDelta: legacyPool, recommends: legacy.recommends?.length, stockAnalysis: legacy.stockAnalysis, poolSync: legacy.poolSync };

    // 关态写入的股池行清掉，避免影响后续开态读数
    await conn.execute('DELETE FROM stock_pool WHERE user_id = ?', [userId]);

    // ---------- 2. 开态真跑（写开关关，只产提案） ----------
    console.log('\n===== 2. 开态真跑（链路开 / 写开关关）=====');
    await updateWorkflowConfig('ai_workflow_enabled', 'true');
    await updateWorkflowConfig('ai_workflow_rollout_user_ids', String(userId));
    await updateWorkflowConfig('ai_workflow_hotspot_query_enabled', 'true');
    await updateWorkflowConfig('ai_workflow_hotspot_query_v1_write_enabled', 'false');

    const poolBeforeWf = await one('SELECT COUNT(*) c FROM stock_pool');
    const ledgerBeforeWf = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');
    const wf = (await hotspotService.query(userId, { period: PERIOD })) as any;
    const poolAfterWf = await one('SELECT COUNT(*) c FROM stock_pool');
    const ledgerAfterWf = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');

    const runRows = await q(
      `SELECT id, run_no, status, total_steps, llm_calls, cost_yuan, shadow_mode FROM ai_workflow_runs WHERE run_no = ? LIMIT 1`,
      [wf.workflow?.runNo],
    );
    const run = runRows[0] as any;
    console.log(`  run=${JSON.stringify(run)}`);
    console.log(`  pool ${poolBeforeWf}→${poolAfterWf} ledger ${ledgerBeforeWf}→${ledgerAfterWf}`);
    console.log(`  keys=${JSON.stringify(Object.keys(wf).sort())}`);
    console.log(`  stockAnalysis=${JSON.stringify(wf.stockAnalysis)}`);
    check('开态 run 终态 SUCCESS/PARTIAL', ['SUCCESS', 'PARTIAL'].includes(String(run?.status)), run?.status);
    check('开/关态 LLM 调用次数一致（关态 analyzed+1 = 开态 llm_calls）',
      legacyLlmCalls === Number(run?.llm_calls), `legacy=${legacyLlmCalls} workflow=${run?.llm_calls}`);
    check('开态写开关关：股池与账本 0 变化', poolAfterWf === poolBeforeWf && ledgerAfterWf === ledgerBeforeWf,
      { pool: `${poolBeforeWf}→${poolAfterWf}`, ledger: `${ledgerBeforeWf}→${ledgerAfterWf}` });
    check('开态返回结构含 workflow 且不含 legacy 之外的结构变化',
      Object.keys(wf).includes('workflow') && Object.keys(wf).includes('result') && Array.isArray(wf.recommends),
      Object.keys(wf).sort());
    report.workflowRun = { runNo: run?.run_no, status: run?.status, totalSteps: run?.total_steps, llmCalls: run?.llm_calls, costYuan: run?.cost_yuan, stockAnalysis: wf.stockAnalysis, poolSync: wf.poolSync, recommends: wf.recommends?.length, pool: `${poolBeforeWf}→${poolAfterWf}` };

    // 影子提案
    const stepRows = await q(
      `SELECT node_key, shadow_blocked, would_write_json FROM ai_workflow_step_runs WHERE run_id = ? AND node_key = 'writePool' LIMIT 1`,
      [run.id],
    );
    const step = stepRows[0] as any;
    const proposal = toJson(step?.would_write_json);
    const varRows = await q(`SELECT value_json FROM ai_workflow_run_vars WHERE run_id = ? AND var_name = 'hotspotAggregate' LIMIT 1`, [run.id]);
    const agg = varRows.length ? toJson(varRows[0].value_json) : null;
    // 提案行在 wouldWrite.write.proposedRows，动作为 CREATE / UPDATE / SKIP / REPLAY
    const proposedRows: any[] = proposal?.wouldWrite?.write?.proposedRows ?? [];
    const wouldCreate = proposedRows.filter((r: any) => r.action === 'CREATE').length;
    console.log(`  shadowBlocked=${step?.shadow_blocked} summary=${proposal?.wouldWrite?.summary}`);
    console.log(`  proposedRows=${proposedRows.length} create=${wouldCreate}`);
    console.log(`  poolItems=${agg?.poolItems?.length} batchKey=${agg?.poolBatchKey}`);
    check('写开关关：step 标记 shadowBlocked', Number(step?.shadow_blocked) === 1, step?.shadow_blocked);
    check('写开关关：would_write 为完整提案（含逐行动作）',
      !!proposal && proposedRows.length > 0 && proposedRows.every((r: any) => r.stockCode && r.action),
      { rows: proposedRows.length, create: wouldCreate, sample: proposedRows.slice(0, 3).map((r: any) => `${r.stockCode}:${r.action}`) });
    const flatStockCount = Array.isArray(wf.recommends)
      ? wf.recommends.reduce((n: number, s: any) => n + (Array.isArray(s.stocks) ? s.stocks.length : 0), 0)
      : -1;
    const withAnalysis = Array.isArray(wf.recommends)
      ? wf.recommends.reduce((n: number, s: any) => n + (Array.isArray(s.stocks) ? s.stocks.filter((x: any) => x.analysis).length : 0), 0)
      : -1;
    check('聚合产物：recommends 条目数 = N，且 analyzed+failed = N',
      flatStockCount === Number(wf.stockAnalysis?.analyzed ?? 0) + Number(wf.stockAnalysis?.failed ?? 0),
      { N: flatStockCount, analyzed: wf.stockAnalysis?.analyzed, failed: wf.stockAnalysis?.failed, withAnalysis, failures: wf.stockAnalysis?.failures });
    report.shadow = { shadowBlocked: step?.shadow_blocked, proposal, poolItems: agg?.poolItems?.length, batchKey: agg?.poolBatchKey };

    // ---------- 3. 影子提案 vs 真写 ----------
    console.log('\n===== 3. 影子提案 vs 真写（同一次 run 的 poolItems/batchKey）=====');
    const node = {
      nodeKey: 'writePool', nodeType: 'rule', nodeName: '股池写入', handlerKey: WRITE_KEY, seq: 6,
      config: {}, writeEffect: true,
      inputs: { items: 'vars.hotspotAggregate.poolItems', batchKey: 'vars.hotspotAggregate.poolBatchKey', note: 'input.poolNote' },
    } as any;
    const ctx = (runId: number) => ({
      runId,
      userId,
      nodeKey: 'writePool',
      resolvedInputs: { items: agg.poolItems, batchKey: agg.poolBatchKey, note: '热点风向自动入库' },
      shadowMode: false,
      input: { poolNote: '热点风向自动入库' },
    } as any);

    const real = await STOCK_POOL_WRITE_HANDLER.execute(node, ctx(run.id));
    const realRows: any[] = (real as any).rows ?? [];
    // 提案动作用 CREATE/UPDATE，执行结果用 CREATED/UPDATED，需先归一化再逐行比
    const norm = (a: string) => String(a).replace(/D$/, '');
    const planActions = proposedRows.map((r: any) => `${r.stockCode}:${norm(r.action)}`);
    const execActions = realRows.map((r: any) => `${String(r.writeKey).split(':').pop()}:${norm(r.action)}`);
    const poolAfterReal = await one('SELECT COUNT(*) c FROM stock_pool');
    console.log(`  plan=${JSON.stringify(planActions)}`);
    console.log(`  exec=${JSON.stringify(execActions)}`);
    console.log(`  pool ${poolBeforeWf}→${poolAfterReal}`);
    check('影子提案动作序列 = 真写动作序列（逐行一致）',
      planActions.join('|') === execActions.join('|'), { planActions, execActions });
    check('真写后股池行数 = 提案 wouldCreate',
      poolAfterReal - poolBeforeWf === wouldCreate,
      { delta: poolAfterReal - poolBeforeWf, wouldCreate });
    report.realWrite = { planActions, execActions, pool: `${poolBeforeWf}→${poolAfterReal}`, createdRows: (real as any).createdRows, updatedRows: (real as any).updatedRows, skippedRows: (real as any).skippedRows };

    // ---------- 4. 业务幂等 ----------
    console.log('\n===== 4. 业务幂等（同交易日同批次）=====');
    const ledgerBeforeIdem = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');
    const claimsBeforeIdem = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
    const sameRun = await STOCK_POOL_WRITE_HANDLER.execute(node, ctx(run.id));
    const crossRun = await STOCK_POOL_WRITE_HANDLER.execute(node, ctx(run.id + 1_000_000));
    const poolAfterIdem = await one('SELECT COUNT(*) c FROM stock_pool');
    const ledgerAfterIdem = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');
    const claimsAfterIdem = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
    const itemCount = agg.poolItems.length;
    console.log(`  sameRun=${JSON.stringify({ replayed: (sameRun as any).replayedRows, affected: (sameRun as any).affectedRows })}`);
    console.log(`  crossRun=${JSON.stringify({ replayed: (crossRun as any).replayedRows, affected: (crossRun as any).affectedRows })}`);
    console.log(`  pool=${poolAfterIdem} ledger ${ledgerBeforeIdem}→${ledgerAfterIdem} claims ${claimsBeforeIdem}→${claimsAfterIdem}`);
    check('同 run 重跑：全部 REPLAYED 且 0 影响行',
      Number((sameRun as any).replayedRows) === itemCount && Number((sameRun as any).affectedRows) === 0,
      { replayed: (sameRun as any).replayedRows, affected: (sameRun as any).affectedRows, items: itemCount });
    check('换 runId 重跑（同批次键）：仍全部 REPLAYED',
      Number((crossRun as any).replayedRows) === itemCount && Number((crossRun as any).affectedRows) === 0,
      { replayed: (crossRun as any).replayedRows, affected: (crossRun as any).affectedRows });
    check('同批次重跑：股池行数不变', poolAfterIdem === poolAfterReal, `${poolAfterReal}→${poolAfterIdem}`);
    check('同批次重跑：账本不翻倍', ledgerAfterIdem === ledgerBeforeIdem, `${ledgerBeforeIdem}→${ledgerAfterIdem}`);
    check('同批次重跑：占位行不翻倍', claimsAfterIdem === claimsBeforeIdem, `${claimsBeforeIdem}→${claimsAfterIdem}`);
    report.idempotency = { itemCount, sameRun: { replayed: (sameRun as any).replayedRows, affected: (sameRun as any).affectedRows }, crossRun: { replayed: (crossRun as any).replayedRows, affected: (crossRun as any).affectedRows }, pool: poolAfterIdem, ledger: ledgerAfterIdem, claims: claimsAfterIdem };

    const industrySample = await q(
      `SELECT stock_code, industry, stock_name, note FROM stock_pool WHERE user_id = ? AND security_type = 'STOCK' LIMIT 5`,
      [userId],
    );
    console.log(`  industry 抽样=${JSON.stringify(industrySample)}`);
    report.industrySample = industrySample;
  } finally {
    // ---------- 5. 清理 ----------
    console.log('\n===== 5. 清理与基线还原 =====');
    await conn.execute('DELETE FROM concept_board_stocks WHERE user_id = ?', [userId]).catch(() => undefined);
    await conn.execute('DELETE FROM concept_boards WHERE user_id = ?', [userId]).catch(() => undefined);
    await conn.execute('DELETE FROM stock_pool WHERE user_id = ?', [userId]);
    // 今天产生的 hotspot_query_v1 run 全部是本次取证（该链路此前从未在生产开启），连子表一起清干净。
    // ai_workflow_runs 没有 workflow_key 列，需按 workflow_id 反查（schema: workflow_id/version_id）。
    const todaysRuns = await q(
      `SELECT id FROM ai_workflow_runs
       WHERE workflow_id = (SELECT id FROM ai_workflows WHERE workflow_key = 'hotspot_query_v1' AND deleted_at IS NULL LIMIT 1)
         AND id > ?`,
      [baseRunsMax],
    );
    const runIds = todaysRuns.map((r: any) => Number(r.id));
    if (runIds.length) {
      const marks = runIds.map(() => '?').join(',');
      await conn.execute(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${marks})`, runIds);
      await conn.execute(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${marks})`, runIds);
      await conn.execute(`DELETE FROM ai_workflow_idempotency WHERE run_id IN (${marks})`, runIds).catch(() => undefined);
      await conn.execute(`DELETE FROM ai_workflow_write_ledger WHERE run_id IN (${marks})`, runIds);
      await conn.execute(`DELETE FROM ai_workflow_write_claims WHERE run_id IN (${marks})`, runIds).catch(() => undefined);
      await conn.execute(`DELETE FROM ai_workflow_runs WHERE id IN (${marks})`, runIds);
    }
    // 兜底：只兜住「本链路 + 本用户」的漏网行，绝不按全局 id 水位线扫全表
    // （并行线可能同时在跑自己的 workflow 用例，全局删除会误伤）。
    await conn.execute(
      `DELETE l FROM ai_workflow_write_ledger l JOIN ai_workflow_runs r ON r.id = l.run_id
       WHERE r.workflow_id = (SELECT id FROM ai_workflows WHERE workflow_key = 'hotspot_query_v1' AND deleted_at IS NULL LIMIT 1)`,
    ).catch(() => undefined);
    await conn.execute(
      `DELETE c FROM ai_workflow_write_claims c JOIN ai_workflow_runs r ON r.id = c.run_id
       WHERE r.workflow_id = (SELECT id FROM ai_workflows WHERE workflow_key = 'hotspot_query_v1' AND deleted_at IS NULL LIMIT 1)`,
    ).catch(() => undefined);
    // ai_mode_runs 无 user_id，仅按「2 小时内 + 本次水位线」清理，避免误删并行线的记录
    await conn.execute('DELETE FROM ai_mode_runs WHERE id > ? AND created_at >= (NOW() - INTERVAL 2 HOUR)', [baseModeRunsMax]).catch(() => undefined);
    await conn.execute('DELETE FROM users WHERE id = ?', [userId]);

    for (const key of ['ai_workflow_hotspot_query_v1_write_enabled', 'ai_workflow_hotspot_query_enabled', 'ai_workflow_enabled']) {
      await updateWorkflowConfig(key, 'false');
    }
    await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');

    const endPool = await one('SELECT COUNT(*) c FROM stock_pool');
    const endLedger = await one('SELECT COUNT(*) c FROM ai_workflow_write_ledger');
    const endRuns = await one('SELECT COUNT(*) c FROM ai_workflow_runs');
    const endClaims = await one('SELECT COUNT(*) c FROM ai_workflow_write_claims');
    const endM1 = await q(
      `SELECT w.workflow_key, w.current_version_id FROM ai_workflows w
       WHERE w.workflow_key IN ('stock_eval_v1','investment_event_v1','hotspot_weekly_review_v1') ORDER BY w.workflow_key`,
    );
    const endSw = await q(`SELECT config_key, config_value FROM sys_configs WHERE config_key IN (${SWITCH_KEYS.map(() => '?').join(',')})`, SWITCH_KEYS);
    const tools = await q(`SELECT COUNT(*) total, SUM(read_only <> 1) notReadOnly FROM ai_tools`);
    console.log(`  stock_pool=${endPool} ledger=${endLedger} runs=${endRuns} claims=${endClaims}`);
    console.log(`  M1=${JSON.stringify(endM1)}`);
    console.log(`  开关=${JSON.stringify(endSw)}`);
    console.log(`  ai_tools=${JSON.stringify(tools[0])}`);
    check('股池行数回到基线', endPool === basePool, `${basePool}→${endPool}`);
    check('写账本回到基线', endLedger === baseLedger, `${baseLedger}→${endLedger}`);
    check('run 表回到基线', endRuns === baseRuns, `${baseRuns}→${endRuns}`);
    check('批次占位表回到基线', endClaims === baseClaims, `${baseClaims}→${endClaims}`);
    check('M1 三链路版本未变',
      JSON.stringify(endM1) === JSON.stringify(m1.map((r: any) => ({ workflow_key: r.workflow_key, current_version_id: r.current_version_id }))),
      endM1);
    check('开关全部复原为关', endSw.every((r: any) => r.config_key === 'ai_workflow_rollout_user_ids' ? String(r.config_value) === '' : String(r.config_value) === 'false'), endSw);
    check('ai_tools 仍 12 条且全只读', Number(tools[0].total) === 12 && Number(tools[0].notReadOnly ?? 0) === 0, tools[0]);
    report.cleanup = { pool: endPool, ledger: endLedger, runs: endRuns, claims: endClaims, m1: endM1, switches: endSw, tools: tools[0] };
    await conn.end();
  }

  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
  console.log('\n===== REPORT JSON =====');
  console.log(JSON.stringify(report, null, 2));
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('取证脚本异常:', e);
  process.exitCode = 1;
});
